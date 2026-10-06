import ctypes
import os

import numpy as np
import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
import pytest
from PIL import Image

from internal.masking_common import MaskingDetectionError, MaskingInterruptedError
from internal.pdf_mask import masker as pdf_masker

PAGE_W = 595
PAGE_H = 842


def _full_page_matrix():
    return pdfium.PdfMatrix(PAGE_W, 0, 0, PAGE_H, 0, 0)


def _make_white_image(width=200, height=280) -> Image.Image:
    return Image.new("RGB", (width, height), "white")


def _make_image_pdf(path: str, image: Image.Image) -> None:
    pdf = pdfium.PdfDocument.new()
    page = pdf.new_page(PAGE_W, PAGE_H)
    bitmap = pdfium.PdfBitmap.from_pil(image)
    img = pdfium.PdfImage.new(pdf)
    img.set_bitmap(bitmap, pages=None)
    img.set_matrix(_full_page_matrix())
    page.insert_obj(img)
    page.gen_content()
    pdf.save(path)


def _make_text_pdf(path: str) -> None:
    pdf = pdfium.PdfDocument.new()
    page = pdf.new_page(PAGE_W, PAGE_H)

    font = pdfium_c.FPDFText_LoadStandardFont(pdf.raw, b"Helvetica")
    text_obj = pdfium_c.FPDFPageObj_CreateTextObj(pdf.raw, font, 14.0)
    text = "This page carries a real extractable text layer for testing."
    units = (ctypes.c_ushort * (len(text) + 1))()
    for i, ch in enumerate(text):
        units[i] = ord(ch)
    pdfium_c.FPDFText_SetText(text_obj, units)
    pdfium_c.FPDFPageObj_Transform(text_obj, 1, 0, 0, 1, 50, 700)
    pdfium_c.FPDFPage_InsertObject(page.raw, text_obj)
    page.gen_content()
    pdf.save(path)


def _make_vector_pdf(path: str) -> None:
    """Image-less, text-less page (a filled vector rectangle)."""
    pdf = pdfium.PdfDocument.new()
    page = pdf.new_page(PAGE_W, PAGE_H)

    path_obj = pdfium_c.FPDFPageObj_CreateNewPath(0, 0)
    pdfium_c.FPDFPath_MoveTo(path_obj, 100, 100)
    pdfium_c.FPDFPath_LineTo(path_obj, 400, 100)
    pdfium_c.FPDFPath_LineTo(path_obj, 400, 400)
    pdfium_c.FPDFPath_LineTo(path_obj, 100, 400)
    pdfium_c.FPDFPath_Close(path_obj)
    pdfium_c.FPDFPageObj_SetFillColor(path_obj, 200, 200, 200, 255)
    pdfium_c.FPDFPage_InsertObject(page.raw, path_obj)
    page.gen_content()
    pdf.save(path)


@pytest.fixture
def image_pdf(tmp_path):
    path = os.path.join(tmp_path, "image.pdf")
    _make_image_pdf(path, _make_white_image())
    return path


def _patch_detector(monkeypatch, entities):
    def fake_detect(png_bytes, image_url, engine, mode, tenant_id):
        return entities

    monkeypatch.setattr(pdf_masker, "detect_image_entities", fake_detect)
    monkeypatch.setattr(pdf_masker, "get_image_engine", lambda: "vl")


def test_image_pdf_redaction(tmp_path, image_pdf, monkeypatch):
    bbox = [[100, 100], [400, 100], [400, 400], [100, 400]]
    _patch_detector(
        monkeypatch,
        [{"entity_text": "张三", "entity_type": "人名", "image_bbox": bbox}],
    )

    masked_output, stats = pdf_masker.mask_pdf_file(image_pdf, "tenant-1", "1")
    out_path = os.path.join(tmp_path, "out.pdf")
    masked_output.save(out_path)

    # Stats reflect the one entity / one replaced image object.
    assert stats["image_entities_count"] == 1
    assert stats["images_masked_count"] == 1
    assert stats["text_entities_count"] == 0
    detail = stats["image_entities"][0]
    assert detail["entity_text"] == "张三"
    assert detail["image_index"] == 0
    assert detail["image_part"] == "page:1"

    before = np.asarray(pdfium.PdfDocument(image_pdf)[0].render(scale=1).to_pil())
    after = np.asarray(pdfium.PdfDocument(out_path)[0].render(scale=1).to_pil())
    assert before.shape == after.shape

    x0 = int(round(100 / 1000 * PAGE_W))
    x1 = int(round(400 / 1000 * PAGE_W))
    y0 = int(round(100 / 1000 * PAGE_H))
    y1 = int(round(400 / 1000 * PAGE_H))

    # bbox region is fully black ...
    region = after[y0:y1, x0:x1]
    assert np.all(region == 0)
    # ... and every pixel beyond a 3px rasterisation band around the bbox
    # is unchanged (boundary pixels may be covered by the black edge).
    band = 3
    mask = np.zeros(after.shape[:2], dtype=bool)
    mask[y0 - band : y1 + band, x0 - band : x1 + band] = True
    assert np.array_equal(before[~mask], after[~mask])

    # Original image bytes no longer exist in the output PDF.
    orig_data = next(
        iter(pdfium.PdfDocument(image_pdf)[0].get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE]))
    ).get_data()
    out_data = next(iter(pdfium.PdfDocument(out_path)[0].get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE]))).get_data()
    assert orig_data != out_data


def test_text_pdf_redacted(tmp_path, monkeypatch):
    path = os.path.join(tmp_path, "text.pdf")
    _make_text_pdf(path)

    full_text = "This page carries a real extractable text layer for testing."
    target = "extractable"
    start = full_text.index(target)
    end = start + len(target)

    def fake_detect(text, mode, tenant_id, scope_ctx=None):
        return [{
            "entity_text": target,
            "entity_type": "其他",
            "start": start,
            "end": end,
            "prob": 0.99,
        }]

    monkeypatch.setattr(pdf_masker, "get_all_sensitive_info", fake_detect)
    # Black-box mode (factory default); avoids a DB-backed config read in
    # tests that run without a Flask app context.
    monkeypatch.setattr(pdf_masker, "load_pdf_blackbox_enabled", lambda: True)

    masked_output, stats = pdf_masker.mask_pdf_file(path, "tenant-1", "1")
    out_path = os.path.join(tmp_path, "out.pdf")
    masked_output.save(out_path)

    # One text entity recorded.
    assert stats["text_entities_count"] == 1
    assert stats["image_entities_count"] == 0
    detail = stats["text_entities"][0]
    assert detail["entity_text"] == target
    assert detail["kind"] == "text"
    assert detail["image_index"] == 0

    # Sensitive text is no longer extractable from the output, while the
    # rest of the line is preserved in the text layer.
    out_pdf = pdfium.PdfDocument(out_path)
    extracted = out_pdf[0].get_textpage().get_text_range() or ""
    assert target not in extracted
    assert "testing." in extracted

    # Text pages now burn a black bar over the span (same visual redaction
    # as scanned pages). Locate the target region via the ORIGINAL page's
    # char boxes — the burned rect is padded by TEXT_RECT_PAD_PT points.
    orig_boxes = pdf_masker._char_bboxes(
        pdfium.PdfDocument(path)[0].get_textpage(),
        len(full_text),
    )
    target_boxes = orig_boxes[start:end]
    scale = 2
    x0 = int(min(b[0] for b in target_boxes) * scale)
    x1 = int(max(b[2] for b in target_boxes) * scale)
    # Char boxes use PDF coords (origin bottom-left); flip for the PIL array.
    y0 = int((PAGE_H - max(b[3] for b in target_boxes)) * scale)
    y1 = int((PAGE_H - min(b[1] for b in target_boxes)) * scale)
    after = np.asarray(out_pdf[0].render(scale=scale).to_pil())

    # The span region is a fully black bar. (Pixels outside the bar may
    # shift slightly: half-width letters replaced by ASCII spaces have a
    # different advance width, so trailing text on the same line reflows —
    # the same reflow the old replacement-char scheme already had. CJK
    # spans use a full-width space and do not reflow.)
    region = after[max(y0, 0) : y1, max(x0, 0) : x1]
    assert np.all(region == 0)


def test_text_pdf_replacement_chars_when_blackbox_off(tmp_path, monkeypatch):
    """Toggle off: in-place replacement characters, no black rectangle."""
    path = os.path.join(tmp_path, "text.pdf")
    _make_text_pdf(path)

    full_text = "This page carries a real extractable text layer for testing."
    target = "extractable"
    start = full_text.index(target)
    end = start + len(target)

    def fake_detect(text, mode, tenant_id, scope_ctx=None):
        return [{
            "entity_text": target,
            "entity_type": "其他",
            "start": start,
            "end": end,
            "prob": 0.99,
        }]

    monkeypatch.setattr(pdf_masker, "get_all_sensitive_info", fake_detect)
    monkeypatch.setattr(pdf_masker, "load_pdf_blackbox_enabled", lambda: False)
    # Full-width ＊ / half-width $ — the configured replacement characters.
    monkeypatch.setattr(pdf_masker, "load_text_mask_chars", lambda: ("＊", "$"))

    masked_output, stats = pdf_masker.mask_pdf_file(path, "tenant-1", "1")
    out_path = os.path.join(tmp_path, "out.pdf")
    masked_output.save(out_path)

    assert stats["text_entities_count"] == 1

    out_pdf = pdfium.PdfDocument(out_path)
    extracted = out_pdf[0].get_textpage().get_text_range() or ""
    assert target not in extracted
    # Half-width ASCII target replaced by half-width '$' glyphs.
    assert "$" * len(target) in extracted
    assert "testing." in extracted

    # No black bar: the target region is NOT uniformly black.
    orig_boxes = pdf_masker._char_bboxes(
        pdfium.PdfDocument(path)[0].get_textpage(),
        len(full_text),
    )
    target_boxes = orig_boxes[start:end]
    scale = 2
    x0 = int(min(b[0] for b in target_boxes) * scale)
    x1 = int(max(b[2] for b in target_boxes) * scale)
    y0 = int((PAGE_H - max(b[3] for b in target_boxes)) * scale)
    y1 = int((PAGE_H - min(b[1] for b in target_boxes)) * scale)
    after = np.asarray(out_pdf[0].render(scale=scale).to_pil())
    region = after[max(y0, 0) : y1, max(x0, 0) : x1]
    assert not np.all(region == 0)


def test_vector_only_pdf_rejected(tmp_path):
    path = os.path.join(tmp_path, "vector.pdf")
    _make_vector_pdf(path)

    with pytest.raises(MaskingDetectionError, match="图像对象"):
        pdf_masker.mask_pdf_file(path, "tenant-1", "1")


def test_interrupted_before_work(image_pdf):
    with pytest.raises(MaskingInterruptedError):
        pdf_masker.mask_pdf_file(image_pdf, "tenant-1", "1", should_stop_cb=lambda: True)


def test_entity_not_on_image_object_rejected(tmp_path, monkeypatch):
    # Page = small image object (bottom-left quarter) + vector rectangle.
    path = os.path.join(tmp_path, "mixed.pdf")
    pdf = pdfium.PdfDocument.new()
    page = pdf.new_page(PAGE_W, PAGE_H)

    small = _make_white_image(50, 50)
    bitmap = pdfium.PdfBitmap.from_pil(small)
    img = pdfium.PdfImage.new(pdf)
    img.set_bitmap(bitmap, pages=None)
    img.set_matrix(pdfium.PdfMatrix(PAGE_W / 2, 0, 0, PAGE_H / 2, 0, 0))
    page.insert_obj(img)

    path_obj = pdfium_c.FPDFPageObj_CreateNewPath(0, 0)
    pdfium_c.FPDFPath_MoveTo(path_obj, 300, 430)
    pdfium_c.FPDFPath_LineTo(path_obj, 500, 430)
    pdfium_c.FPDFPath_LineTo(path_obj, 500, 700)
    pdfium_c.FPDFPath_LineTo(path_obj, 300, 700)
    pdfium_c.FPDFPath_Close(path_obj)
    pdfium_c.FPDFPageObj_SetFillColor(path_obj, 200, 200, 200, 255)
    pdfium_c.FPDFPage_InsertObject(page.raw, path_obj)
    page.gen_content()
    pdf.save(path)

    # Entity sits on the vector part, not on the (only) image object.
    _patch_detector(
        monkeypatch,
        [
            {
                "entity_text": "李四",
                "entity_type": "人名",
                "image_bbox": [[600, 600], [750, 600], [750, 750], [600, 750]],
            }
        ],
    )

    with pytest.raises(MaskingDetectionError, match="无法映射"):
        pdf_masker.mask_pdf_file(path, "tenant-1", "1")
