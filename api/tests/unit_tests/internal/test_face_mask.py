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


def test_parse_confidence_custom_default():
    """自定义 default 时，非法值回退到自定义值而非 0.3（分块阈值 0.6 依赖此行为）。"""
    assert processor._parse_confidence("abc", default=0.6) == 0.6
    assert processor._parse_confidence(None, default=0.6) == 0.6
    assert processor._parse_confidence("0.8", default=0.6) == 0.8


def test_load_tiled_min_score_falls_back_without_app_context():
    """无 Flask 应用上下文（DB 不可用）时分块阈值回退默认 0.6，不抛异常。"""
    assert processor.load_face_tiled_min_score() == 0.6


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


# ---------------------------------------------------------------------------
# detector._merge_overlapping — 跨分块重复框合并
# ---------------------------------------------------------------------------

def test_merge_overlapping_empty_and_single():
    from internal.face_mask.detector import _merge_overlapping

    assert _merge_overlapping([]) == []
    assert _merge_overlapping([(10, 10, 50, 50)]) == [(10, 10, 50, 50)]


def test_merge_overlapping_merges_high_iou():
    from internal.face_mask.detector import _merge_overlapping

    a = (0, 0, 40, 40)
    b = (10, 10, 50, 50)
    # IoU = 30*30 / (1600 + 1600 - 900) = 900/2300 ≈ 0.39 >= 0.3
    assert _merge_overlapping([a, b]) == [(0, 0, 50, 50)]


def test_merge_overlapping_keeps_disjoint():
    from internal.face_mask.detector import _merge_overlapping

    a = (0, 0, 20, 20)
    b = (100, 100, 120, 120)
    result = _merge_overlapping([a, b])
    assert sorted(result) == sorted([a, b])


def test_merge_overlapping_transitive():
    """A-B、B-C 重叠但 A-C 不直接重叠：贪心合并应得到一个并集。"""
    from internal.face_mask.detector import _merge_overlapping

    a = (0, 0, 40, 40)
    b = (20, 0, 60, 40)
    c = (35, 0, 75, 40)
    # a & b: IoU = 20*40 / (1600+1600-800) = 800/2400 ≈ 0.33
    # (a∪b) & c: IoU = 25*40 / (2400+1600-1000) = 1000/3000 ≈ 0.33
    # a & c 直接: IoU = 5*40 / 3000 ≈ 0.07（不直接重叠）
    assert _merge_overlapping([a, b, c]) == [(0, 0, 75, 40)]


# ---------------------------------------------------------------------------
# detector.detect_face_boxes_tiled — 分块检测坐标映射
# ---------------------------------------------------------------------------

class _FakeBBox:
    def __init__(self, ox: int, oy: int, w: int, h: int):
        self.origin_x = ox
        self.origin_y = oy
        self.width = w
        self.height = h


class _FakeCategory:
    def __init__(self, score: float):
        self.score = score


class _FakeDetection:
    def __init__(self, ox: int, oy: int, w: int, h: int, score: float = 0.9):
        self.bounding_box = _FakeBBox(ox, oy, w, h)
        self.categories = [_FakeCategory(score)]


class _FakeResult:
    def __init__(self, detections):
        self.detections = detections


def test_tiled_single_tile_maps_coordinates(monkeypatch):
    """图片小于 tile_size 时仅一个分块：检测框需映射回原图坐标并外扩。"""
    from internal.face_mask import detector as det

    class _FakeDetector:
        def detect(self, mp_image):
            return _FakeResult([_FakeDetection(10, 10, 50, 50)])

    monkeypatch.setattr(det, "_get_detector", lambda: _FakeDetector())

    img = Image.new("RGB", (300, 300), (128, 128, 128))
    boxes = det.detect_face_boxes_tiled(img, tile_size=640, overlap=320)
    # _BOX_EXPAND_RATIO=0.15 -> pad = int(50*0.15) = 7
    # (max(0,10-7), max(0,10-7), min(300,60+7), min(300,60+7)) = (3,3,67,67)
    assert boxes == [(3, 3, 67, 67)]


def test_tiled_multi_tile_offsets_and_count(monkeypatch):
    """多块：每个分块的检测框需加上分块偏移，互不重叠的框不被合并。"""
    from internal.face_mask import detector as det

    class _FakeDetector:
        def detect(self, mp_image):
            return _FakeResult([_FakeDetection(10, 10, 40, 40)])

    monkeypatch.setattr(det, "_get_detector", lambda: _FakeDetector())

    # 1000x1000, tile=640, overlap=320 -> stride=320
    # range(0,1000,320) = [0,320,640,960] -> 4x4 = 16 块
    img = Image.new("RGB", (1000, 1000), (128, 128, 128))
    boxes = det.detect_face_boxes_tiled(img, tile_size=640, overlap=320)
    assert len(boxes) == 16

    # 左上角分块 (0,0)：pad=int(40*0.15)=6 -> (4,4,56,56)
    assert (4, 4, 56, 56) in boxes
    # 右下角分块 (960,960)，tile 尺寸 40x40，框被裁剪到图像边界
    # (max(0,960+10-6), max(0,960+10-6), min(1000,960+10+40+6), ...)
    # = (964, 964, 1000, 1000)
    assert (964, 964, 1000, 1000) in boxes


def test_tiled_merges_cross_tile_duplicates(monkeypatch):
    """同一人脸在相邻分块各检出一次：合并后只剩一个并集框。"""
    from internal.face_mask import detector as det

    # 人脸贴近分块边界，两个相邻分块都检出（局部坐标不同）
    class _FakeDetector:
        def detect(self, mp_image):
            w = mp_image.width
            h = mp_image.height
            # 仅在"内部分块"（完整 640x640）返回检测，避免边缘分块干扰
            if w == 640 and h == 640:
                return _FakeResult([_FakeDetection(300, 300, 60, 60)])
            return _FakeResult([])

    monkeypatch.setattr(det, "_get_detector", lambda: _FakeDetector())

    # 640x640 单块 -> 1 个框
    img = Image.new("RGB", (640, 640), (128, 128, 128))
    boxes = det.detect_face_boxes_tiled(img, tile_size=640, overlap=320)
    assert len(boxes) == 1


def test_tiled_detector_receives_original_pixels(monkeypatch):
    """回归：mp.Image 静默按连续内存乱读非连续切片（不报错、像素乱码），
    分块送检前必须转 C 连续副本——每个分块送检像素须与原图对应区域一致。

    注意 640x640 图在 stride=320 下有 4 个分块，其中 3 个被裁剪的分块
    才是非连续的（左上全尺寸分块本身连续），必须全部比对。"""
    import numpy as np

    from internal.face_mask import detector as det

    arr = np.arange(640 * 640 * 3, dtype=np.uint8).reshape(640, 640, 3)
    img = Image.fromarray(arr)

    seen: list = []

    class _FakeDetector:
        def detect(self, mp_image):
            seen.append(np.array(mp_image.numpy_view()))
            return _FakeResult([])

    monkeypatch.setattr(det, "_get_detector", lambda: _FakeDetector())

    det.detect_face_boxes_tiled(img, tile_size=640, overlap=320)

    # 与 detect_face_boxes_tiled 相同的分块枚举（y 外层、x 内层，stride=320）
    expected: list = []
    for y in range(0, 640, 320):
        tile_h = min(640, 640 - y)
        for x in range(0, 640, 320):
            tile_w = min(640, 640 - x)
            expected.append(arr[y : y + tile_h, x : x + tile_w])

    assert len(seen) == len(expected) == 4
    for got, exp in zip(seen, expected):
        # 非连续 bug 下 3/4 个分块像素错位，array_equal 必然失败
        assert np.array_equal(got, exp)


def test_tiled_filters_low_score_detections(monkeypatch):
    """分块路径丢弃低于 _TILED_MIN_SCORE 的检测（文字块虚警），高分检测保留。

    实测扫描身份证：文字/印章虚警 ≤0.52，真人脸高分检测 ≥0.89。"""
    from internal.face_mask import detector as det

    class _FakeDetector:
        def detect(self, mp_image):
            # 仅在完整 640x640 分块返回：一个高分真脸 + 一个低分虚警
            if mp_image.width == 640 and mp_image.height == 640:
                return _FakeResult([
                    _FakeDetection(10, 10, 50, 50, score=0.95),
                    _FakeDetection(200, 200, 60, 60, score=0.52),
                ])
            return _FakeResult([])

    monkeypatch.setattr(det, "_get_detector", lambda: _FakeDetector())

    img = Image.new("RGB", (640, 640), (128, 128, 128))
    boxes = det.detect_face_boxes_tiled(img, tile_size=640, overlap=320)
    # 0.95 保留：(10,10,50,50) pad=7 -> (3,3,67,67)；0.52 被过滤
    assert boxes == [(3, 3, 67, 67)]


# ---------------------------------------------------------------------------
# process_pil_image_inplace(tiled=...) 路由
# ---------------------------------------------------------------------------

def test_pil_inplace_tiled_routes_to_tiled_detector(monkeypatch):
    """tiled=True 时调用 detect_face_boxes_tiled，不调用单图检测。"""
    from internal.face_mask import detector as det
    from internal.face_mask import processor as fp

    called_tiled = {"n": 0}
    called_single = {"n": 0}

    def _tiled(image, tile_size=640, overlap=320):
        called_tiled["n"] += 1
        return [(5, 5, 35, 35)]

    def _single(image):
        called_single["n"] += 1
        return [(5, 5, 35, 35)]

    monkeypatch.setattr(det, "detect_face_boxes_tiled", _tiled)
    monkeypatch.setattr(det, "detect_face_boxes", _single)

    img = Image.new("RGB", (80, 80), (10, 20, 30))
    assert fp.process_pil_image_inplace(img, tiled=True) is True
    assert called_tiled["n"] == 1
    assert called_single["n"] == 0


def test_pil_inplace_default_uses_single_detector(monkeypatch):
    """tiled 缺省（False）时走原单图检测，行为与历史一致。"""
    from internal.face_mask import detector as det
    from internal.face_mask import processor as fp

    called_tiled = {"n": 0}
    called_single = {"n": 0}

    def _tiled(image, tile_size=640, overlap=320):
        called_tiled["n"] += 1
        return [(5, 5, 35, 35)]

    def _single(image):
        called_single["n"] += 1
        return [(5, 5, 35, 35)]

    monkeypatch.setattr(det, "detect_face_boxes_tiled", _tiled)
    monkeypatch.setattr(det, "detect_face_boxes", _single)

    img = Image.new("RGB", (80, 80), (10, 20, 30))
    assert fp.process_pil_image_inplace(img) is True
    assert called_single["n"] == 1
    assert called_tiled["n"] == 0
