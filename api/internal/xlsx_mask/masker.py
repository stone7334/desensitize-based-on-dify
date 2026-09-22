"""Core xlsx masking logic (批量文档脱敏 — Excel).

Rewrites an ``.xlsx`` file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified.  Legacy ``.xls``
input is converted to ``.xlsx`` in a temp directory first (LibreOffice
headless via ``doc_converter.convert_xls_to_xlsx``) before the pipeline
runs, so the masked copy is always written as ``.xlsx``.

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
  column C on the same row) and avoids a model call per cell.  If the
  row-level call fails for any reason we fall back to per-cell detection
  (格级兜底) so one bad row never aborts the file.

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
CODE_TYPE_STRATEGY = "xlsxstrategy"
CODE_TYPE_HEADER_ROWS = "xlsxheaderrows"
CODE_TYPE_MERGED_CELL = "xlsxmergedcell"
CODE_TYPE_DELIMITER = "xlsxdelimiter"
CODE_TYPE_CELL_FALLBACK = "xlsxcellfallback"
CODE_TYPE_ROW_THRESHOLD = "xlsxrowthreshold"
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
    main_strategy: str = "auto_fallback"
    header_rows: int = 1
    merged_cell: str = "top_left"
    delimiter: str = "\n"
    cell_fallback_enable: bool = True
    row_threshold: int = 5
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
        main_strategy=_code_str(CODE_TYPE_STRATEGY, "auto_fallback") or "auto_fallback",
        header_rows=_code_int(CODE_TYPE_HEADER_ROWS, 1, 0, 20),
        merged_cell=_code_str(CODE_TYPE_MERGED_CELL, "top_left") or "top_left",
        delimiter=_code_str(CODE_TYPE_DELIMITER, "\n") or "\n",
        cell_fallback_enable=_code_bool(CODE_TYPE_CELL_FALLBACK, True),
        row_threshold=_code_int(CODE_TYPE_ROW_THRESHOLD, 5, 1, 100),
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

    try:
        entities = _detect_image_entities(img_bytes, image_url, engine or "vl", mode, tenant_id)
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


def _mask_row_cells(
    ws: Worksheet,
    sheet_index: int,
    row_index_0based: int,
    cells: list[tuple[int, Cell]],
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None = None,
    header_names: dict[int, str] | None = None,
) -> list[dict]:
    """Mask sensitive entities in one row using row-level concatenation.

    All string cells of the row are concatenated into one text with a
    parallel offset map so detected entities' ``[start, end)`` offsets can
    be projected back to individual cells.  One model call per row instead
    of one per cell.

    Each cell may be prefixed with its column name (from ``header_names``,
    built by :func:`_build_header_names`) separated by the row delimiter,
    giving the detector column context; entities landing on the prefix
    itself are dropped.  When ``batch_split`` is on, the cells are cut into
    batches of at most ``batch_max_chars`` on cell boundaries — each batch
    is sent to the detector independently and spans stay batch-local, so
    no cross-batch offset merging is needed.

    The separator between cells and the char-rule mask are driven by
    ``settings`` when supplied; all other defaults otherwise.  When
    ``cell_fallback_enable`` is False a row-level detection failure
    propagates to the caller (mask_workbook handles the catch); True
    (the default) means we silently delegate to per-cell detection here
    so one bad row cannot abort the whole file.

    Returns the detected (pre-merge) entity dicts.  Each entity is
    augmented with ``kind:"text"`` and a ``location`` pointing at the
    **first** cell the entity touches (with ``in_cell_start`` /
    ``in_cell_end`` limited to that cell's segment).  Entities whose
    stored ``entity_text`` does not match the batch text at the stated
    offsets are dropped defensively.
    """
    _CELL_SEP = settings.delimiter if settings else "\n"
    _use_header_names = bool(header_names)
    _batch_split = bool(settings.batch_split) if settings else False
    _batch_max = settings.batch_max_chars if settings else 4000

    # Build one unit per string cell: an optional column-name prefix
    # (from ``header_names``) followed by the cell text itself, joined by
    # the row delimiter.  ``value_offset`` marks where the cell's own text
    # starts inside the unit so detected spans project onto the cell VALUE
    # only — entities landing on the column-name prefix are dropped.  Only
    # string cells contribute; non-string cells (numbers, dates, booleans,
    # blanks) are skipped.  When ``merged_cell == "all"`` a merge-cell
    # placeholder replaces every non-top-left cell value so all openpyxl
    # merge cells participate instead of only the anchor.
    units: list[tuple[int, Cell, str, int]] = []
    for col_index_0based, cell in cells:
        text = _coerce_cell_text(cell, settings)
        if text is None:
            continue
        name = header_names.get(col_index_0based) if _use_header_names else None
        if name:
            units.append((col_index_0based, cell, f"{name}{_CELL_SEP}{text}", len(name) + len(_CELL_SEP)))
        else:
            units.append((col_index_0based, cell, text, 0))
    if not any(unit[2].strip() for unit in units):
        return []

    # Split the units into batches on cell boundaries when batch splitting
    # is enabled (a unit is never cut in half).  Each batch is a fully
    # self-contained detection input: spans returned for a batch are
    # relative to that batch's text, so no cross-batch offset merging is
    # needed and one cell never straddles two batches.
    batches: list[list[tuple[int, Cell, str, int]]] = []
    if _batch_split:
        current: list[tuple[int, Cell, str, int]] = []
        current_len = 0
        for unit in units:
            unit_len = len(unit[2]) + len(_CELL_SEP)
            if current and current_len + unit_len > _batch_max:
                batches.append(current)
                current, current_len = [], 0
            current.append(unit)
            current_len += unit_len
        if current:
            batches.append(current)
    else:
        batches.append(units)

    cell_spans: dict[int, list[tuple[int, int]]] = defaultdict(list)
    reported: list[dict] = []
    for batch in batches:
        # Concatenate the batch text and record each cell's value span
        # relative to that text.  Column-name prefixes are part of the
        # batch text but NOT part of any value span.
        parts: list[str] = []
        segments: list[tuple[int, int, int, Cell]] = []
        pos = 0
        for col_index_0based, cell, full, value_offset in batch:
            v_start = pos + value_offset
            v_end = v_start + len(full) - value_offset
            segments.append((v_start, v_end, col_index_0based, cell))
            parts.append(full)
            pos += len(full)
            parts.append(_CELL_SEP)
            pos += len(_CELL_SEP)
        batch_text = "".join(parts)
        if not batch_text.strip():
            continue

        try:
            entities = get_all_sensitive_info(
                batch_text,
                mode=mode,
                tenant_id=tenant_id,
                scope_ctx=scope_ctx,
            )
        except Exception:
            if not (settings.cell_fallback_enable if settings else True):
                raise
            logger.exception(
                "Row-level detection failed for sheet row %d, falling back to per-cell",
                row_index_0based,
            )
            # Only the failed batch's cells degrade to per-cell detection;
            # the other batches keep their row-level results.
            batch_cells = [(col, cell) for col, cell, _full, _off in batch]
            reported.extend(
                _mask_cells_individually(
                    ws, sheet_index, row_index_0based, batch_cells,
                    mode, tenant_id, scope_ctx, char_rules, settings,
                )
            )
            continue

        # Resolve each entity's effective mask span (may be a sub-range when
        # mask_char_rule is configured), validate against batch_text, and
        # record the per-cell overlaps for both masking and location
        # reporting.
        for ent in entities:
            try:
                start, end = int(ent["start"]), int(ent["end"])
            except (KeyError, TypeError, ValueError):
                continue
            if start < 0 or end <= start or end > len(batch_text):
                continue
            if batch_text[start:end] != ent.get("entity_text"):
                continue
            ms = _entity_mask_span(ent, char_rules, settings)
            if ms is None:
                continue

            first_cell_col: int | None = None
            first_cell_in_start = 0
            first_cell_in_end = 0
            first_cell_mask_start = 0
            first_cell_mask_end = 0
            for seg_start, seg_end, col, cell in segments:
                # Mask overlap (what actually gets starred) drives cell_spans.
                m_ov_start = max(ms[0], seg_start)
                m_ov_end = min(ms[1], seg_end)
                if m_ov_start < m_ov_end:
                    cell_spans[col].append((m_ov_start - seg_start, m_ov_end - seg_start))
                # Entity overlap (the full entity span within this cell) drives
                # the reported location for the first cell.
                e_ov_start = max(start, seg_start)
                e_ov_end = min(end, seg_end)
                if e_ov_start < e_ov_end and first_cell_col is None:
                    first_cell_col = col
                    first_cell_in_start = e_ov_start - seg_start
                    first_cell_in_end = e_ov_end - seg_start
                    first_cell_mask_start = m_ov_start - seg_start if m_ov_start < m_ov_end else first_cell_in_start
                    first_cell_mask_end = m_ov_end - seg_start if m_ov_start < m_ov_end else first_cell_in_end

            if first_cell_col is None:
                continue  # entity lands only on column-name prefixes — skip

            reported.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {
                        "sheet_index": sheet_index,
                        "row": row_index_0based,
                        "col": first_cell_col,
                        "in_cell_start": first_cell_in_start,
                        "in_cell_end": first_cell_in_end,
                        "mask_start": first_cell_mask_start,
                        "mask_end": first_cell_mask_end,
                    },
                }
            )

    # Apply the merged spans to each touched cell.
    for col_index_0based, cell in cells:
        spans = cell_spans.get(col_index_0based)
        if not spans:
            continue
        merged = _merge_spans_from_offsets(spans)
        if merged:
            _mask_cell_value(cell, merged, settings)

    return reported


def _mask_cells_individually(
    ws: Worksheet,
    sheet_index: int,
    row_index_0based: int,
    cells: list[tuple[int, Cell]],
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None,
    settings: XlsxSegmentSettings | None = None,
) -> list[dict]:
    """Per-cell detection fallback (格级兜底).

    Called either explicitly via ``main_strategy == "cell_only"`` or as a
    recovery path when row-level detection raises / the sheet has too few
    data rows.  Filtering (text-only, blank, formula) runs here as well so
    this function can be invoked stand-alone without having to pre-filter
    the caller's cell list.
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
) -> tuple[list[dict], list[dict], int]:
    """Mask text and images of an open openpyxl workbook in place.

    Progress is emitted in **row units** (plus one unit per worksheet
    image, appended after the text rows of that sheet): the outer loop
    walks every worksheet, and for each sheet it iterates its rows; every
    row that carries at least one non-empty string cell counts as one unit
    and emits ``progress_cb(done, total)`` only AFTER both its text masking
    and the sheet's image masking are finished.  Pure-blank rows are
    skipped without a model call or a progress tick.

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

    # First pass: count total units (text rows + images) so the progress
    # denominator is accurate from tick 0.  Row enumeration is cheap (no
    # model calls); images are counted from each sheet's ``_images`` list.
    total_units = 0
    sheet_row_counts: list[int] = []
    for ws in wb.worksheets:
        row_count = 0
        for row in ws.iter_rows():
            if any(isinstance(c.value, str) and c.value.strip() for c in row):
                row_count += 1
        sheet_row_counts.append(row_count)
        total_units += row_count
        total_units += len(getattr(ws, "_images", []))

    if progress_cb is not None:
        progress_cb(0, total_units)

    text_details: list[dict] = []
    image_details: list[dict] = []
    images_masked = 0
    done = 0

    for sheet_index, ws in enumerate(wb.worksheets):
        total_str_rows = sheet_row_counts[sheet_index]
        # Strategy ③ (cell-only) or data rows below the row_threshold →
        # skip row-level concatenation entirely and run per-cell.
        force_cell = (
            settings.main_strategy == "cell_only"
            or (
                settings.main_strategy == "auto_fallback"
                and total_str_rows > 0
                and (total_str_rows - settings.header_rows) < settings.row_threshold
            )
        )

        # Column names from the header rows, used to prefix each cell's
        # text in row-level concatenation.  Only the row-level path needs
        # them — the per-cell path sends bare cell values.
        header_names = {} if force_cell else _build_header_names(ws, settings)

        # 1) text rows of this sheet — skip the first ``header_rows``
        #    rows per the configured "表头行数".
        for row_index_0based, row in enumerate(ws.iter_rows()):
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

            if force_cell:
                try:
                    entities = _mask_cells_individually(
                        ws, sheet_index, row_index_0based, cells_raw,
                        mode, tenant_id, scope_ctx, char_rules, settings,
                    )
                except Exception:
                    logger.exception("Per-cell masking failed sheet %d row %d", sheet_index, row_index_0based)
                    entities = []
            else:
                try:
                    entities = _mask_row_cells(
                        ws, sheet_index, row_index_0based, cells_raw,
                        mode, tenant_id, scope_ctx, char_rules, settings,
                        header_names=header_names,
                    )
                except Exception:
                    logger.exception("Row-level masking failed sheet %d row %d", sheet_index, row_index_0based)
                    if settings.cell_fallback_enable:
                        try:
                            entities = _mask_cells_individually(
                                ws, sheet_index, row_index_0based, cells_raw,
                                mode, tenant_id, scope_ctx, char_rules, settings,
                            )
                        except Exception:
                            entities = []
                    else:
                        entities = []

            text_details.extend(entities)
            done += 1
            if progress_cb is not None:
                progress_cb(done, total_units)

        # 2) images anchored in this sheet — the expensive OCR/VL work.
        images = getattr(ws, "_images", [])
        for image_index, image in enumerate(images):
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
    """Masked copy path next to the original:
    ``<原名>_脱敏_<yyyyMMdd_HHmmss>.xlsx``.
    """
    directory = os.path.dirname(file_path)
    stem = os.path.splitext(os.path.basename(file_path))[0]
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}.xlsx")


def mask_xlsx_file(
    file_path: str,
    output_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
) -> dict:
    """Mask one xlsx file into a new copy next to the original.

    Never modifies ``file_path``.  Raises on fatal (whole-file) failures;
    per-row / per-image failures are logged and skipped so one bad row or
    image cannot abort the file.

    ``progress_cb(processed, total)`` (optional) reports progress in
    **row units** — every row that has at least one non-empty string cell
    counts as exactly one unit, plus one unit per worksheet image.

    Returns statistics and the detected-entity detail lists (for
    persistence / the future type sidebar):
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
    # cleans up on return, so nothing leaks.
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
        # Masking is globally disabled — just copy the workbook through
        # so the user still gets a file with the same content.
        wb.save(output_path)
        logger.info("Xlsx masking disabled; copied %s -> %s unchanged", file_path, output_path)
        return {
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
    )

    wb.save(output_path)

    logger.info(
        "Masked xlsx %s -> %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path,
        output_path,
        len(text_entity_details),
        len(image_entity_details),
        images_masked,
    )
    return {
        "text_entities_count": len(text_entity_details),
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
