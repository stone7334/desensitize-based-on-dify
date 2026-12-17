"""MediaPipe BlazeFace 人脸检测（Tasks API，懒加载单例）。

mediapipe 1.x 已移除旧的 ``mp.solutions.face_detection``，人脸检测走
``mediapipe.tasks.python.vision.FaceDetector``，模型文件不内置在 wheel
中，随仓库提供（``models/blaze_face_short_range.tflite``，短距模型，
覆盖证件照/截图中占画面比例较大的人脸；边缘裁剪、低清晰度人脸也能召回）。

检测器实例不保证线程安全，这里用一把锁把 ``detect`` 串行化
（docx 脱敏本身是串行处理图片，锁不会成为瓶颈）。
"""

import logging
import os
import threading

from PIL import Image

logger = logging.getLogger(__name__)

_BUNDLED_MODEL_DIR = os.path.join(os.path.dirname(__file__), "models")
_MODEL_FILENAME = "blaze_face_short_range.tflite"
# code_dictionary ``code_type`` for the face detection model directory.
FACE_MODEL_DIR_CODE_TYPE = "imgfacemodeldir"
# 人脸框外扩比例：BlazeFace 的框紧贴面部，外扩一圈确保头发/下颌也被马赛克覆盖
_BOX_EXPAND_RATIO = 0.15

_detector = None
_detector_confidence: float | None = None
_detector_model_path: str | None = None
_detector_lock = threading.Lock()


def get_bundled_model_dir() -> str:
    """随仓库提供的内置模型目录（api/internal/face_mask/models）。"""
    return _BUNDLED_MODEL_DIR


def get_face_model_dir() -> str:
    """读取人像检测模型目录 ``code_dictionary.imgfacemodeldir``。

    无记录/空值/读取失败时回退内置模型目录（随源码打包）。
    """
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == FACE_MODEL_DIR_CODE_TYPE)
        )
        raw = entry.code_name.strip() if entry is not None and entry.code_name else ""
    except Exception as e:
        logger.warning("读取 code_dictionary.imgfacemodeldir 失败，回退内置模型目录：%s", e)
        raw = ""
    return raw or _BUNDLED_MODEL_DIR


def get_face_model_path() -> str:
    """解析当前配置的人像检测模型文件路径（目录下固定文件名）。"""
    return os.path.join(get_face_model_dir(), _MODEL_FILENAME)


def _get_detector():
    """懒加载并缓存 FaceDetector 单例；加载失败抛异常由调用方降级。

    每次调用读取设置页的置信度阈值（``imgfaceconf``，默认 0.3）与模型
    目录（``imgfacemodeldir``，默认内置模型目录）；配置变化时重建检测器，
    使设置保存后无需重启服务即生效。
    """
    global _detector, _detector_confidence, _detector_model_path
    from internal.face_mask.processor import load_face_min_confidence

    confidence = load_face_min_confidence()
    model_path = get_face_model_path()
    if (
        _detector is None
        or _detector_confidence != confidence
        or _detector_model_path != model_path
    ):
        with _detector_lock:
            if (
                _detector is None
                or _detector_confidence != confidence
                or _detector_model_path != model_path
            ):
                from mediapipe.tasks.python.core import base_options
                from mediapipe.tasks.python.vision import FaceDetector, FaceDetectorOptions

                if _detector is not None:
                    _detector.close()
                options = FaceDetectorOptions(
                    base_options=base_options.BaseOptions(model_asset_path=model_path),
                    min_detection_confidence=confidence,
                )
                _detector = FaceDetector.create_from_options(options)
                _detector_confidence = confidence
                _detector_model_path = model_path
                logger.info("face detector loaded from %s (min_confidence=%s)", model_path, confidence)
    return _detector


def detect_face_boxes(image: Image.Image) -> list[tuple[int, int, int, int]]:
    """检测图片中的所有人脸，返回像素坐标框列表 ``[(x1, y1, x2, y2)]``。

    每个框已按比例外扩并裁剪到图片边界内；无人脸时返回空列表。
    模型加载/推理失败时抛异常，由调用方降级处理（不阻断文件）。
    """
    import mediapipe as mp
    import numpy as np

    rgb = image.convert("RGB")
    arr = np.asarray(rgb)
    mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=arr)

    detector = _get_detector()
    with _detector_lock:
        result = detector.detect(mp_image)

    img_w, img_h = rgb.size
    boxes: list[tuple[int, int, int, int]] = []
    for detection in result.detections:
        bb = detection.bounding_box
        pad_x = int(bb.width * _BOX_EXPAND_RATIO)
        pad_y = int(bb.height * _BOX_EXPAND_RATIO)
        x1 = max(0, bb.origin_x - pad_x)
        y1 = max(0, bb.origin_y - pad_y)
        x2 = min(img_w, bb.origin_x + bb.width + pad_x)
        y2 = min(img_h, bb.origin_y + bb.height + pad_y)
        if x2 > x1 and y2 > y1:
            boxes.append((x1, y1, x2, y2))
    return boxes


def _merge_overlapping(
    boxes: list[tuple[int, int, int, int]], iou_threshold: float = 0.3
) -> list[tuple[int, int, int, int]]:
    """Greedy union merge of highly-overlapping boxes.

    Tiled detection reports the same face in several adjacent tiles; without
    merging each tile would re-pixelate the region with a slightly different
    box.  Merging yields one tight box aligned with :func:`detect_face_boxes`.
    """
    merged = list(boxes)
    changed = True
    while changed:
        changed = False
        result: list[tuple[int, int, int, int]] = []
        used = [False] * len(merged)
        for i in range(len(merged)):
            if used[i]:
                continue
            x1, y1, x2, y2 = merged[i]
            used[i] = True
            for j in range(i + 1, len(merged)):
                if used[j]:
                    continue
                bx1, by1, bx2, by2 = merged[j]
                ix = max(0, min(x2, bx2) - max(x1, bx1))
                iy = max(0, min(y2, by2) - max(y1, by1))
                inter = ix * iy
                if inter == 0:
                    continue
                area_a = (x2 - x1) * (y2 - y1)
                area_b = (bx2 - bx1) * (by2 - by1)
                union = area_a + area_b - inter
                if union > 0 and inter / union >= iou_threshold:
                    x1, y1 = min(x1, bx1), min(y1, by1)
                    x2, y2 = max(x2, bx2), max(y2, by2)
                    used[j] = True
                    changed = True
            result.append((x1, y1, x2, y2))
        merged = result
    return merged


def detect_face_boxes_tiled(
    image: Image.Image,
    tile_size: int = 640,
    overlap: int = 320,
) -> list[tuple[int, int, int, int]]:
    """Detect faces on a large image via overlapping tiles.

    BlazeFace's single-shot run on a full-page scan loses small faces (e.g.
    the ID-card photo in an A4 扫描型 PDF) and, at low thresholds, fires
    oversized false positives on nearby text.  Splitting the image into
    ``tile_size`` tiles (50% ``overlap``) keeps each face large relative to
    the tile, so the configured confidence threshold both **recalls** real
    faces and **rejects** false positives — matching the docx path, where the
    embedded image already frames the face tightly.

    Returns boxes in the original image's pixel coordinates, expanded by the
    same ratio as :func:`detect_face_boxes`, with cross-tile duplicates
    merged.  For small images this is equivalent to a single full-image run.

    Detections below the tiled threshold (``imgfacetiledconf``, default 0.6,
    see ``processor.load_face_tiled_min_score``) are dropped before merging:
    tiling magnifies content relative to each tile, so text blocks fire as
    low-score false positives (measured ≤0.52 on scanned ID pages vs ≥0.89 for
    real faces); the whole-image path keeps the ``imgfaceconf`` threshold
    unchanged.

    Gotcha: each tile MUST be copied to a C-contiguous array before being
    handed to ``mp.Image``.  This mediapipe build silently reads a
    non-contiguous ndarray view as if it were row-major contiguous — no
    error is raised, but the detector receives scrambled pixels and misses
    every face (observed as "mosaic silently disappeared").
    """
    import mediapipe as mp
    import numpy as np

    rgb = image.convert("RGB")
    arr = np.asarray(rgb)
    img_h, img_w = arr.shape[:2]

    stride = max(1, tile_size - overlap)
    detector = _get_detector()
    raw_boxes: list[tuple[int, int, int, int]] = []

    from internal.face_mask.processor import load_face_tiled_min_score

    min_score = load_face_tiled_min_score()

    with _detector_lock:
        for y in range(0, img_h, stride):
            tile_h = min(tile_size, img_h - y)
            for x in range(0, img_w, stride):
                tile_w = min(tile_size, img_w - x)
                # 切片视图非 C 连续；mp.Image 会静默按连续内存乱读（见 docstring），
                # 必须先转连续副本（对已连续输入是零拷贝 no-op）。
                tile_arr = np.ascontiguousarray(arr[y : y + tile_h, x : x + tile_w])
                mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=tile_arr)
                result = detector.detect(mp_image)
                for detection in result.detections:
                    bb = detection.bounding_box
                    if not (bb.width > 0 and bb.height > 0):
                        continue
                    score = detection.categories[0].score if detection.categories else 0.0
                    if score < min_score:
                        continue
                    pad_x = int(bb.width * _BOX_EXPAND_RATIO)
                    pad_y = int(bb.height * _BOX_EXPAND_RATIO)
                    raw_boxes.append(
                        (
                            max(0, x + bb.origin_x - pad_x),
                            max(0, y + bb.origin_y - pad_y),
                            min(img_w, x + bb.origin_x + bb.width + pad_x),
                            min(img_h, y + bb.origin_y + bb.height + pad_y),
                        )
                    )

    return _merge_overlapping(raw_boxes)
