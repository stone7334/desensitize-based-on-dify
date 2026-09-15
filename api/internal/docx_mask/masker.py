"""Core docx masking logic (批量文档脱敏).

Rewrites a ``.docx`` file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified:

- Text (body paragraphs + tables, nested tables included): every text
  span detected by the same underlying engines used by sensitive
  detection (``internal.raner_local.raner_infer.get_all_sensitive_info``,
  which dispatches RaNER+regex / MemPrivacy by mode) is replaced with
  ``*****``.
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
from datetime import datetime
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

logger = logging.getLogger(__name__)

# Replacement written over every detected text span.
MASK_TEXT = "*****"


# ---------------------------------------------------------------------------
# Text masking
# ---------------------------------------------------------------------------


def _iter_table_paragraphs(table, out: list[Paragraph]) -> None:
    """Collect paragraphs of a table, recursing into nested tables."""
    for row in table.rows:
        for cell in row.cells:
            out.extend(cell.paragraphs)
            for nested in cell.tables:
                _iter_table_paragraphs(nested, out)


def _collect_document_paragraphs(doc) -> list[Paragraph]:
    """All body paragraphs: top-level ones plus every table cell's
    paragraphs (nested tables included). Headers/footers are out of scope.
    """
    paragraphs: list[Paragraph] = []
    paragraphs.extend(doc.paragraphs)
    for table in doc.tables:
        _iter_table_paragraphs(table, paragraphs)
    return paragraphs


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


def _mask_paragraph(para: Paragraph, mode: str, tenant_id: str, scope_ctx) -> int:
    """Replace every detected span of one paragraph with ``MASK_TEXT``.

    The detection is run on the concatenated run text (the same text the
    engines see), then spans are mapped back onto the runs — a span that
    crosses run boundaries is blanked in every touched run with the
    ``*****`` marker inserted into the first one.

    Returns the number of detected (pre-merge) entities.
    """
    runs = list(para.runs)
    if not runs:
        return 0
    text = "".join(run.text for run in runs)
    if not text.strip():
        return 0

    entities = get_all_sensitive_info(text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    if not entities:
        return 0

    entity_count = len(entities)
    spans = _merge_spans(entities, text)
    if not spans:
        return entity_count

    run_spans = _run_offsets(runs)
    # Replace spans in DESCENDING order so earlier spans' run-local
    # offsets stay valid (each edit only shifts text after its position).
    for span_start, span_end in sorted(spans, reverse=True):
        marker_written = False
        for run, (run_start, run_end) in zip(runs, run_spans):
            if run_end <= span_start or run_start >= span_end:
                continue
            # Portion of this run covered by the span (run-local offsets)
            local_start = max(span_start, run_start) - run_start
            local_end = min(span_end, run_end) - run_start
            original = run.text
            if not marker_written:
                run.text = original[:local_start] + MASK_TEXT + original[local_end:]
                marker_written = True
            else:
                run.text = original[:local_start] + original[local_end:]

    return entity_count


def mask_document_text(doc, mode: str, tenant_id: str, scope_ctx) -> int:
    """Mask all body/table text of an open python-docx document in place.

    Returns the total number of detected text entities.
    """
    total = 0
    for para in _collect_document_paragraphs(doc):
        try:
            total += _mask_paragraph(para, mode, tenant_id, scope_ctx)
        except Exception:
            logger.exception("Failed to mask paragraph, skipping it")
    return total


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


def mask_document_images(doc, mode: str, tenant_id: str) -> tuple[int, int]:
    """Detect and burn every embedded body image of an open document.

    The mask mode (black blocks vs colored highlight frames) follows the
    global image burn-in setting, identical to the standalone image
    masking feature.

    Returns ``(detected_image_entities, images_masked)``.
    """
    from internal.image_mask.burn_in import burn_masked_image

    parts = _document_image_parts(doc)
    if not parts:
        return 0, 0

    engine = None
    try:
        # Shared with the detection pipeline (controller-level helper).
        from controllers.console.raner.ner import get_image_detection_engine

        engine = get_image_detection_engine()
    except Exception:
        logger.warning("Failed to read image detection engine, falling back to Qwen2-VL")

    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()

    detected = 0
    masked = 0
    for part in parts:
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
        try:
            masked_bytes = burn_masked_image(img_bytes, entities, mask_mode, char_rules)
        except Exception:
            logger.exception("Image mask burning failed for %s, image left unchanged", image_url)
            continue
        if masked_bytes:
            part._blob = masked_bytes
            masked += 1

    return detected, masked


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original:
    ``<原名>_脱敏_<yyyyMMdd_HHmmss>.docx``.
    """
    directory = os.path.dirname(file_path)
    stem = os.path.splitext(os.path.basename(file_path))[0]
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}.docx")


def mask_docx_file(
    file_path: str,
    output_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
) -> dict:
    """Mask one docx file into a new copy next to the original.

    Never modifies ``file_path``.  Raises on fatal (whole-file) failures;
    per-paragraph / per-image failures are logged and skipped so one bad
    paragraph or image cannot abort the file.

    Returns statistics:
    ``{"text_entities_count", "image_entities_count", "images_masked_count"}``.
    """
    doc = DocxDocument(file_path)

    text_entities = mask_document_text(doc, mode, tenant_id, scope_ctx)
    image_entities, images_masked = mask_document_images(doc, mode, tenant_id)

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
    }
