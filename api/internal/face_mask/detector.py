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

_MODEL_PATH = os.path.join(os.path.dirname(__file__), "models", "blaze_face_short_range.tflite")
# 人脸框外扩比例：BlazeFace 的框紧贴面部，外扩一圈确保头发/下颌也被马赛克覆盖
_BOX_EXPAND_RATIO = 0.15

_detector = None
_detector_confidence: float | None = None
_detector_lock = threading.Lock()


def _get_detector():
    """懒加载并缓存 FaceDetector 单例；加载失败抛异常由调用方降级。

    每次调用读取设置页的置信度阈值（``imgfaceconf``，默认 0.3）；
    配置变化时重建检测器，使设置保存后无需重启服务即生效。
    """
    global _detector, _detector_confidence
    from internal.face_mask.processor import load_face_min_confidence

    confidence = load_face_min_confidence()
    if _detector is None or _detector_confidence != confidence:
        with _detector_lock:
            if _detector is None or _detector_confidence != confidence:
                from mediapipe.tasks.python.core import base_options
                from mediapipe.tasks.python.vision import FaceDetector, FaceDetectorOptions

                if _detector is not None:
                    _detector.close()
                options = FaceDetectorOptions(
                    base_options=base_options.BaseOptions(model_asset_path=_MODEL_PATH),
                    min_detection_confidence=confidence,
                )
                _detector = FaceDetector.create_from_options(options)
                _detector_confidence = confidence
                logger.info("face detector loaded from %s (min_confidence=%s)", _MODEL_PATH, confidence)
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
