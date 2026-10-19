"""人脸检测+马赛克编排入口。

- :func:`is_face_mask_enabled` 读取设置页开关（``code_dictionary`` 的
  ``imgfacemask``），无记录/异常时一律视为关闭（默认不启用）。
- :func:`process_image_for_faces` 对单张图片做人脸检测并马赛克，
  返回处理后的图片字节；无人脸或处理失败时返回 ``None``，
  调用方据此保持原图不变——人脸环节的任何失败都不阻断文件脱敏。
- :func:`process_pil_image_inplace` 供 pdf 等以 PIL 对象承载图片的
  流程就地马赛克；:func:`apply_face_mask_to_part` 供 docx/pptx 等
  以包部件（``part._blob``）承载图片的流程回写字节。
"""

import io
import logging

from PIL import Image
from sqlalchemy import select

logger = logging.getLogger(__name__)

_CODE_TYPE_FACE_MASK = "imgfacemask"
_CODE_TYPE_FACE_CONFIDENCE = "imgfaceconf"
# 人脸检测置信度默认阈值：设置页未配置/配置非法时使用
_DEFAULT_MIN_CONFIDENCE = 0.3


def is_face_mask_enabled() -> bool:
    """读取 ``imgfacemask`` 开关；无记录/读取失败/值非 ``true`` 均为关闭。"""
    try:
        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == _CODE_TYPE_FACE_MASK)
        )
    except Exception:
        logger.exception("failed to read imgfacemask dictionary")
        return False
    if not entry:
        return False
    return (entry.code_name or "").strip().lower() == "true"


def _parse_confidence(value: str | None) -> float:
    """解析置信度配置；缺失/非法/越界（不在 0~1 开区间）时回退默认值。"""
    if value is None:
        return _DEFAULT_MIN_CONFIDENCE
    try:
        conf = float(value.strip())
    except (ValueError, AttributeError):
        return _DEFAULT_MIN_CONFIDENCE
    if not 0.0 < conf < 1.0:
        return _DEFAULT_MIN_CONFIDENCE
    return conf


def load_face_min_confidence() -> float:
    """读取 ``imgfaceconf`` 置信度阈值；无记录/读取失败/值非法时回退 0.3。"""
    try:
        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == _CODE_TYPE_FACE_CONFIDENCE)
        )
    except Exception:
        logger.exception("failed to read imgfaceconf dictionary")
        return _DEFAULT_MIN_CONFIDENCE
    if not entry:
        return _DEFAULT_MIN_CONFIDENCE
    return _parse_confidence(entry.code_name)


def process_pil_image_inplace(image: Image.Image) -> bool:
    """对 PIL 图片就地做人脸马赛克（直接修改传入图片）。

    要求传入 RGB 模式图片（调用方先 ``convert("RGB")``）。
    检出人脸并完成马赛克返回 ``True``；无人脸/检测失败返回 ``False``，
    所有异常消化为 warning 日志，绝不向上抛。
    """
    from internal.face_mask.detector import detect_face_boxes
    from internal.face_mask.mosaic import pixelate_region

    try:
        boxes = detect_face_boxes(image)
    except Exception:
        logger.warning("face mask: face detection failed, skipped", exc_info=True)
        return False
    if not boxes:
        return False
    for box in boxes:
        pixelate_region(image, box)
    return True


def apply_face_mask_to_part(part, face_mask_enabled: bool) -> None:
    """对包部件（python-docx / python-pptx 共通接口）就地追加人脸马赛克。

    开关关闭时直接返回；否则基于部件当前 ``blob`` 做人脸检测——检出
    人脸则把像素化后的字节写回 ``part._blob``；无人脸/图片损坏/检测
    失败时保持当前内容不变（人脸环节任何失败都不阻断文件，与文本/
    敏感图检测的严格失败语义相互独立）。
    """
    if not face_mask_enabled:
        return
    new_blob = process_image_for_faces(part.blob)
    if new_blob is not None:
        part._blob = new_blob


def process_image_for_faces(blob: bytes) -> bytes | None:
    """对图片字节做人脸检测与马赛克，返回处理后字节或 ``None``。

    ``None`` 表示无需替换（无人脸 / 图片无法解码 / 检测失败），
    所有异常都在内部消化为 warning 日志，绝不向上抛。
    """
    # 延迟导入：开关关闭时完全不加载 mediapipe，避免无关环境的导入开销
    from internal.face_mask.detector import detect_face_boxes
    from internal.face_mask.mosaic import pixelate_region

    try:
        image = Image.open(io.BytesIO(blob))
        image.load()
    except Exception:
        logger.warning("face mask: image bytes not decodable, skipped")
        return None

    try:
        boxes = detect_face_boxes(image)
    except Exception:
        logger.warning("face mask: face detection failed, skipped", exc_info=True)
        return None
    if not boxes:
        return None

    work = image.convert("RGB")
    for box in boxes:
        pixelate_region(work, box)

    buf = io.BytesIO()
    work.save(buf, format="PNG")
    return buf.getvalue()
