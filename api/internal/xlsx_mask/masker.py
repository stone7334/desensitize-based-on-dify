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
  equal-length mask — one configured replacement character per original
  character. The two replacement characters (one for CJK/full-width
  characters, one for half-width characters) are read strictly from
  ``code_dictionary`` (settings UI → 文本检测模型设置 → 文本类脱敏后样式)
  via ``internal.masking_common.load_text_mask_chars``; there is no
  in-memory default — missing/invalid config fails the file. Each type's
  configurable ``mask_char_rule`` (settings UI → type edit modal) is
  honoured: when set, only the configured sub-range of each entity is
  masked; no rule → mask the whole entity (historical default).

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
import pathlib
import shutil
import tempfile
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from openpyxl import load_workbook
from openpyxl.cell.cell import Cell
from openpyxl.worksheet.worksheet import Worksheet

from core.rag.extractor.doc_converter import convert_xls_to_xlsx
from internal.face_mask.processor import is_face_mask_enabled, process_image_for_faces
from internal.image_mask.burn_in import (
    get_mask_mode,
    load_mask_char_rules,
    parse_mask_char_rule,
)
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    ModelUnavailableError,
    build_mask_text,
    load_text_mask_chars,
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

    ``mask_full_char`` / ``mask_half_char`` are REQUIRED and have no
    default: they are loaded strictly from ``code_dictionary`` by
    :func:`load_xlsx_segment_settings` (which raises on missing/invalid
    config), so a mask built with an arbitrary character is impossible.
    Construct instances in production only via that loader.

    The remaining fields fall back to their documented default when their
    row is missing, so the masker keeps its historical behaviour for the
    non-critical switches.
    """

    mask_full_char: str
    mask_half_char: str
    row_render_limit: int = 5000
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
    """Read all xlsx masking parameters from code_dictionary once.

    The two text replacement characters are read strictly (no fallback):
    :func:`load_text_mask_chars` raises :class:`TextMaskConfigError` when
    their rows are missing or malformed, and that propagates to the task
    layer (file FAILED).
    """
    mask_full_char, mask_half_char = load_text_mask_chars()
    return XlsxSegmentSettings(
        mask_full_char=mask_full_char,
        mask_half_char=mask_half_char,
        row_render_limit=_code_int(CODE_TYPE_ROW_LIMIT, 5000, 100, 50000),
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
    from internal.paddle_ocr.ocr_infer import UnsupportedImageFormatError

    image_url = f"sheet{sheet_index}/image{image_index}"
    try:
        img_bytes = image._data()
    except Exception as e:
        logger.exception("Failed to read xlsx image bytes for %s", image_url)
        raise MaskingDetectionError(f"图片读取失败（{image_url}）：{e}") from e
    # openpyxl's Image._data() closes image.ref for png/jpeg/gif, so wb.save()
    # would later crash with "I/O operation on closed file" on any path that
    # does not replace the ref. Restore it immediately with a fresh BytesIO.
    image.ref = io.BytesIO(img_bytes)

    try:
        entities = _detect_image_entities(img_bytes, image_url, engine or "vl", mode, tenant_id)
    except ModelUnavailableError:
        raise  # Backend down — abort the file (task aborts too).
    except UnsupportedImageFormatError:
        # EMF/WMF/GIF/ICO embeds (and corrupt bytes) cannot be decoded by
        # the OCR reader — leave this image untouched and keep masking the
        # rest of the file. image.ref was already restored above.
        logger.warning("Skipping image %s: format not decodable by OCR", image_url)
        return [], False
    except Exception as e:
        logger.exception("Image detection failed for %s", image_url)
        raise MaskingDetectionError(f"图片检测失败（{image_url}）：{e}") from e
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
    except Exception as e:
        logger.exception("Image mask burning failed for %s", image_url)
        raise MaskingDetectionError(f"图片打码失败（{image_url}）：{e}") from e
    if not masked_bytes:
        return details, False

    try:
        image.ref = io.BytesIO(masked_bytes)
        image.format = "png"
        with PILImage.open(io.BytesIO(masked_bytes)) as im:
            image.width, image.height = im.size
        return details, True
    except Exception as e:
        logger.exception("Failed to replace xlsx image for %s", image_url)
        raise MaskingDetectionError(f"图片替换失败（{image_url}）：{e}") from e


def _apply_face_mask_xlsx(image, face_mask_enabled: bool) -> None:
    """在敏感信息涂抹黑块之后，对同一工作表图片追加人脸马赛克（可选扩展）。

    读取图片当前字节做人脸检测——检出人脸则以像素化 PNG 替换
    ``image.ref``（与 ``_process_xlsx_image`` 的写回方式一致）；无人脸/
    图片损坏/检测失败时保持当前内容不变（人脸环节任何失败都不阻断
    文件，与文本/敏感图检测的严格失败语义相互独立）。
    """
    if not face_mask_enabled:
        return
    from PIL import Image as PILImage

    try:
        img_bytes = image._data()
    except Exception:
        logger.warning("face mask: failed to read xlsx image bytes, skipped", exc_info=True)
        return
    # openpyxl's Image._data() closes image.ref for png/jpeg/gif, so wb.save()
    # would later crash with "I/O operation on closed file" on any path that
    # does not replace the ref. Restore it immediately with a fresh BytesIO.
    image.ref = io.BytesIO(img_bytes)
    new_bytes = process_image_for_faces(img_bytes)
    if new_bytes is None:
        return
    try:
        image.ref = io.BytesIO(new_bytes)
        image.format = "png"
        with PILImage.open(io.BytesIO(new_bytes)) as im:
            image.width, image.height = im.size
    except Exception:
        logger.warning("face mask: failed to replace xlsx image, skipped", exc_info=True)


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


def _mask_cell_value(cell: Cell, spans: list[tuple[int, int]], settings: XlsxSegmentSettings) -> None:
    """Apply merged non-overlapping ``[start, end)`` spans to one cell's text.

    Spans are applied in descending order so earlier spans' offsets stay
    valid.  Each span is replaced by an equal-length mask built from the
    span's original text using the configured replacement characters
    (``settings.mask_full_char`` / ``settings.mask_half_char``).  The cell
    value is replaced in place.

    When ``formula_cell == "to_stellar"`` and the cell carries a formula
    (``data_type == "f"``) we replace the entire formula string with the
    configured text mask so the formula is lost — matching the UI option
    "改为星号文本".
    """
    text = cell.value
    if not isinstance(text, str):
        return
    # Formula cell → replace the whole formula string with the mask; we
    # cannot patch part of a formula safely and keep a valid formula.
    is_formula = getattr(cell, "data_type", None) == "f" or text.startswith("=")
    if is_formula and settings.formula_cell == "to_stellar":
        cell.value = build_mask_text(text, settings.mask_full_char, settings.mask_half_char)
        return
    for span_start, span_end in sorted(spans, reverse=True):
        replacement = build_mask_text(
            text[span_start:span_end],
            settings.mask_full_char,
            settings.mask_half_char,
        )
        text = text[:span_start] + replacement + text[span_end:]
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

    Builds the same units consumed by :func:`_mask_row_cells`: an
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
    rows.  Any detection failure is propagated directly (no retry policy
    at this layer); everything else mirrors the single-row path:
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


class _RowBatcher:
    """Accumulate worksheet rows into char-bounded detection batches.

    Fed one filtered row at a time; whenever adding the next row would
    exceed ``batch_max_chars`` the pending rows are flushed as ONE model
    call through :func:`_execute_units_batch`.  A row larger than the cap
    by itself simply occupies a batch on its own (sent as-is — no internal
    splitting, no per-cell retry).  ``flush()`` MUST be called after the
    last row so the tail batch is emitted; batches never carry across
    worksheets.

    Any detection failure (including a timeout) propagates immediately:
    the task marks the file FAILED and persists the error message instead
    of retrying or skipping content.
    """

    def __init__(
        self,
        sheet_index: int,
        settings: XlsxSegmentSettings,
        mode: str,
        tenant_id: str,
        scope_ctx: Any,
        char_rules: dict[str, str | None] | None,
        progress_cb: Callable[[int, int], None] | None,
        done: int,
        total_units: int,
        should_stop_cb: Callable[[], bool] | None = None,
    ) -> None:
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
        # An oversize row simply occupies a batch on its own.  It is sent
        # as-is; a detection failure terminates the file instead of being
        # split or retried.
        self._pending.append(units)
        self._pending_chars += row_chars

    def flush(self) -> None:
        if not self._pending:
            return
        self._check_stop()
        rows = self._pending
        self._pending = []
        self._pending_chars = 0
        flat = [unit for row_units in rows for unit in row_units]
        self.details.extend(_execute_units_batch(
            flat,
            self._sheet_index,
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

    Builds the row units and sends them as a single self-contained batch.
    Any detection failure propagates directly — no per-cell retry, no
    silent skip — so the task can mark the file FAILED with the error.
    The cross-row path when ``batch_split`` is True lives in
    :class:`_RowBatcher` and does not call this function.
    """
    units = _build_row_units(row_index_0based, cells, settings, header_names)
    if not any(unit[3].strip() for unit in units):
        return []
    return _execute_units_batch(
        units, sheet_index, mode, tenant_id, scope_ctx, char_rules, settings,
    )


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

    Any detection failure (timeout, backend error, image detection/burn
    failure) propagates directly — no batch bisection, no per-cell retry —
    so the caller marks the file FAILED with the persisted error message
    and stops; rows/images are never skipped silently.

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
    # 人像检测开关（默认关闭）：开启时在每张图片涂抹黑块后追加人脸马赛克
    face_mask_enabled = is_face_mask_enabled()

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
        #      * batch_split on: _RowBatcher accumulates rows into one
        #        char-bounded model call and flushes at sheet end;
        #      * default: one model call per row via _mask_row_cells.
        batcher: _RowBatcher | None = None
        if settings.batch_split:
            batcher = _RowBatcher(
                sheet_index, settings,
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
                # The batcher owns the model calls and progress ticks; any
                # failure propagates and terminates the file.
                batcher.add_row(
                    _build_row_units(row_index_0based, cells_raw, settings, header_names),
                )
            else:
                entities = _mask_row_cells(
                    sheet_index, row_index_0based, cells_raw,
                    mode, tenant_id, scope_ctx, char_rules, settings,
                    header_names=header_names,
                )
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
            # 涂抹黑块后紧跟人脸检测+马赛克（可选，默认关闭）
            _apply_face_mask_xlsx(image, face_mask_enabled)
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
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple:
    """Mask one Excel file **in memory**. Does NOT write to disk — the caller
    is responsible for saving the workbook once DB state has been
    prepared, so file write and DB commit stay in the same transactional
    boundary (if DB update fails after mask succeeds, no orphan masked file
    is left on disk).

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  When bytes
    are passed the caller must additionally supply ``file_ext`` (lowercase,
    no leading dot — ``"xls"`` or ``"xlsx"``).  Legacy ``.xls`` sources
    still route through LibreOffice headless for conversion; only the
    OOXML ``.xlsx`` stage can consume a ``BytesIO``.

    Never modifies ``file_path``.  Raises :class:`MaskingInterruptedError`
    when ``should_stop_cb`` reports the task was halted mid-mask.  Any other
    detection failure (text or image, including timeouts) propagates
    directly to the caller, which marks the file FAILED, persists the error
    message and stops — no split or fallback retries.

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
    import io as _io
    # read_only=False (default) is required so we can write cell values and
    # replace images back into the package.  data_only=False preserves
    # formulas (we only mask string cell values, never formula strings
    # that produce text — an edge case left for a follow-up).

    # ---- 归一化输入 ------------------------------------------------------
    if isinstance(file_path, bytes):
        _bytes = file_path
    elif isinstance(file_path, _io.IOBase):
        _bytes = file_path.read()
    else:
        _bytes = None

    if file_ext is None and isinstance(file_path, str):
        file_ext = os.path.splitext(file_path)[1].lower().lstrip(".")

    is_legacy_xls = (file_ext or "").lower() == "xls"

    # ---- legacy .xls -> .xlsx conversion ---------------------------------
    temp_dir_for_xls = None
    source: str | _io.BytesIO
    if is_legacy_xls:
        temp_dir_for_xls = tempfile.TemporaryDirectory(prefix="dify_mask_xls_")
        legacy_path = os.path.join(temp_dir_for_xls.name, "input.xls")
        if _bytes is not None:
            pathlib.Path(legacy_path).write_bytes(_bytes)
        else:
            shutil.copy(file_path, legacy_path)
        source = convert_xls_to_xlsx(legacy_path, output_dir=temp_dir_for_xls.name)
        logger.info("Legacy .xls converted: %s -> %s", file_path, source)
    else:
        if _bytes is not None:
            source = _io.BytesIO(_bytes)
        else:
            source = file_path

    try:
        wb = load_workbook(source)
    finally:
        if temp_dir_for_xls is not None:
            temp_dir_for_xls.cleanup()

    settings = load_xlsx_segment_settings()
    text_entity_details, image_entity_details, images_masked = mask_workbook(
        wb,
        mode,
        tenant_id,
        scope_ctx,
        progress_cb=progress_cb,
        settings=settings,
        should_stop_cb=should_stop_cb,
    )

    # openpyxl never carries formula cached results into the output, so ask
    # every spreadsheet application to recalculate all formulas on open.
    wb.calculation.fullCalcOnLoad = True

    # NOTE: no wb.save() here — caller writes the file after DB bookkeeping.
    logger.info(
        "Masked xlsx in memory %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path if isinstance(file_path, str) else "bytes-input",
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
