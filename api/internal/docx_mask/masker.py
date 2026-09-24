"""Core docx masking logic (批量文档脱敏).

Rewrites a ``.docx`` file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified:

- Text (body paragraphs + tables, nested tables included): every text
  span detected by the same underlying engines used by sensitive
  detection (``internal.raner_local.raner_infer.get_all_sensitive_info``,
  which dispatches RaNER+regex / MemPrivacy by mode) is replaced with an
  equal-length star mask — one star per original character, full-width
  ``＊`` for CJK/full-width characters and half-width ``*`` otherwise.
  Each type's configurable ``mask_char_rule`` (settings UI → type edit
  modal) is honoured: when set, only the configured sub-range of each
  entity is masked; no rule → mask the whole entity (historical default).
- Embedded images: each image part of the document body is analysed with
  the same image-detection engines used by sensitive detection
  (Qwen2-VL / PP-OCR fallback), then burned with the configured mask
  mode (black blocks or colored highlight frames) via the shared
  ``internal.image_mask.burn_in.burn_masked_image`` and replaced inside
  the document package.  The same ``mask_char_rule`` is honoured here
  (char-level rectangles within the entity bbox).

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
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph
from docx.text.run import Run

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
) -> tuple[int, int] | None:
    """Compute the absolute char span [start, end) to actually mask for one entity.

    Resolves the type's ``mask_char_rule`` (settings-configurable char-range,
    same source as image masking) via ``code`` first (rename-proof), then
    falls back to ``entity_type`` label match.  No rule → mask the whole
    entity (the historical default).  A rule that would mask nothing (e.g.
    ``"1,1"`` on a 1-char entity masks char 0..1 but is fine; out-of-range
    start → full fallback) is treated as a bad config and falls back to
    masking everything so the entity never leaks.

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


def _mask_paragraph(
    para: Paragraph,
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None = None,
) -> list[dict]:
    """Mask sensitive entities in one paragraph, respecting ``mask_char_rule``.

    Detection runs on the concatenated run text.  Each entity's effective
    mask range is resolved via :func:`_entity_mask_span` — when a
    type-specific ``mask_char_rule`` (settings-configured char-range, same
    source as image masking) is present, only that sub-span is masked;
    otherwise the whole entity is masked (historical default).  The
    resulting non-overlapping spans are then rewritten onto the runs using
    :func:`_mask_for`, preserving total text length and run count.

    Entities whose stored ``entity_text`` does not match the paragraph text
    at the stated offsets are dropped defensively (detectors normally
    guarantee this, but overlapping NER+regex hits must be validated
    anyway).

    Returns the detected (pre-merge) entity dicts (including dropped ones —
    the caller persists the full detection list for auditing).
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

    # Resolve each entity to its actual mask range (may be a sub-span
    # of the full entity when ``mask_char_rule`` is configured), then
    # merge into non-overlapping spans for rewriting.  Entities whose
    # stored text does not match the paragraph text at the stated offsets
    # are skipped defensively — the mask span would be wrong otherwise.
    # Each entity also gets ``mask_start``/``mask_end`` (the actual
    # char offsets rewritten to stars) persisted alongside the original
    # ``start``/``end`` — the frontend masked panel uses them to anchor
    # the star placeholders back to the source entity (original start/end
    # would exceed the star-run length when a per-type rule masks only
    # a sub-range; see ``anchorStarRuns``).  Entities without rules keep
    # mask_start == start / mask_end == end so existing clients keep
    # working without changes.
    for ent in entities:
        try:
            start, end = int(ent["start"]), int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if start < 0 or end <= start or end > len(text):
            continue
        if text[start:end] != ent.get("entity_text"):
            continue
        ms = _entity_mask_span(ent, char_rules)
        if ms is not None:
            ent["mask_start"] = ms[0]
            ent["mask_end"] = ms[1]
    raw_spans = [
        (int(ent["mask_start"]), int(ent["mask_end"]))
        for ent in entities
        if "mask_start" in ent and "mask_end" in ent
    ]
    spans = _merge_spans_from_offsets(raw_spans)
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


def _paragraph_has_content(para: Paragraph) -> bool:
    """True iff the paragraph carries any text or inline image content.

    Used as the single source of truth for deciding whether a paragraph
    counts toward the merged progress total.  One paragraph = one unit —
    even when it has both text and an embedded image, it must NOT be
    double-counted as two units.  Pure blank paragraphs (``.text`` empty
    *and* no ``<w:drawing>``) are the only ones filtered out.
    """
    if para.text.strip() != "":
        return True
    # Images, charts and other inline objects live under ``<w:drawing>`` /
    # legacy ``<w:pict>`` nodes — python-docx does not expose them via
    # ``.text`` so we have to check the element tree.
    part = para._element  # type: ignore[attr-defined]
    return bool(part.findall(".//" + qn("w:drawing")) or part.findall(".//" + qn("w:pict")))


def _paragraph_has_text(para: Paragraph) -> bool:
    """True iff the paragraph has non-whitespace text runs.

    Used only by the text-masking phase's internal work queue so we can
    skip expensive model inference on paragraphs that only carry images.
    Must NOT be used for progress counting — that always uses
    ``_paragraph_has_content`` so a paragraph that has images but no
    text still contributes exactly one unit to the merged total.
    """
    return para.text.strip() != ""


# XML attribute names (Clark notation) for the two ways docx embeds images.
# ``qn`` resolves modern prefixes through python-docx's own namespace
# table; legacy VML is not registered there so its namespace URI is
# written out literally.
_R_EMBED_ATTR = qn("r:embed")
_R_ID_ATTR = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_A_BLIP_TAG = ".//" + qn("a:blip")
_V_IMAGEDATA_TAG = ".//{urn:schemas-microsoft-com:vml}imagedata"


def _paragraph_image_part_names(doc, para: Paragraph) -> list[str]:
    """Return image-part names referenced by one paragraph, in document order.

    Modern drawings embed images via ``<a:blip r:embed="rIdX">``; legacy
    VML uses ``<v:imagedata r:id="rIdX">``.  Both are resolved through the
    document part's relationships and filtered to image relationships.
    Duplicate references within the same paragraph are collapsed.
    """
    element = para._element  # type: ignore[attr-defined]
    rel_ids = [
        *(node.get(_R_EMBED_ATTR) for node in element.findall(_A_BLIP_TAG)),
        *(node.get(_R_ID_ATTR) for node in element.findall(_V_IMAGEDATA_TAG)),
    ]
    names: list[str] = []
    for rel_id in rel_ids:
        part = _resolve_image_part(doc, rel_id)
        if part is None:
            continue
        name = str(part.partname)
        if name not in names:
            names.append(name)
    return names


def _resolve_image_part(doc, rel_id: str | None):
    """Resolve an ``r:embed`` / ``r:id`` value to an image package part."""
    if not rel_id:
        return None
    rel = doc.part.rels.get(rel_id)
    if rel is None or rel.reltype not in _IMAGE_RELS:
        return None
    try:
        part = rel.target_part
    except (KeyError, AttributeError):
        return None
    if part is not None and part.blob:
        return part
    return None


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


# Element tags for the two image embed shapes (the constants near
# ``_paragraph_image_part_names`` are xpath strings, not bare tags).
_BLIP_TAG = qn("a:blip")
_VML_IMAGEDATA_TAG = "{urn:schemas-microsoft-com:vml}imagedata"
# Legacy VML copies inside <mc:Fallback> are never rendered by docx-preview
# (it renders the <mc:Choice> branch), so they must not consume an index.
_MC_FALLBACK_TAG = (
    "{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback"
)


def _document_image_part_order(doc) -> list[str]:
    """Body image part names in visual (XML document) order, deduped.

    This is the order the frontend ``image_index`` must index: docx-preview
    emits ``<img>`` nodes in document order, while the package relationship
    (.rels) order follows insertion history and can disagree.
    """
    names: list[str] = []
    seen: set[str] = set()
    for node in doc.element.body.iter():
        if node.tag == _BLIP_TAG:
            rel_id = node.get(_R_EMBED_ATTR)
        elif node.tag == _VML_IMAGEDATA_TAG:
            rel_id = node.get(_R_ID_ATTR)
        else:
            continue
        if not rel_id:
            continue
        if any(ancestor.tag == _MC_FALLBACK_TAG for ancestor in node.iterancestors()):
            continue
        part = _resolve_image_part(doc, rel_id)
        if part is None:
            continue
        name = str(part.partname)
        if name not in seen:
            seen.add(name)
            names.append(name)
    return names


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


def _get_image_engine() -> str | None:
    """Read the configured image detection engine (same source as detection)."""
    try:
        # Shared with the detection pipeline (controller-level helper).
        from controllers.console.raner.ner import get_image_detection_engine

        return get_image_detection_engine()
    except Exception:
        logger.warning("Failed to read image detection engine, falling back to Qwen2-VL")
        return None


def _process_image_part(
    part,
    image_index: int,
    engine: str | None,
    mode: str,
    tenant_id: str,
    mask_mode: str,
    char_rules,
) -> tuple[list[dict], bool]:
    """Detect entities in one image part and burn the mask back into it.

    Returns ``(entity_details, burned)``.  ``entity_details`` carries the
    ``kind:"image"`` / ``image_index`` / ``image_part`` augmentation used
    by persistence and the frontend sidebar; ``burned`` is True only when
    a rewritten image blob was actually written back.
    """
    from internal.image_mask.burn_in import burn_masked_image

    image_url = str(part.partname)
    try:
        entities = _detect_image_entities(part.blob, image_url, engine or "vl", mode, tenant_id)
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
            "image_index": image_index,
            "image_part": image_url,
        }
        for ent in entities
    ]
    try:
        masked_bytes = burn_masked_image(part.blob, entities, mask_mode, char_rules)
    except Exception:
        logger.exception("Image mask burning failed for %s, image left unchanged", image_url)
        return details, False
    if masked_bytes:
        part._blob = masked_bytes
        return details, True
    return details, False


def mask_document(
    doc,
    mode: str,
    tenant_id: str,
    scope_ctx,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple[list[dict], list[dict], int]:
    """Mask text and images of an open python-docx document in place.

    Progress is emitted in **paragraph units**: the loop walks every
    body/table paragraph that has text or an embedded image (pure blank
    paragraphs are skipped without a model call or a progress tick), and
    for each paragraph it

    1. runs the sensitive-info model on the paragraph text (when present), and
    2. detects + burns every image referenced by that paragraph,

    emitting ``progress_cb(done, total)`` only AFTER both are finished.
    This is what keeps the bar honest for image-only documents: an
    image-only paragraph ticks when its OCR/VL call completes — not
    before.

    A paragraph that carries both text and an image counts as exactly one
    unit.  An image part referenced from more than one paragraph is
    processed once (the first paragraph that reaches it).  Image parts
    that are not referenced by any iterated paragraph are appended as
    extra units so no work is ever hidden from the progress total.

    ``should_stop_cb()`` (optional) is polled before every paragraph
    iteration and every orphan image.  When it returns True the function
    raises :class:`MaskingInterruptedError`.

    Returns ``(text_entity_details, image_entity_details, images_masked)``.
    Each text detail is augmented with ``kind:"text"`` and a ``location``;
    each image detail with ``kind:"image"`` / ``image_index`` /
    ``image_part``.
    """
    annotated = [
        item for item in _iter_annotated_paragraphs(doc)
        if _paragraph_has_content(item[0])
    ]

    # Global ordering of image parts — ``image_index`` follows visual
    # document order (the order docx-preview renders <img> nodes in the
    # body), not the .rels insertion order.  Parts present in the package
    # but never referenced from body XML get a stable tail index.
    all_parts = _document_image_parts(doc)
    parts_by_name = {str(part.partname): part for part in all_parts}
    ordered_names = _document_image_part_order(doc)
    ordered = set(ordered_names)
    for part in all_parts:
        name = str(part.partname)
        if name not in ordered:
            ordered.add(name)
            ordered_names.append(name)
    part_order = {name: index for index, name in enumerate(ordered_names)}

    # Resolve every paragraph's referenced image parts up front (cheap XML
    # walk, no model calls) and detect orphan parts that no retained
    # paragraph references.
    paragraph_image_names: list[list[str]] = []
    referenced_names: set[str] = set()
    for para, _idx, _loc in annotated:
        names = _paragraph_image_part_names(doc, para)
        paragraph_image_names.append(names)
        referenced_names.update(names)
    orphan_names = [name for name in part_order if name not in referenced_names]

    total_units = len(annotated) + len(orphan_names)
    if progress_cb is not None:
        progress_cb(0, total_units)

    engine = _get_image_engine()
    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()

    text_details: list[dict] = []
    image_details: list[dict] = []
    processed_parts: set[str] = set()
    images_masked = 0
    done = 0

    def _check_stop() -> None:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during docx masking")

    for (para, paragraph_index, base_location), image_names in zip(annotated, paragraph_image_names):
        _check_stop()
        # 1) text of this paragraph (skipped entirely for image-only ones)
        if _paragraph_has_text(para):
            try:
                entities = _mask_paragraph(para, mode, tenant_id, scope_ctx, char_rules)
            except ModelUnavailableError:
                raise  # Backend down — abort the file (task aborts too).
            except Exception:
                logger.exception("Failed to mask paragraph, skipping it")
                entities = []
            location = {**base_location, "paragraph_index": paragraph_index}
            for ent in entities:
                text_details.append({**ent, "kind": "text", "location": location})

        # 2) images owned by this paragraph — the expensive OCR/VL work.
        #    The progress tick for the paragraph waits until these finish.
        for name in image_names:
            if name in processed_parts:
                continue
            _check_stop()
            processed_parts.add(name)
            details, burned = _process_image_part(
                parts_by_name[name],
                part_order[name],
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

    # Orphan image parts (referenced outside the iterated paragraphs, if
    # any) — each gets its own progress unit.
    for name in orphan_names:
        if name not in processed_parts:
            _check_stop()
            processed_parts.add(name)
            details, burned = _process_image_part(
                parts_by_name[name],
                part_order[name],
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
    ``<原名>_脱敏_<yyyyMMdd_HHmmss>.docx``.
    """
    directory = os.path.dirname(file_path)
    stem = os.path.splitext(os.path.basename(file_path))[0]
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}.docx")


def mask_docx_file(
    file_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple:
    """Mask one docx file **in memory**. Does NOT write to disk — the caller
    is responsible for ``doc.save(output_path)`` once DB state has been
    prepared, so file write and DB commit stay in the same transactional
    boundary (if DB update fails after mask succeeds, no orphan masked file
    is left on disk).

    Never modifies ``file_path``.  Raises :class:`MaskingInterruptedError`
    when ``should_stop_cb`` reports the task was halted mid-mask.  All other
    per-paragraph / per-image failures are logged and skipped.

    ``progress_cb(processed, total)`` (optional) reports progress in
    **paragraph units** — every ``<w:p>`` element that has text or an
    embedded image counts as exactly one unit, regardless of whether it
    carries text-only, image-only, or both.  Pure-blank paragraphs are
    filtered out and skipped entirely (no model call, no progress tick).

    ``should_stop_cb()`` (optional) is polled before every paragraph
    iteration and every orphan image.  When it returns True the function
    raises :class:`MaskingInterruptedError` BEFORE returning, so the caller
    never gets a half-masked document.

    Text detection and image detection/burning for a paragraph happen in
    the same loop iteration, so a tick is emitted only when that
    paragraph's real work is finished — image-only documents no longer
    jump straight to full at the start.

    Returns ``(masked_document, stats_dict)`` where the document is ready
    to be saved and ``stats_dict`` contains:
    ``{"text_entities_count", "image_entities_count", "images_masked_count",
    "text_entities", "image_entities"}``.
    """
    doc = DocxDocument(file_path)

    text_entity_details, image_entity_details, images_masked = mask_document(
        doc, mode, tenant_id, scope_ctx,
        progress_cb=progress_cb,
        should_stop_cb=should_stop_cb,
    )

    # NOTE: no doc.save() here — caller writes the file after DB bookkeeping.
    logger.info(
        "Masked docx in memory %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path,
        len(text_entity_details),
        len(image_entity_details),
        images_masked,
    )
    return doc, {
        "text_entities_count": len(text_entity_details),
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
