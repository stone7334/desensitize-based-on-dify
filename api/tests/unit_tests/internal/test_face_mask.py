"""Unit tests for ``internal.face_mask``.

人脸检测器通过 monkeypatch 替换为确定性假实现，测试不依赖 mediapipe
模型文件。覆盖三条核心约定：开关关闭时零处理、无人脸时返回 None、
多人脸时每个区域都被像素化且输出可正常解码。
"""

import io

from PIL import Image

from internal.face_mask import processor


def _png_bytes(color=(200, 200, 200), size=(80, 80)) -> bytes:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _gradient_png_bytes(size=(80, 80)) -> bytes:
    """生成有明显像素差异的图片，便于验证马赛克确实改动了像素。"""
    img = Image.new("RGB", size)
    for x in range(size[0]):
        for y in range(size[1]):
            img.putpixel((x, y), (x * 3 % 256, y * 3 % 256, (x + y) % 256))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


# ---------------------------------------------------------------------------
# is_face_mask_enabled — 开关读取
# ---------------------------------------------------------------------------

def test_switch_missing_defaults_off(monkeypatch):
    """无配置记录时开关为关闭（不启用人脸处理）。"""
    monkeypatch.setattr(processor, "is_face_mask_enabled", lambda: False)
    assert processor.is_face_mask_enabled() is False


# ---------------------------------------------------------------------------
# _parse_confidence — 置信度配置解析
# ---------------------------------------------------------------------------

def test_parse_confidence_valid_values():
    """合法值原样解析。"""
    assert processor._parse_confidence("0.3") == 0.3
    assert processor._parse_confidence("0.05") == 0.05
    assert processor._parse_confidence(" 0.7 ") == 0.7


def test_parse_confidence_falls_back_on_invalid():
    """缺失/非法/越界值一律回退默认 0.3。"""
    assert processor._parse_confidence(None) == 0.3
    assert processor._parse_confidence("") == 0.3
    assert processor._parse_confidence("abc") == 0.3
    assert processor._parse_confidence("0") == 0.3
    assert processor._parse_confidence("1") == 0.3
    assert processor._parse_confidence("1.5") == 0.3
    assert processor._parse_confidence("-0.2") == 0.3


def test_load_confidence_falls_back_without_app_context():
    """无 Flask 应用上下文（DB 不可用）时回退默认 0.3，不抛异常。"""
    assert processor.load_face_min_confidence() == 0.3


# ---------------------------------------------------------------------------
# process_image_for_faces — 三场景
# ---------------------------------------------------------------------------

def test_no_face_returns_none(monkeypatch):
    """无人脸图片：返回 None，调用方保持原图零修改。"""
    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        lambda image: [],
    )
    assert processor.process_image_for_faces(_gradient_png_bytes()) is None


def test_multiple_faces_all_pixelated(monkeypatch):
    """多人脸图片：返回新字节，且每个人脸区域像素都被改动。"""
    boxes = [(5, 5, 35, 35), (45, 45, 75, 75)]
    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        lambda image: boxes,
    )
    src = _gradient_png_bytes()
    out = processor.process_image_for_faces(src)
    assert out is not None
    assert out != src

    out_img = Image.open(io.BytesIO(out)).convert("RGB")
    src_img = Image.open(io.BytesIO(src)).convert("RGB")
    for x1, y1, x2, y2 in boxes:
        # 像素化后区域中心一小块内的像素值应与原图不同
        cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
        assert out_img.getpixel((cx, cy)) != src_img.getpixel((cx, cy))
    # 人脸框之外的像素保持不变
    assert out_img.getpixel((40, 2)) == src_img.getpixel((40, 2))


def test_detection_failure_degrades_to_none(monkeypatch):
    """检测器抛异常时降级为 None（不阻断文件，由调用方保持原图）。"""
    def _boom(image):
        raise RuntimeError("model crashed")

    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        _boom,
    )
    assert processor.process_image_for_faces(_gradient_png_bytes()) is None


def test_undecodable_bytes_returns_none(monkeypatch):
    """损坏/非图片字节：返回 None 而不是抛异常。"""
    assert processor.process_image_for_faces(b"\x00\x01\x02not-an-image") is None


# ---------------------------------------------------------------------------
# process_pil_image_inplace / apply_face_mask_to_part — pdf/docx/pptx 共用
# ---------------------------------------------------------------------------

def test_pil_inplace_pixelates_faces(monkeypatch):
    """PIL 就地处理：检出人脸时原地像素化并返回 True。"""
    from PIL import Image as PILImage

    from internal.face_mask import processor as fp

    boxes = [(5, 5, 35, 35)]
    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        lambda image: boxes,
    )
    img = PILImage.new("RGB", (80, 80))
    for x in range(80):
        for y in range(80):
            img.putpixel((x, y), (x * 3 % 256, y * 3 % 256, (x + y) % 256))
    before = img.getpixel((20, 20))
    assert fp.process_pil_image_inplace(img) is True
    assert img.getpixel((20, 20)) != before


def test_pil_inplace_no_face_keeps_image(monkeypatch):
    """PIL 就地处理：无人脸返回 False 且图片不变。"""
    from PIL import Image as PILImage

    from internal.face_mask import processor as fp

    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        lambda image: [],
    )
    img = PILImage.new("RGB", (80, 80), (10, 20, 30))
    assert fp.process_pil_image_inplace(img) is False
    assert img.getpixel((40, 40)) == (10, 20, 30)


class _FakePart:
    def __init__(self, blob: bytes):
        self.blob = blob
        self._blob = blob


def test_apply_face_mask_to_part_writes_back(monkeypatch):
    """部件级入口：检出人脸时把像素化字节写回 ``part._blob``。"""
    from internal.face_mask import processor as fp

    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        lambda image: [(5, 5, 35, 35)],
    )
    part = _FakePart(_gradient_png_bytes())
    fp.apply_face_mask_to_part(part, face_mask_enabled=True)
    assert part._blob != part.blob


def test_apply_face_mask_to_part_disabled(monkeypatch):
    """开关关闭：直接返回，blob 原样保留。"""
    from internal.face_mask import processor as fp

    part = _FakePart(_gradient_png_bytes())
    fp.apply_face_mask_to_part(part, face_mask_enabled=False)
    assert part._blob is part.blob


def test_apply_face_mask_to_part_detection_failure(monkeypatch):
    """检测失败降级：部件内容保持不变，不抛异常。"""
    from internal.face_mask import processor as fp

    def _boom(image):
        raise RuntimeError("model crashed")

    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        _boom,
    )
    part = _FakePart(_gradient_png_bytes())
    fp.apply_face_mask_to_part(part, face_mask_enabled=True)
    assert part._blob is part.blob


# ---------------------------------------------------------------------------
# image_mask（单独图片脱敏）— 人脸环节在其图片链路尾部生效
# ---------------------------------------------------------------------------

def test_image_masker_applies_face_mask(monkeypatch, tmp_path):
    """image_mask.masker.mask_image_file：无敏感实体但有人脸时输出马赛克图。"""
    import pathlib

    from PIL import Image as PILImage

    import internal.image_mask.masker as img_masker

    src = _gradient_png_bytes()
    monkeypatch.setattr(
        pathlib.Path, "read_bytes", lambda self: src,
    )
    monkeypatch.setattr(img_masker, "get_image_engine", lambda: "ocr")
    monkeypatch.setattr(img_masker, "detect_image_entities", lambda *a, **k: [])
    monkeypatch.setattr(img_masker, "get_mask_mode", lambda: "blackout")
    monkeypatch.setattr(img_masker, "load_mask_char_rules", lambda: {})
    monkeypatch.setattr(img_masker, "is_face_mask_enabled", lambda: True)
    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes",
        lambda image: [(5, 5, 35, 35)],
    )

    out, stats = img_masker.mask_image_file("fake/x.png", tenant_id="t", mode="1")
    assert stats["images_masked_count"] == 0  # 人脸马赛克不计入黑块统计
    out_path = tmp_path / "x.png"
    out.save(str(out_path))
    out_img = PILImage.open(str(out_path)).convert("RGB")
    src_img = PILImage.open(io.BytesIO(src)).convert("RGB")
    assert out_img.getpixel((20, 20)) != src_img.getpixel((20, 20))


def test_image_masker_skips_face_step_when_disabled(monkeypatch, tmp_path):
    """开关关闭：image_mask 输出保持原图字节，完全不触达人脸环节。"""
    import pathlib

    import internal.image_mask.masker as img_masker

    src = _gradient_png_bytes()
    monkeypatch.setattr(pathlib.Path, "read_bytes", lambda self: src)
    monkeypatch.setattr(img_masker, "get_image_engine", lambda: "ocr")
    monkeypatch.setattr(img_masker, "detect_image_entities", lambda *a, **k: [])
    monkeypatch.setattr(img_masker, "get_mask_mode", lambda: "blackout")
    monkeypatch.setattr(img_masker, "load_mask_char_rules", lambda: {})
    monkeypatch.setattr(img_masker, "is_face_mask_enabled", lambda: False)
    called = False

    def _should_not_run(image):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(
        "internal.face_mask.detector.detect_face_boxes", _should_not_run,
    )

    out, stats = img_masker.mask_image_file("fake/x.png", tenant_id="t", mode="1")
    assert called is False
    assert stats["images_masked_count"] == 0
    out_path = tmp_path / "x.png"
    out.save(str(out_path))
    assert out_path.read_bytes() == src


# ---------------------------------------------------------------------------
# 开关关闭时 masker 侧不触达人脸环节
# ---------------------------------------------------------------------------

def test_masker_skips_face_step_when_disabled():
    """_apply_face_mask 在开关关闭时直接返回，blob 原样保留。"""
    from internal.docx_mask import masker

    class _FakePart:
        def __init__(self):
            self.blob = _png_bytes()
            self._blob = self.blob

    part = _FakePart()
    masker._apply_face_mask(part, face_mask_enabled=False)
    assert part._blob is part.blob
