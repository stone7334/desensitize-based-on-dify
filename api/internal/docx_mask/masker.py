"""Core docx masking logic (批量文档脱敏).

Rewrites a ``.docx`` file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified:

- Text (body paragraphs + tables, nested tables included): every text
  span detected by the same underlying engines used by sensitive
  detection (``internal.raner_local.raner_infer.get_all_sensitive_info``,
  which dispatches RaNER+regex / MemPrivacy by mode) is replaced with an
  equal-length star mask — one star per original character, full-width
  ``＊`` for CJK/full-width characters and half-width ``*`` otherwise.
- Embedded images: each image part of the document body is analysed with
  the same image-detection engines used by sensitive detection
  (Qwen2-VL / PP-OCR fallback), then burned with the configured mask
  mode (black blocks or colored highlight frames) via the shared
  ``internal.image_mask.burn_in.burn_masked_image`` and replaced inside
  the document package.

This module contains ONLY docx-specific logic; all detection and
mask-burning capabilities are reused from the project's internal
low-level modules.
"""

import logging
import os
import unicodedata
from collections.abc import Callable
from typing import Any

from docx import Document as DocxDocument
from docx.text.paragraph import Paragraph
from docx.text.run import Run

from internal.image_mask.burn_in import (
    get_mask_mode,
    load_mask_char_rules,
)
from internal.qwen_vl.qwen_vl_infer import detect_image_sensitive_entities
from internal.raner_local.raner_infer import get_all_sensitive_info
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

# Mask characters: the full-width star keeps the visual width of CJK /
# full-width characters; the half-width star is used for ASCII and other
# narrow characters.
_FULLWIDTH_MASK_CHAR = "＊"
_HALFWIDTH_MASK_CHAR = "*"


def _mask_for(original: str) -> str:
    """Build the equal-length mask written over ``original``.

    Each character is replaced by one star: full-width ``＊`` for
    East-Asian wide/full-width characters (CJK ideographs, CJK
    punctuation, full-width letters/digits, …) so the masked text keeps
    roughly the original visual width, half-width ``*`` for everything
    else. The result is always exactly ``len(original)`` characters, so
    the masked document layout and the recorded char offsets stay stable.
    """
    return "".join(
        _FULLWIDTH_MASK_CHAR
        if unicodedata.east_asian_width(ch) in ("W", "F")
        else _HALFWIDTH_MASK_CHAR
        for ch in original
    )


# ---------------------------------------------------------------------------
# Text masking
# ---------------------------------------------------------------------------


def _iter_table_paragraphs(table, table_path: list[int], out: list[tuple]) -> None:
    """Append ``(paragraph, table_location)`` for a table, recursing nested.

    Iteration order is identical to the original flattening: rows in order,
    each row's grid cells in column order, the cell's own paragraphs first,
    then any nested tables inside that cell.

    ``table_path`` is the 0-based ordinal path from the outermost table —
    e.g. ``[0]`` for the first top-level table, ``[0, 1]`` for the second
    nested table inside a cell of the first. ``table_index`` is always
    ``table_path[0]`` (the top-level table ordinal). Merged cells are
    reported per grid column (python-docx repeats the same cell object),
    which preserves the pre-existing paragraph iteration exactly.
    """
    for row_index, row in enumerate(table.rows):
        for col_index, cell in enumerate(row.cells):
            for cell_paragraph_index, para in enumerate(cell.paragraphs):
                location = {
                    "in_table": True,
                    "table_index": table_path[0],
                    "table_path": list(table_path),
                    "row_index": row_index,
                    "col_index": col_index,
                    "cell_paragraph_index": cell_paragraph_index,
                }
                out.append((para, location))
            for nested_index, nested in enumerate(cell.tables):
                _iter_table_paragraphs(nested, [*table_path, nested_index], out)


def _iter_annotated_paragraphs(doc) -> list[tuple[Paragraph, int, dict]]:
    """All body paragraphs as ``(paragraph, paragraph_index, location)``.

    Covers top-level paragraphs plus every table cell's paragraphs (nested
    tables included). ``paragraph_index`` is the global 0-based ordinal in
    traversal order (top-level paragraphs first, then tables), matching the
    order masking runs in. Headers/footers are out of scope.
    """
    items: list[tuple[Paragraph, dict]] = []
    for para in doc.paragraphs:
        items.append((para, {"in_table": False}))
    for table_index, table in enumerate(doc.tables):
        _iter_table_paragraphs(table, [table_index], items)
    return [(para, index, location) for index, (para, location) in enumerate(items)]


def _run_offsets(runs: list[Run]) -> list[tuple[int, int]]:
    """Char span [start, end) of each run inside the concatenated text."""
    spans: list[tuple[int, int]] = []
    offset = 0
    for run in runs:
        length = len(run.text)
        spans.append((offset, offset + length))
        offset += length
    return spans


def _merge_spans(entities: list[dict], text: str) -> list[tuple[int, int]]:
    """Validated, merged, non-overlapping char spans for masking.

    Entities whose stored text does not match the text at the stated
    offsets are dropped defensively (both engines normally guarantee
    this, but overlapping NER+regex hits must be merged anyway).
    """
    spans: list[tuple[int, int]] = []
    for ent in entities:
        try:
            start, end = int(ent["start"]), int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if start < 0 or end <= start or end > len(text):
            continue
        if text[start:end] != ent.get("entity_text"):
            continue
        spans.append((start, end))

    if not spans:
        return []

    spans.sort()
    merged: list[tuple[int, int]] = [spans[0]]
    for start, end in spans[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))
    return merged


def _mask_paragraph(para: Paragraph, mode: str, tenant_id: str, scope_ctx) -> list[dict]:
    """Replace every detected span of one paragraph with an equal-length mask.

    The detection is run on the concatenated run text (the same text the
    engines see), then spans are mapped back onto the runs — a span that
    crosses run boundaries has its covered characters blanked in every
    touched run, with the span's mask (``_mask_for``) inserted into the
    first one. The mask length equals the span length, so the total text
    length is unchanged.

    Returns the detected (pre-merge) entity dicts so the caller can persist
    their type/offsets; the masking rewrite itself is unchanged.
    """
    runs = list(para.runs)
    if not runs:
        return []
    text = "".join(run.text for run in runs)
    if not text.strip():
        return []

    entities = get_all_sensitive_info(text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    if not entities:
        return []

    spans = _merge_spans(entities, text)
    if not spans:
        return entities

    run_spans = _run_offsets(runs)
    # Every mask is exactly as long as its span (no length shift), and
    # spans are replaced in DESCENDING order anyway so earlier spans'
    # run-local offsets stay valid while the runs are rewritten.
    for span_start, span_end in sorted(spans, reverse=True):
        # Equal-length mask built from the span's ORIGINAL text (full-width
        # star for wide chars, half-width otherwise); inserting it into the
        # first touched run and blanking the rest keeps the run-text length.
        mask_text = _mask_for(text[span_start:span_end])
        marker_written = False
        for run, (run_start, run_end) in zip(runs, run_spans):
            if run_end <= span_start or run_start >= span_end:
                continue
            # Portion of this run covered by the span (run-local offsets)
            local_start = max(span_start, run_start) - run_start
            local_end = min(span_end, run_end) - run_start
            original = run.text
            if not marker_written:
                run.text = original[:local_start] + mask_text + original[local_end:]
                marker_written = True
            else:
                run.text = original[:local_start] + original[local_end:]

    return entities


def mask_document_text(
    doc,
    mode: str,
    tenant_id: str,
    scope_ctx,
    progress_cb: Callable[[int, int], None] | None = None,
) -> tuple[list[dict], int]:
    """Mask all body/table text of an open python-docx document in place.

    Returns ``(text_entity_details, total_entity_count)`` where each detail
    is the engine entity (``entity_type`` / char offsets / prob / source …)
    augmented with ``kind:"text"`` and a docx ``location`` (global
    ``paragraph_index`` and, for table cells, table/row/cell coordinates).
    ``total_entity_count`` keeps its original meaning (pre-merge count) and
    always equals ``len(text_entity_details)``.

    ``progress_cb(processed, total)`` is optional: called once with
    ``(0, total)`` before the loop (total is the body + table paragraph
    count, including empty paragraphs) and after each attempted paragraph.
    Callbacks must never raise (the caller is responsible for throttling
    persistence); image masking is a separate phase and keeps the last
    text-phase value.
    """
    annotated_paragraphs = _iter_annotated_paragraphs(doc)
    total_paragraphs = len(annotated_paragraphs)
    if progress_cb is not None:
        progress_cb(0, total_paragraphs)

    details: list[dict] = []
    for index, (para, paragraph_index, base_location) in enumerate(annotated_paragraphs):
        try:
            entities = _mask_paragraph(para, mode, tenant_id, scope_ctx)
        except Exception:
            logger.exception("Failed to mask paragraph, skipping it")
            entities = []
        location = {**base_location, "paragraph_index": paragraph_index}
        for ent in entities:
            details.append({**ent, "kind": "text", "location": location})
        if progress_cb is not None:
            progress_cb(index + 1, total_paragraphs)
    return details, len(details)


# ---------------------------------------------------------------------------
# Image masking
# ---------------------------------------------------------------------------


_IMAGE_RELS = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
)


def _document_image_parts(doc) -> list:
    """Image parts referenced by the main document part (body scope)."""
    parts: list = []
    seen_ids: set[str] = set()
    for rel_id, rel in doc.part.rels.items():
        if rel_id in seen_ids or rel.reltype not in _IMAGE_RELS:
            continue
        seen_ids.add(rel_id)
        try:
            part = rel.target_part
        except (KeyError, AttributeError):
            continue
        if part is not None and part.blob:
            parts.append(part)
    return parts


def _detect_image_entities(img_bytes: bytes, image_url: str, engine: str, mode: str, tenant_id: str) -> Any:
    """Run the same engine selection as the detection pipeline.

    ``"ocr"`` (PP-OCR + text-mode pipeline) when configured and available,
    otherwise Qwen2-VL end-to-end.  Both return the project-wide entity
    schema with ``image_bbox`` coordinates as consumed by
    ``burn_masked_image``.
    """
    # Imported lazily so a missing optional paddleocr install never breaks
    # the module import (mirrors the detection pipeline behaviour).
    from internal.paddle_ocr.ocr_infer import (
        detect_image_sensitive_entities_via_ocr,
        is_ocr_available,
    )

    if engine == "ocr" and is_ocr_available():
        return detect_image_sensitive_entities_via_ocr(img_bytes, image_url, mode=mode, tenant_id=tenant_id)
    return detect_image_sensitive_entities(img_bytes, image_url)


def mask_document_images(doc, mode: str, tenant_id: str) -> tuple[list[dict], int, int]:
    """Detect and burn every embedded body image of an open document.

    The mask mode (black blocks vs colored highlight frames) follows the
    global image burn-in setting, identical to the standalone image
    masking feature.

    Returns ``(image_entity_details, detected_image_entities,
    images_masked)``. Each detail is the engine entity (``entity_type`` /
    ``image_bbox`` 0-1000 / prob / source …) augmented with
    ``kind:"image"``, the body-image ordinal ``image_index`` and the docx
    part name ``image_part``. Details are captured as soon as detection
    succeeds, independent of whether the later burn-in step succeeds.
    """
    from internal.image_mask.burn_in import burn_masked_image

    parts = _document_image_parts(doc)
    if not parts:
        return [], 0, 0

    engine = None
    try:
        # Shared with the detection pipeline (controller-level helper).
        from controllers.console.raner.ner import get_image_detection_engine

        engine = get_image_detection_engine()
    except Exception:
        logger.warning("Failed to read image detection engine, falling back to Qwen2-VL")

    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()

    details: list[dict] = []
    detected = 0
    masked = 0
    for image_index, part in enumerate(parts):
        img_bytes = part.blob
        image_url = str(part.partname)
        try:
            entities = _detect_image_entities(img_bytes, image_url, engine or "vl", mode, tenant_id)
        except Exception:
            logger.exception("Image detection failed for %s, image left unchanged", image_url)
            continue
        if not entities:
            continue
        detected += len(entities)
        for ent in entities:
            details.append(
                {
                    **ent,
                    "kind": "image",
                    "image_index": image_index,
                    "image_part": image_url,
                }
            )
        try:
            masked_bytes = burn_masked_image(img_bytes, entities, mask_mode, char_rules)
        except Exception:
            logger.exception("Image mask burning failed for %s, image left unchanged", image_url)
            continue
        if masked_bytes:
            part._blob = masked_bytes
            masked += 1

    return details, detected, masked


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original:
    ``<原名>_脱敏_<yyyyMMdd_HHmmss>.docx``.
    """
    directory = os.path.dirname(file_path)
    stem = os.path.splitext(os.path.basename(file_path))[0]
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}.docx")


def mask_docx_file(
    file_path: str,
    output_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
) -> dict:
    """Mask one docx file into a new copy next to the original.

    Never modifies ``file_path``.  Raises on fatal (whole-file) failures;
    per-paragraph / per-image failures are logged and skipped so one bad
    paragraph or image cannot abort the file.

    ``progress_cb(processed, total)`` (optional) reports paragraph masking
    progress for the text phase only — see ``mask_document_text``.

    Returns statistics and the detected-entity detail lists (for
    persistence / the future type sidebar):
    ``{"text_entities_count", "image_entities_count", "images_masked_count",
    "text_entities", "image_entities"}``.
    """
    doc = DocxDocument(file_path)

    text_entity_details, text_entities = mask_document_text(
        doc, mode, tenant_id, scope_ctx, progress_cb=progress_cb
    )
    image_entity_details, image_entities, images_masked = mask_document_images(doc, mode, tenant_id)

    doc.save(output_path)

    logger.info(
        "Masked docx %s -> %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path,
        output_path,
        text_entities,
        image_entities,
        images_masked,
    )
    return {
        "text_entities_count": text_entities,
        "image_entities_count": image_entities,
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
