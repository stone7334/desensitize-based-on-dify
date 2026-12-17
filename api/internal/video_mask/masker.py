"""Video masking (视频脱敏) for the doc-masking pipeline — 方案A（报告模式）.

A video is the speech family's next sibling after audio: the sound carries
speech, the picture carries text. This masker delivers both halves in one
pass:

1. **音轨脱敏** — the video's audio track is pulled into a temporary 16 kHz
   mono wav and handed to
   :func:`internal.audio_mask.masker.mask_audio_file` verbatim: fsmn-vad
   sentence segmentation, SenseVoiceSmall transcription, the shared
   ``get_all_sensitive_info`` detection entry and sensitive-span silencing
   all run exactly as they do for a plain audio file. The speech pipeline is
   **not re-implemented here** — only the "decode source" and "output
   container" differ from an audio file, and those two edges are handled by
   this module.
2. **画面文字检测报告（方案A）** — one keyframe per
   ``VIDEO_FRAME_INTERVAL_SEC`` is sampled, consecutive identical pictures
   are collapsed by content hash (a static 投屏 PPT therefore costs one OCR
   pass instead of one per second), every stable picture runs through the
   PP-OCR image-detection entry and its entities are recorded with the
   picture's time range. **画面不打码、视频流不重编码** (``-c:v copy``):
   this phase only produces the review report.
3. **混流输出** — the silenced audio track is muxed back onto the original
   video stream into ``<原名>_脱敏_<时间戳>.<原扩展名>``; the source file is
   never modified.

Why reuse the audio entry point instead of duplicating it: the speech chain
(model lazy-loading, VAD, per-segment ASR, batched detection, silence
strategy) is already verified; the only video-specific concerns are the
decode source and the output container, so keeping one implementation of the
ASR logic avoids two divergent copies.

Settings: the 音频检测模型 tab is reused verbatim (``audiodetect`` master
toggle, ``audioasropts``, ``audiomaskmode``) because the audio track behaves
exactly like an audio file; the master toggle also gates video masking.
画面检测 is pinned to PP-OCRv6 (see :func:`_detect_frame_entities`) so it never
competes with the Qwen2-VL/ASR models for GPU memory by default; its device is
pinned to CPU, and its model root is strictly read from 图像检测模型设置
(``code_dictionary.ocrpdxroot``) — missing/unreadable config raises and fails
the video task (no default fallback). The 画面 branch's own knobs live in the
视频模型参数 tab (``videoframedetect`` / ``videoframeinterval``
/ ``videomaxkeyframes`` / ``videoframemaxwidth`` / ``videoframededup`` /
``videodedupthreshold`` / ``videodedupalgorithm`` / ``videodeduppixdiff``); the
OCR-text batching policy for frame detection uses its own rows in the same tab
(``ocrbatch`` / ``ocrmaxchars`` / ``ocrparasplit``, see
:func:`internal.masking_common.load_ocr_batch_split` and friends) so it never
follows the Word/PDF 分段策略 values. All knobs are read per call via the
loaders below — same code_dictionary pattern as the audio masker.

Bounds of 方案A (must be stated to the user on delivery):

* 画面文字按固定间隔**采样**，闪现不足一个间隔的画面可能落在两次采样之间
  而漏检；音轨是全量连续检测，画面不是——这是两种媒质的本质差距；
* 画面只产出检测报告，本次**不做像素抹除**；
* 只处理第一条音轨、只保留第一条视频流（其余流不进入输出文件）。
"""

import hashlib
import io
import logging
import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from internal.audio_mask.masker import mask_audio_file
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    load_ocr_batch_max_chars,
    load_ocr_batch_split,
    load_ocr_para_split,
    split_text_by_chars,
)

logger = logging.getLogger(__name__)

# Video containers this masker accepts. Kept in sync with the doc-masking
# allowlists (``DOC_MASKING_ALLOWED_EXTENSIONS`` /
# ``LOCAL_FILE_BROWSE_MASKING_EXTRA_EXTENSIONS``) so
# "can be masked" == "can be listed" == "can be previewed". Decode and encode
# both go through the local ffmpeg build, so support equals whatever that
# build ships (this set is what mainstream Windows builds handle).
VIDEO_EXTENSIONS: set[str] = {
    "mp4",
    "mov",
    "m4v",
    "mkv",
    "avi",
    "webm",
    "flv",
    "wmv",
    "mpg",
    "mpeg",
    "ts",
}

# code_dictionary ``code_type`` values (settings UI: 视频模型参数 tab).
VIDEO_FRAME_DETECT_CODE_TYPE = "videoframedetect"
VIDEO_FRAME_INTERVAL_CODE_TYPE = "videoframeinterval"
VIDEO_MAX_KEYFRAMES_CODE_TYPE = "videomaxkeyframes"
VIDEO_FRAME_MAX_WIDTH_CODE_TYPE = "videoframemaxwidth"
VIDEO_FRAME_DEDUP_CODE_TYPE = "videoframededup"
VIDEO_DEDUP_THRESHOLD_CODE_TYPE = "videodedupthreshold"
VIDEO_DEDUP_ALGORITHM_CODE_TYPE = "videodedupalgorithm"
VIDEO_DEDUP_PIXDIFF_CODE_TYPE = "videodeduppixdiff"
# 画面涂抹开关：是否对检出的画面实体框做像素黑块遮盖。关闭时 v_remux 走
# ``-c:v copy``（现状，秒级、画质无损）；开启且有框时走重编码路径。
VIDEO_FRAME_MASK_CODE_TYPE = "videoframemask"

# 画面分支的可调参数（「视频模型参数」tab，code_dictionary 每次调用读取）：
# - ``videomaskpad``：涂抹黑块四周外扩像素（防边缘漏涂）；
# - ``videoframerefine``：切换边界细化总开关（关掉则退回整秒边界，秒内切换
#   的错位会复发，但省一次全片轻量解码）；
# - ``videorefinefps`` / ``videorefinewidth`` / ``videorefinediff``：细化采样
#   的帧率、缩略图宽度（高按 16:9 推导）、相邻帧平均灰度差阈值；
# - ``videoframeroundup``：抽帧 ``fps=...:round=up`` 开关（关键帧对齐名义时刻，
#   是边界细化推定 ``_refine_group_boundaries`` 的前提，默认开）；
# - ``videominrowratio``：OCR 微小行过滤比例（画面高度的百分比，行高低于该值
#   的行不送敏感检测）。
VIDEO_MASK_PAD_CODE_TYPE = "videomaskpad"
VIDEO_FRAME_REFINE_CODE_TYPE = "videoframerefine"
VIDEO_REFINE_FPS_CODE_TYPE = "videorefinefps"
VIDEO_REFINE_WIDTH_CODE_TYPE = "videorefinewidth"
VIDEO_REFINE_DIFF_CODE_TYPE = "videorefinediff"
VIDEO_FRAME_ROUNDUP_CODE_TYPE = "videoframeroundup"
VIDEO_MIN_ROW_RATIO_CODE_TYPE = "videominrowratio"

# 画面文字采样间隔（秒）缺省值。1 s 是「画面文字报告」在 6GB 显存上的推荐值：
# 更密会线性放大 OCR 次数（视频越长越明显），更疏会明显漏掉短画面。
# 运行时可调：code_dictionary ``videoframeinterval``，钳位 0.2~10.0。
VIDEO_FRAME_INTERVAL_SEC = 1.0
_FRAME_INTERVAL_MIN, _FRAME_INTERVAL_MAX = 0.2, 10.0

# 关键帧数量硬上限缺省值（1 fps 下约等于 2 小时）。超过该上限时放弃画面报告、
# 只交付音轨脱敏，并在日志中留下原因——避免超长视频把单个文件拖成小时级。
# 运行时可调：code_dictionary ``videomaxkeyframes``，钳位 100~72000。
VIDEO_MAX_KEYFRAMES = 7200
_MAX_KEYFRAMES_MIN, _MAX_KEYFRAMES_MAX = 100, 72000

# 抽帧最大宽度（像素）缺省值：0 表示不缩放。>0 时 ffmpeg 在抽帧滤镜里附加
# ``scale=min(iw,W):-2``（只缩不放），降低 4K 素材的 OCR 耗时；bbox 按
# _BBOX_NORM 归一化存储，缩放不影响坐标。钳位 640~4096。
# 运行时可调：code_dictionary ``videoframemaxwidth``。
VIDEO_FRAME_MAX_WIDTH = 0
_FRAME_MAX_WIDTH_MIN, _FRAME_MAX_WIDTH_MAX = 640, 4096

# 画面去重方式缺省值："byte_exact"（字节级精确去重，保持历史行为：相邻帧
# 导出文件字节完全一致才合并）；"phash" 为感知哈希去重（dHash + 像素差
# 双门，视觉相似即合并，可过滤有损编码噪声）。运行时可调：code_dictionary
# ``videoframededup``。
VIDEO_FRAME_DEDUP_DEFAULT = "byte_exact"
VIDEO_FRAME_DEDUP_PHASH = "phash"

# 感知哈希（dHash 64bit）相似度阈值缺省值：相邻帧汉明距离 ≤ 该值才进入像素差
# 复核。钳位 0~10。运行时可调：code_dictionary ``videodedupthreshold``。
VIDEO_DEDUP_THRESHOLD = 3
_DEDUP_THRESHOLD_MIN, _DEDUP_THRESHOLD_MAX = 0, 10

# 感知哈希算法缺省值：首版只实现 dHash（梯度哈希，抗 JPEG/编码噪声），其它
# 取值一律回落 dHash。运行时可调：code_dictionary ``videodedupalgorithm``。
VIDEO_DEDUP_ALGORITHM = "dhash"

# 像素差阈值（%）缺省值：dHash 判定相似后，还要求 64×64 灰度图里"差异超过
# 噪底"的像素占比 ≤ 该值才合并——防止布局相同但局部文字变化的帧被误合并
# （后续画面涂抹的漏涂防线）。钳位 0~5。运行时可调：``videodeduppixdiff``。
VIDEO_DEDUP_PIXDIFF = 1.0
_DEDUP_PIXDIFF_MIN, _DEDUP_PIXDIFF_MAX = 0.0, 5.0

# 画面切换细化采样：抽帧是 1 fps，画面若在「秒内」切换，新布局的 bbox 会从整秒
# 边界开始套用，切换前那几百毫秒的原画面就被涂上新布局的坐标（黑框偏上/偏左）。
# 额外做一次低分辨率高频采样（缺省 160 宽灰度、5 fps），用相邻帧平均灰度差定位
# 真实切换时刻，把稳定画面的区间边界挪过去。OCR 次数不变，只多一次轻量解码。
# 以下均为缺省值，运行时可调：``videoframerefine``（总开关，缺省开）/
# ``videorefinefps``（2~10）/ ``videorefinewidth``（80~640，高度按 16:9 推导）/
# ``videorefinediff``（1.0~30.0）。
_REFINE_FPS = 5
_REFINE_WIDTH = 160
_REFINE_DIFF_THRESHOLD = 6.0
_REFINE_FPS_MIN, _REFINE_FPS_MAX = 2, 10
_REFINE_WIDTH_MIN, _REFINE_WIDTH_MAX = 80, 640
_REFINE_DIFF_MIN, _REFINE_DIFF_MAX = 1.0, 30.0

# 画面 OCR 微小行过滤：行高占画面高度的比例低于该值时，该行不送敏感检测。
# 这类行多是 Logo/横幅/角标里被切碎的 2~4 个字——例如 854×480 的培训视频，
# 底部横幅徽标只有 ~14 px（2.9%），PP-OCR 把它读成“申国中”，随后被当成
# 姓名涂黑一整块。代价：紧贴画面边缘的小字幕姓名可能漏检。
# 运行时可调：``videominrowratio`` 存百分比整数（0~10），缺省 3。
_MIN_ROW_HEIGHT_RATIO = 0.03
_MIN_ROW_RATIO_PCT_MIN, _MIN_ROW_RATIO_PCT_MAX = 0.0, 10.0

# 涂抹矩形四周外扩像素（防边缘漏涂）。运行时可调：``videomaskpad``，0~20。
_MASK_PAD_PX = 2
_MASK_PAD_MIN, _MASK_PAD_MAX = 0, 20

# 像素差噪底：单像素灰度差超过该值才算"差异像素"。JPEG 重编码噪声通常在
# ±8 灰度级以内，取 16 只统计真实内容变化。
_PIXDIFF_NOISE_FLOOR = 16

# 混流时的音轨编码器：按容器选，缺省 AAC（mp4/mov/m4v/ts/flv 都接受）。
# 无音轨视频不经过这里（纯 remux）。
_CONTAINER_AUDIO_CODEC: dict[str, list[str]] = {
    "webm": ["-c:a", "libopus"],
    "avi": ["-c:a", "libmp3lame"],
    "mpg": ["-c:a", "libmp3lame"],
    "mpeg": ["-c:a", "libmp3lame"],
}

# 无敏感词时 image_entities 的占位（与 audio masker 的 stats 形状一致）。
_EMPTY_AUDIO_STATS: dict = {
    "text_entities_count": 0,
    "text_entities": [],
    "transcript_segments": [],
}

# 音轨分支内部阶段名 → 视频视图条名。音频链路自己发的 decode/vad/asr/
# detect/mask 原样透传成视频视图的音轨 5 根条（不再折叠成单根"音轨脱敏"），
# 但必须保留 ``v_`` 前缀（前端靠它判定视频布局），且不能直接沿用 ``detect``：
# 画面侧已占用 ``v_detect``（文字实体检测），音轨侧的检测改用 ``v_adetect``
# 以免两条进度条撞名。
_VIDEO_AUDIO_STAGE_NAMES: dict[str, str] = {
    "decode": "v_decode",
    "vad": "v_vad",
    "asr": "v_asr",
    "detect": "v_adetect",
    "mask": "v_mask",
}


# ---------------------------------------------------------------------------
# Settings loaders (code_dictionary, read per call — same pattern as the
# audio masker's load_audio_* helpers and masking_common.load_ocr_batch_max_chars)
# ---------------------------------------------------------------------------


def _read_code_name(code_type: str) -> str | None:
    """Read one code_dictionary row's code_name; None when missing/unreadable."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == code_type))
        return entry.code_name if entry is not None else None
    except Exception:
        return None


def load_video_frame_detect_enabled() -> bool:
    """画面文字检测开关（``videoframedetect`` 存 "true"/"false"）。

    A missing row defaults to **enabled** so existing deployments keep the
    current behaviour (画面报告 always produced) until the setting is saved.
    """
    raw = _read_code_name(VIDEO_FRAME_DETECT_CODE_TYPE)
    if raw is None:
        return True
    return raw.strip().lower() not in ("false", "0", "no", "off")


def load_video_frame_interval() -> float:
    """画面采样间隔（秒），default 1.0, clamped to 0.2~10.0."""
    raw = _read_code_name(VIDEO_FRAME_INTERVAL_CODE_TYPE)
    try:
        value = float(raw) if raw is not None else VIDEO_FRAME_INTERVAL_SEC
    except (TypeError, ValueError):
        return VIDEO_FRAME_INTERVAL_SEC
    return max(_FRAME_INTERVAL_MIN, min(_FRAME_INTERVAL_MAX, value))


def load_video_max_keyframes() -> int:
    """关键帧数量上限，default 7200, clamped to 100~72000."""
    raw = _read_code_name(VIDEO_MAX_KEYFRAMES_CODE_TYPE)
    try:
        value = int(float(raw)) if raw is not None else VIDEO_MAX_KEYFRAMES
    except (TypeError, ValueError):
        return VIDEO_MAX_KEYFRAMES
    return max(_MAX_KEYFRAMES_MIN, min(_MAX_KEYFRAMES_MAX, value))


def load_video_frame_max_width() -> int:
    """抽帧最大宽度（像素），default 0（不缩放）；>0 时钳位到 640~4096。"""
    raw = _read_code_name(VIDEO_FRAME_MAX_WIDTH_CODE_TYPE)
    try:
        value = int(float(raw)) if raw is not None else VIDEO_FRAME_MAX_WIDTH
    except (TypeError, ValueError):
        return VIDEO_FRAME_MAX_WIDTH
    if value <= 0:
        return 0
    return max(_FRAME_MAX_WIDTH_MIN, min(_FRAME_MAX_WIDTH_MAX, value))


def load_video_frame_dedup_mode() -> str:
    """画面去重方式（``videoframededup``），default "byte_exact"。

    A missing row defaults to byte-level exact matching so existing
    deployments keep the current behaviour until the setting is saved.
    """
    raw = _read_code_name(VIDEO_FRAME_DEDUP_CODE_TYPE)
    if raw is None:
        return VIDEO_FRAME_DEDUP_DEFAULT
    value = raw.strip().lower()
    if value not in (VIDEO_FRAME_DEDUP_DEFAULT, VIDEO_FRAME_DEDUP_PHASH):
        return VIDEO_FRAME_DEDUP_DEFAULT
    return value


def load_video_dedup_threshold() -> int:
    """感知哈希相似度阈值（dHash 汉明距离），default 3, clamped to 0~10。"""
    raw = _read_code_name(VIDEO_DEDUP_THRESHOLD_CODE_TYPE)
    try:
        value = int(float(raw)) if raw is not None else VIDEO_DEDUP_THRESHOLD
    except (TypeError, ValueError):
        return VIDEO_DEDUP_THRESHOLD
    return max(_DEDUP_THRESHOLD_MIN, min(_DEDUP_THRESHOLD_MAX, value))


def load_video_dedup_algorithm() -> str:
    """感知哈希算法（``videodedupalgorithm``）。

    首版只实现 dHash；缺行或其它取值一律回落 dHash。保留配置项是为后续
    扩展 pHash/aHash 留出位置。
    """
    # 无论配置什么都回落 dHash —— 白名单里目前只有它。
    return VIDEO_DEDUP_ALGORITHM


def load_video_dedup_pixdiff() -> float:
    """像素差阈值（%），default 1.0, clamped to 0~5。"""
    raw = _read_code_name(VIDEO_DEDUP_PIXDIFF_CODE_TYPE)
    try:
        value = float(raw) if raw is not None else VIDEO_DEDUP_PIXDIFF
    except (TypeError, ValueError):
        return VIDEO_DEDUP_PIXDIFF
    return max(_DEDUP_PIXDIFF_MIN, min(_DEDUP_PIXDIFF_MAX, value))


def load_video_frame_mask_enabled() -> bool:
    """画面涂抹开关（``videoframemask``），default False。

    关闭时 v_remux 走 ``-c:v copy``，画质无损、秒级完成；开启且画面分支检出
    实体框时走重编码路径，逐帧涂黑遮盖。无 row / 非法值一律回落 False，
    保持升级后零行为变化。
    """
    raw = _read_code_name(VIDEO_FRAME_MASK_CODE_TYPE)
    if raw is None:
        return False
    return raw.strip().lower() not in ("false", "0", "no", "off")


def load_video_mask_pad() -> int:
    """涂抹黑块四周外扩像素（``videomaskpad``），default 2, clamped to 0~20。"""
    raw = _read_code_name(VIDEO_MASK_PAD_CODE_TYPE)
    try:
        value = int(float(raw)) if raw is not None else _MASK_PAD_PX
    except (TypeError, ValueError):
        return _MASK_PAD_PX
    return max(_MASK_PAD_MIN, min(_MASK_PAD_MAX, value))


def load_video_frame_refine_enabled() -> bool:
    """切换边界细化总开关（``videoframerefine``），default True。

    A missing row defaults to **enabled** so existing deployments keep the
    current behaviour（秒内切换的边界会被细化对齐）until the setting is saved.
    关闭时跳过低分辨率高频采样，区间退回整秒边界——秒内切换的错位会复发，
    但省掉一次全片轻量解码。
    """
    raw = _read_code_name(VIDEO_FRAME_REFINE_CODE_TYPE)
    if raw is None:
        return True
    return raw.strip().lower() not in ("false", "0", "no", "off")


def load_video_refine_fps() -> int:
    """细化采样帧率（``videorefinefps``），default 5, clamped to 2~10。"""
    raw = _read_code_name(VIDEO_REFINE_FPS_CODE_TYPE)
    try:
        value = int(float(raw)) if raw is not None else _REFINE_FPS
    except (TypeError, ValueError):
        return _REFINE_FPS
    return max(_REFINE_FPS_MIN, min(_REFINE_FPS_MAX, value))


def load_video_refine_width() -> int:
    """细化采样缩略图宽度（``videorefinewidth``），default 160, clamped 80~640。

    高度按 16:9 推导（160 → 90），与缺省值保持同一纵横比。
    """
    raw = _read_code_name(VIDEO_REFINE_WIDTH_CODE_TYPE)
    try:
        value = int(float(raw)) if raw is not None else _REFINE_WIDTH
    except (TypeError, ValueError):
        return _REFINE_WIDTH
    return max(_REFINE_WIDTH_MIN, min(_REFINE_WIDTH_MAX, value))


def load_video_refine_diff_threshold() -> float:
    """相邻采样帧平均灰度差阈值（``videorefinediff``），default 6.0, 1.0~30.0。"""
    raw = _read_code_name(VIDEO_REFINE_DIFF_CODE_TYPE)
    try:
        value = float(raw) if raw is not None else _REFINE_DIFF_THRESHOLD
    except (TypeError, ValueError):
        return _REFINE_DIFF_THRESHOLD
    return max(_REFINE_DIFF_MIN, min(_REFINE_DIFF_MAX, value))


def load_video_frame_roundup_enabled() -> bool:
    """抽帧 fps 滤镜 ``round=up`` 开关（``videoframeroundup``），default True。

    round=up 让第 n 张关键帧取「名义时间 n 当时或之后」的画面，是
    ``_refine_group_boundaries`` 边界推定的前提。缺省开；关闭后回落 ffmpeg
    默认取整（实测会取到该秒偏后的帧），秒级黑框错位会复发。
    """
    raw = _read_code_name(VIDEO_FRAME_ROUNDUP_CODE_TYPE)
    if raw is None:
        return True
    return raw.strip().lower() not in ("false", "0", "no", "off")


def load_video_min_row_height_ratio() -> float:
    """OCR 微小行过滤比例（``videominrowratio``）。

    code_dictionary 存百分比数（0~10，缺省 3），返回占比（0.03）；0 表示
    不过滤。钳位见 ``_MIN_ROW_RATIO_PCT_MIN/_MAX``。
    """
    raw = _read_code_name(VIDEO_MIN_ROW_RATIO_CODE_TYPE)
    try:
        pct = float(raw) if raw is not None else _MIN_ROW_HEIGHT_RATIO * 100.0
    except (TypeError, ValueError):
        return _MIN_ROW_HEIGHT_RATIO
    pct = max(_MIN_ROW_RATIO_PCT_MIN, min(_MIN_ROW_RATIO_PCT_MAX, pct))
    return pct / 100.0


def _require_ffmpeg() -> str:
    """Return the ffmpeg executable path (音频链路同一前置依赖)."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise MaskingDetectionError("未检测到 ffmpeg（视频解码/编码依赖），请安装 ffmpeg 并加入 PATH 后重试")
    return ffmpeg


def _run_ffmpeg(cmd: list[str], what: str) -> None:
    """Run one ffmpeg command with the shared failure contract."""
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
    except subprocess.TimeoutExpired as exc:
        raise MaskingDetectionError(f"ffmpeg {what}超时（>1800s）") from exc
    if proc.returncode != 0:
        tail = (proc.stderr or "")[-500:]
        raise MaskingDetectionError(f"ffmpeg {what}失败\n{tail}")


# ---------------------------------------------------------------------------
# 1. 音轨抽取（视频 → 16 kHz 单声道 wav）
# ---------------------------------------------------------------------------


def _has_audio_stream(ffmpeg: str, file_path: str) -> bool:
    """Probe the container for an audio stream (no output file is written).

    ``ffmpeg -i <file>`` with no output target always exits non-zero — that
    is its normal probe behaviour, not a failure — so the decision is made
    from the stream listing on stderr. Probing first keeps "no audio track"
    (a silent slideshow export) cleanly separated from "decoder failed",
    which must still fail the file.
    """
    proc = subprocess.run(
        [ffmpeg, "-hide_banner", "-nostdin", "-i", file_path],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    return any(line.strip().startswith("Stream #") and "Audio:" in line for line in (proc.stderr or "").splitlines())


def _probe_video_dimensions(ffmpeg: str, file_path: str) -> tuple[int, int, float]:
    """Return (width, height, fps) of the first video stream via ffprobe.

    Raises ``MaskingDetectionError`` when probing fails or the file has no
    video stream — the caller (烧录路径) is never reached in that case, but
    we fail early rather than silently producing an empty file.
    """
    import json as _json

    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        # ffprobe 几乎总是和 ffmpeg 一起安装，极端情况下单独缺了就报错
        raise MaskingDetectionError("未检测到 ffprobe（视频尺寸探测依赖）")
    proc = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,avg_frame_rate",
            "-of",
            "json",
            file_path,
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise MaskingDetectionError(f"ffprobe 探测视频尺寸失败：{file_path}")
    data = _json.loads(proc.stdout)
    stream = (data.get("streams") or [None])[0]
    if not stream:
        raise MaskingDetectionError(f"视频文件无视频流：{file_path}")
    width = int(stream.get("width") or 0)
    height = int(stream.get("height") or 0)
    if width <= 0 or height <= 0:
        raise MaskingDetectionError(f"ffprobe 返回无效尺寸：{width}x{height}")
    # avg_frame_rate 是 "30000/1001" 这种有理数
    fps_raw = stream.get("avg_frame_rate", "0/1")
    try:
        num, den = fps_raw.split("/")
        fps = float(num) / float(den) if float(den) != 0 else 0.0
    except (ValueError, ZeroDivisionError):
        fps = 0.0
    if fps <= 0:
        raise MaskingDetectionError(f"ffprobe 返回无效帧率：{fps_raw}")
    return width, height, fps


def _entity_paint_rect(entity: dict) -> tuple[float, float, float, float] | None:
    """返回一条实体需要涂黑的归一化矩形 ``(x0, y0, x1, y1)``（0-1000）。

    优先用 ``image_char_bboxes``：它是敏感片段本身的逐字框，只覆盖姓名等命中
    文字；``image_bbox`` 是**整行** OCR 文本框，直接用它涂抹会把同一行里
    「能力模型」这类无关标签一起涂掉，所以只在逐字框缺失时兜底（fail-closed）。
    """
    chars = entity.get("image_char_bboxes")
    if isinstance(chars, list):
        rects = [c for c in chars if isinstance(c, (list, tuple)) and len(c) == 4]
        if rects:
            return (
                min(float(r[0]) for r in rects),
                min(float(r[1]) for r in rects),
                max(float(r[2]) for r in rects),
                max(float(r[3]) for r in rects),
            )
    bbox = entity.get("image_bbox")
    if isinstance(bbox, list) and len(bbox) == 4:
        points = [p for p in bbox if isinstance(p, (list, tuple)) and len(p) == 2]
        if len(points) == 4:
            return (
                min(float(p[0]) for p in points),
                min(float(p[1]) for p in points),
                max(float(p[0]) for p in points),
                max(float(p[1]) for p in points),
            )
    return None


def _mask_video_frames(
    ffmpeg: str,
    source_path: str,
    output_path: str,
    frame_entities: list[dict],
    stable_pictures: list[tuple[int, int, int, str]],
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    face_mask_enabled: bool = False,
) -> None:
    """逐帧解码 + 按实体框涂黑 + 人脸马赛克 + 重编码，产物写 ``output_path``。

    这是画面涂抹的核心函数——检测阶段算出的敏感片段在这里被映射到每帧像素
    坐标，画成黑块；如果 ``face_mask_enabled`` 也开启，则对同一帧再追加
    MediaPipe BlazeFace 人脸检测 + 马赛克。整条视频最终用 libx264 重编码。

    涂抹范围优先取实体自己的逐字框 ``image_char_bboxes``（只覆盖命中文字），
    逐字框缺失时才退回整行 OCR 框 ``image_bbox``，避免把同一行的无关标签
    一起涂黑。人脸检测沿用 ``face_mask.detector`` 与 ``face_mask.processor``
    的 BlazeFace + 像素化链路，与 docx/pdf 里图片的人脸马赛克完全一致。

    参数：
        source_path: 原始视频（任意 ffmpeg 支持容器）
        output_path: 纯视频流输出路径（不含音轨，由 ``save`` 再混流）
        frame_entities: ``_detect_frames_batch`` 产出的实体列表，每条含
            ``image_index`` / ``frame_start_ms`` / ``frame_end_ms`` /
            ``image_bbox``
        stable_pictures: ``_extract_keyframes`` 产出的稳定画面列表，按
            ``(start_ms, end_ms)`` 为每帧 pts 做区间映射
        stage_cb: 进度回调，stage 固定 ``v_paint``
        should_stop_cb: 中断检查

    实现约束：解码与编码是两个 ffmpeg 子进程，它们之间靠 Python 逐帧搬运
    像素（decode stdout → 画框 → encode stdin）。这两条 stderr **不能**设成
    ``subprocess.PIPE``：循环期间没人读它，缓冲区写满后 encode 会阻塞在写
    stderr、停止消费 stdin，进而把整条流水线锁死且无法超时退出。stderr 一律
    重定向到临时文件，并把日志压到 ``-loglevel error``，失败时再读尾部报错。
    """
    import json as _json

    import numpy as np

    width, height, fps = _probe_video_dimensions(ffmpeg, source_path)

    # 额外拿 duration 算总帧数，用于进度回调
    ffprobe = shutil.which("ffprobe")
    proc = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "json",
            source_path,
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    duration = float(_json.loads(proc.stdout).get("format", {}).get("duration", 0) or 0)
    total_frames = int(round(duration * fps))
    if total_frames <= 0:
        raise MaskingDetectionError(f"无法计算总帧数：{source_path}")

    # 把实体按 image_index 分组（同一稳定画面可能有多个实体）
    entities_by_picture: dict[int, list[dict]] = {}
    for ent in frame_entities:
        idx = ent.get("image_index")
        if idx is None:
            continue
        entities_by_picture.setdefault(int(idx), []).append(ent)

    # 把稳定画面按 start_ms 升序排好（已经是，但保险起见）
    # 构造 (start_ms, end_ms, picture_index, entities) 列表供区间查找
    picture_intervals: list[tuple[int, int, int, list[dict]]] = [
        (start_ms, end_ms, int(idx), entities_by_picture.get(int(idx), []))
        for idx, start_ms, end_ms, _path in stable_pictures
    ]

    # decode pipe：ffmpeg → Python（rawvideo RGB）
    # -nostats -loglevel error：默认每 0.5 秒一条的进度统计会把 stderr 写满，
    # 见下方 Popen 处关于重定向的说明。
    decode_cmd = [
        ffmpeg,
        "-hide_banner",
        "-nostats",
        "-loglevel",
        "error",
        "-nostdin",
        "-i",
        source_path,
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-",
    ]
    # encode pipe：Python → ffmpeg → output
    encode_cmd = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-nostats",
        "-loglevel",
        "error",
        "-nostdin",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{width}x{height}",
        "-r",
        f"{fps}",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-an",  # 无音频，后续再混
        output_path,
    ]

    # stderr 必须落盘而不是接 PIPE：逐帧循环期间没人读 stderr，一旦 ffmpeg
    # 的 stderr 管道缓冲区写满（管道只有几 KB），encode 就会阻塞在写 stderr、
    # 不再消费 stdin；Python 的 stdin.write 随之阻塞，decode 的 stdout 管道再
    # 被填满，三方互等成死锁——循环里没有任何超时能救回来。重定向到临时文件
    # 后写端永远不会阻塞，失败时再从文件尾部取错误信息。
    decode_err = tempfile.TemporaryFile()  # noqa: SIM115 — 生命周期需覆盖子进程，关闭在 finally
    encode_err = tempfile.TemporaryFile()  # noqa: SIM115 — 同上
    decode_proc = subprocess.Popen(decode_cmd, stdout=subprocess.PIPE, stderr=decode_err)
    try:
        encode_proc = subprocess.Popen(
            encode_cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=encode_err
        )
    except Exception:
        # 编码进程没起来时，解码进程会一直挂在管道上，必须直接收掉。
        decode_proc.kill()
        decode_err.close()
        encode_err.close()
        raise

    # 先上报 0 起点：前端在阶段切换的第一次轮询就能把「解码→画框→重编码」
    # 这根条切成当前阶段并显示 0/总数。若只在首帧之后才回调（processed=1），
    # 节流逻辑会继承上一阶段的 100%，中间进度全部被吞掉，UI 只能看到最后一跳。
    if stage_cb is not None:
        stage_cb("v_paint", 0, total_frames)

    frame_bytes = width * height * 3  # RGB24
    # 涂抹矩形四周外扩像素（防边缘漏涂），每次任务读一次设置，循环外取值。
    pad = load_video_mask_pad()
    processed = 0
    try:
        assert decode_proc.stdout is not None
        assert encode_proc.stdin is not None

        while True:
            if should_stop_cb is not None and should_stop_cb():
                raise MaskingInterruptedError("画面涂抹被用户中断")
            chunk = decode_proc.stdout.read(frame_bytes)
            if not chunk:
                break
            if len(chunk) != frame_bytes:
                # 最后一帧可能不满，丢了就行
                break

            # 按帧序号算 pts_ms（ffmpeg decode pipe 不带 pts，手动算）
            pts_ms = int(round(processed * 1000.0 / fps))

            # 找这帧落在哪个稳定画面区间 → 取对应的敏感片段矩形
            active_rects: list[tuple[float, float, float, float]] = []
            for start_ms, end_ms, _pic_idx, ents in picture_intervals:
                if start_ms <= pts_ms < end_ms:
                    for ent in ents:
                        rect = _entity_paint_rect(ent)
                        if rect is not None:
                            active_rects.append(rect)
                    break

            # 转成 numpy 数组，画黑块 + 人脸马赛克。
            # np.frombuffer 返回的是只读视图（底层 bytes 不可写），只要命中
            # 任何一种涂抹（敏感文字 OR 人脸），都得先复制一份可写数组；
            # 完全不需要动的帧直接透传，省掉每帧一次内存拷贝。
            frame = np.frombuffer(chunk, dtype=np.uint8).reshape((height, width, 3))
            needs_write = bool(active_rects) or face_mask_enabled
            if needs_write:
                frame = frame.copy()

            # 1) 敏感文字矩形涂黑（单位：千分比，转像素）
            for nx0, ny0, nx1, ny1 in active_rects:
                x0 = max(0, int(round(nx0 / 1000.0 * width)) - pad)
                y0 = max(0, int(round(ny0 / 1000.0 * height)) - pad)
                x1 = min(width, int(round(nx1 / 1000.0 * width)) + pad + 1)
                y1 = min(height, int(round(ny1 / 1000.0 * height)) + pad + 1)
                if x1 > x0 and y1 > y0:
                    frame[y0:y1, x0:x1] = 0  # 全 0 = 纯黑

            # 2) 人脸马赛克（MediaPipe BlazeFace）
            # 视频帧走 **分块检测** (tiled=True)：帧幅通常 1280x720 / 1920x1080，
            # 真人脸在整图里占比很小，BlazeFace 用默认 0.3 阈值会把文字块当作
            # 低置信度虚警（实测扫描身份证虚警 ≤0.52、真人脸 ≥0.89）。分块后每块
            # 尺寸 640px 以内，人脸相对占比被放大，叠加更高的 tiled 阈值 0.6，
            # 能干净地把虚警压到 floor 之下（detector.py 注释有完整说明）。
            if face_mask_enabled:
                try:
                    from PIL import Image as _PILImage

                    from internal.face_mask.processor import process_pil_image_inplace

                    pil_frame = _PILImage.fromarray(frame, "RGB")
                    if process_pil_image_inplace(pil_frame, tiled=True):
                        # process_pil_image_inplace 就地修改了 PIL 对象；
                        # 转回 numpy 供 encode pipe 消费。
                        frame = np.array(pil_frame)
                except Exception:
                    # 人脸环节任何失败都不能中断视频重编码；降级到只
                    # 有黑块（或完全无涂抹），由 warning 日志可追溯。
                    logger.warning(
                        "face mask skipped at frame %d (pts_ms=%d)",
                        processed,
                        pts_ms,
                        exc_info=True,
                    )

            encode_proc.stdin.write(frame.tobytes())

            processed += 1
            if stage_cb is not None and total_frames > 0:
                # v_paint 进度：解码 pipe + 画框 + 重编码 pipe 共用一条帧级流水线，
                # 按已处理帧数线性推进。混流（v_remux）不在这里，留到 save()。
                stage_cb("v_paint", processed, total_frames)

        encode_proc.stdin.close()
        decode_proc.wait(timeout=300)
        encode_proc.wait(timeout=300)

        if decode_proc.returncode != 0:
            decode_err.seek(0)
            err = decode_err.read().decode("utf-8", errors="replace")
            raise MaskingDetectionError(f"视频解码失败：{err[-500:]}")
        if encode_proc.returncode != 0:
            encode_err.seek(0)
            err = encode_err.read().decode("utf-8", errors="replace")
            raise MaskingDetectionError(f"视频重编码失败：{err[-500:]}")

    except Exception:
        # 中断或失败时确保两个子进程都被清理
        try:
            decode_proc.kill()
        except Exception:
            logger.debug("Failed to kill decode process during cleanup", exc_info=True)
        try:
            encode_proc.kill()
        except Exception:
            logger.debug("Failed to kill encode process during cleanup", exc_info=True)
        raise
    finally:
        decode_err.close()
        encode_err.close()


def _extract_audio_track(ffmpeg: str, file_path: str, tmp_dir: str) -> str | None:
    """Pull the first audio track out of the video into a 16 kHz mono wav.

    Returns ``None`` when the source carries no audio track (a silent
    slideshow export, a screen recording captured without a microphone):
    the caller then skips the speech pipeline and produces the 画面 report
    only, remuxing the source untouched. A *decoder* failure (as opposed to
    an absent track) is raised so the worker marks the file FAILED.
    """
    if not _has_audio_stream(ffmpeg, file_path):
        logger.info("Video has no audio track, skipping speech pipeline: %s", file_path)
        return None

    wav_path = os.path.join(tmp_dir, "track_16k.wav")
    cmd = [
        ffmpeg,
        "-y",
        "-nostdin",
        "-i",
        file_path,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        wav_path,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
    except subprocess.TimeoutExpired as exc:
        raise MaskingDetectionError(f"ffmpeg 音轨抽取超时（>1800s）：{file_path}") from exc
    if proc.returncode != 0 or not os.path.isfile(wav_path) or os.path.getsize(wav_path) == 0:
        tail = (proc.stderr or "")[-500:]
        raise MaskingDetectionError(f"ffmpeg 音轨抽取失败：{file_path}\n{tail}")
    return wav_path


# ---------------------------------------------------------------------------
# 2. 关键帧抽样 + 画面文字检测（报告，不抹除）
# ---------------------------------------------------------------------------


def _detect_picture_changes(
    ffmpeg: str,
    file_path: str,
    sample_fps: int,
    sample_width: int,
    diff_threshold: float,
) -> list[tuple[int, float]]:
    """用低分辨率高频采样定位画面的真实切换时刻。

    ``sample_fps`` / ``sample_width`` / ``diff_threshold`` 来自
    ``videorefinefps`` / ``videorefinewidth`` / ``videorefinediff`` 设置；
    缩略图高度按 16:9 从宽度推导。返回 ``[(time_ms, diff), ...]``（按时间
    升序），``diff`` 是相邻采样帧的平均灰度差——同一时间窗里出现多次候选时，
    用它挑出幅度最大的那次切换。采样或解码失败时返回空列表：边界细化是
    best-effort，不能让主流程失败。
    """
    import numpy as np

    sample_height = max(2, sample_width * 9 // 16)
    frame_bytes = sample_width * sample_height
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-nostats",
        "-loglevel",
        "error",
        "-nostdin",
        "-i",
        file_path,
        "-vf",
        f"fps={sample_fps},scale={sample_width}:{sample_height},format=gray",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        "-",
    ]
    # stderr 同样不能接 PIPE：这里只读 stdout，管道写满会把 ffmpeg 卡死。
    err_file = tempfile.TemporaryFile()  # noqa: SIM115 — 生命周期需覆盖子进程，关闭在 finally
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=err_file)
    changes: list[tuple[int, float]] = []
    previous = None
    try:
        index = 0
        while True:
            chunk = proc.stdout.read(frame_bytes)
            if not chunk or len(chunk) != frame_bytes:
                break
            frame = np.frombuffer(chunk, dtype=np.uint8).astype(np.int16)
            if previous is not None:
                diff = float(np.abs(frame - previous).mean())
                if diff >= diff_threshold:
                    changes.append((int(round(index * 1000.0 / sample_fps)), diff))
            previous = frame
            index += 1
        proc.wait(timeout=300)
    except Exception:
        logger.warning("画面切换细化采样失败，沿用整秒边界：%s", file_path, exc_info=True)
        try:
            proc.kill()
        except Exception:
            logger.debug("Failed to kill refinement ffmpeg", exc_info=True)
        return []
    finally:
        err_file.close()
    if proc.returncode != 0:
        logger.warning("画面切换细化采样返回码 %s，沿用整秒边界：%s", proc.returncode, file_path)
        return []
    return changes


def _refine_group_boundaries(
    groups: list[tuple[int, int, int, str]],
    changes: list[tuple[int, float]],
    interval_ms: int,
) -> list[tuple[int, int, int, str]]:
    """把稳定画面的区间边界对齐到真实切换时刻。

    抽帧用 ``fps=...:round=up`` 保证第 N 张关键帧取的是名义时间 N 的画面，所以
    它代表「N 之前最后一次画面切换之后」的内容。据此把第 i 段的起点定为
    ``(上一段起点, 名义起点]`` 内**最后一次**切换：这样切换前的几百毫秒仍归
    前一段（旧布局 bbox），切换之后的画面才套用新布局的 bbox。

    窗内没有明显切换（相邻帧只是编码噪声差异）时保持名义边界；最后把每段的
    end 收拢到下一段的 start，保证区间连续、不重叠。
    """
    if not changes or len(groups) < 2:
        return groups

    starts: list[int] = [groups[0][1]]
    for i in range(1, len(groups)):
        nominal = groups[i][1]
        limit = groups[i][2]
        last_change = None
        for change_ms, _diff in changes:
            if starts[-1] < change_ms <= nominal:
                last_change = change_ms
        new_start = nominal if last_change is None else last_change
        # 保证单调、且每段至少 1 ms，避免区间倒挂或空区间。
        new_start = min(max(new_start, starts[-1] + 1), limit - 1)
        starts.append(new_start)

    refined: list[tuple[int, int, int, str]] = []
    for i, (index, _start, end, path) in enumerate(groups):
        next_start = starts[i + 1] if i + 1 < len(starts) else end
        refined.append((index, starts[i], max(next_start, starts[i] + 1), path))
    return refined


def _extract_keyframes(
    ffmpeg: str,
    file_path: str,
    tmp_dir: str,
    interval_sec: float,
    max_width: int,
    dedup_mode: str = VIDEO_FRAME_DEDUP_DEFAULT,
    dedup_threshold: int = VIDEO_DEDUP_THRESHOLD,
    dedup_pixdiff: float = VIDEO_DEDUP_PIXDIFF,
) -> list[tuple[int, int, int, str]]:
    """Sample keyframes and collapse runs of identical consecutive pictures.

    Returns ``[(index, start_ms, end_ms, frame_path)]`` where each entry is
    one *stable picture*: a run of consecutive sampled frames judged to be the
    same picture. ``start_ms`` / ``end_ms`` cover the whole run, so a 30 s
    static slide yields a single entry spanning 0–30000 ms and costs one OCR
    pass.

    Only *consecutive* frames are collapsed (not "same picture anywhere"),
    which keeps each entry's time range contiguous — the property the report
    and the preview timeline rely on.

    ``interval_sec`` / ``max_width`` come from the 视频模型参数 settings
    (``videoframeinterval`` / ``videoframemaxwidth``). ``max_width`` > 0 appends
    a shrink-only scale filter so 4K sources don't pay full-resolution OCR.

    ``dedup_mode`` (``videoframededup``) selects the same-picture rule:
    ``byte_exact`` requires the exported JPEG bytes to be identical (historical
    behaviour — any lossy-encode noise breaks the run, so static recordings
    collapse poorly); ``phash`` uses dHash + a pixel-diff gate so visually
    identical frames merge despite codec noise. ``dedup_threshold`` /
    ``dedup_pixdiff`` only apply to the phash mode.

    最后会用一次低分辨率高频采样（缺省 5 fps / 160 宽灰度，``videorefinefps``
    / ``videorefinewidth`` 可调）把每段的起点对齐到真实切换时刻（见
    ``_refine_group_boundaries``）：1 fps 抽帧只能定位到「秒」，画面在
    秒内切换时，新布局的 bbox 会提前套到切换前的画面上，表现为黑框偏上/偏左。
    总开关 ``videoframerefine`` 关闭时跳过这一步。
    """
    frame_pattern = os.path.join(tmp_dir, "frame_%06d.jpg")
    # round=up（``videoframeroundup``，缺省开）: 第 n 张关键帧取「名义时间
    # n*interval 当时或之后」的那一帧，保证它代表的是 n*interval 这一刻的
    # 画面内容（默认 round=near 会取到该秒偏后的帧，与
    # ``_refine_group_boundaries`` 的边界推定前提不符）。
    vf = f"fps={interval_sec}"
    if load_video_frame_roundup_enabled():
        vf += ":round=up"
    if max_width > 0:
        # min(iw,W) = shrink-only (never upscale); the escaped comma keeps the
        # filtergraph from splitting min()'s arguments into two filters.
        vf += f",scale=min(iw\\,{max_width}):-2"
    cmd = [
        ffmpeg,
        "-y",
        "-nostdin",
        "-i",
        file_path,
        "-vf",
        vf,
        "-q:v",
        "3",
        frame_pattern,
    ]
    _run_ffmpeg(cmd, "抽帧")

    frames = sorted(
        os.path.join(tmp_dir, name)
        for name in os.listdir(tmp_dir)
        if name.startswith("frame_") and name.endswith(".jpg")
    )
    interval_ms = int(interval_sec * 1000)

    use_visual = dedup_mode == VIDEO_FRAME_DEDUP_PHASH
    groups: list[tuple[int, int, int, str]] = []
    previous_key: Any = None
    for pos, frame_path in enumerate(frames):
        if use_visual:
            key = _frame_visual_key(frame_path)
            same = previous_key is not None and _visual_same(
                previous_key, key, dedup_threshold, dedup_pixdiff,
            )
        else:
            key = _file_digest(frame_path)
            same = key == previous_key
        if same and groups:
            # Same picture as the run in progress → extend its range.
            index, start_ms, _end_ms, path = groups[-1]
            groups[-1] = (index, start_ms, (pos + 1) * interval_ms, path)
            continue
        groups.append((len(groups), pos * interval_ms, (pos + 1) * interval_ms, frame_path))
        previous_key = key
    logger.info(
        "Frame dedup (%s) for %s: %d sampled → %d stable pictures%s",
        dedup_mode,
        file_path,
        len(frames),
        len(groups),
        f" (threshold={dedup_threshold}, pixdiff={dedup_pixdiff}%)" if use_visual else "",
    )

    # 把 1 s 粒度的切入边界细化到真实切换时刻；总开关关闭/失败/无候选时保持原样。
    if len(groups) > 1 and load_video_frame_refine_enabled():
        changes = _detect_picture_changes(
            ffmpeg,
            file_path,
            load_video_refine_fps(),
            load_video_refine_width(),
            load_video_refine_diff_threshold(),
        )
        refined = _refine_group_boundaries(groups, changes, interval_ms)
        moved = sum(1 for old, new in zip(groups, refined) if old[1] != new[1])
        if moved:
            logger.info(
                "Refined %d/%d picture boundaries (%d detected changes) for %s",
                moved,
                len(refined),
                len(changes),
                file_path,
            )
        groups = refined
    return groups


def _file_digest(path: str) -> str:
    return hashlib.md5(Path(path).read_bytes()).hexdigest()


def _frame_visual_key(frame_path: str) -> tuple[int, Any]:
    """Return (dHash 64bit int, 64×64 uint8 灰度数组) for one sampled frame.

    dHash：缩放到 9×8 灰度后比较水平相邻像素，得 64 位梯度哈希——对 JPEG/
    编码噪声稳健（噪声不改变梯度方向的大局）。64×64 灰度数组留给像素差
    复核门（``_visual_same``）使用。PIL/numpy 是 PaddleOCR 的既有依赖，
    这里惰性 import 以保持模块加载轻量。
    """
    import numpy as np
    from PIL import Image

    with Image.open(frame_path) as img:
        gray = img.convert("L")
        small = np.asarray(gray.resize((9, 8), Image.LANCZOS), dtype=np.uint8)
        probe = np.asarray(gray.resize((64, 64), Image.LANCZOS), dtype=np.uint8)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    hash_value = 0
    for bit in bits:
        hash_value = (hash_value << 1) | int(bit)
    return hash_value, probe


def _visual_same(previous: tuple[int, Any], current: tuple[int, Any], threshold: int, pixdiff_pct: float) -> bool:
    """双重判据：dHash 汉明距离 ≤ threshold 且差异像素占比 ≤ pixdiff_pct。

    第二道门是必走的（无开关）：布局相同但局部文字变化的帧 dHash 距离
    很小，单靠哈希会被误合并——对后续画面涂抹而言误合并 = 漏涂。64×64
    灰度图上只统计灰度差超过 ``_PIXDIFF_NOISE_FLOOR`` 的像素，过滤掉
    JPEG 重编码噪声。
    """
    import numpy as np

    if (previous[0] ^ current[0]).bit_count() > threshold:
        return False
    diff = np.abs(previous[1].astype(np.int16) - current[1].astype(np.int16))
    changed_ratio = float(np.mean(diff > _PIXDIFF_NOISE_FLOOR)) * 100.0
    return changed_ratio <= pixdiff_pct


def _ocr_single_frame(frame_path: str, models_root: str) -> Any | None:
    """Run PP-OCR on one frame, return the OcrPage (or None on failure).

    ``models_root`` 来自「图像检测模型设置」的 ``ocrpdxroot``（严格读取、无默认
    回退）；配置错误抛 ``OcrModelsRootError``（非 ``ValueError``），不在这里吞掉。
    """
    from internal.paddle_ocr.ocr_infer import _recognise

    img_bytes = Path(frame_path).read_bytes()
    try:
        return _recognise(img_bytes, models_root=models_root)
    except ValueError:
        logger.exception("Frame OCR failed for %s", frame_path)
        return None


def _row_too_small(line: Any, page: Any, min_ratio: float) -> bool:
    """行高不足画面高度 ``min_ratio``（0~1 占比）的 OCR 行视为噪声。

    这类行几乎没有可读上下文（典型的就 2~4 个被切碎的字），识别结果不可信：
    854×480 的源视频里，底部横幅徽标只有 ~14 px，被读成“申国中”后又被判成
    姓名，整块涂黑。``min_ratio`` 来自 ``videominrowratio``（存百分比，0 表示
    不过滤）；页面尺寸缺失时不做判断（宁可送检，也不因元数据缺失漏掉整帧
    文字）。
    """
    if min_ratio <= 0:
        return False
    quad = getattr(line, "quad", None)
    image_height = float(getattr(page, "image_height", 0) or 0)
    if not quad or image_height <= 0:
        return False
    ys = [float(point[1]) for point in quad]
    return (max(ys) - min(ys)) < image_height * min_ratio


def _detect_frames_batch(
    frames: list[tuple[int, int, int, str]],
    file_path: str,
    mode: int,
    tenant_id: str,
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple[list[dict], list[dict]]:
    """画面文字批量检测（OCR 全帧 → 按「Word PDF 等分段策略」分批 → MemPrivacy）。

    分批读取该设置页的全部三个参数（契约与 txt/docx/html 一致）：每个
    OCR 行视为一个「段落」——``段内切分送检`` 开启时，超过
    ``batch_max_chars`` 的单行在句号/换行等软边界切成多片分别送检；
    ``多个段落合并送检`` 开启时行切片按 ≤``batch_max_chars`` 贪心合并
    成批（默认行为，60 帧、约 1.2 万字的 1 分钟视频调用次数从 60 降到
    约 3 次），关闭时每片单独一次调用。检出的实体通过子串匹配回填到
    所在帧和行，附上 ``frame_start_ms`` / ``image_bbox`` 供前端定位。

    返回 ``(entities, ocr_segments)``：``ocr_segments`` 是每个稳定画面的
    完整 OCR 文本 ``[{index, start_ms, end_ms, text}]``（不区分是否命中
    敏感实体），供预览页展示「画面文字」全文。

    两道噪声闸门（只影响送检，不改变 OCR 结果）：
    ``_row_too_small`` 过滤行高不足画面 3% 的碎片行（Logo/横幅切碎的
    2~4 个字，会被误判成姓名）；回填实体时按「帧 × 文本 × 类型 × 命中行」
    去重，消除检测模型对同一段文字重复返回的相同实体。
    """
    from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context
    from internal.paddle_ocr.ocr_infer import (
        _BBOX_NORM,
        _SOURCE_TAG,
        _find_entity_in_row,
        _load_ocr_models_root,
        is_ocr_available,
    )
    from internal.raner_local.raner_infer import get_all_sensitive_info

    if not is_ocr_available():
        logger.warning("paddleocr unavailable, skipping 画面文字 report for %s", file_path)
        return [], []

    frame_count = len(frames)
    if frame_count == 0:
        return [], []

    # PP-OCR 模型目录严格读取「图像检测模型设置」的 ocrpdxroot：缺失/不可读直接
    # 抛错，不回退任何默认路径；整个视频任务只读一次，逐帧复用同一路径。
    ocr_models_root = _load_ocr_models_root()

    # 视频画面文字检测固定用 PP-OCR（复用图像检测模型设置），不经过
    # detect_image_entities；显式登记 ocr 引擎，让版本行显示图像/OCR 模型徽标。
    from internal.image_detect import record_image_engine_usage

    record_image_engine_usage("ocr")

    # 微小行过滤比例（``videominrowratio``）：每个文件读一次设置。
    min_row_ratio = load_video_min_row_height_ratio()

    # ---- 阶段 v_ocr：逐帧 OCR，收集所有行 --------------------------------
    if stage_cb is not None:
        stage_cb("v_ocr", 0, frame_count)
    # rows: (frame_index, frame_start_ms, frame_end_ms, OcrLine)
    rows: list[tuple[int, int, int, Any]] = []
    ocr_pages: dict[int, Any] = {}
    # 每个稳定画面的完整 OCR 文本，供预览页「画面文字」标签展示。
    ocr_segments: list[dict] = []
    for done, (index, start_ms, end_ms, frame_path) in enumerate(frames, start=1):
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during 画面 OCR")
        page = _ocr_single_frame(frame_path, ocr_models_root)
        if page is not None:
            ocr_pages[index] = page
            lines = [line.text for line in page.lines if line.text]
            if lines:
                ocr_segments.append(
                    {
                        "index": index,
                        "start_ms": start_ms,
                        "end_ms": end_ms,
                        "text": "\n".join(lines),
                    }
                )
            for line in page.lines:
                # 微小行只跳过「送检」，仍保留在上面的 ocr_segments 全文里：
                # 「画面文字」标签展示的是原始识别结果，不因送检过滤而删字。
                if _row_too_small(line, page, min_row_ratio):
                    continue
                rows.append((index, start_ms, end_ms, line))
        if stage_cb is not None:
            stage_cb("v_ocr", done, frame_count)

    if not rows:
        return [], ocr_segments

    # ---- 阶段 v_detect：按 OCR 分段策略分批 → MemPrivacy ------------------
    # 与 txt/docx/html 同一契约：OCR 行 = 段落；para_split 决定超限行是否在
    # 软边界切片，batch_split 决定切片是合并成批还是逐片送检。三个开关读
    # 「视频模型参数」tab 的 OCR 专用键（ocrbatch / ocrmaxchars /
    # ocrparasplit），不跟随 Word/PDF 分段策略。
    batch_split = load_ocr_batch_split()
    batch_max_chars = load_ocr_batch_max_chars()
    para_split = load_ocr_para_split()

    units: list[list[str]] = []
    batch: list[str] = []
    batch_chars = 0
    for _, _, _, line in rows:
        text = line.text
        spans = split_text_by_chars(text, batch_max_chars) if para_split else [(0, len(text))]
        for span_start, span_end in spans:
            slice_text = text[span_start:span_end]
            if not batch_split:
                # 每片单独一次调用；普通行（未超限）即一片一调用。
                units.append([slice_text])
                continue
            # 严格大于，分隔符在批内已有内容时计入——与 txt/docx 的合并
            # 口径一致。
            sep_len = len("\n") if batch else 0
            if batch and batch_chars + sep_len + len(slice_text) > batch_max_chars:
                units.append(batch)
                batch = []
                batch_chars = 0
                sep_len = 0
            batch.append(slice_text)
            batch_chars += sep_len + len(slice_text)
    if batch:
        units.append(batch)

    batch_total = len(units)
    if stage_cb is not None:
        stage_cb("v_detect", 0, batch_total)

    scope_ctx = load_memprivacy_scope_context()
    batch_entities: list[dict] = []
    for batch_idx, unit in enumerate(units, start=1):
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during 画面文字 detection")
        # return_metadata=True 使两种检测模式都返回 (entities, metadata)
        # 元组，匹配下方的解包。
        batch_text = "\n".join(unit)
        ents, _ = get_all_sensitive_info(
            batch_text, mode=mode, tenant_id=tenant_id, return_metadata=True, scope_ctx=scope_ctx
        )
        batch_entities.extend(ents or [])
        if stage_cb is not None:
            stage_cb("v_detect", batch_idx, batch_total)

    # ---- 实体回填帧：子串匹配所在行，计算 bbox ---------------------------
    out: list[dict] = []
    # 检测模型会为同一段文字返回多个完全相同的实体对象（全局文本里同一行
    # 出现几次就返回几次），它们在「同一帧 × 同一行」上算出同一个 bbox：
    # 报告里因此出现 4 条一模一样的姓名。按 (帧, 文本, 类型, 命中的行对象)
    # 去重——同一帧里真正出现在不同行的同名文字仍会各自保留（各自的 bbox
    # 都要涂黑）。
    emitted: set[tuple[int, str, str, int]] = set()
    # 记录每个模型实体是否至少匹配到一行 OCR 文本；没匹配上的（所在行被
    # _row_too_small 过滤、或 OCR 把字识错导致精确匹配失败）不能静默丢弃，
    # 要以 frame_unmatched 标记保留在报告里，让侧边栏至少可见。
    matched_entity_ids: set[int] = set()
    for ent in batch_entities:
        ent_text = ent.get("entity_text", "")
        if not ent_text:
            continue
        ent_type = ent.get("entity_type", "")
        matched_frames: set[int] = set()
        for frame_index, start_ms, end_ms, line in rows:
            if _find_entity_in_row(ent_text, line.text) is None:
                continue
            if frame_index in matched_frames:
                # 同一实体在同一帧多行出现时只取第一条，避免重复。
                continue
            matched_frames.add(frame_index)
            matched_entity_ids.add(id(ent))
            dedup_key = (frame_index, ent_text, ent_type, id(line))
            if dedup_key in emitted:
                continue
            emitted.add(dedup_key)
            page = ocr_pages.get(frame_index)
            bbox: list | None = None
            char_bboxes: list | None = None
            if page is not None and line.quad:
                quad = line.quad
                if page.image_width > 0 and page.image_height > 0:
                    bbox = [
                        [
                            round(p[0] / page.image_width * _BBOX_NORM, 2),
                            round(p[1] / page.image_height * _BBOX_NORM, 2),
                        ]
                        for p in quad
                    ]
                row_span = _find_entity_in_row(ent_text, line.text)
                if row_span is not None and line.char_boxes:
                    row_start, row_end = row_span
                    if row_end <= len(line.char_boxes):
                        char_bboxes = line.char_boxes[row_start:row_end]
            out.append(
                {
                    "entity_text": ent_text,
                    "entity_type": ent.get("entity_type", ""),
                    "start": ent.get("start", 0),
                    "end": ent.get("end", 0),
                    "prob": ent.get("prob"),
                    "source": _SOURCE_TAG,
                    "image_url": file_path,
                    "image_bbox": bbox,
                    "image_char_bboxes": char_bboxes,
                    "kind": "image",
                    "image_index": frame_index,
                    "image_part": f"frame_{frame_index}",
                    "frame_start_ms": start_ms,
                    "frame_end_ms": end_ms,
                }
            )

    # ---- 未定位实体兜底：模型检出但一行 OCR 文本都没匹配上的实体 ----------
    # 这些实体在画面里找不到归属行（行被过滤 / OCR 误识），没有时间锚点也
    # 没有 bbox——永远不会被涂抹，但必须保留在报告里让侧边栏可见，否则
    # 「模型明明检出了却整条消失」。按 (文本, 类型) 去重，模型对同一文本
    # 重复返回的副本只保留一条。
    unmatched_keys: set[tuple[str, str]] = set()
    for ent in batch_entities:
        if id(ent) in matched_entity_ids:
            continue
        ent_text = ent.get("entity_text", "")
        if not ent_text:
            continue
        ent_type = ent.get("entity_type", "")
        key = (ent_text, ent_type)
        if key in unmatched_keys:
            continue
        unmatched_keys.add(key)
        out.append(
            {
                "entity_text": ent_text,
                "entity_type": ent_type,
                "start": ent.get("start", 0),
                "end": ent.get("end", 0),
                "prob": ent.get("prob"),
                "source": _SOURCE_TAG,
                "image_url": file_path,
                "image_bbox": None,
                "image_char_bboxes": None,
                "kind": "image",
                "image_index": None,
                "image_part": None,
                "frame_start_ms": None,
                "frame_end_ms": None,
                # 未定位标记：前端侧边栏据此渲染「未定位」芯片，且不 seek。
                "frame_unmatched": True,
            }
        )
    if unmatched_keys:
        logger.info(
            "Frame detection unmatched entities kept for report: %d (texts=%s)",
            len(unmatched_keys),
            [k[0] for k in sorted(unmatched_keys)][:10],
        )
    return out, ocr_segments


# ---------------------------------------------------------------------------
# 输出对象
# ---------------------------------------------------------------------------


class VideoMaskedOutput:
    """Masked audio track + optionally 画面涂抹 video, muxed on :meth:`save`.

    ``masked_audio_wav`` is the already-silenced 16 kHz mono wav produced by
    the audio pipeline (``None`` for a source without an audio track, in
    which case ``save`` simply remuxes the source). Unlike the docx/xlsx
    outputs this object holds **file paths**, not in-memory bytes.

    When ``frame_mask_enabled`` is True and ``frame_entities`` carries at
    least one usable ``image_bbox``, :meth:`save` re-encodes the video with
    black rectangles painted over every detected entity. Otherwise the
    existing ``-c:v copy`` path is kept bit-for-bit identical (秒级、画质无损).
    """

    _source_path: str
    _masked_audio_wav: str | None
    _source_ext: str
    _tmp_dir: str
    _saved: bool
    _stage_cb: Callable[[str, int, int], None] | None
    _should_stop_cb: Callable[[], bool] | None
    _frame_entities: list[dict]
    _stable_pictures: list[tuple[int, int, int, str]]
    _frame_mask_enabled: bool
    _face_mask_enabled: bool

    def __init__(
        self,
        source_path: str,
        masked_audio_wav: str | None,
        source_ext: str,
        tmp_dir: str,
        frame_entities: list[dict] | None = None,
        stable_pictures: list[tuple[int, int, int, str]] | None = None,
        frame_mask_enabled: bool = False,
        face_mask_enabled: bool = False,
        stage_cb: Callable[[str, int, int], None] | None = None,
        should_stop_cb: Callable[[], bool] | None = None,
    ) -> None:
        self._source_path = source_path
        self._masked_audio_wav = masked_audio_wav
        self._source_ext = source_ext
        self._tmp_dir = tmp_dir
        self._saved = False
        self._stage_cb = stage_cb
        self._should_stop_cb = should_stop_cb
        self._frame_entities = frame_entities or []
        self._stable_pictures = stable_pictures or []
        self._frame_mask_enabled = frame_mask_enabled
        self._face_mask_enabled = face_mask_enabled

    @property
    def source_ext(self) -> str:
        return self._source_ext

    def save(self, output_path: str) -> None:
        """Mux the masked audio back onto the (optionally painted) video stream.

        Three paths, decided at runtime:

        1. 画面涂抹开启 + 有可用实体框 → 逐帧解码、涂黑、libx264 重编码，
           再把 masked wav 混流进去。v_paint 进度回调覆盖逐帧处理，v_remux
           覆盖混流（二元进度 0→1）。
        2. 画面涂抹关闭 或 无框 → 保持现状 ``-c:v copy``，秒级完成、画质无损。
        3. 无音轨 → copy every stream 不变。

        Temp 目录（抽帧、音轨、可能的重编码临时文件）在 finally 里清理。

        ``_saved`` is flipped **only after** every ffmpeg call and the
        final file-existence check succeeds — exactly the same rationale as
        :class:`AudioMaskedOutput.save`: the doc-masking task's in-memory
        probe (``_masked_obj_to_bytes``) calls ``save(BytesIO())`` which
        surfaces a type mismatch before any I/O happens.  If we flipped
        ``_saved`` upfront, the subsequent disk-path retry in
        ``_upload_output_to_storage`` would be rejected.
        """
        if self._saved:
            raise RuntimeError("VideoMaskedOutput.save() must be called exactly once")
        try:
            ffmpeg = _require_ffmpeg()

            # 判断是否走重编码路径：
            #   - 敏感文字涂抹开启 且 至少有一个能算出涂抹矩形的实体；OR
            #   - 人脸马赛克开启（每帧 MediaPipe 检测，即使没命中文字也要跑重编码）。
            # 两者都不满足时保持 -c:v copy 秒级无损路径。
            has_usable_bbox = any(_entity_paint_rect(ent) is not None for ent in self._frame_entities)
            mask_video = (self._frame_mask_enabled and has_usable_bbox) or self._face_mask_enabled
            logger.info(
                "Video save path for %s: frame_mask_enabled=%s, has_bbox=%s, face_mask_enabled=%s → %s",
                self._source_path,
                self._frame_mask_enabled,
                has_usable_bbox,
                self._face_mask_enabled,
                "paint+encode" if mask_video else "copy",
            )

            if mask_video:
                # 路径 1：逐帧涂黑 + 人脸马赛克 + 重编码 → 临时纯视频流。
                # _mask_video_frames 内部发 v_paint 的帧级进度。
                painted_video = os.path.join(self._tmp_dir, "painted_video.mp4")
                _mask_video_frames(
                    ffmpeg,
                    self._source_path,
                    painted_video,
                    self._frame_entities,
                    self._stable_pictures,
                    stage_cb=self._stage_cb,
                    should_stop_cb=self._should_stop_cb,
                    face_mask_enabled=self._face_mask_enabled,
                )
                # 混流：重编码视频 + 静音 wav（如果有的话）。
                # v_remux 是容器重封装，原子操作只发 0→1。
                if self._stage_cb is not None:
                    self._stage_cb("v_remux", 0, 1)
                if self._masked_audio_wav is None:
                    # 无音轨 → 直接用重编码产物
                    cmd = [
                        ffmpeg,
                        "-y",
                        "-nostdin",
                        "-i",
                        painted_video,
                        "-c",
                        "copy",
                        output_path,
                    ]
                else:
                    cmd = [
                        ffmpeg,
                        "-y",
                        "-nostdin",
                        "-i",
                        painted_video,
                        "-i",
                        self._masked_audio_wav,
                        "-map",
                        "0:v:0",
                        "-map",
                        "1:a:0",
                        "-c:v",
                        "copy",
                        *_CONTAINER_AUDIO_CODEC.get(self._source_ext, ["-c:a", "aac"]),
                        "-shortest",
                        output_path,
                    ]
                _run_ffmpeg(cmd, "混流")
                if not os.path.isfile(output_path):
                    raise MaskingDetectionError(f"ffmpeg 混流未生成文件：{output_path}")
                if self._stage_cb is not None:
                    self._stage_cb("v_remux", 1, 1)
            else:
                # 路径 2/3：保持现状（-c:v copy），只有混流这一步。
                if self._stage_cb is not None:
                    self._stage_cb("v_remux", 0, 1)
                if self._masked_audio_wav is None:
                    cmd = [ffmpeg, "-y", "-nostdin", "-i", self._source_path, "-map", "0", "-c", "copy", output_path]
                else:
                    cmd = [
                        ffmpeg,
                        "-y",
                        "-nostdin",
                        "-i",
                        self._source_path,
                        "-i",
                        self._masked_audio_wav,
                        "-map",
                        "0:v:0",
                        "-map",
                        "1:a:0",
                        "-c:v",
                        "copy",
                        *_CONTAINER_AUDIO_CODEC.get(self._source_ext, ["-c:a", "aac"]),
                        "-shortest",
                        output_path,
                    ]
                _run_ffmpeg(cmd, "混流")
                if not os.path.isfile(output_path):
                    raise MaskingDetectionError(f"ffmpeg 混流未生成文件：{output_path}")
                if self._stage_cb is not None:
                    self._stage_cb("v_remux", 1, 1)
        except Exception:
            raise
        else:
            self._saved = True
        finally:
            shutil.rmtree(self._tmp_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def mask_video_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[VideoMaskedOutput, dict]:
    """Mask one video: audio track silenced + 画面文字 report, never in place.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  When bytes
    are passed the caller must additionally supply ``file_ext``.  The
    ffmpeg stage still materialises the bytes into a temp file because
    every ffmpeg invocation only opens disk paths.
    """
    import io as _io

    # ---- 归一化输入 ------------------------------------------------------
    _tmp_prep_dir: str | None = None
    if isinstance(file_path, bytes):
        _bytes = file_path
    elif isinstance(file_path, _io.IOBase):
        _bytes = file_path.read()
    else:
        _bytes = None

    if file_ext is None and isinstance(file_path, str):
        file_ext = os.path.splitext(file_path)[1].lower().lstrip(".")

    # ffmpeg 必须磁盘路径 — bytes 输入先临时落盘
    if _bytes is not None:
        _tmp_prep_dir = tempfile.mkdtemp(prefix="dify_mask_video_prep_")
        file_path = os.path.join(_tmp_prep_dir, f"input.{file_ext or 'mp4'}")
        Path(file_path).write_bytes(_bytes)

    source_ext = file_ext or os.path.splitext(file_path)[1].lower().lstrip(".")
    if source_ext not in VIDEO_EXTENSIONS:
        raise ValueError(f"不支持的视频格式：{source_ext}")

    tmp_dir = tempfile.mkdtemp(prefix="dify_mask_video_")
    try:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted before video masking")
        ffmpeg = _require_ffmpeg()

        # ---- 1. 音轨分支：解码 → 切段 → 转写 → 检测 → 静音 ----------------
        # 完全复用纯音频链路；它自己发的 5 个内部阶段（decode/vad/asr/
        # detect/mask）原样透传成视频视图的音轨 5 根条，不再折叠成单根
        # "音轨脱敏"。
        # Runs first so the audio switch / model-directory checks inside
        # ``mask_audio_file`` fail fast — before any keyframe sampling work.
        def audio_stage(stage: str, processed: int, total: int) -> None:
            if stage_cb is not None:
                stage_cb(_VIDEO_AUDIO_STAGE_NAMES.get(stage, stage), processed, total)
            elif progress_cb is not None:
                progress_cb(processed, total)

        audio_wav = _extract_audio_track(ffmpeg, file_path, tmp_dir)
        audio_stats: dict = dict(_EMPTY_AUDIO_STATS)
        masked_wav: str | None = None
        if audio_wav is not None:
            masked_obj, audio_stats_raw = mask_audio_file(
                audio_wav,
                tenant_id,
                mode,
                scope_ctx,
                progress_cb=None,
                stage_cb=audio_stage,
                should_stop_cb=should_stop_cb,
            )
            audio_stats = audio_stats_raw
            # The audio output object writes its silenced 16 kHz wav once; the
            # video object then muxes from that file.  Its own save() disposes
            # the audio pipeline's private decode temp dir, while this file
            # lives in *our* temp dir and survives until the mux is done.
            masked_wav = os.path.join(tmp_dir, "masked_track.wav")
            masked_obj.save(masked_wav)

        # ---- 2. 画面关键帧抽样（去重后每个稳定画面一次 OCR）----------------
        # 画面分支的三个旋钮（开关 / 采样间隔 / 帧数上限 / 抽帧宽度）全部来自
        # code_dictionary（视频模型参数 tab），每次调用读取一次。
        frame_detect_enabled = load_video_frame_detect_enabled()
        frames: list[tuple[int, int, int, str]] = []
        if frame_detect_enabled:
            frame_interval = load_video_frame_interval()
            frame_max_width = load_video_frame_max_width()
            max_keyframes = load_video_max_keyframes()
            dedup_mode = load_video_frame_dedup_mode()
            dedup_threshold = load_video_dedup_threshold()
            dedup_pixdiff = load_video_dedup_pixdiff()
            if stage_cb is not None:
                stage_cb("v_frame", 0, 1)
            try:
                frames = _extract_keyframes(
                    ffmpeg,
                    file_path,
                    tmp_dir,
                    frame_interval,
                    frame_max_width,
                    dedup_mode=dedup_mode,
                    dedup_threshold=dedup_threshold,
                    dedup_pixdiff=dedup_pixdiff,
                )
            except MaskingDetectionError:
                logger.exception("Keyframe sampling failed for %s, continuing with audio only", file_path)
            if len(frames) > max_keyframes:
                logger.warning(
                    "Keyframes (%d) exceed the %d cap for %s, skipping 画面文字 report",
                    len(frames),
                    max_keyframes,
                    file_path,
                )
                frames = []
            if stage_cb is not None:
                stage_cb("v_frame", 1, 1)
        else:
            # 画面检测关闭：跳过抽帧与 OCR，但仍把 v_frame / v_ocr / v_detect
            # 三根进度条直接推满，前端九段条视图不会停在半途。
            logger.info("画面文字检测已关闭（videoframedetect=false），跳过抽帧：%s", file_path)
            if stage_cb is not None:
                stage_cb("v_frame", 1, 1)
                stage_cb("v_ocr", 1, 1)
                stage_cb("v_detect", 1, 1)

        # ---- 3. 画面文字检测（OCR 全帧 + 批量 MemPrivacy，报告不抹除）--------
        frame_total = len(frames)
        frame_entities: list[dict] = []
        frame_ocr_segments: list[dict] = []
        if frame_detect_enabled:
            frame_entities, frame_ocr_segments = _detect_frames_batch(
                frames,
                file_path,
                mode=mode,
                tenant_id=tenant_id,
                stage_cb=stage_cb,
                should_stop_cb=should_stop_cb,
            )

        logger.info(
            "Masked video %s (audio_segments=%d, text_entities=%d, pictures=%d, frame_entities=%d)",
            file_path if isinstance(file_path, str) else "bytes-input",
            len(audio_stats.get("transcript_segments") or []),
            audio_stats.get("text_entities_count", 0),
            frame_total,
            len(frame_entities),
        )

        frame_mask_enabled = load_video_frame_mask_enabled()
        # 视频人脸马赛克：与 docx/pdf 共用 imgfacemask 开关，由 face_mask.processor 读取。
        try:
            from internal.face_mask.processor import is_face_mask_enabled

            face_mask_enabled = is_face_mask_enabled()
        except Exception:
            logger.exception("failed to read imgfacemask for video, defaulting to off")
            face_mask_enabled = False
        logger.info(
            "Video frame masking enabled: %s, face masking enabled: %s, entities to paint: %d",
            frame_mask_enabled,
            face_mask_enabled,
            len(frame_entities),
        )
        stats = {
            "text_entities_count": audio_stats.get("text_entities_count", 0),
            "image_entities_count": len(frame_entities),
            # 画面涂抹时统计实际涂黑的实体数；关闭则为 0（保持历史行为）。
            "images_masked_count": len(frame_entities) if frame_mask_enabled else 0,
            "text_entities": audio_stats.get("text_entities") or [],
            "image_entities": frame_entities,
            "transcript_segments": audio_stats.get("transcript_segments") or [],
            # 画面文字的完整 OCR 全文（每个稳定画面一条），预览页「画面文字」
            # 标签使用；未命中敏感实体的画面同样保留。
            "frame_ocr_segments": frame_ocr_segments,
        }
        return VideoMaskedOutput(
            file_path,
            masked_wav,
            source_ext,
            tmp_dir,
            frame_entities=frame_entities,
            stable_pictures=frames,
            frame_mask_enabled=frame_mask_enabled,
            face_mask_enabled=face_mask_enabled,
            stage_cb=stage_cb,
            should_stop_cb=should_stop_cb,
        ), stats
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
