"""Unit tests for internal.pptx_mask.masker (批量文档脱敏 — PPTX).

All detection engines are mocked: ``get_all_sensitive_info`` is replaced by a
token-search fake and image detection/burning by simple byte rewrites, so the
tests exercise the pptx-specific plumbing (shape/table/group/notes/docProps
enumeration, cross-node equal-length replacement, image blob swap, embedded
document recursion, interrupt propagation) without any model backend.
"""

import io
import os
import pathlib
import zipfile

import pytest
from lxml import etree
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.opc.package import Part
from pptx.opc.packuri import PackURI
from pptx.oxml.ns import qn
from pptx.util import Emu, Inches

from internal.masking_common import MaskingDetectionError, MaskingInterruptedError
from internal.pptx_mask import masker as pptx_masker

MASK_FULL = "＊"
MASK_HALF = "*"
PHONE = "13800001111"
NAME = "张三"


def _fake_get_all_sensitive_info(text, mode, tenant_id, scope_ctx=None):
    """Token-search fake: reports PHONE and NAME occurrences as entities."""
    entities = []
    for token, etype in ((PHONE, "手机号码"), (NAME, "人名")):
        start = text.find(token)
        while start != -1:
            entities.append(
                {
                    "start": start,
                    "end": start + len(token),
                    "entity_text": token,
                    "entity_type": etype,
                    "code": "P104" if etype == "手机号码" else "P201",
                }
            )
            start = text.find(token, start + 1)
    return entities


@pytest.fixture(autouse=True)
def _patch_common(monkeypatch):
    """Pin replacement chars + detection fakes (no DB / no model backend)."""
    monkeypatch.setattr(pptx_masker, "load_text_mask_chars", lambda: (MASK_FULL, MASK_HALF))
    monkeypatch.setattr(pptx_masker, "load_mask_char_rules", lambda: {})
    monkeypatch.setattr(pptx_masker, "get_mask_mode", lambda: "blackout")
    monkeypatch.setattr(pptx_masker, "_get_image_engine", lambda: "vl")
    monkeypatch.setattr(pptx_masker, "get_all_sensitive_info", _fake_get_all_sensitive_info)
    # Settings loaders hit the DB in production; pin deterministic values.
    monkeypatch.setattr(pptx_masker, "_load_batch_split", lambda: True)
    monkeypatch.setattr(pptx_masker, "_load_para_split", lambda: True)
    monkeypatch.setattr(pptx_masker, "_load_batch_max_chars", lambda: 4100)


def _png_bytes(color=(255, 0, 0)) -> bytes:
    from PIL import Image as PILImage

    buf = io.BytesIO()
    PILImage.new("RGB", (20, 20), color).save(buf, "PNG")
    return buf.getvalue()


class _FakeOpaquePart:
    """Minimal stand-in for an unregistered package part (blob-backed)."""

    partname = "/ppt/embeddings/placeholder.bin"
    content_type = "application/octet-stream"

    def __init__(self, blob: bytes = b""):
        self._blob = blob

    @property
    def blob(self):
        return self._blob


def _make_pptx(path: str, *, with_image=False, with_table=False, with_group=False, with_notes=False,
               with_chart=False, with_title=False, text=None) -> None:
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])  # blank
    if text:
        box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(5), Inches(1))
        box.text_frame.text = text
    if with_table:
        table_shape = slide.shapes.add_table(2, 2, Inches(1), Inches(2), Inches(4), Inches(1))
        table_shape.table.cell(0, 0).text = f"联系人 {NAME}"
        table_shape.table.cell(1, 1).text = PHONE
    if with_group:
        group = slide.shapes.add_group_shape()
        box = group.shapes.add_textbox(Inches(1), Inches(3), Inches(4), Inches(1))
        box.text_frame.text = f"组长是{NAME}。"
        group.shapes.add_picture(io.BytesIO(_png_bytes()), Inches(1), Inches(4), Inches(1), Inches(1))
    if with_image:
        slide.shapes.add_picture(
            io.BytesIO(_png_bytes()),
            Emu(0),
            Emu(0),
            width=prs.slide_width,
            height=prs.slide_height,
        )
    if with_chart:
        chart_data = CategoryChartData()
        chart_data.categories = [NAME, "李四"]
        chart_data.add_series("销售额", (1.0, 2.0))
        slide.shapes.add_chart(
            XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(5), Inches(4), Inches(3), chart_data,
        )
    if with_notes:
        notes = slide.notes_slide
        notes.notes_text_frame.text = f"备注：电话联系 {PHONE}"
    if with_title:
        prs.core_properties.title = f"汇报人 {NAME}"
    prs.save(path)


def _reload_texts(path: str) -> list[str]:
    """Every shape text frame / table cell text of slide 1 after reload."""
    prs = Presentation(path)
    texts: list[str] = []
    for slide in prs.slides:
        for shape in slide.shapes:
            if shape.has_text_frame:
                texts.append(shape.text_frame.text)
            if getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    for cell in row.cells:
                        texts.append(cell.text_frame.text)
    return texts


def test_slide_text_masked_equal_length(tmp_path):
    src = os.path.join(tmp_path, "a.pptx")
    _make_pptx(src, text=f"联系电话 {PHONE} 汇报人 {NAME}")

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["text_entities_count"] == 2
    texts = _reload_texts(out)
    joined = "\n".join(texts)
    assert PHONE not in joined
    assert NAME not in joined
    assert MASK_HALF * len(PHONE) in joined
    assert MASK_FULL * len(NAME) in joined
    # Original file untouched.
    assert PHONE in "\n".join(_reload_texts(src))


def test_table_cell_text_masked(tmp_path):
    src = os.path.join(tmp_path, "b.pptx")
    _make_pptx(src, with_table=True)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["text_entities_count"] == 2
    joined = "\n".join(_reload_texts(out))
    assert PHONE not in joined
    assert NAME not in joined


def test_group_shape_text_masked(tmp_path):
    src = os.path.join(tmp_path, "c.pptx")
    _make_pptx(src, with_group=True)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["text_entities_count"] == 1

    prs2 = Presentation(out)
    slide = prs2.slides[0]

    def _walk(shapes):
        for shape in shapes:
            if shape.shape_type == 6:  # GROUP
                yield from _walk(shape.shapes)
            elif shape.has_text_frame:
                yield shape.text_frame.text

    texts = list(_walk(slide.shapes))
    assert any(MASK_FULL * len(NAME) in t for t in texts)
    assert not any(NAME in t for t in texts)


def test_notes_text_masked(tmp_path):
    src = os.path.join(tmp_path, "d.pptx")
    _make_pptx(src, with_notes=True)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["text_entities_count"] == 1
    prs2 = Presentation(out)
    notes_text = prs2.slides[0].notes_slide.notes_text_frame.text
    assert PHONE not in notes_text
    assert MASK_HALF * len(PHONE) in notes_text


def test_docprops_title_masked(tmp_path):
    src = os.path.join(tmp_path, "e.pptx")
    _make_pptx(src, with_title=True)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["text_entities_count"] == 1
    prs2 = Presentation(out)
    assert prs2.core_properties.title == f"汇报人 {MASK_FULL * len(NAME)}"


def test_docprops_app_company_manager_masked(tmp_path):
    """Regression: app.xml (extended properties) was detected and counted as
    masked but never serialised back — the original text survived silently.
    """
    src = os.path.join(tmp_path, "app.pptx")
    _make_pptx(src)
    # Replace docProps/app.xml with one carrying sensitive Company / Manager.
    ns = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
    app_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<Properties xmlns="{ns}">'
        f"<Company>{NAME}科技</Company><Manager>{NAME}</Manager>"
        "</Properties>"
    ).encode()
    with zipfile.ZipFile(src) as z:
        entries = {n: z.read(n) for n in z.namelist()}
    entries["docProps/app.xml"] = app_xml
    with zipfile.ZipFile(src, "w", zipfile.ZIP_DEFLATED) as z:
        for n, data in entries.items():
            z.writestr(n, data)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out_app.pptx")
    prs.save(out)

    assert stats["text_entities_count"] == 2
    # Re-read the raw app.xml to verify write-back actually happened.
    with zipfile.ZipFile(out) as z:
        raw = z.read("docProps/app.xml").decode("utf-8")
    assert NAME not in raw
    assert MASK_FULL * len(NAME) in raw


def test_chart_cached_values_masked(tmp_path, monkeypatch):
    src = os.path.join(tmp_path, "f.pptx")
    _make_pptx(src, with_chart=True)

    # add_chart creates a real embedded workbook part; stub the recursive
    # xlsx masking so this test stays focused on the chart XML itself.
    import internal.xlsx_mask.masker as xlsx_masker

    class _FakeWorkbook:
        def save(self, out):
            pathlib.Path(out).write_bytes(b"masked-xlsx")

    monkeypatch.setattr(
        xlsx_masker,
        "mask_xlsx_file",
        lambda *a, **k: (_FakeWorkbook(), {"text_entities_count": 0, "image_entities_count": 0}),
    )

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["text_entities_count"] >= 1
    # The chart XML cached category name must be replaced in the package.
    with zipfile.ZipFile(out) as z:
        chart_names = [n for n in z.namelist() if n.startswith("ppt/charts/chart")]
        assert chart_names
        chart_xml = z.read(chart_names[0]).decode("utf-8")
    assert NAME not in chart_xml
    assert MASK_FULL * len(NAME) in chart_xml


def test_image_burned_and_blob_replaced(tmp_path, monkeypatch):
    src = os.path.join(tmp_path, "g.pptx")
    _make_pptx(src, with_image=True)

    def fake_detect(img_bytes, image_url, engine, mode, tenant_id):
        return [
            {
                "entity_text": NAME,
                "entity_type": "人名",
                "code": "P201",
                "image_bbox": [100, 100, 400, 400],
            }
        ]

    def fake_burn(img_bytes, entities, mask_mode, char_rules):
        return _png_bytes(color=(0, 0, 0))

    monkeypatch.setattr(pptx_masker, "_detect_image_entities", fake_detect)
    from internal.image_mask import burn_in

    monkeypatch.setattr(burn_in, "burn_masked_image", fake_burn)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "out.pptx")
    prs.save(out)

    assert stats["image_entities_count"] == 1
    assert stats["images_masked_count"] == 1
    detail = stats["image_entities"][0]
    assert detail["kind"] == "image"
    # image_index follows the preview-PDF page contract: slide ordinal
    # (slide N → PDF page N), not the global image-part ordinal.
    assert detail["image_index"] == 0
    # Full-bleed picture (shape covers the slide) → projected bbox is the
    # entity bbox itself in page coordinates.
    assert detail["image_bbox"] == [100.0, 100.0, 400.0, 400.0]

    # The image part bytes inside the saved package are the burned bytes.
    with zipfile.ZipFile(out) as z:
        media = [n for n in z.namelist() if n.startswith("ppt/media/")]
        assert media
        assert z.read(media[0]) == _png_bytes(color=(0, 0, 0))


def test_image_polygon_bbox_from_ocr_is_projected(tmp_path, monkeypatch):
    """PaddleOCR returns image_bbox as a four-point polygon (not the Qwen-VL
    flat box); the page projection must accept it — otherwise every OCR
    image entity loses its overlay (regression: sidebar listed 图03 entities
    but no pulse/line nodes existed)."""
    src = os.path.join(tmp_path, "poly.pptx")
    _make_pptx(src, with_image=True)  # full-bleed picture

    def fake_detect(img_bytes, image_url, engine, mode, tenant_id):
        return [{
            "entity_text": NAME,
            "entity_type": "人名",
            "code": "P201",
            # Slanted OCR row quad in image-normalised 0-1000 space.
            "image_bbox": [[10, 20], [40, 25], [35, 50], [5, 45]],
        }]

    monkeypatch.setattr(pptx_masker, "_detect_image_entities", fake_detect)
    from internal.image_mask import burn_in

    monkeypatch.setattr(burn_in, "burn_masked_image", lambda *a, **k: _png_bytes((0, 0, 0)))

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    detail = stats["image_entities"][0]
    # Full-bleed placement: page-normalised AABB equals the polygon envelope.
    assert detail["image_bbox"] == [5.0, 20.0, 40.0, 50.0]


def test_image_entity_page_index_follows_slide_ordinal(tmp_path, monkeypatch):
    """Regression for the blank pptx preview ("Invalid page request").

    The LibreOffice-converted preview PDF has exactly one page per slide.
    Entity ``image_index`` must therefore be the SLIDE ordinal, even when
    several image parts precede it on earlier slides — the frontend calls
    ``getPage(image_index + 1)``, and a global image-part ordinal beyond the
    page count aborts the whole highlight build.
    """
    src = os.path.join(tmp_path, "multi.pptx")
    prs = Presentation()
    blank = prs.slide_layouts[6]
    slide0 = prs.slides.add_slide(blank)
    slide1 = prs.slides.add_slide(blank)
    width, height = prs.slide_width, prs.slide_height

    def add_full_bleed(slide, color):
        slide.shapes.add_picture(
            io.BytesIO(_png_bytes(color)), Emu(0), Emu(0), width=width, height=height,
        )

    add_full_bleed(slide0, (255, 0, 0))  # part ordinal 0, slide 0, no entity
    add_full_bleed(slide0, (255, 128, 0))  # part ordinal 1, slide 0, no entity
    add_full_bleed(slide1, (0, 0, 255))  # part ordinal 2, slide 1, ENTITY
    # Group-shape picture: same slide; its child-space geometry is mapped
    # back to slide coordinates via the group's chOff/chExt → off/ext
    # transform, so it also carries a page overlay box.
    group = slide1.shapes.add_group_shape()
    group.shapes.add_picture(io.BytesIO(_png_bytes((255, 255, 0))),
                             Inches(1), Inches(4), Inches(1), Inches(1))
    prs.save(src)

    def pixel_color(img_bytes):
        from PIL import Image as PILImage

        with PILImage.open(io.BytesIO(img_bytes)) as im:
            return im.convert("RGB").getpixel((5, 5))

    def fake_detect(img_bytes, image_url, engine, mode, tenant_id):
        rgb = pixel_color(img_bytes)
        if rgb == (0, 0, 255):
            return [{
                "entity_text": NAME,
                "entity_type": "人名",
                "code": "P201",
                "image_bbox": [10.0, 20.0, 30.0, 40.0],
                "image_char_bboxes": [[10.0, 20.0, 30.0, 40.0]],
            }]
        if rgb == (255, 255, 0):
            return [{
                "entity_text": NAME,
                "entity_type": "人名",
                "code": "P201",
                "image_bbox": [1.0, 2.0, 3.0, 4.0],
            }]
        return []

    monkeypatch.setattr(pptx_masker, "_detect_image_entities", fake_detect)
    from internal.image_mask import burn_in

    monkeypatch.setattr(burn_in, "burn_masked_image", lambda *a, **k: _png_bytes((0, 0, 0)))

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    details = stats["image_entities"]
    assert len(details) == 2

    # No entity may point beyond the 2-page preview.
    assert all(d["image_index"] < 2 for d in details)

    geometric = [d for d in details if "image_bbox" in d]
    assert len(geometric) == 2
    full_bleed = next(d for d in geometric if d["image_bbox"] == [10.0, 20.0, 30.0, 40.0])
    assert full_bleed["image_index"] == 1  # slide ordinal, not part ordinal 2

    # Group picture keeps the slide ordinal AND now projects onto the page:
    # identity group transform; picture at Inches(1,4), size 1in on a
    # 10x7.5in slide → x≈100‰, y≈533.3‰.
    grouped = next(d for d in geometric if d is not full_bleed)
    assert grouped["image_index"] == 1
    assert grouped["image_bbox"] == pytest.approx([100.1, 533.6, 100.3, 533.87], abs=0.05)
    assert all(0.0 <= c <= 1000.0 for c in grouped["image_bbox"])
    assert "image_char_bboxes" not in grouped  # detector did not return any


def test_process_image_part_master_layout_has_no_page_mapping(monkeypatch):
    """Master/layout parts belong to no single preview page: the entity is
    still reported and burned, but carries neither image_index nor an
    image-relative bbox that the overlay could misplace."""

    class _MasterPart:
        partname = "/ppt/media/image_master.png"
        blob = _png_bytes()

    def fake_detect(img_bytes, image_url, engine, mode, tenant_id):
        return [{
            "entity_text": NAME,
            "entity_type": "人名",
            "code": "P201",
            "image_bbox": [1.0, 2.0, 3.0, 4.0],
            "image_char_bboxes": [[1.0, 2.0, 3.0, 4.0]],
        }]

    monkeypatch.setattr(pptx_masker, "_detect_image_entities", fake_detect)
    from internal.image_mask import burn_in

    monkeypatch.setattr(burn_in, "burn_masked_image", lambda *a, **k: b"masked-bytes")

    details, burned = pptx_masker._process_image_part(
        _MasterPart(), None, None, 9144000, 6858000, "vl", "1", "tenant-1", "blackout", {},
    )
    assert burned is True
    detail = details[0]
    assert "image_index" not in detail
    assert "image_bbox" not in detail
    assert "image_char_bboxes" not in detail
    assert detail["image_part"] == "/ppt/media/image_master.png"


def test_interrupt_raises_and_leaves_no_partial_state(tmp_path):
    src = os.path.join(tmp_path, "h.pptx")
    _make_pptx(src, text=f"电话 {PHONE}")

    with pytest.raises(MaskingInterruptedError):
        pptx_masker.mask_pptx_file(src, "tenant-1", "1", should_stop_cb=lambda: True)


def test_detection_failure_propagates(tmp_path, monkeypatch):
    src = os.path.join(tmp_path, "i.pptx")
    _make_pptx(src, text="任意文本")

    def boom(text, mode, tenant_id, scope_ctx=None):
        raise RuntimeError("model down")

    monkeypatch.setattr(pptx_masker, "get_all_sensitive_info", boom)
    with pytest.raises(RuntimeError, match="model down"):
        pptx_masker.mask_pptx_file(src, "tenant-1", "1")


def test_embedded_xlsx_recursion(monkeypatch, tmp_path):
    """_mask_embedded_part routes xlsx blobs through the xlsx masker and
    swaps the part blob with the masked round-trip."""
    import internal.xlsx_mask.masker as xlsx_masker

    part = _FakeOpaquePart(b"original-xlsx-bytes")
    part.partname = "/ppt/embeddings/Microsoft_Excel_Sheet1.xlsx"

    class FakeWorkbook:
        def save(self, out):
            pathlib.Path(out).write_bytes(b"masked-xlsx-bytes")

    captured = {}

    def fake_mask_xlsx_file(file_path, tenant_id, mode, scope_ctx=None, progress_cb=None, should_stop_cb=None):
        captured["input_bytes"] = pathlib.Path(file_path).read_bytes()
        return FakeWorkbook(), {"text_entities_count": 1, "image_entities_count": 0}

    monkeypatch.setattr(xlsx_masker, "mask_xlsx_file", fake_mask_xlsx_file)

    audit = pptx_masker._mask_embedded_part(part, "xlsx", "1", "tenant-1", None, None)

    assert captured["input_bytes"] == b"original-xlsx-bytes"
    assert part._blob == b"masked-xlsx-bytes"
    assert audit == {
        "embedded_part": "/ppt/embeddings/Microsoft_Excel_Sheet1.xlsx",
        "embedded_kind": "xlsx",
        "text_entities_count": 1,
        "image_entities_count": 0,
    }


def test_embedded_docx_failure_wrapped(monkeypatch, tmp_path):
    """A failing embedded docx mask propagates out of _mask_embedded_part."""
    import internal.docx_mask.masker as docx_masker

    def boom(*args, **kwargs):
        raise RuntimeError("embedded exploded")

    monkeypatch.setattr(docx_masker, "mask_docx_file", boom)
    part = _FakeOpaquePart(b"original-docx-bytes")
    part.partname = "/ppt/embeddings/Report.docx"
    with pytest.raises(RuntimeError, match="embedded exploded"):
        # _mask_embedded_part itself propagates; mask_presentation wraps it.
        pptx_masker._mask_embedded_part(part, "docx", "1", "tenant-1", None, None)


def test_xml_paragraph_targets_and_writeback():
    """SmartArt/comment plumbing: targets mutate the parsed tree and the
    write-back serialises it into the part blob."""
    xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
        "<dgm:ptLst><dgm:pt><dgm:t><a:bodyPr/><a:p>"
        f"<a:r><a:t>负责人</a:t></a:r><a:r><a:t>{NAME}</a:t></a:r>"
        "</a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>"
    ).encode()

    part = _FakeOpaquePart(xml)
    part.partname = "/ppt/diagrams/data1.xml"
    part.content_type = "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml"

    root, needs_writeback = pptx_masker._part_xml_root(part)
    assert needs_writeback is True

    targets: list = []
    pptx_masker._iter_xml_paragraph_targets(root, {"part": str(part.partname)}, targets)
    assert len(targets) == 1
    target = targets[0]
    assert target.nodes.text() == f"负责人{NAME}"

    entities = [
        {
            "start": 3,
            "end": 3 + len(NAME),
            "entity_text": NAME,
            "entity_type": "人名",
            "code": "P201",
        }
    ]
    pptx_masker._resolve_and_apply_mask(target, entities, {}, target.nodes.text(), (MASK_FULL, MASK_HALF))
    pptx_masker._commit_part_xml(part, root, True)

    assert NAME not in part._blob.decode("utf-8")
    assert MASK_FULL * len(NAME) in part._blob.decode("utf-8")
    # Equal-length replacement keeps the neighbouring run intact.
    assert "负责人" in part._blob.decode("utf-8")


def test_chart_value_targets_skip_numeric():
    from lxml import etree

    xml = (
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart">'
        "<c:ser>"
        f"<c:tx><c:strRef><c:strCache><c:pt idx=\"0\"><c:v>{NAME}</c:v></c:pt></c:strCache></c:strRef></c:tx>"
        "<c:cat><c:strRef><c:strCache>"
        '<c:pt idx="0"><c:v>一月</c:v></c:pt>'
        '<c:pt idx="1"><c:v>2024</c:v></c:pt>'
        '<c:pt idx="2"><c:v>3.14</c:v></c:pt>'
        "</c:strCache></c:strRef></c:cat>"
        "</c:ser></c:chartSpace>"
    )
    root = etree.fromstring(xml.encode("utf-8"))
    targets: list = []
    pptx_masker._iter_chart_value_targets(root, {}, targets)
    texts = [t.nodes.text() for t in targets]
    assert NAME in texts
    assert "一月" in texts
    # Numeric cached values are never detection targets.
    assert "2024" not in texts
    assert "3.14" not in texts


def test_build_masked_output_path(tmp_path):
    path = os.path.join(tmp_path, "季度汇报.pptx")
    out = pptx_masker.build_masked_output_path(path)
    assert out.startswith(os.path.join(tmp_path, "季度汇报_脱敏_"))
    assert out.endswith(".pptx")


def test_masking_detection_error_on_burn_failure(tmp_path, monkeypatch):
    src = os.path.join(tmp_path, "j.pptx")
    _make_pptx(src, with_image=True)

    def fake_detect(img_bytes, image_url, engine, mode, tenant_id):
        return [{"entity_text": NAME, "entity_type": "人名", "image_bbox": [0, 0, 100, 100]}]

    def boom_burn(img_bytes, entities, mask_mode, char_rules):
        raise RuntimeError("burn exploded")

    monkeypatch.setattr(pptx_masker, "_detect_image_entities", fake_detect)
    from internal.image_mask import burn_in

    monkeypatch.setattr(burn_in, "burn_masked_image", boom_burn)

    with pytest.raises(MaskingDetectionError, match="图片打码失败"):
        pptx_masker.mask_pptx_file(src, "tenant-1", "1")


# ---------------------------------------------------------------------------
# SmartArt (diagram data parts) — supplementary coverage
# ---------------------------------------------------------------------------

_DIAGRAM_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml"
)
_NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_NS_C = "http://schemas.openxmlformats.org/drawingml/2006/chart"


def _inject_diagram_part(path: str, paragraphs_xml: list[str],
                         partname: str = "/ppt/diagrams/data1.xml") -> None:
    """Relate a raw SmartArt diagram-data part into a saved pptx package.

    python-pptx has no SmartArt authoring API, so tests build the part
    exactly like PowerPoint stores it: an opaque blob related from the
    presentation part with the diagramData relationship/content types.
    """
    prs = Presentation(path)
    blob = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" '
        f'xmlns:a="{_NS_A}">'
        f"<dgm:ptLst><dgm:pt><dgm:t><a:bodyPr/>{''.join(paragraphs_xml)}"
        "</dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>"
    ).encode()
    part = Part(PackURI(partname), _DIAGRAM_CONTENT_TYPE, prs.part.package, blob)
    prs.part.relate_to(part, RT.DIAGRAM_DATA)
    prs.save(path)


def test_xml_paragraph_targets_cross_run_and_empty():
    """A SmartArt entity spanning three ``<a:t>`` nodes is rewritten
    equal-length across them, and an ``<a:p>`` without any ``<a:t>``
    (empty paragraph) is skipped during enumeration."""
    xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" '
        f'xmlns:a="{_NS_A}">'
        "<dgm:ptLst><dgm:pt><dgm:t><a:bodyPr/>"
        # Paragraph 0 carries no runs at all — it must yield no target.
        "<a:p><a:endParaRPr/></a:p>"
        # Paragraph 1: NAME ("张三") is split across three <a:t> nodes.
        "<a:p>"
        "<a:r><a:t>联系人</a:t></a:r>"
        "<a:r><a:t>是张</a:t></a:r>"
        "<a:r><a:t>三</a:t></a:r>"
        "</a:p>"
        "</dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>"
    ).encode()

    root = etree.fromstring(xml)
    targets: list = []
    pptx_masker._iter_xml_paragraph_targets(
        root, {"part": "/ppt/diagrams/data1.xml", "part_kind": "diagram"}, targets,
    )

    assert len(targets) == 1
    target = targets[0]
    assert target.nodes.text() == f"联系人是{NAME}"
    # The index counts every <a:p>, including the skipped empty one.
    assert target.location["xml_paragraph_index"] == 1
    assert [g() for g in target.nodes.getters] == ["联系人", "是张", "三"]

    entities = [{
        "start": 4,
        "end": 4 + len(NAME),
        "entity_text": NAME,
        "entity_type": "人名",
        "code": "P201",
    }]
    pptx_masker._resolve_and_apply_mask(
        target, entities, {}, target.nodes.text(), (MASK_FULL, MASK_HALF),
    )

    # The full mask lands in the first overlapped node and the covered
    # characters are removed from subsequent nodes — total length is kept.
    assert [g() for g in target.nodes.getters] == [
        "联系人", f"是{MASK_FULL}{MASK_FULL}", "",
    ]
    assert target.nodes.text() == f"联系人是{MASK_FULL * len(NAME)}"


def test_smartart_diagram_part_masked_end_to_end(tmp_path):
    """A real package's diagram-data blob is detected, rewritten and
    serialised back into the saved .pptx (cross-run name + phone in a
    second paragraph, empty paragraph ignored)."""
    src = os.path.join(tmp_path, "smart.pptx")
    _make_pptx(src, text="本页没有敏感词")
    _inject_diagram_part(src, [
        "<a:p>"
        "<a:r><a:t>联系人是张</a:t></a:r>"
        "<a:r><a:t>三</a:t></a:r>"
        "</a:p>",
        f"<a:p><a:r><a:t>应急电话{PHONE}</a:t></a:r></a:p>",
        "<a:p><a:endParaRPr/></a:p>",
    ])

    # The injected part must be classified as a diagram part.
    special = pptx_masker._collect_special_xml_parts(Presentation(src))
    assert [str(p.partname) for p in special["diagram"]] == ["/ppt/diagrams/data1.xml"]

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "smart_out.pptx")
    prs.save(out)

    entity_texts = {
        d["entity_text"]
        for d in stats["text_entities"]
        if d["location"].get("part_kind") == "diagram"
    }
    assert NAME in entity_texts
    assert PHONE in entity_texts

    with zipfile.ZipFile(out) as z:
        assert "ppt/diagrams/data1.xml" in z.namelist()
        diagram_xml = z.read("ppt/diagrams/data1.xml").decode("utf-8")

    # The committed blob is still well-formed XML.
    etree.fromstring(diagram_xml.encode("utf-8"))
    assert NAME not in diagram_xml
    assert PHONE not in diagram_xml
    assert MASK_FULL * len(NAME) in diagram_xml
    assert MASK_HALF * len(PHONE) in diagram_xml
    # Neighbouring non-sensitive text survives.
    assert "联系人是" in diagram_xml
    assert "应急电话" in diagram_xml

    # The source file on disk is never modified.  The name spans two <a:t>
    # nodes, so it cannot appear as a contiguous raw-XML substring — join
    # all text nodes before checking.
    with zipfile.ZipFile(src) as z:
        original_root = etree.fromstring(z.read("ppt/diagrams/data1.xml"))
    original_text = "".join(t.text or "" for t in original_root.iter(pptx_masker._A_T_TAG))
    assert NAME in original_text
    assert PHONE in original_text


# ---------------------------------------------------------------------------
# Chart cached values — supplementary coverage
# ---------------------------------------------------------------------------


def _stub_embedded_xlsx_masker(monkeypatch) -> None:
    """add_chart embeds a real workbook; keep tests focused on chart XML."""
    import internal.xlsx_mask.masker as xlsx_masker

    class _FakeWorkbook:
        def save(self, out):
            pathlib.Path(out).write_bytes(b"masked-xlsx")

    monkeypatch.setattr(
        xlsx_masker,
        "mask_xlsx_file",
        lambda *a, **k: (_FakeWorkbook(), {"text_entities_count": 0, "image_entities_count": 0}),
    )


def test_chart_value_targets_skip_blank_and_scientific():
    """Empty / whitespace ``<c:v>`` and numeric spellings (scientific,
    signed, decimal) never become detection targets; the value index in
    the location keeps counting across skipped nodes."""
    xml = (
        f'<c:chartSpace xmlns:c="{_NS_C}"><c:ser>'
        "<c:val><c:numRef><c:numCache>"
        '<c:pt idx="0"><c:v>1E-3</c:v></c:pt>'
        '<c:pt idx="1"><c:v>+2.5</c:v></c:pt>'
        '<c:pt idx="2"><c:v>-0.001</c:v></c:pt>'
        '<c:pt idx="3"><c:v></c:v></c:pt>'
        '<c:pt idx="4"><c:v>   </c:v></c:pt>'
        "</c:numCache></c:numRef></c:val>"
        "<c:cat><c:strRef><c:strCache>"
        '<c:pt idx="0"><c:v>李四</c:v></c:pt>'
        f'<c:pt idx="1"><c:v>电话{PHONE}</c:v></c:pt>'
        "</c:strCache></c:strRef></c:cat>"
        "</c:ser></c:chartSpace>"
    )
    root = etree.fromstring(xml.encode("utf-8"))
    targets: list = []
    pptx_masker._iter_chart_value_targets(root, {"part": "/ppt/charts/chart1.xml"}, targets)

    assert [t.nodes.text() for t in targets] == ["李四", f"电话{PHONE}"]
    # Indices 0-4 were the skipped numeric/blank nodes.
    assert [t.location["chart_value_index"] for t in targets] == [5, 6]
    assert all(t.location["part"] == "/ppt/charts/chart1.xml" for t in targets)


def test_chart_series_name_rich_text_and_numeric_preserved(tmp_path, monkeypatch):
    """End-to-end on a real chart part: rich-text series name (``<c:rich>``
    ``<a:p>`` path), cached string series name (``<c:v>`` path) and
    category labels are masked, while numeric data-point caches survive
    byte-for-byte so the chart still renders its bars."""
    _stub_embedded_xlsx_masker(monkeypatch)

    src = os.path.join(tmp_path, "chart_rich.pptx")
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    chart_data = CategoryChartData()
    chart_data.categories = ["李四", "王五"]
    chart_data.add_series(f"电话{PHONE}", (1.0, 2.0))
    chart_data.add_series(f"负责人{NAME}", (3.0, 4.0))
    graphic_frame = slide.shapes.add_chart(
        XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(1), Inches(1), Inches(5), Inches(3), chart_data,
    )

    # Replace series 1's strRef <c:tx> with a rich-text name spanning two
    # <a:t> runs — exercises _iter_xml_paragraph_targets over chart XML.
    rich_tx = etree.fromstring(
        f"<c:tx xmlns:c='{_NS_C}'><c:rich>"
        f"<a:bodyPr xmlns:a='{_NS_A}'/><a:lstStyle xmlns:a='{_NS_A}'/>"
        f"<a:p xmlns:a='{_NS_A}'>"
        f"<a:r><a:t>电话</a:t></a:r><a:r><a:t>{PHONE}</a:t></a:r>"
        f"</a:p></c:rich></c:tx>"
    )
    sers = graphic_frame.chart._chartSpace.findall(".//" + qn("c:ser"))
    sers[0].replace(sers[0].find(qn("c:tx")), rich_tx)
    prs.save(src)

    prs, stats = pptx_masker.mask_pptx_file(src, "tenant-1", "1")
    out = os.path.join(tmp_path, "chart_rich_out.pptx")
    prs.save(out)

    assert {
        d["entity_text"]
        for d in stats["text_entities"]
        if d["location"].get("part_kind") == "chart"
    } >= {NAME, PHONE}

    with zipfile.ZipFile(out) as z:
        chart_parts = [
            n for n in z.namelist()
            if n.startswith("ppt/charts/chart") and n.endswith(".xml")
        ]
        assert chart_parts
        chart_xml = z.read(chart_parts[0]).decode("utf-8")

    # Rich-text phone and cached-string name masked.
    assert PHONE not in chart_xml
    assert MASK_HALF * len(PHONE) in chart_xml
    assert NAME not in chart_xml
    assert MASK_FULL * len(NAME) in chart_xml
    # Clean category labels and numeric data points survive untouched.
    assert "李四" in chart_xml
    assert "王五" in chart_xml
    for value in ("1.0", "2.0", "3.0", "4.0"):
        assert f"<c:v>{value}</c:v>" in chart_xml
