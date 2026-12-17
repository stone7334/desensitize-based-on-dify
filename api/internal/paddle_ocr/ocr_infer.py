"""PP-OCRv6-medium image OCR pipeline for sensitive-entity detection.

Purpose
-------
Wraps PaddleOCR (PP-OCRv6-medium) to read text out of images (one row at a
time, with four-point polygon + recognition confidence), then routes the
concatenated page text through the existing text-mode sensitive-entity
pipeline (RaNER + regex for mode=1, MemPrivacy for mode=2/3) so image
detection can reuse the exact same triage logic as text detection.

Each detected entity is then mapped back to the OCR row that contains it
(exact substring first, space-tolerant match as fallback) and the entity's
character offsets within the row are projected onto the row's four-point
polygon to derive a normalised (0-1000) bbox for frontend rendering.

Entities that span multiple OCR rows or cannot be aligned (OCR errors,
reordering, whitespace differences) are returned with ``image_bbox=None``;
they still appear in the entity list but the frontend will not draw a
bounding box for them.

Key invariants & gotchas
------------------------
- **Import order matters**: ``import torch`` MUST run before
  ``import paddle``/``paddleocr``. If paddle loads first, it inserts its
  ``libs/`` directory into the DLL search path and torch's subsequent
  ``shm.dll`` load gets hijacked by an incompatible OpenMP/MKL DLL, raising
  ``OSError: [WinError 127] 找不到指定的程序``. Setting
  ``KMP_DUPLICATE_LIB_OK`` does not help — the failure is a missing export
  in a same-named DLL, not a duplicate-load rejection. Pre-importing torch
  forces its DLLs into memory first; later paddle loads coexist fine.
- **Thread affinity (dedicated runner thread)**: PaddlePaddle's native
  predictor keeps thread-bound state — ``predictor.run()`` raises
  ``RuntimeError: Unknown exception`` when invoked from a thread other
  than the one that constructed it. This bites Celery ``--pool=threads``
  workers (and warm-up hooks that run on yet another thread). All
  engine-touching calls (``_recognise`` / ``warm_up``) are therefore
  marshalled through one process-wide daemon thread
  (``_run_in_ocr_thread``); the helper is re-entrant if called from the
  runner thread itself. If a cached predictor nevertheless crashes with
  that native error (observed once on a long-lived multi-queue worker),
  ``_predict_with_recovery`` discards the engine, rebuilds it on the
  runner thread (rebinding every predictor) and retries the image once.
- **Local model storage**: models live under the local-models root read
  strictly from dataset settings (``code_dictionary``
  ``code_type='ocrpdxroot'``, 图像检测模型设置里的 PP-OCR 模型目录), with
  PP-OCRv6 weights under ``<root>/official_models/<model_name>/``. There
  is **no hardcoded default and no fallback** (not env, not a default
  directory): missing/blank/unreadable rows or a non-directory path raise
  ``OcrModelsRootError`` on every OCR entry (video frame, image, Office
  embed, detection). The row is read on the caller thread and applied on
  the OCR runner thread before constructing the engine. Because paddlex
  captures ``PADDLE_PDX_CACHE_HOME`` in module constants at import time,
  changing the root after import also updates those cached dir attributes
  (``paddlex.utils.cache`` / ``official_models``).
- **Lazy engine singleton**: ``PaddleOCR(...)`` downloads + initialises
  detection/orientation/recognition models on first call (network I/O,
  ~10s cold start). The instance is cached in ``_OCR_ENGINE`` together
  with the root it was built from (``_OCR_ENGINE_ROOT``); repeated calls
  for the same root reuse it, and a changed root rebuilds the engine on
  the dedicated runner thread before the next OCR call.
- **No token accounting**: PaddleOCR is a CV pipeline, not an LLM. The
  caller in ``ner.py::_run_image_detection`` records only ``latency`` and
  ``entity_count`` under ``detection_token_usage["image"]``; this module
  does not write token usage itself.
- **Schema parity with Qwen2-VL path**: returned entities carry the same
  keys (``entity_text``/``entity_type``/``start``/``end``/``prob``/``source``
  /``image_url``/``image_bbox``) so ``ner.py`` and the frontend can treat
  VL and OCR results uniformly. ``source`` is set to ``"pp-ocrv6-medium"``
  so the UI can distinguish them from Qwen2-VL detections.
- **Per-character boxes** (``image_char_bboxes``): the engine is constructed
  with ``return_word_box=True`` so PaddleOCR additionally emits per-word
  content/boxes (``text_word`` / ``text_word_boxes``). CJK words are split
  per character by PaddleOCR itself; continuous ASCII/digit words (e.g. an
  18-digit ID number) arrive as ONE word, so we split their box evenly
  across the characters (digits are monospaced — safe). The expanded word
  content must equal the row text exactly, otherwise the row falls back to
  ``char_boxes=None`` and entities on it get no per-char boxes (never draw
  a misplaced black mask). ``image_char_bboxes`` is an axis-aligned
  [x1, y1, x2, y2] list (0-1000 normalised) with one entry per character of
  ``entity_text``; the frontend uses it for the "blackout" mask mode and
  falls back to the whole-row ``image_bbox`` when it is ``None``.
- **Bbox normalisation**: ``image_bbox`` is a four-point polygon in
  0-1000 normalised coordinates (matches Qwen2-VL's output convention),
  computed by projecting the entity's character offsets within its OCR row
  onto the row's polygon vertices. ``None`` means "no position available"
  — the entity is still listed but not drawn on the image.
"""

from __future__ import annotations

import logging
import os
import queue
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# ---------------------------------------------------------------------------
# Environment + import-order shims (must run before `import paddleocr`)
# ---------------------------------------------------------------------------
# Models live under the local-models root configured in dataset settings
# (`code_dictionary` `code_type='ocrpdxroot'`, 图像检测模型设置里的
# PP-OCR 模型目录) and are stored under `<root>/official_models/`. No
# hardcoded default path is exported at import time: the configured root
# is resolved strictly on each OCR entry and applied via
# `_apply_ocr_models_root` before the engine is constructed.
# Pre-import torch so its DLLs (libiomp5md, mkldnn, shm) are in memory
# before paddlepaddle registers its own (incompatible) versions. Without
# this, `import paddleocr` triggers `paddlex -> modelscope -> torch` and
# torch fails with WinError 127 loading shm.dll. This is a Windows-only
# DLL hijack issue and is harmless on Linux.
import torch  # noqa: F401  (intentional: imported for DLL-load side effect)

# Now it is safe to import paddleocr. Done lazily inside `_get_engine()`
# to keep `import internal.paddle_ocr.ocr_infer` cheap at request time.
# The names are imported once and cached on the module so the heavy
# `PaddleOCR(...)` constructor only runs on first detection call.
_PADDLEOCR_AVAILABLE = False
_PaddleOCR = None
_PADDLE_IMPORT_ERROR: str | None = None

try:
    from paddleocr import PaddleOCR as _PaddleOCRImpl  # type: ignore[import-not-found]

    _PADDLEOCR_AVAILABLE = True
    _PaddleOCR = _PaddleOCRImpl
except Exception as e:  # pragma: no cover - environment-level failure
    _PADDLE_IMPORT_ERROR = str(e)
    _PADDLEOCR_AVAILABLE = False


# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

# PP-OCRv6 is the model family. PaddleOCR 3.x selects models by `ocr_version`
# rather than the legacy 2.x `use_angle_cls` flag (deprecated, will be removed
# upstream). `lang='ch'` selects the Chinese recognition model — same family
# also handles English/digits since PP-OCRv6 medium is multilingual.
_OCR_VERSION = "PP-OCRv6"
_OCR_LANG = "ch"

# Output source tag stored on every entity so the frontend can distinguish
# OCR-derived detections from Qwen2-VL ones. Matches the convention used
# by `qwen_vl_infer.detect_image_sensitive_entities` (which uses
# "qwen2-vl-2b-f16").
_SOURCE_TAG = "pp-ocrv6-medium"

# Below this confidence, drop the OCR row entirely. Matches Qwen2-VL's
# confidence gate philosophy — low-recognition rows are noisier than useful.
_MIN_REC_SCORE = 0.5

# Bbox normalisation denominator (0-1000 range). Qwen2-VL emits the same
# normalisation, and the frontend BboxLayer maps it via
# `coord / 1000 * rendered_image_size`.
_BBOX_NORM = 1000.0


# ---------------------------------------------------------------------------
# Data shapes
# ---------------------------------------------------------------------------


@dataclass
class OcrLine:
    """One recognised text row plus its four-point polygon.

    ``quad`` is paddleocr's four-point polygon: top-left, top-right,
    bottom-right, bottom-left (clockwise from top-left), in absolute pixel
    coordinates relative to the OCR'd image.

    ``char_start`` / ``char_end`` are offsets into the page's concatenated
    text (see ``OcrPage.full_text``), assigned by ``_concat_lines``.

    ``char_boxes`` is an optional per-character box list, one axis-aligned
    ``[x1, y1, x2, y2]`` entry (0-1000 normalised) per character of
    ``text`` — same length as ``text``, ``None`` when the engine's word
    output could not be aligned with the row text (see
    ``_build_line_char_boxes``).
    """

    text: str
    quad: list[list[int]]
    score: float
    char_start: int = 0
    char_end: int = 0
    char_boxes: list[list[float]] | None = None


@dataclass
class OcrPage:
    """Concatenated page text plus per-row metadata."""

    full_text: str
    lines: list[OcrLine] = field(default_factory=list)
    image_width: int = 0
    image_height: int = 0


# ---------------------------------------------------------------------------
# Module state
# ---------------------------------------------------------------------------

logger = logging.getLogger(__name__)

_OCR_ENGINE: Any = None
# Model root the cached engine was actually constructed from; used to
# rebuild when the configured `ocrpdxroot` changes.
_OCR_ENGINE_ROOT: str | None = None
# Device string captured on the *caller* thread for the next engine build.
# The runner thread that actually constructs the engine has no Flask app
# context, so reading code_dictionary there fails with "Working outside of
# application context"; the value is primed before dispatch instead.
# ``None`` means "not primed yet" → CPU.
_ocr_device_hint: str | None = None
# Model root captured on the caller thread alongside the device hint.
_ocr_models_root_hint: str | None = None
_ENGINE_LOCK_TOKEN: str | None = None
# OS thread ident of the thread that constructed the cached engine's native
# predictors (always the runner thread in practice).  Recorded purely for
# diagnostics when a predictor crashes with a thread-affinity error.
_engine_build_ident: int | None = None


# ---------------------------------------------------------------------------
# Dedicated inference thread
# ---------------------------------------------------------------------------
#
# PaddlePaddle's native predictor keeps thread-bound state (oneDNN/TLS):
# ``predictor.run()`` raises ``RuntimeError: Unknown exception`` when it is
# invoked from a thread OTHER than the one that constructed the predictor.
# Reproduced on Windows / paddlepaddle CPU: engine created on the main
# thread + first inference from a Celery ``--pool=threads`` worker thread
# crashes every time, while create+use in the same thread works.  Funnel
# every engine-touching call (construction, warm-up and inference) through
# one process-wide daemon thread so the predictor's thread affinity always
# matches, regardless of the host's concurrency model (gevent greenlets on
# the main OS thread, Celery prefork/solo, or thread pools).
_OCR_RUNNER_THREAD: threading.Thread | None = None
_OCR_REQUEST_QUEUE: queue.Queue[tuple | None] | None = None
_OCR_RUNNER_LOCK = threading.Lock()
_ocr_runner_ident: int | None = None


def _ensure_ocr_runner() -> tuple[threading.Thread, queue.Queue[tuple | None]]:
    """Lazily start (once) the daemon thread that owns the Paddle predictor."""
    global _OCR_RUNNER_THREAD, _OCR_REQUEST_QUEUE
    with _OCR_RUNNER_LOCK:
        if _OCR_RUNNER_THREAD is not None and _OCR_RUNNER_THREAD.is_alive():
            return _OCR_RUNNER_THREAD, _OCR_REQUEST_QUEUE  # type: ignore[return-value]

        req_q: queue.Queue[tuple | None] = queue.Queue()

        def _runner_loop() -> None:
            global _ocr_runner_ident
            _ocr_runner_ident = threading.get_ident()
            while True:
                item = req_q.get()
                if item is None:  # shutdown sentinel (never posted in practice)
                    return
                fn, args, kwargs, box = item
                try:
                    box["result"] = fn(*args, **kwargs)
                except BaseException as e:
                    box["error"] = e
                finally:
                    box["event"].set()

        runner = threading.Thread(target=_runner_loop, name="ppocr-runner", daemon=True)
        runner.start()
        _OCR_RUNNER_THREAD = runner
        _OCR_REQUEST_QUEUE = req_q
        return runner, req_q


def _run_in_ocr_thread(fn, *args, **kwargs):
    """Execute ``fn`` on the dedicated OCR runner thread and block for result.

    Re-entrant: when the caller already IS the runner thread (e.g. the
    inference implementation scheduling another call), execute directly to
    avoid a deadlock.
    """
    if threading.get_ident() == _ocr_runner_ident:
        return fn(*args, **kwargs)
    _, req_q = _ensure_ocr_runner()
    box: dict = {"event": threading.Event()}
    req_q.put((fn, args, kwargs, box))
    box["event"].wait()
    if "error" in box:
        raise box["error"]
    return box.get("result")


# ---------------------------------------------------------------------------
# Engine lifecycle
# ---------------------------------------------------------------------------

# code_dictionary ``code_type`` for the OCR device (图像检测模型设置 tab).
# Missing row → "cpu", so existing deployments keep the CPU path and GPU is
# opt-in. Read when the engine is built; the cached engine keeps the device it
# was constructed with, so a change needs a worker restart (same contract as
# the audio tab's device setting).
_OCR_DEVICE_CODE_TYPE = "ocrdevice"

# code_dictionary ``code_type`` for the OCR model cache root (图像检测模型设置 tab).
_OCR_MODELS_ROOT_CODE_TYPE = "ocrpdxroot"


class OcrModelsRootError(RuntimeError):
    """PP-OCR 模型目录配置缺失或不可读（严格报错，不允许回退默认路径）。"""


def _load_ocr_device() -> str:
    """Return the Paddle device string.

    PP-OCRv6-medium is temporarily pinned to CPU: the 图像检测模型设置 page no
    longer exposes a CPU/GPU selector, so ``ocrdevice`` is intentionally
    ignored until GPU support is re-enabled.
    """
    return "cpu"


def _load_ocr_models_root() -> str:
    """Strictly return the configured OCR model cache root.

    Reads ``code_dictionary.ocrpdxroot`` (dataset settings → 图像检测模型设置).
    No fallback of any kind: DB read errors, missing/blank rows and a path
    that does not exist (or is not a directory) raise ``OcrModelsRootError``.
    """
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == _OCR_MODELS_ROOT_CODE_TYPE)
        )
    except Exception as e:
        raise OcrModelsRootError(
            f"读取图像检测模型设置（PP-OCR 模型目录 {_OCR_MODELS_ROOT_CODE_TYPE}）失败：{e}"
        ) from e
    raw = entry.code_name.strip() if entry is not None and entry.code_name else ""
    if not raw:
        raise OcrModelsRootError(
            f"图像检测模型设置中未配置 PP-OCR 模型目录（{_OCR_MODELS_ROOT_CODE_TYPE}）"
        )
    if not os.path.isdir(raw):
        raise OcrModelsRootError(f"图像检测模型设置中的 PP-OCR 模型目录不存在或不是目录：{raw}")
    return raw


def _apply_ocr_models_root(root: str) -> None:
    """Point paddlex at ``root`` before constructing the OCR engine.

    paddlex evaluates ``PADDLE_PDX_CACHE_HOME`` once at import time
    (``paddlex.utils.cache.CACHE_DIR``) and derives
    ``_ModelManager._save_dir`` from it, so exporting the env var alone is
    not enough when the root is configured after import. Patch the cached
    dir attributes as well; failures are logged and ignored because the
    default layout still works when paddlex internals change.
    """
    normalized = root.strip()
    if not normalized:
        return
    os.environ["PADDLE_PDX_CACHE_HOME"] = normalized
    locks_dir = os.path.join(normalized, "locks")
    try:
        from paddlex.utils import cache as paddlex_cache

        paddlex_cache.CACHE_DIR = normalized
        paddlex_cache.FUNC_CACHE_DIR = os.path.join(normalized, "func_ret")
        paddlex_cache.FILE_LOCK_DIR = locks_dir
        paddlex_cache.TEMP_DIR = os.path.join(normalized, "temp")
    except Exception as e:
        logger.warning("更新 paddlex 缓存目录失败：%s", e)
    try:
        from paddlex.inference.utils import official_models as paddlex_official_models

        paddlex_official_models.CACHE_DIR = normalized
        paddlex_official_models.FILE_LOCK_DIR = locks_dir
        paddlex_official_models._ModelManager._save_dir = Path(normalized) / "official_models"
    except Exception as e:
        logger.warning("更新 paddlex 官方模型目录失败：%s", e)


def _prime_ocr_settings(models_root: str | None = None) -> str:
    """Resolve ``ocrpdxroot`` strictly on the caller thread before dispatch.

    ``db.session`` requires a Flask app context, which only the caller (task /
    request thread) has — the OCR runner thread does not. The configured root
    is read on every OCR call unless the caller already resolved it for a
    batch (video frames resolve once and pass it through); missing/unreadable
    configuration raises ``OcrModelsRootError`` instead of falling back.
    """
    global _ocr_device_hint, _ocr_models_root_hint
    root = models_root if models_root is not None else _load_ocr_models_root()
    _ocr_device_hint = _load_ocr_device()
    _ocr_models_root_hint = root
    return root


def _get_engine(models_root: str | None = None) -> Any:
    """Lazy-load the PaddleOCR engine (rebuilds when the model root changes).

    Constructs a single ``PaddleOCR(...)`` instance and caches it on the
    module together with the root it was built from. The instance is
    process-wide and not thread-safe per se, but Flask's gevent workers
    serialise Python bytecode with the GIL, and PaddleOCR's internal
    predictor is re-entrant across calls — concurrent requests will simply
    queue on the same underlying inference call.

    Raises ``OcrModelsRootError`` when no model root was resolved, and
    ``ValueError`` with a user-facing message if paddleocr could not be
    imported or the engine cannot be constructed, so the controller layer
    can convert it into a 400 BadRequest.
    """
    global _OCR_ENGINE, _OCR_ENGINE_ROOT, _engine_build_ident
    if models_root is None:
        models_root = _ocr_models_root_hint or _load_ocr_models_root()
    if _OCR_ENGINE is not None:
        if models_root == _OCR_ENGINE_ROOT:
            return _OCR_ENGINE
        logger.info(
            "PP-OCR model root changed (%s -> %s); rebuilding engine",
            _OCR_ENGINE_ROOT,
            models_root,
        )
        _dispose_engine()

    if not _PADDLEOCR_AVAILABLE:
        raise ValueError(
            "PaddleOCR 未安装或加载失败，请确认 `paddlepaddle` 和 `paddleocr`"
            f" 已安装到 api venv。导入错误：{_PADDLE_IMPORT_ERROR}"
        )

    build_ident = threading.get_ident()
    if _ocr_runner_ident is not None and build_ident != _ocr_runner_ident:
        # Construction must happen on the runner thread; if it ever does
        # not, the predictors bind to the wrong native thread context and
        # the first runner-thread predict() crashes.  Loud log so the
        # invariant violation is attributable if it ever recurs.
        logger.warning(
            "PaddleOCR engine is being constructed off the ppocr-runner "
            "thread (build=%s runner=%s); predictor thread affinity may be "
            "broken.",
            build_ident,
            _ocr_runner_ident,
        )

    device = _ocr_device_hint or "cpu"
    _apply_ocr_models_root(models_root)
    try:
        _OCR_ENGINE = _PaddleOCR(
            ocr_version=_OCR_VERSION,
            lang=_OCR_LANG,
            # "cpu" (default) or "gpu:0" — code_dictionary ``ocrdevice``.
            device=device,
            # Disable the heavy document-orientation/unwarping preprocessor
            # — sensitive-document images are typically already upright,
            # and PP-OCRv6's textline-orientation model handles small
            # skews well enough. Skipping the doc-ori classifier avoids
            # one extra model download (PP-LCNet_x1_0_doc_ori, ~50MB) and
            # shaves ~150ms per image.
            use_doc_orientation_classify=False,
            use_doc_unwarping=False,
            # Emit per-word content + boxes (`text_word` / `text_word_boxes`
            # in the result dict) so entities can be masked character by
            # character in the frontend "blackout" mode. The row-level
            # `rec_texts`/`rec_scores`/`rec_polys` outputs are unchanged by
            # this flag, so the existing detection pipeline is unaffected.
            return_word_box=True,
        )
    except Exception as e:
        raise ValueError(f"PaddleOCR 初始化失败（模型路径：{models_root}）。{e}")

    # Printed once per engine build (i.e. on the first OCR call after the
    # service starts or after a crash-triggered rebuild — not at process
    # startup, since the engine is lazy).
    logger.info(
        "PP-OCR engine ready: ocr_version=%s lang=%s device=%s models_root=%s",
        _OCR_VERSION,
        _OCR_LANG,
        device,
        models_root,
    )

    _OCR_ENGINE_ROOT = models_root
    _engine_build_ident = build_ident
    return _OCR_ENGINE


def _dispose_engine() -> None:
    """Drop the cached engine so the next ``_get_engine()`` rebuilds it.

    MUST be called on the dedicated runner thread: the replacement engine
    is constructed by the immediately following ``_get_engine()`` on the
    same thread, which rebinds every native predictor to that thread.  The
    old engine's last reference is released here as well, so its native
    teardown also runs on the runner thread that created it.
    """
    global _OCR_ENGINE, _OCR_ENGINE_ROOT, _engine_build_ident
    _OCR_ENGINE = None
    _OCR_ENGINE_ROOT = None
    _engine_build_ident = None


# ---------------------------------------------------------------------------
# OCR inference
# ---------------------------------------------------------------------------


class UnsupportedImageFormatError(ValueError):
    """Image bytes that OpenCV (PaddleX's OCR reader) cannot decode.

    Office documents embed formats OpenCV has no codec for — EMF/WMF vector
    images, GIF, ICO — plus genuinely corrupt bytes. PaddleX surfaces these
    as a bare ``Exception("Image read Error: ...")``; raising this typed
    ``ValueError`` subclass instead lets the maskers skip the affected image
    (the rest of the file keeps masking), while the detection controller's
    existing ``except ValueError`` contract stays unchanged.
    """


def _recognise(img_bytes: bytes, models_root: str | None = None) -> OcrPage:
    """Run PP-OCRv6 on one image (executed on the dedicated runner thread).

    ``models_root`` is the strict ``ocrpdxroot`` path resolved on the caller
    thread; batch callers (video frames) resolve it once via
    ``_load_ocr_models_root`` and pass it on every frame. When omitted it is
    read strictly from ``code_dictionary.ocrpdxroot`` here (no fallback).

    Paddle's predictor is thread-affine (see ``_run_in_ocr_thread``), so the
    actual call must run on the thread that owns the engine singleton.
    """
    root = _prime_ocr_settings(models_root)
    return _run_in_ocr_thread(_recognise_impl, img_bytes, root)


def _recognise_impl(img_bytes: bytes, models_root: str) -> OcrPage:
    """Run PP-OCRv6 on one image and return per-row text + polygon.

    The image is decoded from ``img_bytes``; we let paddleocr read it
    directly from a temporary on-disk path because ``PaddleOCR.predict``
    accepts a path (not raw bytes). Using ``tempfile.NamedTemporaryFile``
    keeps the file scoped to this call.

    ``models_root`` is the strict configured OCR model root handed to the
    engine (the engine is rebuilt if the cached one was built from another
    root).

    Rows below ``_MIN_REC_SCORE`` are dropped — they tend to be background
    noise (seals, watermarks) that adds noise to the concatenated text and
    mis-aligns downstream NER offsets.

    Raises ``UnsupportedImageFormatError`` when the bytes cannot be decoded
    by OpenCV (Office EMF/WMF/GIF/ICO embeds, corrupt data) and ``ValueError``
    if the OCR engine returns no result.
    """
    import tempfile

    # Decode the image ourselves to get the TRUE dimensions AND to gate
    # undecodable formats BEFORE the engine sees them: PaddleX's reader
    # decodes image files with ``cv2.imdecode`` and turns a ``None`` result
    # into a generic ``Exception("Image read Error: ...")`` that would fail
    # the whole masking job on formats OpenCV simply has no codec for.
    #
    # We must NOT fall back to "max polygon coordinate" for image size:
    # text rows rarely reach the bottom edge of an invoice (table borders /
    # page margins sit below the lowest row), so that fallback under-estimates
    # the height and stretches every normalised Y — the lower the box, the
    # larger the vertical error.
    true_width, true_height = _decode_image_dimensions(img_bytes)
    if true_width <= 0 or true_height <= 0:
        raise UnsupportedImageFormatError("image bytes cannot be decoded by OpenCV (unsupported or corrupt format)")

    # PaddleOCR.predict accepts a path, a PIL image, or a numpy array. Path
    # is the most reliable on Windows (avoids PIL/numpy codec differences).
    suffix = ".png"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(img_bytes)
        tmp_path = tmp.name

    try:
        results = _predict_with_recovery(tmp_path, models_root)
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    if not results:
        raise ValueError("PaddleOCR returned no result for the image")

    # PaddleOCR 3.x returns a list of result dicts (one per input image).
    # We only pass one image, so take the first.
    first = results[0]
    return _parse_paddleocr_result(first, true_width, true_height)


def _predict_with_recovery(tmp_path: str, models_root: str) -> Any:
    """Run ``engine.predict`` once, rebuilding the engine on native crashes.

    Paddle's C++ layer raises a bare ``RuntimeError: Unknown exception``
    when a predictor is driven from a native thread context other than the
    one it was bound to.  In a fresh process every predictor is built and
    first used on the runner thread, but in long-lived hosts (multi-queue
    Celery workers serving many different task types) the cached predictor
    has in production been observed failing this way hours after start.
    The only recovery is to discard the engine and rebuild it ON the runner
    thread, which rebinds every predictor to the current thread; the image
    is then retried exactly once.  Other RuntimeErrors propagate unchanged.
    """
    try:
        return _get_engine(models_root).predict(tmp_path)
    except RuntimeError as e:
        if "unknown exception" not in str(e).lower():
            raise
        logger.exception(
            "PaddleOCR predictor crashed with a native 'Unknown exception'; "
            "rebuilding the engine on the runner thread and retrying once "
            "(current=%s runner=%s engine_built_on=%s).",
            threading.get_ident(),
            _ocr_runner_ident,
            _engine_build_ident,
        )
        _dispose_engine()
        return _get_engine(models_root).predict(tmp_path)


def _decode_image_dimensions(img_bytes: bytes) -> tuple[int, int]:
    """Return ``(width, height)`` of the image from raw bytes.

    Uses OpenCV (already a paddleocr dependency).  Returns ``(0, 0)`` if the
    bytes cannot be decoded — callers treat that as "no dimension info".
    """
    try:
        import cv2  # type: ignore[import-not-found]
        import numpy as np

        arr = cv2.imdecode(np.frombuffer(img_bytes, np.uint8), cv2.IMREAD_COLOR)
        if arr is not None and arr.ndim >= 2:
            h, w = arr.shape[:2]
            return int(w), int(h)
    except Exception:
        logger.warning("cv2 decode failed for image dimension lookup", exc_info=True)
    return 0, 0


def _build_line_char_boxes(
    row_text: str,
    word_contents: list,
    word_boxes: list,
    image_width: int,
    image_height: int,
) -> list[list[float]] | None:
    """Build a per-character normalised box list for one OCR row.

    PaddleOCR's ``return_word_box`` output (paddlex 3.7) groups characters
    into words by character class:
      - continuous CJK characters  -> ONE word per character (already split)
      - continuous ASCII/digits    -> ONE word for the whole run
    ``word_contents`` / ``word_boxes`` are the per-row ``text_word`` /
    ``text_word_boxes`` lists: word text fragments and matching axis-aligned
    ``[left, top, right, bottom]`` pixel boxes (already spatially sorted by
    paddlex's ``sort_boxes`` so order follows reading direction).

    For multi-character (ASCII/digit) words the box is split evenly across
    the characters — digits/letters in ID fields are monospaced, so this is
    accurate for ID-number masking.

    Alignment contract (fail-closed): the word fragments joined must equal
    ``row_text`` exactly (same characters, same order, same length). Any
    mismatch — paddlex's content/box pairing is only reliable for
    single-band rows — returns ``None`` so callers never receive a
    misaligned mask box. ``None`` is also returned when the image
    dimensions are unknown.

    Returns a list with exactly ``len(row_text)`` entries of normalised
    ``[x1, y1, x2, y2]`` (0-1000), or ``None``.
    """
    if image_width == 0 or image_height == 0:
        return None
    if not row_text:
        return None
    if len(word_contents) != len(word_boxes):
        return None

    expanded = "".join(str(w) for w in word_contents)
    if expanded != row_text:
        return None

    char_boxes: list[list[float]] = []
    for content, raw_box in zip(word_contents, word_boxes):
        try:
            left, top, right, bottom = (float(v) for v in raw_box)
        except (TypeError, ValueError):
            return None
        if right <= left or bottom <= top:
            return None

        n = len(content)
        if n == 1:
            char_boxes.append([left, top, right, bottom])
            continue

        # Evenly split the word box across its characters. Characters are
        # ordered left-to-right (sort_boxes guarantees reading order).
        step = (right - left) / n
        for i in range(n):
            char_boxes.append(
                [
                    left + step * i,
                    top,
                    left + step * (i + 1),
                    bottom,
                ]
            )

    if len(char_boxes) != len(row_text):
        return None

    norm = 1000.0
    return [
        [
            round(b[0] / image_width * norm, 2),
            round(b[1] / image_height * norm, 2),
            round(b[2] / image_width * norm, 2),
            round(b[3] / image_height * norm, 2),
        ]
        for b in char_boxes
    ]


def _parse_paddleocr_result(result: Any, true_width: int = 0, true_height: int = 0) -> OcrPage:
    """Translate PaddleOCR 3.x output dict into an ``OcrPage``.

    PaddleOCR 3.x returns a dict-like object with keys:
      - ``rec_texts``: list[str], one per row
      - ``rec_scores``: list[float], one per row
      - ``rec_polys``: list[list[int]], four-point polygon per row
      - ``text_word`` (return_word_box=True): list per row of word text
        fragments — CJK runs arrive split per character, ASCII/digit runs
        as one fragment
      - ``text_word_boxes`` (return_word_box=True): list per row of
        matching axis-aligned ``[left, top, right, bottom]`` pixel boxes
      - ``img`` (optional): the **preprocessed** image array that actually
        entered the detection model.  Its shape defines the coordinate space
        that ``rec_polys`` live in — PP-OCR internally rescales long sides
        above its det_limit (default 960px), so this shape does NOT match the
        original on-disk bytes.  See the width/height block below for why this
        field is the authoritative size source.

    The four-point polygon vertices are in absolute pixel coordinates and
    follow paddleocr's clockwise convention: top-left, top-right,
    bottom-right, bottom-left.

    ``true_width``/``true_height`` are caller-decoded dimensions used ONLY as
    a fallback for PaddleOCR builds that omit ``result['img']`` — they must
    not override the embedded array, because the polygon coordinates are in
    a different coordinate space whenever PP-OCR's det preprocessor has
    rescaled the input.
    """

    # Some result objects are dict-like; others are paddleocr's
    # OCRResult (a dataclass). Support both by attribute and item access.
    def _get(key: str, default: Any = None) -> Any:
        if hasattr(result, key):
            return getattr(result, key)
        if isinstance(result, dict):
            return result.get(key, default)
        return default

    rec_texts = _get("rec_texts", []) or []
    rec_scores = _get("rec_scores", []) or []
    rec_polys = _get("rec_polys", []) or []

    # Image dimensions: trust PaddleOCR's own ``img`` array FIRST.
    #
    # ``rec_polys`` are returned in the coordinate space of the *preprocessed*
    # image that actually entered the detection model — PP-OCR internally
    # rescales inputs whose long side exceeds its det_limit (default 960px),
    # so the polygon x/y values map to that rescaled canvas, NOT to the
    # original on-disk bytes that _decode_image_dimensions reads.
    #
    # Historically we used caller-decoded true_width/true_height as the
    # authority, which was fine for small (<=960px) inputs but produced
    # systematically shifted / squashed normalised bboxes on larger images
    # (e.g. the same business-license picture embedded in two .docx files at
    # different Word-compression levels: the 960px variant rendered
    # correctly while the 1800px variant had every row box drift toward the
    # top-left corner because the 1800px denominator was applied to 960px
    # coordinates).  The caller-supplied dimensions are now only a fallback
    # for PaddleOCR versions that don't include ``img`` in their result.
    width = 0
    height = 0
    img_arr = _get("img")
    if img_arr is not None and hasattr(img_arr, "shape"):
        shape = img_arr.shape  # (H, W, C) for colour, (H, W) for gray
        if len(shape) >= 2:
            height = int(shape[0])
            width = int(shape[1])
    if width == 0 or height == 0:
        width = true_width
        height = true_height

    # Build OcrLine list, dropping low-confidence rows. Per-character word
    # data (`text_word`/`text_word_boxes`) is optional — absent on older
    # builds or when paddlex skips it, in which case char_boxes stays None
    # and entities fall back to the whole-row quad for masking.
    text_words = _get("text_word") or []
    text_word_boxes = _get("text_word_boxes") or []
    lines: list[OcrLine] = []
    for row_idx, (text, score, poly) in enumerate(zip(rec_texts, rec_scores, rec_polys, strict=False)):
        try:
            score_f = float(score)
        except (TypeError, ValueError):
            score_f = 0.0
        if score_f < _MIN_REC_SCORE:
            continue
        # Ensure poly is list[list[int]] (some versions return tuples or floats)
        poly_clean = [[int(round(float(p[0]))), int(round(float(p[1])))] for p in poly]
        char_boxes: list[list[float]] | None = None
        if row_idx < len(text_words) and row_idx < len(text_word_boxes):
            char_boxes = _build_line_char_boxes(
                text or "",
                list(text_words[row_idx]),
                list(text_word_boxes[row_idx]),
                width,
                height,
            )
        lines.append(OcrLine(text=text or "", quad=poly_clean, score=score_f, char_boxes=char_boxes))

    full_text, lines = _concat_lines(lines)
    return OcrPage(
        full_text=full_text,
        lines=lines,
        image_width=width,
        image_height=height,
    )


def _concat_lines(lines: list[OcrLine]) -> tuple[str, list[OcrLine]]:
    """Join OCR rows with ``\\n`` separators and back-fill char offsets.

    PaddleOCR returns rows in reading order (top-to-bottom, left-to-right
    within a band). Concatenating with ``\\n`` matches the layout the
    downstream text-mode NER expects: each row is treated as a separate
    sentence-like unit, and a multi-row entity will fail to align (which
    is the intended behaviour — we surface it as ``image_bbox=None`` so
    the UI can still list it).

    Assigns ``char_start`` / ``char_end`` on each line in place.
    """
    parts: list[str] = []
    offset = 0
    for line in lines:
        line.char_start = offset
        line.char_end = offset + len(line.text)
        parts.append(line.text)
        offset = line.char_end + 1  # +1 for the upcoming '\n' separator
    return "\n".join(parts), lines


# ---------------------------------------------------------------------------
# Entity-to-row alignment + bbox projection
# ---------------------------------------------------------------------------


def _strip_whitespace(s: str) -> str:
    """Remove all whitespace characters (spaces, tabs, NBSP, ZWSP, etc.)."""
    return "".join(ch for ch in s if not ch.isspace() and ch not in {"\u200b", "\u00a0"})


def _find_entity_in_row(entity_text: str, row_text: str) -> tuple[int, int] | None:
    """Locate ``entity_text`` within ``row_text``.

    Tries an exact substring match first (returns (start, end) in row
    coordinates). If that fails, tries a whitespace-tolerant match: both
    strings are stripped of all whitespace characters and aligned by
    character-position mapping back to the original row coordinates. This
    handles OCR outputs where a single visible character was split into
    multiple code points (e.g., Han ideographs with composition marks)
    without breaking the alignment.

    Returns ``None`` if no alignment is found.
    """
    # Exact match first.
    idx = row_text.find(entity_text)
    if idx != -1:
        return idx, idx + len(entity_text)

    # Whitespace-tolerant match. Build a mapping from stripped-position
    # back to original-position so we can return offsets in the row.
    stripped_entity = _strip_whitespace(entity_text)
    if not stripped_entity:
        return None

    orig_positions: list[int] = []
    stripped_chars: list[str] = []
    for i, ch in enumerate(row_text):
        if not ch.isspace() and ch not in {"\u200b", "\u00a0"}:
            orig_positions.append(i)
            stripped_chars.append(ch)
    stripped_row = "".join(stripped_chars)

    s_idx = stripped_row.find(stripped_entity)
    if s_idx == -1:
        return None

    start_in_row = orig_positions[s_idx]
    end_in_row = orig_positions[s_idx + len(stripped_entity) - 1] + 1
    return start_in_row, end_in_row


def _project_entity_bbox(
    line: OcrLine,
    row_start: int,
    row_end: int,
    image_width: int,
    image_height: int,
) -> list[float] | None:
    """Project an entity's character range onto the row's polygon.

    The row's four-point polygon (top-left, top-right, bottom-right,
    bottom-left, clockwise) defines a quadrilateral. We approximate it
    as a trapezoid and linearly interpolate the entity's horizontal
    character offsets within the row to get the entity's left/right
    fractions along the top and bottom edges.

    The result is a bounding box in 0-1000 normalised coordinates,
    matching Qwen2-VL's ``[x1, y1, x2, y2]`` convention so the frontend
    BboxLayer can treat both sources uniformly.

    Returns ``None`` when the image dimensions are unknown or the row
    text is empty (cannot compute a meaningful ratio).
    """
    if image_width == 0 or image_height == 0:
        return None
    line_text_len = line.char_end - line.char_start
    if line_text_len == 0:
        return None
    row_text_len = row_end - row_start
    if row_text_len == 0:
        return None

    # Entity's horizontal fractions within the row.
    # ``row_start`` / ``row_end`` are already row-local offsets (the caller
    # subtracted ``line.char_start`` for us), so we only need to divide by
    # the row's own text length.
    r_start = row_start / line_text_len
    r_end = row_end / line_text_len
    r_start = max(0.0, min(1.0, r_start))
    r_end = max(0.0, min(1.0, r_end))

    quad = line.quad
    if len(quad) < 4:
        return None

    # quad order: TL, TR, BR, BL (paddleocr convention).
    tl, tr, br, bl = quad[0], quad[1], quad[2], quad[3]

    def lerp(a: list[int], b: list[int], t: float) -> list[float]:
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]

    top_left = lerp(tl, tr, r_start)
    top_right = lerp(tl, tr, r_end)
    bot_right = lerp(bl, br, r_end)
    bot_left = lerp(bl, br, r_start)

    # Normalise to 0-1000, then collapse the four-point polygon into a
    # two-point [x1, y1, x2, y2] format matching Qwen2-VL so the frontend
    # BboxLayer can render both sources uniformly.
    def norm(p: list[float]) -> list[float]:
        return [round(p[0] / image_width * _BBOX_NORM, 2), round(p[1] / image_height * _BBOX_NORM, 2)]

    tl_n, tr_n, br_n, bl_n = norm(top_left), norm(top_right), norm(bot_right), norm(bot_left)
    xs = [p[0] for p in (tl_n, tr_n, br_n, bl_n)]
    ys = [p[1] for p in (tl_n, tr_n, br_n, bl_n)]
    return [min(xs), min(ys), max(xs), max(ys)]


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


@dataclass
class _OcrBatchPiece:
    """One contiguous slice of OCR text belonging to a single row."""

    batch_start: int
    line: OcrLine
    line_offset: int


def _build_ocr_batches(
    lines: list[OcrLine],
    *,
    batch_split: bool,
    max_chars: int,
    para_split: bool,
) -> list[tuple[str, list[_OcrBatchPiece]]]:
    """Split OCR rows into detection batches per the OCR batch settings.

    Mirrors the batching in ``internal.video_mask.masker._detect_frames_batch``
    so image OCR text honours the same ``ocrbatch`` / ``ocrmaxchars`` /
    ``ocrparasplit`` switches as video frames. Each batch keeps the row slice
    it came from so entity offsets can be mapped back to page coordinates.
    """
    from internal.masking_common import split_text_by_chars

    batches: list[tuple[str, list[_OcrBatchPiece]]] = []
    current: list[str] = []
    pieces: list[_OcrBatchPiece] = []
    current_chars = 0

    for line in lines:
        text = line.text
        spans = split_text_by_chars(text, max_chars) if para_split else [(0, len(text))]
        for span_start, span_end in spans:
            slice_text = text[span_start:span_end]
            if not slice_text:
                continue
            if not batch_split:
                batches.append((slice_text, [_OcrBatchPiece(0, line, span_start)]))
                continue
            sep_len = 1 if current else 0
            if current and current_chars + sep_len + len(slice_text) > max_chars:
                batches.append(("\n".join(current), pieces))
                current, pieces, current_chars = [], [], 0
                sep_len = 0
            piece_start = current_chars + sep_len
            current.append(slice_text)
            pieces.append(_OcrBatchPiece(piece_start, line, span_start))
            current_chars = piece_start + len(slice_text)

    if current:
        batches.append(("\n".join(current), pieces))
    return batches


def _locate_batch_piece(
    pieces: list[_OcrBatchPiece], batch_len: int, start: int
) -> _OcrBatchPiece | None:
    for idx, piece in enumerate(pieces):
        end = pieces[idx + 1].batch_start - 1 if idx + 1 < len(pieces) else batch_len
        if piece.batch_start <= start <= end:
            return piece
    return None


def detect_image_sensitive_entities_via_ocr(
    img_bytes: bytes,
    image_url: str,
    mode: str = "1",
    tenant_id: str | None = None,
) -> list[dict]:
    """OCR-based image sensitive-entity detection.

    Pipeline (mirrors the spec in the OCR-mode design doc):
      1. PP-OCRv6-medium row-level recognition: text + four-point polygon
         + confidence per row, with low-confidence rows dropped.
      2. Concatenate rows with ``\\n`` separators, recording each row's
         char_start/char_end offsets in the concatenated text.
      3. Hand the concatenated text to the existing text-mode pipeline
         (``raner_infer.get_all_sensitive_info`` with mode/tenant_id) so
         the same RaNER + regex / MemPrivacy triage logic runs on the
         OCR'd text. Returns entities with ``entity_text`` / ``start`` /
         ``end`` offsets into the concatenated text.
      4. For each entity, locate which OCR row contains it (exact match
         first, whitespace-tolerant fallback) and project the entity's
         character range onto that row's polygon to get a 0-1000
         normalised bbox. Entities that span rows or fail to align get
         ``image_bbox=None`` (still returned, just not drawn on the image).
      5. Tag every entity with ``source="pp-ocrv6-medium"`` and attach
         ``image_url`` so the frontend can render them on the right
         image.

    Args:
        img_bytes: Raw bytes of the image (PNG/JPEG). Loaded upstream via
            ``storage.load(upload_file.key)`` and tenant-checked already;
            this function does not re-verify tenant access.
        image_url: The original Dify file-preview URL. Stored verbatim on
            each entity so the frontend can match entities to images.
        mode: Detection triage mode, same semantics as
            ``raner_infer.get_all_sensitive_info``:
            - ``"1"``: RaNER + regex (regex + RaNER model)
            - ``"2"``: MemPrivacy-4B-RL via Dify ModelManager
            - ``"3"``: MemPrivacy-1.7B-RL via Dify ModelManager
        tenant_id: Required for mode 2/3 (routed to MemPrivacy). Ignored
            for mode 1.

    Returns:
        List of entity dicts with the same schema as
        ``qwen_vl_infer.detect_image_sensitive_entities``:
        ``entity_text``, ``entity_type``, ``start``, ``end``, ``prob``,
        ``source``, ``image_url``, ``image_bbox``. ``image_bbox`` is a
        four-point polygon in 0-1000 normalised coordinates or ``None``
        when no row alignment was possible.

        OCR-only extra field ``image_char_bboxes``: one axis-aligned
        ``[x1, y1, x2, y2]`` (0-1000) box per character of ``entity_text``
        (same order), or ``None`` when the row's word output could not be
        aligned with the row text. Used by the frontend "blackout" mask
        mode to draw per-character black boxes; all other consumers ignore
        it.

    Raises:
        ``OcrModelsRootError`` when the configured ``ocrpdxroot`` is missing,
        unreadable or not a directory (propagated; no default fallback).
        ``ValueError`` if paddleocr is not installed, the engine cannot
        initialise, or the image cannot be decoded. The controller in
        ``ner.py::_run_image_detection`` logs ordinary ``ValueError`` without
        aborting the segment's text detection, but re-raises
        ``OcrModelsRootError`` so missing OCR config fails loudly.
    """
    started = time.perf_counter()

    # Step 1 + 2: OCR row recognition + concat with offsets.
    page = _recognise(img_bytes)
    if not page.lines:
        logger.info("OCR returned 0 rows for image %s (after confidence filter)", image_url)
        return []

    logger.info(
        "OCR image %s: %d rows, %d chars total",
        image_url,
        len(page.lines),
        len(page.full_text),
    )

    # Step 3: text-mode sensitive-entity detection on the OCR'd text.
    # The page text is split into batches using the image-specific
    # code_dictionary switches (imgocrbatch / imgocrmaxchars / imgocrparasplit),
    # kept separate from the video-frame OCR settings so a text-heavy or
    # repetitive image is never sent to the model as one oversized request.
    # Entity offsets are mapped back to page coordinates so the row alignment
    # below keeps working.
    from internal.masking_common import (
        load_img_ocr_batch_max_chars,
        load_img_ocr_batch_split,
        load_img_ocr_para_split,
    )
    from internal.raner_local.raner_infer import get_all_sensitive_info

    batch_split = load_img_ocr_batch_split()
    batch_max_chars = load_img_ocr_batch_max_chars()
    para_split = load_img_ocr_para_split()

    entities: list[dict] = []
    for batch_text, pieces in _build_ocr_batches(
        page.lines,
        batch_split=batch_split,
        max_chars=batch_max_chars,
        para_split=para_split,
    ):
        if not batch_text.strip():
            continue
        batch_entities = get_all_sensitive_info(
            batch_text,
            mode=mode,
            tenant_id=tenant_id,
            return_metadata=False,
        )
        for ent in batch_entities or []:
            ent_start = int(ent.get("start", 0) or 0)
            ent_end = int(ent.get("end", 0) or 0)
            piece = _locate_batch_piece(pieces, len(batch_text), ent_start)
            if piece is None:
                # Offsets outside any known slice: keep the entity untouched
                # (as before) so the row-text alignment below still gets a
                # chance to place it instead of silently dropping it.
                entities.append(ent)
                continue
            mapped_start = piece.line.char_start + piece.line_offset + (ent_start - piece.batch_start)
            mapped_end = min(
                mapped_start + max(0, ent_end - ent_start),
                piece.line.char_end,
            )
            entities.append({**ent, "start": mapped_start, "end": mapped_end})

    if not entities:
        return []

    # Step 4 + 5: align each entity to an OCR row + use the row's raw
    # quad as bbox + tag.
    #
    # We deliberately skip character-offset projection here — it was
    # producing wrong boxes because RaNER/MemPrivacy offsets in the
    # "\n"-joined full_text don't align with OCR row text (OCR errors,
    # "\n" separators, Unicode counting differences).  Using the whole
    # row's quad is slightly wider than the entity but always accurate:
    # the entity IS inside that row.
    out: list[dict] = []
    aligned = 0
    # How many times each distinct entity text has already been consumed,
    # so duplicate occurrences map to distinct OCR rows in document order
    # instead of always re-anchoring on the first matching row.
    consumed_per_text: dict[str, int] = {}
    for ent in entities:
        ent_text = ent.get("entity_text", "")
        start = ent.get("start", 0)
        end = ent.get("end", 0)

        # Find the OCR row containing this entity.  When the same entity text
        # appears in several rows (e.g. a repeated name in a screenshot) the
        # first-match loop below used to pin every occurrence to the first
        # row, giving them all identical bboxes and leaving later ones
        # unmasked.  Disambiguate by offset first, then consume matching rows
        # in document order.
        candidates = [
            line for line in page.lines
            if _find_entity_in_row(ent_text, line.text) is not None
        ]
        containing_line: OcrLine | None = None
        if len(candidates) == 1:
            containing_line = candidates[0]
        elif len(candidates) > 1:
            for line in candidates:
                if line.char_start <= start < line.char_end and end <= line.char_end:
                    containing_line = line
                    break
            if containing_line is None:
                idx = consumed_per_text.get(ent_text, 0)
                if idx < len(candidates):
                    containing_line = candidates[idx]
                consumed_per_text[ent_text] = idx + 1

        if containing_line is None:
            # Fallback: raw-offset subtraction over every row.
            for line in page.lines:
                if line.char_start <= start < line.char_end and end <= line.char_end:
                    containing_line = line
                    break

        bbox: list | None = None
        if containing_line is not None and containing_line.quad:
            # Use the row's raw quad, normalise each vertex to 0-1000.
            # Return a four-point polygon [[x,y], [x,y], [x,y], [x,y]]
            # so the frontend can render it as a clip-path polygon that
            # precisely follows the OCR row's trapezoidal shape — no
            # extra vertical padding from collapsing to an axis-aligned
            # bounding box.
            quad = containing_line.quad
            if page.image_width > 0 and page.image_height > 0:
                bbox = [
                    [round(p[0] / page.image_width * _BBOX_NORM, 2), round(p[1] / page.image_height * _BBOX_NORM, 2)]
                    for p in quad
                ]
                aligned += 1

        # Per-character boxes for the "blackout" mask mode: slice the
        # containing row's char_boxes by the entity's offsets *within that
        # row* (from the same substring alignment used above). The row's
        # char_boxes are guaranteed to have one entry per character of the
        # row text, so an in-row slice of length len(ent_text) is exact.
        char_bboxes: list | None = None
        if containing_line is not None and containing_line.char_boxes:
            row_span = _find_entity_in_row(ent_text, containing_line.text)
            if row_span is not None:
                row_start, row_end = row_span
                row_boxes = containing_line.char_boxes
                if row_end <= len(row_boxes):
                    char_bboxes = row_boxes[row_start:row_end]

        out.append(
            {
                "entity_text": ent_text,
                "entity_type": ent.get("entity_type", ""),
                "start": start,
                "end": end,
                "prob": ent.get("prob"),
                "source": _SOURCE_TAG,
                "image_url": image_url,
                "image_bbox": bbox,
                "image_char_bboxes": char_bboxes,
            }
        )

    elapsed = time.perf_counter() - started
    logger.info(
        "OCR image %s: %d entities, %d bbox-aligned, %.2fs total",
        image_url,
        len(out),
        aligned,
        elapsed,
    )
    return out


def is_ocr_available() -> bool:
    """Return ``True`` if paddleocr is importable.

    Used by ``ner.py::_run_image_detection`` to decide whether the OCR
    branch can be selected at all. A ``False`` result lets the controller
    fall back to Qwen2-VL with a logged warning instead of crashing.
    """
    return _PADDLEOCR_AVAILABLE


def get_model_root() -> str:
    """Return the strictly configured OCR model root (no fallback)."""
    return _load_ocr_models_root()


def warm_up() -> None:
    """Pre-load the engine (downloads weights if not present locally).

    Intended to be called from a one-off warm-up endpoint or a startup
    hook — calling this avoids the cold-start latency on the first real
    detection request. Errors are caught and logged so a warm-up failure
    does not break the request that triggered it.
    """
    try:
        root = _prime_ocr_settings()
        _run_in_ocr_thread(_get_engine, root)
    except Exception:
        logger.exception("PaddleOCR warm-up failed")
