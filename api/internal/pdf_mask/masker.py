"""Mask image-based (scanned) and text-based PDF files via the PDFium object tree.

Two page types are handled:

**Image pages** (all-image / scanned): every page is classified by its
extractable text length; pages below the threshold are treated as image
pages. Each image *object* is decoded at its native resolution, the
intersecting entity boxes are painted black, and the object is replaced in
the page tree — the original image bytes no longer exist in the output.

**Text pages** (real text layer): the page text is extracted and run through
the same NER pipeline used for docx (``get_all_sensitive_info``), which
returns entity ``start``/``end`` character offsets. Those offsets map onto
per-character bounding boxes from the textpage.

For redaction of text pages we modify the original text objects in place
via ``FPDFText_SetText``:

* every sensitive character is overwritten in the content stream with the
  configured replacement character (read strictly from ``code_dictionary``
  via ``internal.masking_common.load_text_mask_chars`` — one char for
  CJK/full-width characters, one for half-width; no in-memory default), so
  the sensitive text is gone — not extractable, not copyable;
* the original font, size and positioning are untouched, which works for
  both the 14 standard fonts and embedded CJK fonts.

Text pages are replacement-only: **no black rectangles are drawn** — the
masked page reads like ordinary text with the sensitive spans replaced
(blank when the configured char is a space).  Black rectangles are used
only on image (scanned) pages and on embedded images, where there is no
text object whose content can be overwritten.

The returned :class:`PdfMaskedOutput` follows the same ``.save(path)``
contract as the docx/xlsx masked objects.
"""

import ctypes
import io
import logging
import os
from collections.abc import Callable

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

from internal.image_detect import detect_image_entities, get_image_engine
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    load_text_mask_chars,
    pick_mask_char,
)
from internal.raner_local.raner_infer import get_all_sensitive_info
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

# Pages with fewer non-whitespace text characters than this are treated as
# image pages (real text pages contain hundreds of characters).
IMAGE_PAGE_TEXT_CHAR_THRESHOLD = 20
# Detection input render scale (same idea as the docx image path: 2x keeps the
# text legible for the model while staying cheap).
DETECTION_RENDER_SCALE = 2.0


class PdfMaskedOutput:
    """Saveable wrapper around a modified in-memory PDFium document."""

    def __init__(self, pdf: pdfium.PdfDocument):
        self._pdf = pdf

    def save(self, path: str) -> None:
        self._pdf.save(path)


def build_masked_output_path(file_path: str) -> str:
    """``<原名>_脱敏_<yyyyMMdd_HHmmss>.pdf`` (same convention as docx/xlsx)."""
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


def _page_text_char_count(page: pdfium.PdfPage) -> int:
    textpage = page.get_textpage()
    text = textpage.get_text_range() or ""
    return len("".join(text.split()))


def _bbox_extents(entity: dict) -> tuple[float, float, float, float]:
    """Normalised (0..1000) bbox extents of a detection entity.

    Handles two ``image_bbox`` formats:
    - Flat ``[x1, y1, x2, y2]`` (Qwen2-VL output)
    - Four-point polygon ``[[x,y] × 4]`` (PP-OCR output)
    """
    quad = entity.get("image_bbox")
    if not quad:
        raise MaskingDetectionError("Image entity is missing image_bbox")
    if isinstance(quad[0], (list, tuple)):
        xs = [p[0] for p in quad]
        ys = [p[1] for p in quad]
        return min(xs), min(ys), max(xs), max(ys)
    # Flat [x1, y1, x2, y2]
    return float(quad[0]), float(quad[1]), float(quad[2]), float(quad[3])


def _norm_rect_to_local_pixel(
    norm_left: float, norm_top: float, norm_right: float, norm_bottom: float,
    bounds: tuple[float, float, float, float],
    page_width: float, page_height: float,
    pixel_width: int, pixel_height: int,
) -> tuple[int, int, int, int] | None:
    """Map a 0-1000 normalised rect to image-object-local pixel coordinates.

    Returns ``None`` when the rect doesn't overlap the image object.
    """
    left, bottom, right, top = bounds
    img_left = left / page_width
    img_right = right / page_width
    img_top = 1 - top / page_height
    img_bottom = 1 - bottom / page_height

    nl = norm_left / 1000
    nr = norm_right / 1000
    nt = norm_top / 1000
    nb = norm_bottom / 1000

    if nr <= img_left or nl >= img_right or nb <= img_top or nt >= img_bottom:
        return None

    return (
        int(round((nl - img_left) / (img_right - img_left) * pixel_width)),
        int(round((nt - img_top) / (img_bottom - img_top) * pixel_height)),
        int(round((nr - img_left) / (img_right - img_left) * pixel_width)),
        int(round((nb - img_top) / (img_bottom - img_top) * pixel_height)),
    )


# ---------------------------------------------------------------------------
# Text-page redaction helpers
# ---------------------------------------------------------------------------

def _get_text_obj_text(text_obj: pdfium.PdfTextObj, textpage) -> str:
    """Read a text object's string via raw FPDFTextObj_GetText (needs textpage)."""
    bufsize = pdfium_c.FPDFTextObj_GetText(text_obj.raw, textpage.raw, None, 0)
    if bufsize == 0:
        return ""
    buffer = ctypes.create_string_buffer(bufsize)
    buffer_ptr = ctypes.cast(buffer, ctypes.POINTER(pdfium_c.FPDF_WCHAR))
    pdfium_c.FPDFTextObj_GetText(text_obj.raw, textpage.raw, buffer_ptr, bufsize)
    return buffer.raw[:bufsize - 2].decode("utf-16-le")


def _set_text_obj_text(text_obj: pdfium.PdfTextObj, new_text: str) -> None:
    """Overwrite a text object's text via raw FPDFText_SetText (utf-16le)."""
    encoded = new_text.encode("utf-16-le")
    arr = (ctypes.c_ushort * (len(new_text) + 1)).from_buffer_copy(encoded + b"\x00\x00")
    pdfium_c.FPDFText_SetText(text_obj.raw, arr)


def _char_bboxes(textpage, count: int) -> list[tuple[float, float, float, float]]:
    """Capture per-char bboxes BEFORE any text object is modified.

    Modifying a text object invalidates the textpage's internal references;
    calling get_charbox afterwards can read freed memory and crash.
    """
    return [textpage.get_charbox(i) for i in range(count)]


def _text_object_char_range(text_obj, textpage, full_text: str) -> tuple[int, int]:
    """Return the [start, end) char indices of ``text_obj`` within ``full_text``.

    PDFium concatenates text objects in content-stream order; we locate the
    object's text by searching for it in the full page text.
    """
    obj_text = _get_text_obj_text(text_obj, textpage)
    if not obj_text:
        return 0, 0
    idx = full_text.find(obj_text)
    if idx >= 0:
        return idx, idx + len(obj_text)
    stripped = obj_text.strip()
    if not stripped:
        return 0, 0
    idx = full_text.find(stripped)
    if idx < 0:
        return 0, 0
    return idx, idx + len(stripped)


def _entities_overlapping(
    entities: list[dict], obj_start: int, obj_end: int
) -> list[tuple[int, int, dict]]:
    """Entities whose char range overlaps [obj_start, obj_end)."""
    out = []
    for ent in entities:
        es = ent.get("start", 0)
        ee = ent.get("end", es)
        if ee > obj_start and es < obj_end:
            out.append((es, ee, ent))
    return out


def _redact_text_object(
    text_obj, textpage, full_text: str,
    entities: list[dict],
    mask_chars: tuple[str, str],
) -> None:
    """Overwrite sensitive spans within a text object **in-place**.

    This modifies the original text object's string directly: sensitive
    characters are replaced with the configured replacement characters
    (``mask_chars`` = full-width char, half-width char, loaded from
    ``code_dictionary``; width classification is shared with the docx/xlsx
    maskers).  The original font, size and positioning remain untouched,
    so embedded CJK fonts work seamlessly.

    Replacement-only — no black rectangle is painted (text pages read like
    ordinary masked text; black rectangles are reserved for image pages
    and embedded images).
    """
    obj_start, obj_end = _text_object_char_range(text_obj, textpage, full_text)
    if obj_end <= obj_start:
        return

    overlapping = _entities_overlapping(entities, obj_start, obj_end)
    if not overlapping:
        return

    # Sensitive ranges clamped to this object.
    sens_ranges = [(max(es, obj_start), min(ee, obj_end)) for es, ee, _ in overlapping]

    # Build replacement string: sensitive chars → configured replacement
    # character (same width classification as docx/xlsx).
    full_char, half_char = mask_chars
    obj_text = full_text[obj_start:obj_end]
    chars = list(obj_text)
    for i in range(len(chars)):
        abs_idx = obj_start + i
        is_sensitive = any(ss <= abs_idx < se for ss, se in sens_ranges)
        if is_sensitive:
            chars[i] = pick_mask_char(chars[i], full_char, half_char)
    replacement = "".join(chars)

    # Write back — preserves font, size, and positioning of the original object.
    _set_text_obj_text(text_obj, replacement)


def mask_pdf_file(
    file_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple[PdfMaskedOutput, dict]:
    """Mask one PDF in memory. See module docstring for the flow.

    Contract mirrors ``internal.docx_mask.masker.mask_docx_file``: does not
    write to disk, raises :class:`MaskingInterruptedError` on halt and lets
    detection failures propagate as :class:`MaskingDetectionError`.
    """
    try:
        pdf = pdfium.PdfDocument(file_path)
        page_count = len(pdf)
    except pdfium.PdfiumError as exc:
        raise MaskingDetectionError("无法打开 PDF（可能已加密或已损坏）") from exc
    if page_count == 0:
        raise MaskingDetectionError("PDF 没有任何页面")

    pages = [pdf[i] for i in range(page_count)]

    # Strictly configured text replacement characters (code_dictionary);
    # raises TextMaskConfigError when missing/invalid — the file is marked
    # FAILED rather than masked with an arbitrary character.
    mask_chars = load_text_mask_chars()

    image_engine = get_image_engine()
    text_entity_details: list[dict] = []
    image_entity_details: list[dict] = []
    images_masked = 0

    for page_index, page in enumerate(pages):
        if should_stop_cb and should_stop_cb():
            raise MaskingInterruptedError

        text_char_count = _page_text_char_count(page)
        is_text_page = text_char_count >= IMAGE_PAGE_TEXT_CHAR_THRESHOLD

        if is_text_page:
            _mask_text_page(
                pdf, page, page_index, tenant_id, mode, scope_ctx,
                text_entity_details, mask_chars,
            )
        else:
            images_masked = _mask_image_page(
                pdf, page, page_index, tenant_id, mode,
                image_engine, image_entity_details, images_masked,
            )

        if progress_cb:
            progress_cb(page_index + 1, page_count)

    stats = {
        "text_entities_count": len(text_entity_details),
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
    return PdfMaskedOutput(pdf), stats


def _mask_text_page(
    pdf, page, page_index: int, tenant_id: str, mode: str, scope_ctx,
    entity_details: list[dict],
    mask_chars: tuple[str, str],
) -> None:
    """Detect + redact sensitive text on a text page.

    ``mask_chars`` is the configured ``(full-width, half-width)``
    replacement tuple passed through to each text-object redaction.
    """
    textpage = page.get_textpage()
    page_text = textpage.get_text_range() or ""
    page_width, page_height = page.get_size()

    if not page_text.strip():
        return

    entities = get_all_sensitive_info(page_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    if not entities:
        return

    # Capture ALL char bboxes before modifying any text object. The bboxes
    # are used only for the frontend highlight details — text pages are
    # replacement-only and paint no black rectangles.
    char_boxes = _char_bboxes(textpage, len(page_text))

    text_objects = [o for o in page.get_objects() if isinstance(o, pdfium.PdfTextObj)]

    # In-place overwrite works for ALL fonts (standard and CJK embedded):
    # sensitive chars are overwritten with the configured replacement
    # characters, preserving the original font, size, and layout.
    for text_obj in text_objects:
        _redact_text_object(text_obj, textpage, page_text, entities, mask_chars)
    page.gen_content()

    # Record entity details for the frontend highlight sidebar.
    for ent in entities:
        detail = dict(ent)
        detail["kind"] = "text"
        detail["image_index"] = page_index
        detail["image_part"] = f"page:{page_index + 1}"
        detail["image_url"] = f"page:{page_index + 1}"
        # Include a normalised (0..1000) bbox quad so the frontend can render
        # the highlight exactly like an image entity.
        es = ent.get("start", 0)
        ee = ent.get("end", es)
        boxes = char_boxes[es:ee]
        if boxes:
            nx0 = min(b[0] for b in boxes) / page_width * 1000
            ny0 = min(b[1] for b in boxes) / page_height * 1000
            nx1 = max(b[2] for b in boxes) / page_width * 1000
            ny1 = max(b[3] for b in boxes) / page_height * 1000
            detail["image_bbox"] = [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]]
        entity_details.append(detail)


def _mask_image_page(
    pdf, page, page_index: int, tenant_id: str, mode: str,
    engine, entity_details: list[dict], images_masked: int,
) -> int:
    """Detect + redact sensitive content on an image (scanned) page."""
    image_objects = list(page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE], max_depth=1))
    if not image_objects:
        raise MaskingDetectionError(f"第 {page_index + 1} 页不含图像对象，无法按图片型 PDF 处理")

    rendered = page.render(scale=DETECTION_RENDER_SCALE).to_pil()
    buffer = io.BytesIO()
    rendered.save(buffer, format="PNG")
    page_png_bytes = buffer.getvalue()

    entities = detect_image_entities(
        page_png_bytes,
        f"page:{page_index + 1}",
        engine or "vl",
        mode,
        tenant_id,
    )

    page_width, page_height = page.get_size()
    # Entities without any bbox (OCR row-alignment failed, e.g. multi-row
    # entities) are intentionally NOT drawn — same convention as
    # ``burn_in._entity_polygon`` returning None. They are still listed in
    # entity_details so the frontend can show them, but they don't count
    # toward the coverage check below.
    drawable_indices = [
        i for i, e in enumerate(entities)
        if e.get("image_char_bboxes") or e.get("image_bbox")
    ]
    page_entities_used = dict.fromkeys(drawable_indices, False)

    for image_object in image_objects:
        bitmap = image_object.get_bitmap(render=False)
        if bitmap is None:
            bitmap = image_object.get_bitmap(render=True)
        if bitmap is None:
            raise MaskingDetectionError(f"第 {page_index + 1} 页图像对象无法解码")

        pixel_image = bitmap.to_pil()
        pixel_width, pixel_height = pixel_image.size
        bounds = image_object.get_bounds()

        local_boxes: list[tuple[int, int, int, int]] = []
        for entity_index in drawable_indices:
            entity = entities[entity_index]
            char_boxes = _entity_local_char_boxes(
                entity, bounds, page_width, page_height, pixel_width, pixel_height,
            )
            if char_boxes:
                local_boxes.extend(char_boxes)
                page_entities_used[entity_index] = True

        if not local_boxes:
            continue

        if pixel_image.mode != "RGB":
            pixel_image = pixel_image.convert("RGB")
        from PIL import ImageDraw

        draw = ImageDraw.Draw(pixel_image)
        for box in local_boxes:
            draw.rectangle(box, fill="black")

        new_bitmap = pdfium.PdfBitmap.from_pil(pixel_image)
        new_image = pdfium.PdfImage.new(pdf)
        new_image.set_bitmap(new_bitmap, pages=None)
        new_image.set_matrix(image_object.get_matrix())

        page.remove_obj(image_object)
        page.insert_obj(new_image)
        page.gen_content()
        images_masked += 1

    if not all(page_entities_used.values()):
        uncovered = [
            entities[i].get("entity_text") or entities[i].get("text")
            for i, used in page_entities_used.items()
            if not used
        ]
        raise MaskingDetectionError(
            f"第 {page_index + 1} 页存在无法映射到图像对象的敏感实体，暂不支持：{uncovered}"
        )

    for entity in entities:
        detail = dict(entity)
        detail["kind"] = "image"
        detail["image_index"] = page_index
        detail["image_part"] = f"page:{page_index + 1}"
        detail["image_url"] = f"page:{page_index + 1}"
        # When per-char bboxes exist, override the row-level image_bbox with
        # the tight axis-aligned rect of all char boxes so the frontend
        # highlight matches the actual redacted area, not the whole OCR row.
        char_bboxes = entity.get("image_char_bboxes")
        if char_bboxes:
            xs = [cb[0] for cb in char_bboxes] + [cb[2] for cb in char_bboxes]
            ys = [cb[1] for cb in char_bboxes] + [cb[3] for cb in char_bboxes]
            nx0, ny0, nx1, ny1 = min(xs), min(ys), max(xs), max(ys)
            detail["image_bbox"] = [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]]
        entity_details.append(detail)

    return images_masked


def _entity_local_box(
    entity: dict,
    bounds: tuple[float, float, float, float],
    page_width: float,
    page_height: float,
    pixel_width: int,
    pixel_height: int,
) -> tuple[int, int, int, int] | None:
    """Entity bbox mapped onto one image object's local pixel coordinates."""
    ent_left, ent_top, ent_right, ent_bottom = _bbox_extents(entity)
    return _norm_rect_to_local_pixel(
        ent_left, ent_top, ent_right, ent_bottom,
        bounds, page_width, page_height, pixel_width, pixel_height,
    )


def _entity_local_char_boxes(
    entity: dict,
    bounds: tuple[float, float, float, float],
    page_width: float,
    page_height: float,
    pixel_width: int,
    pixel_height: int,
) -> list[tuple[int, int, int, int]]:
    """Per-character bboxes mapped to image-local pixel coordinates.

    Uses ``image_char_bboxes`` (OCR per-char boxes) when available;
    falls back to the overall ``image_bbox`` otherwise.
    """
    char_bboxes = entity.get("image_char_bboxes")
    if char_bboxes:
        boxes: list[tuple[int, int, int, int]] = []
        for cb in char_bboxes:
            local = _norm_rect_to_local_pixel(
                cb[0], cb[1], cb[2], cb[3],
                bounds, page_width, page_height, pixel_width, pixel_height,
            )
            if local is not None:
                boxes.append(local)
        return boxes
    # Fallback: single box from overall image_bbox.
    local = _entity_local_box(entity, bounds, page_width, page_height, pixel_width, pixel_height)
    return [local] if local else []
