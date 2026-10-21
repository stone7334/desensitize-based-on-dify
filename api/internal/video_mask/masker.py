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
画面检测 is pinned to PP-OCR (see :func:`_detect_frame_entities`) so it never
competes with the Qwen2-VL/ASR models for GPU memory by default; its device
follows the global ``ocrdevice`` setting (default CPU, GPU is opt-in). The 画面 branch's own
knobs live in the 视频模型参数 tab (``videoframedetect`` / ``videoframeinterval``
/ ``videomaxkeyframes`` / ``videoframemaxwidth`` / ``videoframededup`` /
``videodedupthreshold`` / ``videodedupalgorithm`` / ``videodeduppixdiff``) and
are read per call via the
loaders below — same code_dictionary pattern as the audio masker.

Bounds of 方案A (must be stated to the user on delivery):

* 画面文字按固定间隔**采样**，闪现不足一个间隔的画面可能落在两次采样之间
  而漏检；音轨是全量连续检测，画面不是——这是两种媒质的本质差距；
* 画面只产出检测报告，本次**不做像素抹除**；
* 只处理第一条音轨、只保留第一条视频流（其余流不进入输出文件）。
"""

import hashlib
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
    load_batch_max_chars,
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
# audio masker's load_audio_* helpers and masking_common.load_batch_max_chars)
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


def _mask_video_frames(
    ffmpeg: str,
    source_path: str,
    output_path: str,
    frame_entities: list[dict],
    stable_pictures: list[tuple[int, int, int, str]],
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> None:
    """逐帧解码 + 按实体框涂黑 + 重编码，产物写 ``output_path``。

    这是画面涂抹的核心函数——检测阶段算出的实体框（归一化四边形）在这里
    被映射到每帧像素坐标，画成黑块，然后整条视频用 libx264 重编码。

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
    decode_cmd = [
        ffmpeg,
        "-hide_banner",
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

    decode_proc = subprocess.Popen(decode_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    encode_proc = subprocess.Popen(encode_cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    frame_bytes = width * height * 3  # RGB24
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

            # 找这帧落在哪个稳定画面区间 → 取对应的实体框
            active_bboxes: list[list[list[float]]] = []
            for start_ms, end_ms, _pic_idx, ents in picture_intervals:
                if start_ms <= pts_ms < end_ms:
                    for ent in ents:
                        bbox = ent.get("image_bbox")
                        if bbox and isinstance(bbox, list) and len(bbox) == 4:
                            # image_bbox 是 4 点四边形，[0,1000] 归一化
                            active_bboxes.append(bbox)
                    break

            # 转成 numpy 数组，画黑块。
            # np.frombuffer 返回的是只读视图（底层 bytes 不可写），需要涂抹时
            # 先复制一份可写数组；无命中的帧直接透传，省掉每帧一次内存拷贝。
            frame = np.frombuffer(chunk, dtype=np.uint8).reshape((height, width, 3))
            if active_bboxes:
                frame = frame.copy()
            for bbox in active_bboxes:
                polygon_px: list[tuple[int, int]] = []
                for p in bbox:
                    if isinstance(p, (list, tuple)) and len(p) == 2:
                        px = int(round(float(p[0]) / 1000.0 * width))
                        py = int(round(float(p[1]) / 1000.0 * height))
                        polygon_px.append((px, py))
                if len(polygon_px) < 3:
                    continue
                # 外扩 2 像素防边缘漏涂
                pad = 2
                xs = [p[0] for p in polygon_px]
                ys = [p[1] for p in polygon_px]
                x0 = max(0, min(xs) - pad)
                y0 = max(0, min(ys) - pad)
                x1 = min(width, max(xs) + pad + 1)
                y1 = min(height, max(ys) + pad + 1)
                if x1 > x0 and y1 > y0:
                    frame[y0:y1, x0:x1] = 0  # 全 0 = 纯黑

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
            err = decode_proc.stderr.read().decode("utf-8", errors="replace") if decode_proc.stderr else ""
            raise MaskingDetectionError(f"视频解码失败：{err[-500:]}")
        if encode_proc.returncode != 0:
            err = encode_proc.stderr.read().decode("utf-8", errors="replace") if encode_proc.stderr else ""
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
    """
    frame_pattern = os.path.join(tmp_dir, "frame_%06d.jpg")
    vf = f"fps={interval_sec}"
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


def _ocr_single_frame(frame_path: str) -> Any | None:
    """Run PP-OCR on one frame, return the OcrPage (or None on failure)."""
    from internal.paddle_ocr.ocr_infer import _recognise

    img_bytes = Path(frame_path).read_bytes()
    try:
        return _recognise(img_bytes)
    except ValueError:
        logger.exception("Frame OCR failed for %s", frame_path)
        return None


def _detect_frames_batch(
    frames: list[tuple[int, int, int, str]],
    file_path: str,
    mode: int,
    tenant_id: str,
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> list[dict]:
    """画面文字批量检测（OCR 全帧 → 拼接 → 按 batch_max_chars 分批 → MemPrivacy）。

    为避免对每个稳定画面各调用一次大模型（N 次推理），先把所有帧的 OCR
    文字拼接成一段全局文本，再按 ``batch_max_chars`` 切成 M 批，每批只
    调用一次 MemPrivacy——对 60 帧、约 1.2 万字的 1 分钟视频，调用次数
    从 60 降到约 3 次。检出的实体通过子串匹配回填到所在帧和行，附上
    ``frame_start_ms`` / ``image_bbox`` 供前端定位。
    """
    from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context
    from internal.paddle_ocr.ocr_infer import (
        _BBOX_NORM,
        _SOURCE_TAG,
        _find_entity_in_row,
        is_ocr_available,
    )
    from internal.raner_local.raner_infer import get_all_sensitive_info

    if not is_ocr_available():
        logger.warning("paddleocr unavailable, skipping 画面文字 report for %s", file_path)
        return []

    frame_count = len(frames)
    if frame_count == 0:
        return []

    # ---- 阶段 v_ocr：逐帧 OCR，收集所有行 --------------------------------
    if stage_cb is not None:
        stage_cb("v_ocr", 0, frame_count)
    # rows: (frame_index, frame_start_ms, frame_end_ms, OcrLine)
    rows: list[tuple[int, int, int, Any]] = []
    ocr_pages: dict[int, Any] = {}
    for done, (index, start_ms, end_ms, frame_path) in enumerate(frames, start=1):
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during 画面 OCR")
        page = _ocr_single_frame(frame_path)
        if page is not None:
            ocr_pages[index] = page
            for line in page.lines:
                rows.append((index, start_ms, end_ms, line))
        if stage_cb is not None:
            stage_cb("v_ocr", done, frame_count)

    if not rows:
        return []

    # ---- 阶段 v_detect：拼接全文 → 分批 → MemPrivacy ---------------------
    global_text = "\n".join(line.text for _, _, _, line in rows)
    batch_chars = load_batch_max_chars()
    batches = split_text_by_chars(global_text, batch_chars)
    batch_total = len(batches)
    if stage_cb is not None:
        stage_cb("v_detect", 0, batch_total)

    scope_ctx = load_memprivacy_scope_context()
    batch_entities: list[dict] = []
    for batch_idx, (batch_start, batch_end) in enumerate(batches, start=1):
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during 画面文字 detection")
        # split_text_by_chars 返回 [start, end) 字符区间，与 pdf_mask 一致地
        # 先切片成真实文本再送检；return_metadata=True 使两种检测模式都返回
        # (entities, metadata) 元组，匹配下方的解包。
        batch_text = global_text[batch_start:batch_end]
        ents, _ = get_all_sensitive_info(
            batch_text, mode=mode, tenant_id=tenant_id, return_metadata=True, scope_ctx=scope_ctx
        )
        batch_entities.extend(ents or [])
        if stage_cb is not None:
            stage_cb("v_detect", batch_idx, batch_total)

    # ---- 实体回填帧：子串匹配所在行，计算 bbox ---------------------------
    out: list[dict] = []
    for ent in batch_entities:
        ent_text = ent.get("entity_text", "")
        if not ent_text:
            continue
        matched_frames: set[int] = set()
        for frame_index, start_ms, end_ms, line in rows:
            if _find_entity_in_row(ent_text, line.text) is None:
                continue
            if frame_index in matched_frames:
                # 同一实体在同一帧多行出现时只取第一条，避免重复。
                continue
            matched_frames.add(frame_index)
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
    return out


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

    def __init__(
        self,
        source_path: str,
        masked_audio_wav: str | None,
        source_ext: str,
        tmp_dir: str,
        frame_entities: list[dict] | None = None,
        stable_pictures: list[tuple[int, int, int, str]] | None = None,
        frame_mask_enabled: bool = False,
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
        """
        if self._saved:
            raise RuntimeError("VideoMaskedOutput.save() must be called exactly once")
        self._saved = True
        try:
            ffmpeg = _require_ffmpeg()

            # 判断是否走涂抹路径：开关开 且 至少有一条带 bbox 的实体
            has_usable_bbox = any(
                isinstance(ent.get("image_bbox"), list) and len(ent["image_bbox"]) == 4
                for ent in self._frame_entities
            )
            mask_video = self._frame_mask_enabled and has_usable_bbox
            logger.info(
                "Video save path for %s: frame_mask_enabled=%s, has_bbox=%s → %s",
                self._source_path,
                self._frame_mask_enabled,
                has_usable_bbox,
                "paint+encode" if mask_video else "copy",
            )

            if mask_video:
                # 路径 1：逐帧涂黑 + 重编码 → 临时纯视频流。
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
        finally:
            shutil.rmtree(self._tmp_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def mask_video_file(
    file_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple[VideoMaskedOutput, dict]:
    """Mask one video: audio track silenced + 画面文字 report, never in place.

    Returns ``(VideoMaskedOutput, stats)`` where ``stats`` uses the same keys
    as every other masker (``text_entities_count`` / ``image_entities_count`` /
    ``images_masked_count`` / ``text_entities`` / ``image_entities`` /
    ``transcript_segments``) so the worker's single persistence block applies
    unchanged. ``image_entities`` here are the **frame** entities (with their
    ``frame_start_ms`` / ``frame_end_ms``) and ``images_masked_count`` stays
    0 — 方案A reports画面文字 without burning pixels.

    Progress is reported as nine stages via ``stage_cb`` (when provided),
    in exactly the order the UI draws its bars — 音轨分支 (5 bars, the audio
    chain's own sub-stages renamed with a ``v_`` prefix) → 画面分支 (3 bars)
    → 混流输出 (1 bar):

      * ``v_decode`` / ``v_vad`` / ``v_asr`` / ``v_adetect`` / ``v_mask`` —
        the audio-track branch, delegated verbatim to
        ``internal.audio_mask.masker.mask_audio_file``. Its internal
        ``decode`` / ``vad`` / ``asr`` / ``detect`` / ``mask`` stages are
        passed through (``detect`` becomes ``v_adetect`` because ``v_detect``
        is taken by the picture branch). ``v_asr`` counts VAD segments; the
        others are 0/1 or batch counters.
      * ``v_frame`` — keyframe sampling + de-duplication, counter = 0/1 then
        1/1 (ffmpeg samples all frames in one call, so no finer grain).
      * ``v_ocr`` — 画面文字 PP-OCR detection, counter = stable pictures
        processed / total.
      * ``v_detect`` — batched MemPrivacy detection over the joined OCR text,
        counter = batches processed / total.
      * ``v_paint`` — optional decode → paint → re-encode for frame masking,
        counter = frames processed / total.
      * ``v_remux`` — ffmpeg stream copy of the silenced track back onto the
        (possibly re-encoded) video, counter = 0/1 then 1/1.

    When ``stage_cb`` is absent the legacy ``progress_cb`` is used as a
    single continuous counter (audio segments + OCR pictures), preserving
    backward compatibility for any caller that does not know about stages.

    Raises :class:`MaskingInterruptedError` on stop requests and
    :class:`MaskingDetectionError` / ``ValueError`` for ffmpeg and model
    problems (the same contract as ``mask_audio_file``, whose checks the
    audio half re-runs).
    """
    source_ext = os.path.splitext(file_path)[1].lower().lstrip(".")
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
        frame_entities = (
            _detect_frames_batch(
                frames,
                file_path,
                mode=mode,
                tenant_id=tenant_id,
                stage_cb=stage_cb,
                should_stop_cb=should_stop_cb,
            )
            if frame_detect_enabled
            else []
        )

        logger.info(
            "Masked video %s (audio_segments=%d, text_entities=%d, pictures=%d, frame_entities=%d)",
            file_path,
            len(audio_stats.get("transcript_segments") or []),
            audio_stats.get("text_entities_count", 0),
            frame_total,
            len(frame_entities),
        )

        frame_mask_enabled = load_video_frame_mask_enabled()
        logger.info(
            "Video frame masking enabled: %s, entities to paint: %d",
            frame_mask_enabled,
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
        }
        return VideoMaskedOutput(
            file_path,
            masked_wav,
            source_ext,
            tmp_dir,
            frame_entities=frame_entities,
            stable_pictures=frames,
            frame_mask_enabled=frame_mask_enabled,
            stage_cb=stage_cb,
            should_stop_cb=should_stop_cb,
        ), stats
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
