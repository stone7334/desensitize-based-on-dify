"""Core xlsx masking logic (批量文档脱敏 — Excel).

Rewrites an Excel file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified.  Legacy ``.xls``
input is converted to ``.xlsx`` in a temp directory first (LibreOffice
headless via ``doc_converter.convert_xls_to_xlsx``) before the pipeline
runs, and the masked workbook is returned in memory as OOXML; the caller
(``tasks/doc_masking_task.py``) converts it back to ``.xls`` via
``doc_converter.convert_xlsx_to_xls`` when the source was ``.xls``, so the
on-disk artefact keeps the original extension (same round-trip as the
``.doc`` pipeline).

- **Text cells**: every string cell value is scanned by the same underlying
  engines used by sensitive detection
  (``internal.raner_local.raner_infer.get_all_sensitive_info``, which
  dispatches RaNER+regex / MemPrivacy by mode) and replaced with an
  equal-length star mask — one star per original character, full-width
  ``＊`` for CJK/full-width characters and half-width ``*`` otherwise.
  Each type's configurable ``mask_char_rule`` (settings UI → type edit
  modal) is honoured: when set, only the configured sub-range of each
  entity is masked; no rule → mask the whole entity (historical default).

  Detection runs at **row granularity** (行级分段): all string cells of a
  row are concatenated, the model is called once, and the resulting
  character offsets are mapped back to individual cells.  This gives the
  model cross-cell context (e.g. a name in column A and an ID number in
  column C on the same row) and avoids a model call per cell.  With
  ``batch_split`` enabled (大表横向分批) consecutive rows are additionally
  accumulated into batches of at most ``batch_max_chars`` (and a safety cap
  on cell count), so one model call covers multiple rows; batches never
  cross worksheets, entities straddling row boundaries are dropped, and a
  failed batch is bisected on row boundaries before degrading to per-cell
  detection (格级兜底) so one bad batch never aborts the file.

- **Embedded images**: each image anchored in any worksheet is analysed
  with the same image-detection engines used by sensitive detection
  (Qwen2-VL / PP-OCR fallback), then burned with the configured mask
  mode (black blocks or colored highlight frames) via the shared
  ``internal.image_mask.burn_in.burn_masked_image`` and replaced in place
  by swapping the image's ``ref`` for a BytesIO of the burned bytes.

This module contains ONLY xlsx-specific logic; all detection and
mask-burning capabilities are reused from the project's internal
low-level modules.  It is intentionally independent of
``internal.docx_mask`` so the two pipelines cannot interfere.
"""

import io
import logging
import os
import tempfile
import unicodedata
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from openpyxl import load_workbook
from openpyxl.cell.cell import Cell
from openpyxl.worksheet.worksheet import Worksheet

from core.rag.extractor.doc_converter import convert_xls_to_xlsx
from internal.image_mask.burn_in import (
    get_mask_mode,
    load_mask_char_rules,
    parse_mask_char_rule,
)
from internal.masking_common import MaskingInterruptedError, ModelUnavailableError
from internal.qwen_vl.qwen_vl_infer import detect_image_sensitive_entities
from internal.raner_local.raner_infer import get_all_sensitive_info
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Excel segment / masking settings — 13 independent code_dictionary rows
# under ``code_type`` names chosen to fit the ``String(20)`` column limit.
# All reads are best-effort: a missing row or malformed value falls back to
# the documented default so masking never fails on bad configuration.
# ---------------------------------------------------------------------------

CODE_TYPE_ROW_LIMIT = "xlsxrowlimit"
CODE_TYPE_ENABLE = "xlsxenable"
CODE_TYPE_HEADER_ROWS = "xlsxheaderrows"
CODE_TYPE_MERGED_CELL = "xlsxmergedcell"
CODE_TYPE_DELIMITER = "xlsxdelimiter"
CODE_TYPE_CELL_FALLBACK = "xlsxcellfallback"
CODE_TYPE_TEXT_ONLY = "xsltonlytext"
CODE_TYPE_SKIP_BLANK = "xlsxskipblank"
CODE_TYPE_SKIP_FORMULA = "xlsxskipformula"
CODE_TYPE_MASK_RULE_SRC = "xlsxmaskrulesrc"
CODE_TYPE_FORMULA_CELL = "xlsxformulacell"
CODE_TYPE_MULTI_HEAD = "xlsxmultihead"
CODE_TYPE_COL_PLACEHOLDER = "xlsxcolph"
CODE_TYPE_BATCH_SPLIT = "xlsxbatchsplit"
CODE_TYPE_BATCH_MAX_CHARS = "xlsxmaxchars"


@dataclass
class XlsxSegmentSettings:
    """All xlsx masking parameters read from code_dictionary.

    Only the fields chosen by the product team feed into masker behaviour;
    the rest are UI-only.  Back-end callers receive defaults when no rows
    exist (fresh install, pre-migration) so the masker keeps its original
    hard-coded behaviour.
    """

    row_render_limit: int = 5000
    global_enable: bool = True
    header_rows: int = 1
    merged_cell: str = "top_left"
    delimiter: str = "\n"
    cell_fallback_enable: bool = True
    text_only: bool = True
    skip_blank: bool = True
    skip_formula_number: bool = True
    mask_rule_source: str = "reuse"
    formula_cell: str = "to_stellar"
    multilevel_header: str = "join"
    col_name_placeholder: bool = True
    batch_split: bool = False
    batch_max_chars: int = 4000


def _code_bool(name: str, default: bool) -> bool:
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == name))
        if not entry:
            return default
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return default


def _code_int(name: str, default: int, min_val: int | None = None, max_val: int | None = None) -> int:
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == name))
        if not entry:
            return default
        n = int(entry.code_name)
        if min_val is not None:
            n = max(min_val, n)
        if max_val is not None:
            n = min(max_val, n)
        return n
    except Exception:
        return default


def _code_str(name: str, default: str) -> str:
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == name))
        if not entry:
            return default
        v = entry.code_name
        # UI stores literal \n (two chars); convert to actual newline.
        return v.replace("\\n", "\n").replace("\\t", "\t")
    except Exception:
        return default


def load_xlsx_segment_settings() -> XlsxSegmentSettings:
    """Read all xlsx masking parameters from code_dictionary once."""
    return XlsxSegmentSettings(
        row_render_limit=_code_int(CODE_TYPE_ROW_LIMIT, 5000, 100, 50000),
        global_enable=_code_bool(CODE_TYPE_ENABLE, True),
        header_rows=_code_int(CODE_TYPE_HEADER_ROWS, 1, 0, 20),
        merged_cell=_code_str(CODE_TYPE_MERGED_CELL, "top_left") or "top_left",
        delimiter=_code_str(CODE_TYPE_DELIMITER, "\n") or "\n",
        cell_fallback_enable=_code_bool(CODE_TYPE_CELL_FALLBACK, True),
        text_only=_code_bool(CODE_TYPE_TEXT_ONLY, True),
        skip_blank=_code_bool(CODE_TYPE_SKIP_BLANK, True),
        skip_formula_number=_code_bool(CODE_TYPE_SKIP_FORMULA, True),
        mask_rule_source=_code_str(CODE_TYPE_MASK_RULE_SRC, "reuse") or "reuse",
        formula_cell=_code_str(CODE_TYPE_FORMULA_CELL, "to_stellar") or "to_stellar",
        multilevel_header=_code_str(CODE_TYPE_MULTI_HEAD, "join") or "join",
        col_name_placeholder=_code_bool(CODE_TYPE_COL_PLACEHOLDER, True),
        batch_split=_code_bool(CODE_TYPE_BATCH_SPLIT, False),
        batch_max_chars=_code_int(CODE_TYPE_BATCH_MAX_CHARS, 4000, 100, 200000),
    )


# Mask characters: the full-width star keeps the visual width of CJK /
# full-width characters; the half-width star is used for ASCII and other
# narrow characters.  Duplicated (not imported) from docx_mask so the two
# maskers stay decoupled.
_FULLWIDTH_MASK_CHAR = "＊"
_HALFWIDTH_MASK_CHAR = "*"


def _mask_for(original: str) -> str:
    """Build the equal-length mask written over ``original``.

    Each character is replaced by one star: full-width ``＊`` for
    East-Asian wide/full-width characters so the masked text keeps roughly
    the original visual width, half-width ``*`` for everything else.  The
    result is always exactly ``len(original)`` characters, so the recorded
    char offsets stay stable.
    """
    return "".join(
        _FULLWIDTH_MASK_CHAR if unicodedata.east_asian_width(ch) in ("W", "F") else _HALFWIDTH_MASK_CHAR
        for ch in original
    )


def _merge_spans_from_offsets(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Merge a list of ``[start, end)`` offsets into non-overlapping spans.

    Skips malformed entries (end <= start / negative / etc.).  Sorts first
    so the merge is deterministic regardless of input order.
    """
    clean = sorted((s, e) for s, e in spans if 0 <= s < e)
    if not clean:
        return []
    merged: list[tuple[int, int]] = [clean[0]]
    for start, end in clean[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))
    return merged


def _entity_mask_span(
    entity: dict,
    char_rules: dict[str, str | None] | None = None,
    settings: XlsxSegmentSettings | None = None,
) -> tuple[int, int] | None:
    """Compute the absolute char span [start, end) to actually mask for one entity.

    When ``mask_rule_source == "reuse"`` (the default) we honour the type's
    ``mask_char_rule`` (settings-configurable char-range, same source as
    image masking) via ``code`` first (rename-proof), then fall back to
    ``entity_type`` label match.  No rule → mask the whole entity (the
    historical default).  A rule that would mask nothing is treated as a
    bad config and falls back to masking everything so the entity never
    leaks.  ``mask_rule_source == "full_stellar"`` bypasses char_rules
    entirely and masks the whole entity.

    Returns ``None`` when the entity is structurally invalid (missing
    start/end / malformed offsets).
    """
    try:
        ent_start = int(entity["start"])
        ent_end = int(entity["end"])
    except (KeyError, TypeError, ValueError):
        return None
    if ent_end <= ent_start:
        return None
    ent_len = ent_end - ent_start

    if settings and settings.mask_rule_source == "full_stellar":
        return (ent_start, ent_end)

    span: tuple[int, int] | None = None
    if char_rules:
        code = entity.get("code")
        etype = entity.get("entity_type")
        rule = char_rules.get(f"code:{code}") if code else None
        if rule is None and etype:
            rule = char_rules.get(f"zh:{etype}")
        parsed = parse_mask_char_rule(rule)
        if parsed is not None:
            start, end = parsed  # 1-based inclusive
            # Negative start / end count from the end, same as image path.
            lo = (start - 1) if start > 0 else (ent_len + start)
            if end is None:
                hi = ent_len
            else:
                hi = end if end > 0 else (ent_len + end + 1)
            lo = max(0, min(lo, ent_len))
            hi = max(0, min(hi, ent_len))
            if lo < hi:
                span = (ent_start + lo, ent_start + hi)
            else:
                # Bad config → mask whole entity (fail closed).
                span = (ent_start, ent_end)

    if span is None:
        span = (ent_start, ent_end)

    return span


# ---------------------------------------------------------------------------
# Image masking (reuses the same engine selection + burner as docx_mask)
# ---------------------------------------------------------------------------


def _get_image_engine() -> str | None:
    """Read the configured image detection engine (same source as detection)."""
    try:
        from controllers.console.raner.ner import get_image_detection_engine

        return get_image_detection_engine()
    except Exception:
        logger.warning("Failed to read image detection engine, falling back to Qwen2-VL")
        return None


def _detect_image_entities(img_bytes: bytes, image_url: str, engine: str, mode: str, tenant_id: str) -> Any:
    """Run the same engine selection as the detection pipeline.

    ``"ocr"`` (PP-OCR + text-mode pipeline) when configured and available,
    otherwise Qwen2-VL end-to-end.
    """
    from internal.paddle_ocr.ocr_infer import (
        detect_image_sensitive_entities_via_ocr,
        is_ocr_available,
    )

    if engine == "ocr" and is_ocr_available():
        return detect_image_sensitive_entities_via_ocr(img_bytes, image_url, mode=mode, tenant_id=tenant_id)
    return detect_image_sensitive_entities(img_bytes, image_url)


def _process_xlsx_image(
    image,
    sheet_index: int,
    image_index: int,
    engine: str | None,
    mode: str,
    tenant_id: str,
    mask_mode: str,
    char_rules,
) -> tuple[list[dict], bool]:
    """Detect entities in one worksheet image and burn the mask back into it.

    Returns ``(entity_details, burned)``.  ``entity_details`` carries the
    ``kind:"image"`` / ``sheet_index`` / ``image_index`` / ``image_part``
    augmentation used by persistence and the frontend sidebar; ``burned``
    is True only when a rewritten image blob was actually written back.

    The image is replaced in place by swapping ``image.ref`` for a BytesIO
    of the burned PNG bytes and resetting ``image.format`` to ``"png"``
    (``openpyxl``'s ``Image._data()`` returns the ref's bytes verbatim for
    png/jpeg/gif, so the save serialises the burned copy).
    """
    from PIL import Image as PILImage

    from internal.image_mask.burn_in import burn_masked_image

    image_url = f"sheet{sheet_index}/image{image_index}"
    try:
        img_bytes = image._data()
    except Exception:
        logger.exception("Failed to read xlsx image bytes for %s, skipping", image_url)
        return [], False
    # openpyxl's Image._data() closes image.ref for png/jpeg/gif, so wb.save()
    # would later crash with "I/O operation on closed file" on any path that
    # does not replace the ref. Restore it immediately with a fresh BytesIO.
    image.ref = io.BytesIO(img_bytes)

    try:
        entities = _detect_image_entities(img_bytes, image_url, engine or "vl", mode, tenant_id)
    except ModelUnavailableError:
        raise  # Backend down — abort the file (task aborts too).
    except Exception:
        logger.exception("Image detection failed for %s, image left unchanged", image_url)
        return [], False
    if not entities:
        return [], False

    details = [
        {
            **ent,
            "kind": "image",
            "sheet_index": sheet_index,
            "image_index": image_index,
            "image_part": image_url,
        }
        for ent in entities
    ]
    try:
        masked_bytes = burn_masked_image(img_bytes, entities, mask_mode, char_rules)
    except Exception:
        logger.exception("Image mask burning failed for %s, image left unchanged", image_url)
        return details, False
    if not masked_bytes:
        return details, False

    try:
        image.ref = io.BytesIO(masked_bytes)
        image.format = "png"
        with PILImage.open(io.BytesIO(masked_bytes)) as im:
            image.width, image.height = im.size
        return details, True
    except Exception:
        logger.exception("Failed to replace xlsx image for %s, image left unchanged", image_url)
        return details, False


# ---------------------------------------------------------------------------
# Text masking — row-level with cell-level fallback
# ---------------------------------------------------------------------------


def _build_header_names(ws: Worksheet, settings: XlsxSegmentSettings) -> dict[int, str]:
    """Build a 0-based column index -> column-name map from the header rows.

    ``multilevel_header`` selects how a multi-row header collapses into one
    name: ``join`` concatenates that column's non-empty header values with
    ``-``, ``last`` / ``first`` take the last / first header row's value.
    Columns without any header text get a ``列N`` placeholder when
    ``col_name_placeholder`` is on, otherwise no prefix at all.
    """
    names: dict[int, str] = {}
    if settings.header_rows <= 0:
        return names
    max_col = ws.max_column or 0
    for col_index in range(max_col):
        parts: list[str] = []
        for row_index in range(settings.header_rows):
            value = ws.cell(row=row_index + 1, column=col_index + 1).value
            if isinstance(value, str) and value.strip():
                parts.append(value.strip())
        if not parts:
            if settings.col_name_placeholder:
                names[col_index] = f"列{col_index + 1}"
            continue
        if settings.multilevel_header == "last":
            names[col_index] = parts[-1]
        elif settings.multilevel_header == "first":
            names[col_index] = parts[0]
        else:
            names[col_index] = "-".join(parts)
    return names


def _filter_blank_cells(
    cells: list[tuple[int, Cell]],
    skip_blank: bool,
) -> list[tuple[int, Cell]]:
    """Drop cells whose textual content is empty / whitespace-only."""
    if not skip_blank:
        return cells
    out: list[tuple[int, Cell]] = []
    for col, cell in cells:
        text = cell.value
        if isinstance(text, str) and text.strip():
            out.append((col, cell))
    return out


def _count_filtered_text_rows(
    ws: Worksheet,
    settings: XlsxSegmentSettings,
) -> int:
    """Count data rows that survive the same filter chain the second pass
    uses for actual detection.

    The first pass previously only checked whether any cell had a non-empty
    string — it did **not** apply ``header_rows``, ``text_only``,
    ``skip_formula_number``, or ``skip_blank``.  That made the progress
    denominator and the actual processing path diverge from reality.
    This helper mirrors the second-pass filter chain exactly so both
    passes agree on which rows are actual work units.
    """
    n = 0
    for row_index_0based, row in enumerate(ws.iter_rows()):
        row_num = row_index_0based + 1
        if row_index_0based < settings.header_rows:
            logger.info("  [%s] row %d: SKIP header", ws.title, row_num)
            continue
        cells_raw = [(col, c) for col, c in enumerate(row) if c is not None]
        preview_before = [(col, repr(c.value)[:30], getattr(c, "data_type", None)) for col, c in cells_raw[:5]]
        if settings.text_only:
            cells_raw = [(col, c) for col, c in cells_raw if isinstance(c.value, str)]
        if settings.skip_formula_number:
            cells_raw = [
                (col, c) for col, c in cells_raw
                if getattr(c, "data_type", None) != "f"
            ]
        cells_raw = _filter_blank_cells(cells_raw, settings.skip_blank)
        if not cells_raw:
            logger.info(
                "  [%s] row %d: SKIP (no cells left after filters) — before=%s "
                "text_only=%s skip_formula=%s skip_blank=%s",
                ws.title, row_num, preview_before,
                settings.text_only, settings.skip_formula_number, settings.skip_blank,
            )
            continue
        n += 1
        preview = " | ".join(
            f"c{col}={repr(c.value)[:40]}" for col, c in cells_raw[:4]
        )
        if len(cells_raw) > 4:
            preview += f" ... (+{len(cells_raw) - 4} more)"
        logger.info(
            "  [%s] row %d: COUNTED (%d cells) %s",
            ws.title, row_num, len(cells_raw), preview,
        )
    logger.info(
        "  [%s] filtered_text_rows=%d header_rows=%d text_only=%s skip_blank=%s skip_formula=%s",
        ws.title, n, settings.header_rows, settings.text_only, settings.skip_blank, settings.skip_formula_number,
    )
    return n


def _collect_filtered_row_info(
    ws: Worksheet,
    settings: XlsxSegmentSettings,
) -> dict:
    """Collect per-row info needed to estimate detection-unit counts.

    Returns a dict with:
      - ``filtered_rows``: number of rows surviving the filter chain.
      - ``row_char_counts``: estimated character count for each surviving
        row (all cells' text joined by delimiter).
      - ``images``: number of images anchored in this sheet.

    The character count intentionally mirrors what :class:`_RowBatcher`
    uses so the simulated batch count below matches reality closely
    enough for progress-bar purposes.
    """
    row_char_counts: list[int] = []
    cell_sep = settings.delimiter

    for row_index_0based, row in enumerate(ws.iter_rows()):
        if row_index_0based < settings.header_rows:
            continue
        cells_raw = [(col, c) for col, c in enumerate(row) if c is not None]
        if settings.text_only:
            cells_raw = [(col, c) for col, c in cells_raw if isinstance(c.value, str)]
        if settings.skip_formula_number:
            cells_raw = [
                (col, c) for col, c in cells_raw
                if getattr(c, "data_type", None) != "f"
            ]
        cells_raw = _filter_blank_cells(cells_raw, settings.skip_blank)
        if not cells_raw:
            continue
        # Estimate row char count (same formula _RowBatcher._row_chars uses).
        # _coerce_cell_text returns the same text _build_row_units puts in
        # each TextUnit; we sum all cell texts + delimiters between them.
        row_chars = 0
        for _, cell in cells_raw:
            text = _coerce_cell_text(cell, settings)
            if text is not None:
                row_chars += len(text) + len(cell_sep)
        row_char_counts.append(row_chars)

    images = len(getattr(ws, "_images", []))
    return {
        "filtered_rows": len(row_char_counts),
        "row_char_counts": row_char_counts,
        "images": images,
    }


def _simulate_batcher_batches(
    row_char_counts: list[int],
    settings: XlsxSegmentSettings,
) -> int:
    """Simulate :class:`_RowBatcher` accumulation to get batch count.

    This is a pure arithmetic pass — no model calls, no openpyxl access —
    so it's cheap enough to run during the first pass.  Its result is
    an estimate of how many model-call batches the second pass will
    actually emit; oversize rows (exceeding ``batch_max_chars`` alone)
    each count as one batch.
    """
    max_chars = settings.batch_max_chars
    pending_chars = 0
    batches = 0

    for row_chars in row_char_counts:
        if pending_chars + row_chars > max_chars:
            batches += 1
            pending_chars = 0
        if row_chars > max_chars:
            # Oversize row never merges — emit its own batch.
            batches += 1
            pending_chars = 0
        else:
            pending_chars += row_chars
    if pending_chars > 0:
        batches += 1
    return batches


def _coerce_cell_text(
    cell: Cell,
    settings: XlsxSegmentSettings | None,
) -> str | None:
    """Derive the string form of one cell that feeds into the row / per-cell
    concatenation.

    When ``merged_cell == "all"`` a cell inside a merged area whose
    ``value is None`` is replaced with a placeholder so it participates in
    detection.  ``text_only`` keeps strings only; otherwise numbers /
    booleans are coerced via ``str()`` so they can still be detected —
    openpyxl produces numeric string cells sometimes and we need to avoid
    silently skipping them.
    """
    raw = cell.value
    if settings and settings.merged_cell == "all" and raw is None:
        # Merged non-anchor cell: use the placeholder so the detector sees
        # something and we can still mask a PII pattern the user pasted
        # across merged rectangles.
        raw = ""
    if raw is None:
        return None
    if settings and settings.text_only and not isinstance(raw, str):
        return None
    if isinstance(raw, str):
        return raw
    try:
        return str(raw)
    except Exception:
        return None


def _mask_cell_value(cell: Cell, spans: list[tuple[int, int]], settings: XlsxSegmentSettings | None = None) -> None:
    """Apply merged non-overlapping ``[start, end)`` spans to one cell's text.

    Spans are applied in descending order so earlier spans' offsets stay
    valid.  Each span is replaced by an equal-length star mask built from
    the span's original text (full-width star for wide chars, half-width
    otherwise).  The cell value is replaced in place.

    When ``formula_cell == "to_stellar"`` and the cell carries a formula
    (``data_type == "f"``) we replace the entire formula string with a
    star-shaped text mask so the formula is lost — matching the UI option
    "改为星号文本".
    """
    text = cell.value
    if not isinstance(text, str):
        return
    # Formula cell → replace the whole formula string with stars; we cannot
    # patch part of a formula safely and keep a valid formula.
    is_formula = getattr(cell, "data_type", None) == "f" or text.startswith("=")
    if is_formula and settings and settings.formula_cell == "to_stellar":
        cell.value = _mask_for(text)
        return
    for span_start, span_end in sorted(spans, reverse=True):
        text = text[:span_start] + _mask_for(text[span_start:span_end]) + text[span_end:]
    cell.value = text


# ---------------------------------------------------------------------------
# Cross-row batched detection (大表横向分批, batch_split=True)
# ---------------------------------------------------------------------------

# A detection unit is one string cell (optionally prefixed with its column
# name).  Every unit carries its 0-based row id so one batch may freely
# span several worksheet rows while detected spans still project back to
#              row0,  col0,  cell, full_text, value_offset
TextUnit = tuple[int, int, Cell, str, int]
#              row0,  col0,  cell, full_text, value_offset


def _build_row_units(
    row_index_0based: int,
    cells: list[tuple[int, Cell]],
    settings: XlsxSegmentSettings | None,
    header_names: dict[int, str] | None = None,
) -> list[TextUnit]:
    """Build detection units for one row.

    Mirrors the historical inline construction in ``_mask_row_cells``:
    optional column-name prefix joined by the row delimiter, with
    ``value_offset`` marking where the cell's own text begins so entities
    landing on the prefix are dropped later.  Non-string / empty cells are
    skipped here.
    """
    cell_sep = settings.delimiter if settings else "\n"
    use_header_names = bool(header_names)
    units: list[TextUnit] = []
    for col_index_0based, cell in cells:
        text = _coerce_cell_text(cell, settings)
        if text is None:
            continue
        name = header_names.get(col_index_0based) if use_header_names else None
        if name:
            units.append((
                row_index_0based,
                col_index_0based,
                cell,
                f"{name}{cell_sep}{text}",
                len(name) + len(cell_sep),
            ))
        else:
            units.append((row_index_0based, col_index_0based, cell, text, 0))
    return units


def _execute_units_batch(
    units: list[TextUnit],
    sheet_index: int,
    mode: str,
    tenant_id: str,
    scope_ctx: Any,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None = None,
) -> list[dict]:
    """Run one model detection over a self-contained batch of units.

    The batch MAY span several rows.  Between two units of different rows
    an extra cell separator is emitted (a blank-line boundary) and every
    boundary offset is recorded in ``row_breaks``; any entity whose
    ``[start, end)`` span crosses a boundary is dropped defensively — such
    entities are detector artefacts and a mask must never bleed across
    rows.  Detection failure is propagated (the caller owns the
    split/fallback policy); everything else mirrors the single-row path:
    span validation, ``mask_char_rule`` resolution, per-cell span
    aggregation keyed by ``(row, col)``, and in-place mask application.
    """
    if not units:
        return []
    cell_sep = settings.delimiter if settings else "\n"

    parts: list[str] = []
    # (value_start, value_end, row0, col0, cell)
    segments: list[tuple[int, int, int, int, Cell]] = []
    row_breaks: set[int] = set()
    pos = 0
    prev_row: int | None = None
    for row0, col0, cell, full, value_offset in units:
        if prev_row is not None and row0 != prev_row:
            parts.append(cell_sep)
            pos += len(cell_sep)
            row_breaks.add(pos)  # position of the new row's first char
        value_start = pos + value_offset
        value_end = value_start + len(full) - value_offset
        segments.append((value_start, value_end, row0, col0, cell))
        parts.append(full)
        pos += len(full)
        parts.append(cell_sep)
        pos += len(cell_sep)
        prev_row = row0
    batch_text = "".join(parts)
    if not batch_text.strip():
        return []

    entities = get_all_sensitive_info(
        batch_text,
        mode=mode,
        tenant_id=tenant_id,
        scope_ctx=scope_ctx,
    )

    cell_spans: dict[tuple[int, int], list[tuple[int, int]]] = defaultdict(list)
    cell_objs: dict[tuple[int, int], Cell] = {
        (row0, col0): cell for row0, col0, cell, _full, _off in units
    }
    reported: list[dict] = []
    for ent in entities:
        try:
            start, end = int(ent["start"]), int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if start < 0 or end <= start or end > len(batch_text):
            continue
        if batch_text[start:end] != ent.get("entity_text"):
            continue
        # Entity straddles a row boundary → never mask or report it.
        if any(start < boundary < end for boundary in row_breaks):
            continue
        mask_span = _entity_mask_span(ent, char_rules, settings)
        if mask_span is None:
            continue

        first_key: tuple[int, int] | None = None
        first_in_start = first_in_end = 0
        first_mask_start = first_mask_end = 0
        for seg_start, seg_end, row0, col0, _cell in segments:
            mask_ov_start = max(mask_span[0], seg_start)
            mask_ov_end = min(mask_span[1], seg_end)
            if mask_ov_start < mask_ov_end:
                cell_spans[(row0, col0)].append(
                    (mask_ov_start - seg_start, mask_ov_end - seg_start),
                )
            ent_ov_start = max(start, seg_start)
            ent_ov_end = min(end, seg_end)
            if ent_ov_start < ent_ov_end and first_key is None:
                first_key = (row0, col0)
                first_in_start = ent_ov_start - seg_start
                first_in_end = ent_ov_end - seg_start
                first_mask_start = mask_ov_start - seg_start if mask_ov_start < mask_ov_end else first_in_start
                first_mask_end = mask_ov_end - seg_start if mask_ov_start < mask_ov_end else first_in_end

        if first_key is None:
            continue  # entity lands only on column-name prefixes — skip

        reported.append({
            **ent,
            "kind": "text",
            "location": {
                "sheet_index": sheet_index,
                "row": first_key[0],
                "col": first_key[1],
                "in_cell_start": first_in_start,
                "in_cell_end": first_in_end,
                "mask_start": first_mask_start,
                "mask_end": first_mask_end,
            },
        })

    for (row0, col0), spans in cell_spans.items():
        merged = _merge_spans_from_offsets(spans)
        if merged:
            _mask_cell_value(cell_objs[(row0, col0)], merged, settings)

    return reported


def _split_oversize_row_units(
    units: list[TextUnit],
    settings: XlsxSegmentSettings | None,
) -> list[list[TextUnit]]:
    """Greedily cut ONE row's units on cell boundaries at ``batch_max_chars``.

    A unit is never cut in half, so a single unit longer than the cap
    still occupies a batch on its own.
    """
    cell_sep = settings.delimiter if settings else "\n"
    max_chars = settings.batch_max_chars if settings else 4000
    batches: list[list[TextUnit]] = []
    current: list[TextUnit] = []
    current_len = 0
    for unit in units:
        unit_len = len(unit[3]) + len(cell_sep)
        if current and current_len + unit_len > max_chars:
            batches.append(current)
            current, current_len = [], 0
        current.append(unit)
        current_len += unit_len
    if current:
        batches.append(current)
    return batches


def _detect_row_with_split(
    ws: Worksheet,
    sheet_index: int,
    units: list[TextUnit],
    mode: str,
    tenant_id: str,
    scope_ctx: Any,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None,
) -> list[dict]:
    """Detect one row as cell-boundary sub-batches, per-cell fallback last.

    Used both for genuinely oversize rows and as the terminal step of the
    cross-row retry recursion.  A failing sub-batch degrades to per-cell
    detection for its own cells when ``cell_fallback_enable`` is on;
    otherwise that piece is skipped (matching the historical row-level
    catch that recorded no entities for the failed row).
    """
    row0 = units[0][0]
    reported: list[dict] = []
    for sub in _split_oversize_row_units(units, settings):
        try:
            reported.extend(_execute_units_batch(
                sub, sheet_index, mode, tenant_id, scope_ctx, char_rules, settings,
            ))
        except ModelUnavailableError:
            raise  # Backend down — never degrade; abort the file.
        except Exception:
            if not (settings.cell_fallback_enable if settings else True):
                logger.exception(
                    "Row sub-batch failed for sheet %d row %d, cell fallback disabled, skipping",
                    sheet_index, row0,
                )
                continue
            logger.exception(
                "Row sub-batch failed for sheet %d row %d, falling back to per-cell",
                sheet_index, row0,
            )
            sub_cells = [(col0, cell) for _r, col0, cell, _full, _off in sub]
            reported.extend(_mask_cells_individually(
                ws, sheet_index, row0, sub_cells,
                mode, tenant_id, scope_ctx, char_rules, settings,
            ))
    return reported


def _run_row_groups_with_retry(
    ws: Worksheet,
    sheet_index: int,
    row_groups: list[list[TextUnit]],
    mode: str,
    tenant_id: str,
    scope_ctx: Any,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None,
) -> list[dict]:
    """Detect a batch composed of whole rows, shrinking on failure.

    Happy path: every row goes out in ONE model call.  On detection
    failure the batch is recursively bisected ON ROW BOUNDARIES (rows stay
    whole so unaffected rows keep their row-level results); at the
    single-row level the row is split on cell boundaries and each failing
    piece finally degrades to per-cell detection.
    """
    if not row_groups:
        return []
    flat = [unit for group in row_groups for unit in group]
    try:
        return _execute_units_batch(
            flat, sheet_index, mode, tenant_id, scope_ctx, char_rules, settings,
        )
    except ModelUnavailableError:
        raise  # Backend down — never degrade; abort the file (task aborts too).
    except Exception:
        if len(row_groups) <= 1:
            logger.exception(
                "Batched detection failed for sheet %d row %d, splitting row internally",
                sheet_index, flat[0][0] if flat else -1,
            )
            return _detect_row_with_split(
                ws, sheet_index, flat, mode, tenant_id, scope_ctx, char_rules, settings,
            )
        mid = len(row_groups) // 2
        return (
            _run_row_groups_with_retry(
                ws, sheet_index, row_groups[:mid], mode, tenant_id, scope_ctx, char_rules, settings,
            )
            + _run_row_groups_with_retry(
                ws, sheet_index, row_groups[mid:], mode, tenant_id, scope_ctx, char_rules, settings,
            )
        )


class _RowBatcher:
    """Accumulate worksheet rows into char-/cell-bounded detection batches.

    Fed one filtered row at a time; flushes the pending rows through
    :func:`_run_row_groups_with_retry` whenever adding the next row would
    exceed ``batch_max_chars`` or :data:`_BATCH_MAX_CELLS`.  A row larger
    than a cap by itself bypasses the accumulator and is detected alone
    via internal cell-boundary splitting.  ``flush()`` MUST be called
    after the last row so the tail batch is emitted — batches never carry
    across worksheets.
    """

    def __init__(
        self,
        ws: Worksheet,
        sheet_index: int,
        settings: XlsxSegmentSettings,
        header_names: dict[int, str],
        mode: str,
        tenant_id: str,
        scope_ctx: Any,
        char_rules: dict[str, str | None] | None,
        progress_cb: Callable[[int, int], None] | None,
        done: int,
        total_units: int,
        should_stop_cb: Callable[[], bool] | None = None,
    ) -> None:
        self._ws = ws
        self._sheet_index = sheet_index
        self._settings = settings
        self._mode = mode
        self._tenant_id = tenant_id
        self._scope_ctx = scope_ctx
        self._char_rules = char_rules
        self._progress_cb = progress_cb
        self._total_units = total_units
        self._should_stop_cb = should_stop_cb
        self._cell_sep = settings.delimiter
        self.done = done
        self.details: list[dict] = []
        self._pending: list[list[TextUnit]] = []
        self._pending_chars = 0

    def _row_chars(self, units: list[TextUnit]) -> int:
        return sum(len(unit[3]) + len(self._cell_sep) for unit in units)

    def _check_stop(self) -> None:
        if self._should_stop_cb is not None and self._should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during xlsx batching")

    def add_row(self, units: list[TextUnit]) -> None:
        if not units:
            return
        self._check_stop()
        row_chars = self._row_chars(units)
        max_chars = self._settings.batch_max_chars
        if self._pending and self._pending_chars + row_chars > max_chars:
            self.flush()
        if row_chars > max_chars:
            # Oversize row never merges with neighbours; detect whole first
            # then split internally on failure.
            self._check_stop()
            try:
                self.details.extend(_execute_units_batch(
                    units, self._sheet_index, self._mode, self._tenant_id,
                    self._scope_ctx, self._char_rules, self._settings,
                ))
            except MaskingInterruptedError:
                raise
            except ModelUnavailableError:
                raise  # Backend down — never degrade; abort the file.
            except Exception:
                logger.exception(
                    "Oversize row detection failed for sheet %d row %d, splitting row internally",
                    self._sheet_index, units[0][0],
                )
                self._check_stop()
                self.details.extend(_detect_row_with_split(
                    self._ws, self._sheet_index, units, self._mode, self._tenant_id,
                    self._scope_ctx, self._char_rules, self._settings,
                ))
            self._tick(1)
            return
        self._pending.append(units)
        self._pending_chars += row_chars

    def flush(self) -> None:
        if not self._pending:
            return
        self._check_stop()
        rows = self._pending
        self._pending = []
        self._pending_chars = 0
        self.details.extend(_run_row_groups_with_retry(
            self._ws,
            self._sheet_index,
            rows,
            self._mode,
            self._tenant_id,
            self._scope_ctx,
            self._char_rules,
            self._settings,
        ))
        self._tick(1)  # One batch = one detection unit (one model call).

    def _tick(self, units: int) -> None:
        self.done += units
        if self._progress_cb is not None:
            self._progress_cb(self.done, self._total_units)


def _mask_row_cells(
    ws: Worksheet,
    sheet_index: int,
    row_index_0based: int,
    cells: list[tuple[int, Cell]],
    mode: str,
    tenant_id: str,
    scope_ctx: Any,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None = None,
    header_names: dict[int, str] | None = None,
) -> list[dict]:
    """Mask one row with ONE model call (``batch_split=False`` path).

    Thin wrapper over the shared helpers: build the row's units, send them
    as a single batch, and on detection failure either propagate (when
    ``cell_fallback_enable`` is False, the workbook loop catches) or
    degrade to per-cell detection so one bad row cannot abort the file.
    The cross-row path when ``batch_split`` is True lives in
    :class:`_RowBatcher` and does not call this function.
    """
    units = _build_row_units(row_index_0based, cells, settings, header_names)
    if not any(unit[3].strip() for unit in units):
        return []
    try:
        return _execute_units_batch(
            units, sheet_index, mode, tenant_id, scope_ctx, char_rules, settings,
        )
    except ModelUnavailableError:
        raise  # Backend down — never degrade; abort the file.
    except Exception:
        if not (settings.cell_fallback_enable if settings else True):
            raise
        logger.exception(
            "Row-level detection failed for sheet row %d, falling back to per-cell",
            row_index_0based,
        )
        return _mask_cells_individually(
            ws, sheet_index, row_index_0based, cells,
            mode, tenant_id, scope_ctx, char_rules, settings,
        )


def _mask_cells_individually(
    ws: Worksheet,
    sheet_index: int,
    row_index_0based: int,
    cells: list[tuple[int, Cell]],
    mode: str,
    tenant_id: str,
    scope_ctx: Any,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None = None,
) -> list[dict]:
    """Per-cell detection fallback (格级兜底).

    Called as a recovery path when row-level detection raises, when a
    cross-row batch is bisected down to a single row, or when ``batch_split``
    is off and a single row's whole-batch detection fails.  Filtering
    (text-only, blank, formula) runs here as well so this function can be
    invoked stand-alone without having to pre-filter the caller's cell list.
    """
    reported: list[dict] = []
    for col_index_0based, cell in cells:
        text = _coerce_cell_text(cell, settings)
        if text is None:
            continue
        if settings and settings.skip_blank and not text.strip():
            continue
        try:
            entities = get_all_sensitive_info(
                text,
                mode=mode,
                tenant_id=tenant_id,
                scope_ctx=scope_ctx,
            )
        except ModelUnavailableError:
            raise  # Backend down — never skip cells silently; abort the file.
        except Exception:
            logger.exception(
                "Per-cell detection failed for sheet row %d col %d, skipping cell",
                row_index_0based,
                col_index_0based,
            )
            continue
        if not entities:
            continue
        cell_spans: list[tuple[int, int]] = []
        for ent in entities:
            try:
                start, end = int(ent["start"]), int(ent["end"])
            except (KeyError, TypeError, ValueError):
                continue
            if start < 0 or end <= start or end > len(text):
                continue
            if text[start:end] != ent.get("entity_text"):
                continue
            ms = _entity_mask_span(ent, char_rules, settings)
            if ms is None:
                continue
            cell_spans.append((ms[0], ms[1]))
            reported.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {
                        "sheet_index": sheet_index,
                        "row": row_index_0based,
                        "col": col_index_0based,
                        "in_cell_start": start,
                        "in_cell_end": end,
                        "mask_start": ms[0],
                        "mask_end": ms[1],
                    },
                }
            )
        merged = _merge_spans_from_offsets(cell_spans)
        if merged:
            _mask_cell_value(cell, merged, settings)
    return reported


def mask_workbook(
    wb,
    mode: str,
    tenant_id: str,
    scope_ctx,
    progress_cb: Callable[[int, int], None] | None = None,
    settings: XlsxSegmentSettings | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple[list[dict], list[dict], int]:
    """Mask text and images of an open openpyxl workbook in place.

    Progress is emitted in **row units** (plus one unit per worksheet
    image, appended after the text rows of that sheet): the outer loop
    walks every worksheet, and for each sheet it iterates its rows; every
    row that carries at least one non-empty string cell counts as one unit
    and emits ``progress_cb(done, total)`` only AFTER both its text masking
    and the sheet's image masking are finished.  Pure-blank rows are
    skipped without a model call or a progress tick.

    ``should_stop_cb()`` (optional) is polled before every model call and
    every image OCR.  When it returns True the function raises
    :class:`MaskingInterruptedError` — callers catch that to mark the file
    as INTERRUPTED instead of FAILED.

    ``settings`` encapsulates the Excel-segment parameters read from
    ``code_dictionary``.  Passing None (the historical call style) still
    works: defaults are re-read from DB once per invocation so fresh
    configuration is picked up without a restart.

    Returns ``(text_entity_details, image_entity_details, images_masked)``.
    Each text detail is augmented with ``kind:"text"`` and a ``location``
    (sheet_index / row / col / in_cell_start / in_cell_end / mask_start /
    mask_end); each image detail with ``kind:"image"`` / ``sheet_index`` /
    ``image_index`` / ``image_part``.
    """
    if settings is None:
        settings = load_xlsx_segment_settings()

    engine = _get_image_engine()
    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()

    # First pass: collect per-sheet info so we can compute total_units
    # matching the actual model-call granularity (batch_split vs row-level).
    # Each detection unit = one model call, and images are also counted as
    # one unit per image.  This keeps the progress denominator accurate
    # from tick 0.
    total_units = 0
    sheet_infos: list[dict] = []
    for ws in wb.worksheets:
        info = _collect_filtered_row_info(ws, settings)
        sheet_infos.append(info)
        filtered_rows = info["filtered_rows"]
        if settings.batch_split:
            text_units = _simulate_batcher_batches(
                info["row_char_counts"], settings,
            )
        else:
            text_units = filtered_rows
        total_units += text_units + info["images"]
        logger.info(
            "[%s] first-pass: filtered_rows=%d batch_split=%s text_units=%d images=%d",
            ws.title, filtered_rows, settings.batch_split, text_units, info["images"],
        )

    if progress_cb is not None:
        progress_cb(0, total_units)

    text_details: list[dict] = []
    image_details: list[dict] = []
    images_masked = 0
    done = 0

    def _check_stop() -> None:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during xlsx masking")

    for sheet_index, ws in enumerate(wb.worksheets):
        _check_stop()
        filtered_rows = sheet_infos[sheet_index]["filtered_rows"]

        # Column names from the header rows, used to prefix each cell's
        # text in row-level concatenation.
        header_names = _build_header_names(ws, settings)

        # 1) text rows of this sheet — skip the first ``header_rows``
        #    rows per the configured "表头行数".
        #
        #    Two paths:
        #      * batch_split on: _RowBatcher accumulates several rows into
        #        one char-/cell-bounded model call and flushes at sheet end;
        #      * default: one model call per row via _mask_row_cells.
        batcher: _RowBatcher | None = None
        if settings.batch_split:
            batcher = _RowBatcher(
                ws, sheet_index, settings, header_names,
                mode, tenant_id, scope_ctx, char_rules,
                progress_cb, done, total_units,
                should_stop_cb,
            )

        for row_index_0based, row in enumerate(ws.iter_rows()):
            _check_stop()
            if row_index_0based < settings.header_rows:
                continue
            cells_raw = [(col, c) for col, c in enumerate(row) if c is not None]
            if settings.text_only:
                cells_raw = [(col, c) for col, c in cells_raw if isinstance(c.value, str)]
            if settings.skip_formula_number:
                cells_raw = [(col, c) for col, c in cells_raw if getattr(c, "data_type", None) != "f"]
            cells_raw = _filter_blank_cells(cells_raw, settings.skip_blank)
            if not cells_raw:
                continue

            if batcher is not None:
                # Cross-row accumulation: the batcher owns the model calls,
                # the failure split/fallback, and the progress ticks.
                batcher.add_row(
                    _build_row_units(row_index_0based, cells_raw, settings, header_names),
                )
            else:
                try:
                    entities = _mask_row_cells(
                        ws, sheet_index, row_index_0based, cells_raw,
                        mode, tenant_id, scope_ctx, char_rules, settings,
                        header_names=header_names,
                    )
                except ModelUnavailableError:
                    raise  # Backend down — abort the file (task aborts too).
                except Exception:
                    logger.exception("Row-level masking failed sheet %d row %d", sheet_index, row_index_0based)
                    if settings.cell_fallback_enable:
                        try:
                            entities = _mask_cells_individually(
                                ws, sheet_index, row_index_0based, cells_raw,
                                mode, tenant_id, scope_ctx, char_rules, settings,
                            )
                        except ModelUnavailableError:
                            raise  # Backend down — abort the file.
                        except Exception:
                            entities = []
                    else:
                        entities = []

                text_details.extend(entities)
                done += 1
                if progress_cb is not None:
                    progress_cb(done, total_units)

        # Flush the tail batch — batches never span worksheets.
        if batcher is not None:
            batcher.flush()
            text_details.extend(batcher.details)
            done = batcher.done

        # 2) images anchored in this sheet — the expensive OCR/VL work.
        images = getattr(ws, "_images", [])
        for image_index, image in enumerate(images):
            _check_stop()
            details, burned = _process_xlsx_image(
                image,
                sheet_index,
                image_index,
                engine,
                mode,
                tenant_id,
                mask_mode,
                char_rules,
            )
            image_details.extend(details)
            if burned:
                images_masked += 1
            done += 1
            if progress_cb is not None:
                progress_cb(done, total_units)

    return text_details, image_details, images_masked


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving its extension.

    ``<原名>_脱敏_<yyyyMMdd_HHmmss><原扩展名>`` — e.g. ``report.xls`` →
    ``report_脱敏_20260924_153000.xls``; ``report.xlsx`` →
    ``report_脱敏_20260924_153000.xlsx``.  For ``.xls`` sources the masked
    OOXML workbook is converted back to ``.xls`` at the save site (see the
    round-trip in ``tasks/doc_masking_task.py``).
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


def mask_xlsx_file(
    file_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple:
    """Mask one Excel file **in memory**. Does NOT write to disk — the caller
    is responsible for saving the workbook once DB state has been
    prepared, so file write and DB commit stay in the same transactional
    boundary (if DB update fails after mask succeeds, no orphan masked file
    is left on disk).

    Accepts both ``.xlsx`` and legacy ``.xls`` paths: a ``.xls`` is first
    converted to ``.xlsx`` in a temp dir via LibreOffice headless
    (``doc_converter.convert_xls_to_xlsx``), then the converted copy is
    masked.  The returned workbook is always OOXML (``.xlsx``); for
    ``.xls`` sources the caller (``tasks/doc_masking_task.py``) converts it
    back to ``.xls`` (``doc_converter.convert_xlsx_to_xls``) so the on-disk
    artefact keeps its original extension (see
    :func:`build_masked_output_path`).

    Never modifies ``file_path``.  Raises :class:`MaskingInterruptedError`
    when ``should_stop_cb`` reports the task was halted mid-mask.  All other
    per-row / per-image failures are logged and skipped.

    ``progress_cb(processed, total)`` (optional) reports progress in
    **row units** — every row that has at least one non-empty string cell
    counts as exactly one unit, plus one unit per worksheet image.

    ``should_stop_cb()`` (optional) is polled before every model call and
    every image OCR.  When it returns True the function raises
    :class:`MaskingInterruptedError` BEFORE returning, so the caller never
    gets a half-masked workbook.

    Returns ``(masked_workbook, stats_dict)`` where the workbook is ready to
    be saved and ``stats_dict`` contains:
    ``{"text_entities_count", "image_entities_count", "images_masked_count",
    "text_entities", "image_entities"}``.
    """
    # read_only=False (default) is required so we can write cell values and
    # replace images back into the package.  data_only=False preserves
    # formulas (we only mask string cell values, never formula strings
    # that produce text — an edge case left for a follow-up).

    # ---- legacy .xls -> .xlsx conversion ----------------------------------
    # openpyxl only understands OOXML (.xlsx).  Legacy BIFF8 (.xls) files
    # are converted on the fly via LibreOffice headless — the exact same
    # conversion the dataset upload pipeline (FileService.upload_file) uses.
    # The converted .xlsx lives inside a per-call temp dir that Python
    # cleans up on return, so nothing leaks.  The save site
    # (tasks/doc_masking_task.py) converts the masked workbook back to .xls
    # so the output keeps the source extension.
    source_path = file_path
    temp_dir_for_xls = None
    if file_path.lower().endswith(".xls"):
        temp_dir_for_xls = tempfile.TemporaryDirectory(prefix="dify_mask_xls_")
        source_path = convert_xls_to_xlsx(file_path, output_dir=temp_dir_for_xls.name)
        logger.info("Legacy .xls converted: %s -> %s", file_path, source_path)

    try:
        wb = load_workbook(source_path)
    finally:
        # Temp dir cleanup must happen AFTER openpyxl has fully read the
        # workbook — we do NOT need it beyond load_workbook because the
        # workbook object holds all cell/rich-text data in memory.
        if temp_dir_for_xls is not None:
            temp_dir_for_xls.cleanup()

    settings = load_xlsx_segment_settings()
    if not settings.global_enable:
        # Masking is globally disabled — just pass the workbook through
        # unchanged so the caller can still save it.
        logger.info("Xlsx masking disabled; returning unchanged workbook for %s", file_path)
        return wb, {
            "text_entities_count": 0,
            "image_entities_count": 0,
            "images_masked_count": 0,
            "text_entities": [],
            "image_entities": [],
            "masking_disabled": True,
        }

    text_entity_details, image_entity_details, images_masked = mask_workbook(
        wb,
        mode,
        tenant_id,
        scope_ctx,
        progress_cb=progress_cb,
        settings=settings,
        should_stop_cb=should_stop_cb,
    )

    # NOTE: no wb.save() here — caller writes the file after DB bookkeeping.
    logger.info(
        "Masked xlsx in memory %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path,
        len(text_entity_details),
        len(image_entity_details),
        images_masked,
    )
    return wb, {
        "text_entities_count": len(text_entity_details),
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
