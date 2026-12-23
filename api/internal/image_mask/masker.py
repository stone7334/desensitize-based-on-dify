"""Mask standalone image files (jpg/png/bmp/webp/tiff) for the doc-masking pipeline.

This module is the image-only analogue of ``internal.docx_mask.masker`` and
``internal.pdf_mask.masker``: it takes a single image file on local disk,
runs it through the shared image-detection engine (PP-OCR or Qwen2-VL,
selected by the same ``get_image_engine()`` helper every other masker uses),
burns the detected sensitive regions into a pixel copy via
``internal.image_mask.burn_in.burn_masked_image``, and returns a saveable
object plus the standard ``stats`` dict.

Supported input formats: ``jpg``, ``jpeg``, ``png``, ``bmp``, ``webp``,
``tif``, ``tiff``. The output keeps the **original extension** — the burned
PNG bytes produced by ``burn_masked_image`` are re-encoded by
:class:`ImageMaskedOutput` into the source format (JPEG quality 95, PNG/BMP
lossless, WebP quality 95, TIFF with the original compression where
possible).

Multi-page TIFFs are **not** supported in this phase: ``PIL.Image.open``
and ``cv2.imdecode`` both only expose the first page, so burning just that
page and saving back would silently drop every other page. The masker
detects ``n_frames > 1`` and raises :class:`MaskingDetectionError` with a
clear message instead of producing a truncated file.

The same invariants as the docx/pdf image paths apply:

* EXIF orientation is **not** applied (``burn_masked_image`` decodes without
  ``exif_transpose`` so its 0–1000 bbox space matches the OCR engine's).
  The frontend must render the ``<img>`` with ``image-orientation: none``
  to keep highlights aligned.
* The global ``imgmaskmode`` code dictionary selects ``blackout`` (opaque
  blocks, true redaction) or ``highlight`` (coloured translucent polygons).
* Per-type ``mask_char_rule`` from ``memprivacy_scope_types`` drives
  character-range blackout when ``image_char_bboxes`` are available.
"""

import io
import logging
import os
import pathlib
from collections.abc import Callable

from PIL import Image

from internal.face_mask.processor import is_face_mask_enabled, process_image_for_faces
from internal.image_detect import detect_image_entities, get_image_engine
from internal.image_mask.burn_in import burn_masked_image, get_mask_mode, load_mask_char_rules
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    ModelUnavailableError,
    ProgressCallbackInput,
    ProgressUnitDetail,
    adapt_progress_cb,
)
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

# Extensions the standalone-image masker accepts. Keep in sync with
# ``DOC_MASKING_ALLOWED_EXTENSIONS`` and ``LOCAL_FILE_BROWSE_MASKING_EXTRA_EXTENSIONS``
# so "can be masked" == "can be listed" == "can be previewed".
SUPPORTED_IMAGE_EXTENSIONS: frozenset[str] = frozenset(
    {"jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"}
)

# JPEG/WebP re-encode quality. burn_masked_image returns 8-bit RGB PNG bytes,
# so saving as JPEG/WebP is lossy; 95 keeps the visual difference negligible
# while keeping file size reasonable.
_LOSSY_QUALITY = 95


class ImageMaskedOutput:
    """Saveable wrapper around the burned (or original-fallback) image bytes.

    ``burn_masked_image`` always returns PNG bytes (RGBA composited to RGB).
    To honour the "output keeps the source extension" contract, :meth:`save`
    re-decodes those PNG bytes with PIL and writes them back in the format
    implied by ``path``'s extension. The original image's TIFF compression is
    preserved when available; everything else uses sensible defaults.
    """

    def __init__(self, burned_bytes: bytes, original_bytes: bytes, original_ext: str) -> None:
        # ``burned_bytes`` is None when there was nothing to burn (no entities
        # or no drawable bbox); in that case we fall back to the original bytes
        # so every masked file still exists on disk (mirrors docx behaviour).
        self._bytes = burned_bytes or original_bytes
        self._original_ext = original_ext

    def save(self, path: str) -> None:
        ext = os.path.splitext(path)[1].lower().lstrip(".")
        img = Image.open(io.BytesIO(self._bytes))
        # burn_masked_image composites to RGB; force the mode so JPEG (which
        # has no alpha) and other formats never see a stray RGBA frame.
        if img.mode != "RGB":
            img = img.convert("RGB")

        save_kwargs: dict = {}
        if ext in ("jpg", "jpeg"):
            fmt = "JPEG"
            save_kwargs = {"quality": _LOSSY_QUALITY}
        elif ext == "png":
            fmt = "PNG"
        elif ext == "bmp":
            fmt = "BMP"
        elif ext == "webp":
            fmt = "WEBP"
            save_kwargs = {"quality": _LOSSY_QUALITY}
        elif ext in ("tif", "tiff"):
            fmt = "TIFF"
            # Preserve the original compression if we captured it; PIL defaults
            # to uncompressed TIFF otherwise, which can balloon the file size.
            compression = _tiff_compression_for(self._original_ext)
            if compression:
                save_kwargs = {"compression": compression}
        else:
            # Defensive: unknown extension → PNG (lossless, universal).
            fmt = "PNG"

        img.save(path, format=fmt, **save_kwargs)


# Original TIFF compression captured at mask time, keyed by source extension
# (only "tif"/"tiff" ever carry a value). Module-level so the worker can read
# it between ``mask_image_file`` returning and ``.save()`` being called.
_tiff_compression_by_ext: dict[str, str | None] = {}


def _tiff_compression_for(ext: str) -> str | None:
    return _tiff_compression_by_ext.get(ext)


def build_masked_output_path(file_path: str) -> str:
    """``<原名>_脱敏_<yyyyMMdd_HHmmss><原扩展名>`` — same convention as docx/pdf.

    The extension is preserved so a ``.jpg`` source produces a ``.jpg``
    masked copy, never a ``.png``.
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


def mask_image_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[ImageMaskedOutput, dict]:
    """Mask one standalone image file in memory.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  When bytes
    are passed the caller must additionally supply ``file_ext`` (lowercase,
    no leading dot) so we can run the format whitelist and the multi-page
    TIFF guard.  Contract mirrors ``internal.docx_mask.masker.mask_docx_file``:
    does not write to disk, raises :class:`MaskingInterruptedError` on halt
    and lets detection failures propagate as :class:`MaskingDetectionError`.
    """
    import io as _io
    if isinstance(file_path, bytes):
        original_bytes = file_path
        if file_ext is None:
            raise ValueError("file_ext is required when file_path is bytes")
        ext = file_ext.lower().lstrip(".")
    elif isinstance(file_path, _io.IOBase):
        original_bytes = file_path.read()
        if file_ext is None:
            raise ValueError("file_ext is required when file_path is IO")
        ext = file_ext.lower().lstrip(".")
    else:
        ext = file_ext or os.path.splitext(file_path)[1].lower().lstrip(".")
        try:
            original_bytes = pathlib.Path(file_path).read_bytes()
        except OSError as exc:
            raise MaskingDetectionError(f"无法读取图片文件：{exc}") from exc

    if not original_bytes:
        raise MaskingDetectionError("图片文件为空")

    # Multi-page TIFF guard: PIL and cv2 both only expose the first page, so
    # burning just that page and saving back would silently drop pages 2..N.
    # Reject up front with a clear message rather than producing a truncated
    # masked copy. (Single-page TIFFs and all other formats pass through.)
    try:
        probe = Image.open(io.BytesIO(original_bytes))
        n_frames = getattr(probe, "n_frames", 1)
    except Exception as exc:
        raise MaskingDetectionError(f"无法解码图片：{exc}") from exc

    if ext in ("tif", "tiff") and n_frames > 1:
        raise MaskingDetectionError(
            f"多页 TIFF（{n_frames} 页）暂不支持图片脱敏，请先拆分为单页图片"
        )

    # Capture the original TIFF compression so ImageMaskedOutput.save can
    # re-apply it (avoids ballooning a LZW-compressed scan to uncompressed).
    _tiff_compression_by_ext.clear()
    if ext in ("tif", "tiff"):
        _tiff_compression_by_ext[ext] = probe.info.get("compression")

    engine = get_image_engine()

    if should_stop_cb and should_stop_cb():
        raise MaskingInterruptedError

    report_progress = adapt_progress_cb(progress_cb)
    if report_progress is not None:
        report_progress(0, 1, None)

    # Detection engines copy this label into every entity's ``image_url`` (and
    # the entity details below also expose it as ``image_part``), and the task
    # row persists those entities as JSONB — so it must be a JSON-safe string.
    # The doc-masking pipeline passes raw file bytes (library and local mode
    # alike), which is not serialisable; fall back to a single-image label.
    image_url = file_path if isinstance(file_path, str) else "image:1"
    try:
        entities = detect_image_entities(
            original_bytes,
            image_url,
            engine or "vl",
            mode,
            tenant_id,
        )
    except ModelUnavailableError:
        raise
    except Exception as exc:
        # Failing the whole file (rather than leaving it unmasked) keeps the
        # image-masking semantics consistent with docx/pdf — no "fake success"
        # zero-entity copy.
        logger.exception("Image detection failed for %s", file_path)
        raise MaskingDetectionError(f"图片检测失败：{exc}") from exc

    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()
    # 人像检测开关（默认关闭）：开启时在涂抹黑块后追加人脸马赛克
    face_mask_enabled = is_face_mask_enabled()

    burned_bytes: bytes | None = None
    if entities:
        try:
            burned_bytes = burn_masked_image(original_bytes, entities, mask_mode, char_rules)
        except Exception as exc:
            logger.exception("Image mask burning failed for %s", file_path)
            raise MaskingDetectionError(f"图片打码失败：{exc}") from exc

    images_masked = 1 if burned_bytes else 0

    # 涂抹黑块后紧跟人脸检测+马赛克（可选，默认关闭）：基于当前字节
    # （已打黑块或原图）执行，检出人脸则改写输出；马赛克不改变
    # images_masked 计数语义（与 docx/pdf 一致，仅统计敏感黑块）
    if face_mask_enabled:
        face_bytes = process_image_for_faces(burned_bytes or original_bytes)
        if face_bytes is not None:
            burned_bytes = face_bytes

    # Entity detail mirrors the docx/pdf image-entity schema so the existing
    # ``MaskedImageEntity`` frontend type and sidebar work unchanged.
    image_entity_details = [
        {
            **ent,
            "kind": "image",
            "image_index": 0,
            "image_part": image_url,
        }
        for ent in entities
    ]

    if report_progress is not None:
        image_detail: ProgressUnitDetail = {"unit_kind": "image"}
        report_progress(1, 1, image_detail)

    stats = {
        "text_entities_count": 0,
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": [],
        "image_entities": image_entity_details,
    }
    return ImageMaskedOutput(burned_bytes, original_bytes, ext), stats
