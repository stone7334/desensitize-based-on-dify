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

Text pages support two masking styles, selected by the
``pdfblackboxfill`` code-dictionary toggle (settings UI: 文本检测模型设置
→ 文本类脱敏后样式 → PDF文件使用黑框填充):

* **black-box fill (toggle on, factory default)** — the manual equivalent
  of a PDF redaction annotation (remove content + fill; pdfium's native
  redaction API is not available in the bundled binary):

  - every sensitive character in the original text object is overwritten
    in place via ``FPDFText_SetText`` with a same-width blank (full-width
    U+3000 for CJK/wide chars, ASCII space otherwise; width classification
    shared with the docx/xlsx maskers), so the sensitive text is gone from
    the extractable text layer — not searchable, not copyable;
  - a filled black vector rectangle is painted over each line of each
    sensitive span (per-char bboxes unioned per line, slightly padded).
    The black bar makes the visual result independent of the embedded
    subset font's available glyphs — a missing space glyph would render
    an empty box, but it is fully covered;

* **replacement characters (toggle off)** — every sensitive character is
  overwritten in place with the configured full/half-width replacement
  characters (``textmaskfullchar`` / ``textmaskhalfchar``) and no
  rectangle is painted, matching the docx/xlsx look.

Black rectangles are always used on image pages — there they are burned
into the decoded image pixels, regardless of the text-page toggle.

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

from internal.face_mask.processor import is_face_mask_enabled, process_pil_image_inplace
from internal.image_detect import detect_image_entities, get_image_engine
from internal.image_mask.burn_in import char_mask_rects, load_mask_char_rules, parse_mask_char_rule
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    ProgressCallback,
    ProgressCallbackInput,
    ProgressUnitDetail,
    adapt_progress_cb,
    load_batch_max_chars,
    load_batch_split,
    load_pdf_blackbox_enabled,
    load_text_mask_chars,
    pick_mask_char,
    split_text_by_chars,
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


def _local_norm_to_page_norm(
    local_left: float, local_top: float, local_right: float, local_bottom: float,
    bounds: tuple[float, float, float, float],
    page_width: float, page_height: float,
) -> tuple[float, float, float, float]:
    """Map an image-local 0-1000 rect to PAGE-level 0-1000 normalised coords.

    Inverse of :func:`_norm_rect_to_local_pixel` (which maps page-normalised
    rects into an image object's local pixel space). Used so the frontend
    highlight overlay can position embedded-image entities correctly on the
    page render. ``bounds`` is the image object's PDF coords ``(l, b, r, t)``.
    """
    left, bottom, right, top = bounds
    img_w = right - left
    img_h = top - bottom

    # PDF coords from local normalised (origin top-left of the image).
    pdf_x1 = left + (local_left / 1000.0) * img_w
    pdf_x2 = left + (local_right / 1000.0) * img_w
    pdf_y_top = top - (local_top / 1000.0) * img_h
    pdf_y_bottom = top - (local_bottom / 1000.0) * img_h

    # Page-level 0-1000 normalised (origin top-left, as the frontend expects).
    nx1 = pdf_x1 / page_width * 1000.0
    nx2 = pdf_x2 / page_width * 1000.0
    ny1 = (page_height - pdf_y_top) / page_height * 1000.0
    ny2 = (page_height - pdf_y_bottom) / page_height * 1000.0
    return nx1, ny1, nx2, ny2


# ---------------------------------------------------------------------------
# Text-page redaction helpers
# ---------------------------------------------------------------------------

def _get_text_obj_text(obj_raw, textpage_raw) -> str:
    """Read a text object's string via raw FPDFTextObj_GetText (needs textpage).

    Both arguments are raw ctypes handles.
    """
    bufsize = pdfium_c.FPDFTextObj_GetText(obj_raw, textpage_raw, None, 0)
    if bufsize == 0:
        return ""
    buffer = ctypes.create_string_buffer(bufsize)
    buffer_ptr = ctypes.cast(buffer, ctypes.POINTER(pdfium_c.FPDF_WCHAR))
    pdfium_c.FPDFTextObj_GetText(obj_raw, textpage_raw, buffer_ptr, bufsize)
    return buffer.raw[:bufsize - 2].decode("utf-16-le")


def _set_text_obj_text(obj_raw, new_text: str) -> None:
    """Overwrite a text object's text via raw FPDFText_SetText (utf-16le)."""
    encoded = new_text.encode("utf-16-le")
    arr = (ctypes.c_ushort * (len(new_text) + 1)).from_buffer_copy(encoded + b"\x00\x00")
    pdfium_c.FPDFText_SetText(obj_raw, arr)


def _char_bboxes(textpage, count: int) -> list[tuple[float, float, float, float]]:
    """Capture per-char bboxes BEFORE any text object is modified.

    Modifying a text object invalidates the textpage's internal references;
    calling get_charbox afterwards can read freed memory and crash.
    """
    return [textpage.get_charbox(i) for i in range(count)]


# Blank replacements (full-width U+3000 / ASCII space) — same width
# classification as docx/xlsx replacement chars. Spaces exist in virtually
# every embedded font; if a subset font lacks even the space glyph the
# resulting notdef box is fully covered by the burned black rectangle, so
# it can never surface visually.
BLANK_FULL_CHAR = "\u3000"
BLANK_HALF_CHAR = " "
# Extra padding (PDF points) around the merged per-line bbox when burning
# the black rectangle — covers glyph antialiasing and any notdef outline.
TEXT_RECT_PAD_PT = 1.0


def _entity_char_span(
    entity: dict,
    char_rules: dict[str, str | None] | None,
) -> tuple[int, int]:
    """Return the 0-based [lo, hi) char range *within* one entity to mask.

    Resolves the type's ``mask_char_rule`` (settings UI → 模型敏感信息范围
    → 类型编辑 → 图像遮盖字符规则) via ``code`` first (rename-proof), then
    ``entity_type`` (fallback for regex entities / pre-scope-table data).
    No rule / malformed range → mask the whole entity (fail-closed default).
    """
    try:
        ent_start = int(entity["start"])
        ent_end = int(entity["end"])
    except (KeyError, TypeError, ValueError):
        return 0, 0
    ent_len = ent_end - ent_start
    if ent_len <= 0:
        return 0, 0
    if not char_rules:
        return 0, ent_len
    code = entity.get("code")
    etype = entity.get("entity_type")
    rule = char_rules.get(f"code:{code}") if code else None
    if rule is None and etype:
        rule = char_rules.get(f"zh:{etype}")
    parsed = parse_mask_char_rule(rule)
    if parsed is None:
        return 0, ent_len
    start, end = parsed  # 1-based inclusive, negative counts from the end
    lo = (start - 1) if start > 0 else (ent_len + start)
    hi = (end if end > 0 else (ent_len + end + 1)) if end is not None else ent_len
    lo = max(0, min(lo, ent_len))
    hi = max(0, min(hi, ent_len))
    if lo < hi:
        return lo, hi
    # Configured range selects nothing → mask whole entity (fail closed).
    return 0, ent_len


def _sensitive_char_indices(
    entities: list[dict],
    char_rules: dict[str, str | None] | None = None,
) -> set[int]:
    """Absolute page-char indices covered by any detected entity.

    Honors each entity type's ``mask_char_rule`` so only the configured
    character range is masked (e.g. ``1,-2`` keeps the last 2 chars).
    """
    out: set[int] = set()
    for ent in entities:
        start = ent.get("start", 0)
        lo, hi = _entity_char_span(ent, char_rules)
        out.update(range(start + lo, start + hi))
    return out


def _overwrite_text_objects(
    textpage,
    char_count: int,
    sensitive: set[int],
    replace_char: Callable[[str], str],
) -> int:
    """Overwrite sensitive chars via native text-object mapping.

    ``replace_char(original_char)`` returns the character written over one
    sensitive glyph — a same-width blank for black-box mode, or the
    configured replacement character for classic mode.

    Mapping uses ``FPDFText_GetTextObject(textpage, char_index)`` — the
    authoritative object<->char-index relationship. This is required because
    real-world PDFs often emit one text object per glyph and repeat the same
    character many times per page; locating an object by searching its
    (single-char) string in the page text silently matches the wrong
    occurrence.

    Returns the number of text objects rewritten.
    """
    # Native object handle -> page char indices that belong to it.
    groups: dict[int, list[int]] = {}
    handles: dict[int, object] = {}
    for i in range(char_count):
        handle = pdfium_c.FPDFText_GetTextObject(textpage.raw, i)
        if not handle:
            continue  # generated chars (line breaks, …) have no object
        key = ctypes.cast(handle, ctypes.c_void_p).value
        if key not in groups:
            groups[key] = []
            handles[key] = handle
        groups[key].append(i)

    rewritten = 0
    for key, indices in groups.items():
        if not any(i in sensitive for i in indices):
            continue
        handle = handles[key]
        obj_text = _get_text_obj_text(handle, textpage.raw)
        if len(obj_text) != len(indices):
            # Unexpected object/char-index cardinality; leave the glyphs
            # untouched (in black-box mode the rectangle still hides them
            # visually; in replacement mode masking fails safe by leaving
            # the original glyph rather than corrupting the object string).
            logger.warning(
                "pdf text-object char mapping mismatch: obj_len=%s index_len=%s; skipping overwrite for this object",
                len(obj_text), len(indices),
            )
            continue
        chars = list(obj_text)
        for rel, abs_idx in enumerate(indices):
            if abs_idx in sensitive:
                chars[rel] = replace_char(chars[rel])
        _set_text_obj_text(handle, "".join(chars))
        rewritten += 1
    return rewritten


# Boxes on the same line closer than this (PDF points) are treated as one
# continuous redaction bar. Smaller than a CJK glyph width (~font size), so
# adjacent entities merge while entities separated by non-sensitive text do
# not.
ROW_CLUSTER_GAP_PT = 4.0


def _merge_char_boxes_into_rows(
    char_boxes: list[tuple[float, float, float, float]],
) -> list[tuple[float, float, float, float]]:
    """Union per-char bboxes into continuous rects per visual text line.

    Boxes are in PDF coordinates (origin bottom-left, y grows upward).
    Clustering is two-dimensional:

    * same line while y-intervals overlap by at least half of the shorter
      box (tolerates mixed font sizes and baseline jitter);
    * within a line, boxes split into separate clusters when their x gap
      exceeds ``ROW_CLUSTER_GAP_PT`` — so multi-line entities yield one
      rect per line, adjacent entities on the same line merge seamlessly,
      and entities separated by normal text stay independent.
    """
    rows: list[list[list[float]]] = []
    for x0, y0, x1, y1 in char_boxes:
        if x1 <= x0 or y1 <= y0:
            continue
        for clusters in rows:
            anchor = clusters[0]
            overlap = min(y1, anchor[3]) - max(y0, anchor[1])
            if overlap >= 0.5 * min(y1 - y0, anchor[3] - anchor[1]):
                for cluster in clusters:
                    if x0 - cluster[2] <= ROW_CLUSTER_GAP_PT:
                        cluster[0] = min(cluster[0], x0)
                        cluster[1] = min(cluster[1], y0)
                        cluster[2] = max(cluster[2], x1)
                        cluster[3] = max(cluster[3], y1)
                        break
                else:
                    clusters.append([x0, y0, x1, y1])
                break
        else:
            rows.append([[x0, y0, x1, y1]])
    out: list[tuple[float, float, float, float]] = []
    for clusters in rows:
        out.extend(tuple(cluster) for cluster in clusters)  # type: ignore[arg-type]
    return out


def _burn_text_redaction_rects(
    page,
    entities: list[dict],
    char_boxes: list[tuple[float, float, float, float]],
    page_width: float, page_height: float,
    char_rules: dict[str, str | None] | None = None,
) -> int:
    """Paint filled black rectangles over every sensitive span.

    Each entity's masked char range follows its type's ``mask_char_rule``
    (e.g. ``1,-2`` keeps the last 2 chars unmasked). Char boxes of the
    selected ranges are clustered together per line (so multi-line entities
    do not paint one tall box over non-sensitive lines, and adjacent
    entities on the same line form one seamless bar), padded slightly and
    clipped to the page. Rectangles are inserted after the text objects,
    so they paint above the glyphs.
    """
    sensitive_boxes: list[tuple[float, float, float, float]] = []
    for ent in entities:
        es = ent.get("start", 0)
        lo, hi = _entity_char_span(ent, char_rules)
        sensitive_boxes.extend(char_boxes[es + lo : es + hi])

    painted = 0
    for x0, y0, x1, y1 in _merge_char_boxes_into_rows(sensitive_boxes):
        x0 = max(0.0, x0 - TEXT_RECT_PAD_PT)
        y0 = max(0.0, y0 - TEXT_RECT_PAD_PT)
        x1 = min(page_width, x1 + TEXT_RECT_PAD_PT)
        y1 = min(page_height, y1 + TEXT_RECT_PAD_PT)
        rect = pdfium_c.FPDFPageObj_CreateNewRect(x0, y0, x1 - x0, y1 - y0)
        pdfium_c.FPDFPageObj_SetFillColor(rect, 0, 0, 0, 255)
        pdfium_c.FPDFPath_SetDrawMode(rect, pdfium_c.FPDF_FILLMODE_ALTERNATE, 0)
        # InsertObject takes ownership of the raw rect; it must stay a bare
        # ctypes handle (no high-level wrapper with .page set) or insert_obj
        # rejects it as already belonging to a page.
        pdfium_c.FPDFPage_InsertObject(page.raw, rect)
        painted += 1
    if painted:
        page.gen_content()
    return painted


def mask_pdf_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[PdfMaskedOutput, dict]:
    """Mask one PDF in memory. See module docstring for the flow.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  Contract
    mirrors ``internal.docx_mask.masker.mask_docx_file``: does not write
    to disk, raises :class:`MaskingInterruptedError` on halt and lets
    detection failures propagate as :class:`MaskingDetectionError`.
    """
    import io as _io
    if isinstance(file_path, bytes):
        _src = _io.BytesIO(file_path)
    elif isinstance(file_path, _io.IOBase):
        _src = file_path
    else:
        _src = file_path
    try:
        pdf = pdfium.PdfDocument(_src)
        page_count = len(pdf)
    except pdfium.PdfiumError as exc:
        raise MaskingDetectionError("无法打开 PDF（可能已加密或已损坏）") from exc
    if page_count == 0:
        raise MaskingDetectionError("PDF 没有任何页面")

    pages = [pdf[i] for i in range(page_count)]

    image_engine = get_image_engine()
    text_entity_details: list[dict] = []
    image_entity_details: list[dict] = []
    images_masked = 0

    # Per-type character-range mask rule ("图像遮盖字符规则") — applies to
    # both text pages and image (scanned) pages uniformly, regardless of
    # the PDF's page content type.
    char_rules = load_mask_char_rules()
    # 人像检测开关（默认关闭）：开启时在每张图片涂抹黑块后追加人脸马赛克
    face_mask_enabled = is_face_mask_enabled()

    # Progress unit counting mirrors docx_mask: total = text-page batches
    # (one per text page) + image objects (embedded images on text pages,
    # one unit each) + scanned pages (one unit each). A text page that also
    # contains embedded pictures therefore contributes 1 + N units.
    total_units = 0
    has_text_page = False
    for page in pages:
        if _page_text_char_count(page) >= IMAGE_PAGE_TEXT_CHAR_THRESHOLD:
            has_text_page = True
            embedded = len(list(
                page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE], max_depth=1)
            ))
            total_units += 1 + embedded
        else:
            total_units += 1
    if total_units == 0:
        total_units = 1

    # Text-page settings are loaded ONCE per file (not per page) so a
    # mid-task settings change cannot make different pages of the same
    # file disagree on batching or mask style. Files without any text page
    # never touch these loaders.
    if has_text_page:
        batch_split = load_batch_split()
        batch_max_chars = load_batch_max_chars()
        pdf_blackbox = load_pdf_blackbox_enabled()
        # Classic replacement chars are only needed (and only strictly
        # validated) when black-box mode is off — mirrors the previous
        # per-page lazy load.
        mask_chars = None if pdf_blackbox else load_text_mask_chars()

    done = 0
    report_progress = adapt_progress_cb(progress_cb)
    if report_progress is not None:
        report_progress(done, total_units, None)

    for page_index, page in enumerate(pages):
        if should_stop_cb and should_stop_cb():
            raise MaskingInterruptedError

        text_char_count = _page_text_char_count(page)
        is_text_page = text_char_count >= IMAGE_PAGE_TEXT_CHAR_THRESHOLD

        if is_text_page:
            done, embedded_masked = _mask_text_page(
                pdf, page, page_index, tenant_id, mode, scope_ctx,
                text_entity_details, image_engine, image_entity_details,
                char_rules, batch_split, batch_max_chars, pdf_blackbox,
                mask_chars, report_progress, done, total_units, face_mask_enabled,
            )
            images_masked += embedded_masked
        else:
            done, images_masked = _mask_image_page(
                pdf, page, page_index, tenant_id, mode,
                image_engine, image_entity_details, images_masked,
                char_rules, report_progress, done, total_units, face_mask_enabled,
            )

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
    engine,
    image_entity_details: list[dict],
    char_rules: dict[str, str | None] | None,
    batch_split: bool,
    batch_max_chars: int,
    pdf_blackbox: bool,
    mask_chars: tuple[str, str] | None,
    progress_cb: ProgressCallback | None,
    done: int,
    total_units: int,
    face_mask_enabled: bool,
) -> tuple[int, int]:
    """Detect + redact sensitive text on a text page.

    Two styles per the ``pdfblackboxfill`` setting: black-box fill (blank
    overwrite + black rectangle, font-independent) or classic in-place
    replacement with the configured full/half-width characters. All four
    settings (batch_split / batch_max_chars / pdf_blackbox / mask_chars)
    are loaded once per file by the caller.

    In addition to the text layer, any image objects embedded in the page
    (e.g. an ID-card screenshot pasted into a text PDF) are decoded, run
    through the image detection pipeline, and masked — so embedded pictures
    are never left unredacted on a text page.

    Returns ``(done, images_masked)`` — the updated progress counter and
    the number of embedded image objects actually painted black.
    """
    textpage = page.get_textpage()
    page_text = textpage.get_text_range() or ""
    page_width, page_height = page.get_size()

    # Text-page detection honours the same batch settings as docx (settings
    # UI → 文本检测模型设置 → 段落分批送检): when the page text exceeds the
    # per-batch char cap it is split on soft boundaries and each slice is
    # sent to the model independently; detected entity offsets are shifted
    # back to absolute page offsets so the rest of the redaction pipeline
    # is unchanged.
    entities: list[dict] = []
    if page_text.strip():
        if batch_split and len(page_text) > batch_max_chars:
            for slice_start, slice_end in split_text_by_chars(page_text, batch_max_chars):
                slice_text = page_text[slice_start:slice_end]
                slice_entities = get_all_sensitive_info(
                    slice_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx,
                )
                for ent in slice_entities:
                    ent = dict(ent)
                    ent["start"] = int(ent.get("start", 0)) + slice_start
                    ent["end"] = int(ent.get("end", 0)) + slice_start
                    entities.append(ent)
        else:
            entities = get_all_sensitive_info(
                page_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx,
            )

    # Capture ALL char bboxes before modifying any text object: modifying a
    # text object invalidates the textpage's internal references. The bboxes
    # drive both the burned black bars and the frontend highlight details.
    if entities:
        char_boxes = _char_bboxes(textpage, len(page_text))

        # Per-type character-range mask rule ("图像遮盖字符规则") — applies to
        # both black-box and replacement-char modes on text pages.
        sensitive_indices = _sensitive_char_indices(entities, char_rules)
        if pdf_blackbox:
            # Black-box mode: wipe the sensitive glyphs with same-width blanks
            # (preserving font, size and layout), then burn black rectangles
            # over the spans — the visual result is independent of embedded
            # subset fonts, and the text layer no longer contains the glyphs.
            _overwrite_text_objects(
                textpage,
                len(page_text),
                sensitive_indices,
                lambda ch: pick_mask_char(ch, BLANK_FULL_CHAR, BLANK_HALF_CHAR),
            )
            page.gen_content()
            _burn_text_redaction_rects(page, entities, char_boxes, page_width, page_height, char_rules)
        else:
            # Classic mode: overwrite in place with the configured replacement
            # characters; no rectangle is painted (docx/xlsx look).
            # mask_chars is guaranteed non-None by the caller in classic mode.
            full_char, half_char = mask_chars  # type: ignore[misc]
            _overwrite_text_objects(
                textpage,
                len(page_text),
                sensitive_indices,
                lambda ch: pick_mask_char(ch, full_char, half_char),
            )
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
            # Some PDFs park zero-width chars (e.g. spaces) at degenerate
            # point boxes far outside the visible text run (x0==x1 at the
            # right margin); unioning them would stretch the preview
            # highlight well past the entity text. They render nothing, so
            # drop them from the union.
            visible_boxes = [b for b in boxes if b[2] > b[0] and b[3] > b[1]]
            if visible_boxes:
                boxes = visible_boxes
            if boxes:
                nx0 = min(b[0] for b in boxes) / page_width * 1000
                ny0 = min(b[1] for b in boxes) / page_height * 1000
                nx1 = max(b[2] for b in boxes) / page_width * 1000
                ny1 = max(b[3] for b in boxes) / page_height * 1000
                detail["image_bbox"] = [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]]
            entity_details.append(detail)

    # Text-layer redaction counts as one progress unit (analogous to one
    # text batch in docx_mask).
    done += 1
    if progress_cb:
        detail: ProgressUnitDetail = {
            "unit_kind": "page",
            "chars": len(page_text),
            "unit_start": page_index + 1,
            "unit_end": page_index + 1,
            "unit_count": 1,
        }
        progress_cb(done, total_units, detail)

    # Mask any image objects embedded in this text page (e.g. a scanned ID
    # card pasted into a text-based PDF). Each image object is decoded and
    # detected independently — the text-layer NER cannot see picture pixels.
    done, embedded_masked = _mask_embedded_images(
        pdf, page, page_index, tenant_id, mode, engine,
        image_entity_details, char_rules,
        progress_cb, done, total_units, face_mask_enabled,
    )
    return done, embedded_masked


def _mask_image_page(
    pdf, page, page_index: int, tenant_id: str, mode: str,
    engine, entity_details: list[dict], images_masked: int,
    char_rules: dict[str, str | None] | None,
    progress_cb: ProgressCallback | None,
    done: int,
    total_units: int,
    face_mask_enabled: bool,
) -> tuple[int, int]:
    """Detect + redact sensitive content on an image (scanned) page.

    Returns ``(done, images_masked)``.
    """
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
                # Apply the per-type mask_char_rule so only the configured
                # character range is blacked out (e.g. "1,-2" keeps the last
                # 2 chars visible). When char boxes are unavailable the
                # whole-entity fallback box is used as-is.
                lo, hi = _entity_char_span(entity, char_rules)
                if entity.get("image_char_bboxes"):
                    char_boxes = char_boxes[lo:hi]
                if char_boxes:
                    local_boxes.extend(char_boxes)
                    page_entities_used[entity_index] = True

        if not local_boxes and not face_mask_enabled:
            continue

        if pixel_image.mode != "RGB":
            pixel_image = pixel_image.convert("RGB")
        from PIL import ImageDraw

        draw = ImageDraw.Draw(pixel_image)
        for box in local_boxes:
            draw.rectangle(box, fill="black")

        # 涂抹黑块后紧跟人脸检测+马赛克（可选，默认关闭）：
        # 无敏感命中但有人脸时同样回写替换图片对象。
        # 扫描型 PDF 的整页位图里人脸占比很小，BlazeFace 单跑会漏检或
        # 在文字区产生大尺寸虚警；长边 > 640px 时改走分块检测，与
        # docx 嵌入图的检测效果对齐。
        face_touched = False
        if face_mask_enabled:
            face_touched = process_pil_image_inplace(pixel_image, tiled=max(pixel_image.size) > 640)

        if local_boxes or face_touched:
            new_bitmap = pdfium.PdfBitmap.from_pil(pixel_image)
            new_image = pdfium.PdfImage.new(pdf)
            new_image.set_bitmap(new_bitmap, pages=None)
            new_image.set_matrix(image_object.get_matrix())

            page.remove_obj(image_object)
            page.insert_obj(new_image)
            page.gen_content()
        if local_boxes:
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

    done += 1
    if progress_cb:
        page_detail: ProgressUnitDetail = {
            "unit_kind": "page",
            "unit_start": page_index + 1,
            "unit_end": page_index + 1,
            "unit_count": 1,
        }
        progress_cb(done, total_units, page_detail)
    return done, images_masked


def _mask_embedded_images(
    pdf, page, page_index: int, tenant_id: str, mode: str,
    engine, entity_details: list[dict],
    char_rules: dict[str, str | None] | None,
    progress_cb: ProgressCallback | None,
    done: int,
    total_units: int,
    face_mask_enabled: bool,
) -> tuple[int, int]:
    """Mask image objects embedded in a text page.

    Unlike :func:`_mask_image_page` (which renders the whole scanned page
    for detection), each image object is decoded at its native resolution
    and detected independently — a text page's own text layer must not be
    OCR'd again, and an embedded picture (e.g. a pasted ID-card scan) is
    the only thing that needs pixel-level masking here.

    Returns ``(done, images_masked)``.
    """
    image_objects = list(page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE], max_depth=1))
    if not image_objects:
        return done, 0

    images_masked = 0

    for image_object in image_objects:
        # Every embedded image is one progress unit (mirrors docx orphan
        # image counting), regardless of whether it yields entities.
        done += 1

        bitmap = image_object.get_bitmap(render=False)
        if bitmap is None:
            bitmap = image_object.get_bitmap(render=True)
        if bitmap is None:
            if progress_cb:
                progress_cb(done, total_units, {"unit_kind": "image"})
            continue

        pixel_image = bitmap.to_pil()
        pixel_width, pixel_height = pixel_image.size

        buffer = io.BytesIO()
        pixel_image.save(buffer, format="PNG")
        entities = detect_image_entities(
            buffer.getvalue(),
            f"page:{page_index + 1}",
            engine or "vl",
            mode,
            tenant_id,
        )

        local_boxes: list[tuple[int, int, int, int]] = []
        if entities:
            bounds = image_object.get_bounds()
            page_width, page_height = page.get_size()
            # Entities without any bbox (OCR row-alignment failed, e.g.
            # multi-row entities) are skipped for drawing — same convention
            # as ``_mask_image_page`` and ``burn_in._entity_polygon``.
            #
            # Detection ran on THIS decoded image, so bboxes are already
            # 0-1000 normalised in IMAGE-LOCAL space: scale directly to
            # pixels, mirroring ``burn_in.burn_masked_image`` for docx.
            # ``_norm_rect_to_local_pixel`` must NOT be used here — it maps
            # PAGE-normalised boxes (scan-page detection) into an image
            # object's local space, which would misplace the boxes.
            for entity in entities:
                if not (entity.get("image_char_bboxes") or entity.get("image_bbox")):
                    continue
                # Same rect selection as docx: per-char merged rect honouring
                # the type's mask_char_rule; falls back to the whole entity
                # bbox when no char data is available (fail-closed).
                norm_rects = char_mask_rects(entity, char_rules)
                if norm_rects is None:
                    try:
                        left, top, right, bottom = _bbox_extents(entity)
                    except MaskingDetectionError:
                        continue
                    norm_rects = [[left, top, right, bottom]]
                for x1, y1, x2, y2 in norm_rects:
                    local_boxes.append((
                        int(round(x1 / 1000.0 * pixel_width)),
                        int(round(y1 / 1000.0 * pixel_height)),
                        int(round(x2 / 1000.0 * pixel_width)),
                        int(round(y2 / 1000.0 * pixel_height)),
                    ))

        if local_boxes:
            if pixel_image.mode != "RGB":
                pixel_image = pixel_image.convert("RGB")
            from PIL import ImageDraw

            draw = ImageDraw.Draw(pixel_image)
            for box in local_boxes:
                draw.rectangle(box, fill="black")

        # 涂抹黑块后紧跟人脸检测+马赛克（可选，默认关闭）：
        # 无敏感命中但有人脸时同样回写替换图片对象。
        # 嵌入图若本身较大（如整页扫描嵌入图），人脸占比同样偏小，
        # 长边 > 640px 时走分块检测；小图保持单跑，行为与 docx 一致。
        face_touched = False
        if face_mask_enabled:
            if pixel_image.mode != "RGB":
                pixel_image = pixel_image.convert("RGB")
            face_touched = process_pil_image_inplace(pixel_image, tiled=max(pixel_image.size) > 640)

        if local_boxes or face_touched:
            new_bitmap = pdfium.PdfBitmap.from_pil(pixel_image)
            new_image = pdfium.PdfImage.new(pdf)
            new_image.set_bitmap(new_bitmap, pages=None)
            new_image.set_matrix(image_object.get_matrix())
            page.remove_obj(image_object)
            page.insert_obj(new_image)
            page.gen_content()
        if local_boxes:
            images_masked += 1

        for entity in entities:
            detail = dict(entity)
            detail["kind"] = "image"
            detail["image_index"] = page_index
            detail["image_part"] = f"page:{page_index + 1}"
            detail["image_url"] = f"page:{page_index + 1}"
            # Highlight bbox uses the SAME rect as the actual black fill
            # (mask_char_rule selected range), so the preview overlay
            # matches what is painted on the PDF. Coordinates are then
            # converted from image-local 0-1000 to page-level 0-1000 so
            # the frontend overlay aligns with the page render.
            if not (entity.get("image_char_bboxes") or entity.get("image_bbox")):
                entity_details.append(detail)
                continue
            norm_rects = char_mask_rects(entity, char_rules)
            if norm_rects is None:
                try:
                    left, top, right, bottom = _bbox_extents(entity)
                except MaskingDetectionError:
                    entity_details.append(detail)
                    continue
                norm_rects = [[left, top, right, bottom]]
            page_rects = [
                _local_norm_to_page_norm(x1, y1, x2, y2, bounds, page_width, page_height)
                for x1, y1, x2, y2 in norm_rects
            ]
            xs = [pr[0] for pr in page_rects] + [pr[2] for pr in page_rects]
            ys = [pr[1] for pr in page_rects] + [pr[3] for pr in page_rects]
            nx0, ny0, nx1, ny1 = min(xs), min(ys), max(xs), max(ys)
            detail["image_bbox"] = [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]]
            entity_details.append(detail)

        if progress_cb:
            progress_cb(done, total_units, {"unit_kind": "image"})

    return done, images_masked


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
