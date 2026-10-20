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
competes with the ASR models for the local GPU's memory.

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
    "mp4", "mov", "m4v", "mkv", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts",
}

# 画面文字采样间隔（秒）。1 s 是「画面文字报告」在 6GB 显存上的推荐值：
# 更密会线性放大 OCR 次数（视频越长越明显），更疏会明显漏掉短画面。
VIDEO_FRAME_INTERVAL_SEC = 1.0

# 关键帧数量硬上限（1 fps 下约等于 2 小时）。超过该上限时放弃画面报告、
# 只交付音轨脱敏，并在日志中留下原因——避免超长视频把单个文件拖成小时级。
VIDEO_MAX_KEYFRAMES = 7200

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


def _require_ffmpeg() -> str:
    """Return the ffmpeg executable path (音频链路同一前置依赖)."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise MaskingDetectionError(
            "未检测到 ffmpeg（视频解码/编码依赖），请安装 ffmpeg 并加入 PATH 后重试"
        )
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
        ffmpeg, "-y", "-nostdin", "-i", file_path,
        "-vn", "-ac", "1", "-ar", "16000", wav_path,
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


def _extract_keyframes(ffmpeg: str, file_path: str, tmp_dir: str) -> list[tuple[int, int, int, str]]:
    """Sample keyframes and collapse runs of identical consecutive pictures.

    Returns ``[(index, start_ms, end_ms, frame_path)]`` where each entry is
    one *stable picture*: a run of consecutive sampled frames with byte-identical
    content. ``start_ms`` / ``end_ms`` cover the whole run, so a 30 s static
    slide yields a single entry spanning 0–30000 ms and costs one OCR pass.

    Only *consecutive* frames are collapsed (not "same picture anywhere"),
    which keeps each entry's time range contiguous — the property the report
    and the preview timeline rely on.
    """
    frame_pattern = os.path.join(tmp_dir, "frame_%06d.jpg")
    cmd = [
        ffmpeg, "-y", "-nostdin", "-i", file_path,
        "-vf", f"fps={VIDEO_FRAME_INTERVAL_SEC}",
        "-q:v", "3", frame_pattern,
    ]
    _run_ffmpeg(cmd, "抽帧")

    frames = sorted(
        os.path.join(tmp_dir, name)
        for name in os.listdir(tmp_dir)
        if name.startswith("frame_") and name.endswith(".jpg")
    )
    interval_ms = int(VIDEO_FRAME_INTERVAL_SEC * 1000)

    groups: list[tuple[int, int, int, str]] = []
    previous_hash: str | None = None
    for pos, frame_path in enumerate(frames):
        digest = _file_digest(frame_path)
        if digest == previous_hash and groups:
            # Same picture as the run in progress → extend its range.
            index, start_ms, _end_ms, path = groups[-1]
            groups[-1] = (index, start_ms, (pos + 1) * interval_ms, path)
            continue
        groups.append((len(groups), pos * interval_ms, (pos + 1) * interval_ms, frame_path))
        previous_hash = digest
    return groups


def _file_digest(path: str) -> str:
    return hashlib.md5(Path(path).read_bytes()).hexdigest()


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
    for batch_idx, batch_text in enumerate(batches, start=1):
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during 画面文字 detection")
        ents, _ = get_all_sensitive_info(
            batch_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx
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
    """Masked audio track + the untouched video stream, muxed on :meth:`save`.

    ``masked_audio_wav`` is the already-silenced 16 kHz mono wav produced by
    the audio pipeline (``None`` for a source without an audio track, in
    which case ``save`` simply remuxes the source). Unlike the docx/xlsx
    outputs this object holds **file paths**, not in-memory bytes: the video
    stream is copied straight from ``source_path`` and never decoded.
    """

    _source_path: str
    _masked_audio_wav: str | None
    _source_ext: str
    _tmp_dir: str
    _saved: bool
    _stage_cb: Callable[[str, int, int], None] | None

    def __init__(
        self,
        source_path: str,
        masked_audio_wav: str | None,
        source_ext: str,
        tmp_dir: str,
        stage_cb: Callable[[str, int, int], None] | None = None,
    ) -> None:
        self._source_path = source_path
        self._masked_audio_wav = masked_audio_wav
        self._source_ext = source_ext
        self._tmp_dir = tmp_dir
        self._saved = False
        self._stage_cb = stage_cb

    @property
    def source_ext(self) -> str:
        return self._source_ext

    def save(self, output_path: str) -> None:
        """Mux the masked audio back onto the original video stream.

        ``-c:v copy`` keeps the picture bit-for-bit identical (方案A never
        re-encodes frames); only the audio track is re-encoded. The temp
        decode/sample directory is removed afterwards, mirroring
        ``AudioMaskedOutput``.  Reports the ``v_mux`` stage (0/1 then 1/1)
        via ``stage_cb`` so the UI can render the fourth progress bar.
        """
        if self._saved:
            raise RuntimeError("VideoMaskedOutput.save() must be called exactly once")
        self._saved = True
        try:
            if self._stage_cb is not None:
                self._stage_cb("v_mux", 0, 1)
            ffmpeg = _require_ffmpeg()
            if self._masked_audio_wav is None:
                # No audio track: copy every stream unchanged so the output
                # is a faithful container remux of the source.
                cmd = [ffmpeg, "-y", "-nostdin", "-i", self._source_path, "-map", "0", "-c", "copy", output_path]
            else:
                cmd = [
                    ffmpeg, "-y", "-nostdin",
                    "-i", self._source_path,
                    "-i", self._masked_audio_wav,
                    "-map", "0:v:0", "-map", "1:a:0",
                    "-c:v", "copy",
                    *_CONTAINER_AUDIO_CODEC.get(self._source_ext, ["-c:a", "aac"]),
                    "-shortest",
                    output_path,
                ]
            _run_ffmpeg(cmd, "混流")
            if not os.path.isfile(output_path):
                raise MaskingDetectionError(f"ffmpeg 混流未生成文件：{output_path}")
            if self._stage_cb is not None:
                self._stage_cb("v_mux", 1, 1)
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

    Progress is reported as four stages via ``stage_cb`` (when provided):

      * ``v_audio`` — audio-track silence masking (delegated to
        ``internal.audio_mask.masker.mask_audio_file``), counter = VAD
        segments processed / total.
      * ``v_frame`` — keyframe sampling + de-duplication, counter = 0/1 then
        1/1 (ffmpeg samples all frames in one call, so no finer grain).
      * ``v_ocr`` — 画面文字 PP-OCR detection, counter = stable pictures
        processed / total.
      * ``v_mux`` — ffmpeg stream copy muxing of the silenced track back onto
        the original video, counter = 0/1 then 1/1.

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

        # ---- 1. 音轨脱敏：完全复用纯音频链路 -------------------------------
        # Runs first so the audio switch / model-directory checks inside
        # ``mask_audio_file`` fail fast — before any keyframe sampling work.
        def audio_progress(processed: int, total: int) -> None:
            if stage_cb is not None:
                stage_cb("v_audio", processed, total)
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
                progress_cb=audio_progress,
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
        if stage_cb is not None:
            stage_cb("v_frame", 0, 1)
        frames: list[tuple[int, int, int, str]] = []
        try:
            frames = _extract_keyframes(ffmpeg, file_path, tmp_dir)
        except MaskingDetectionError:
            logger.exception("Keyframe sampling failed for %s, continuing with audio only", file_path)
        if len(frames) > VIDEO_MAX_KEYFRAMES:
            logger.warning(
                "Keyframes (%d) exceed the %d cap for %s, skipping 画面文字 report",
                len(frames), VIDEO_MAX_KEYFRAMES, file_path,
            )
            frames = []
        if stage_cb is not None:
            stage_cb("v_frame", 1, 1)

        # ---- 3. 画面文字检测（OCR 全帧 + 批量 MemPrivacy，报告不抹除）--------
        frame_total = len(frames)
        frame_entities = _detect_frames_batch(
            frames,
            file_path,
            mode=mode,
            tenant_id=tenant_id,
            stage_cb=stage_cb,
            should_stop_cb=should_stop_cb,
        )

        logger.info(
            "Masked video %s (audio_segments=%d, text_entities=%d, pictures=%d, frame_entities=%d)",
            file_path,
            len(audio_stats.get("transcript_segments") or []),
            audio_stats.get("text_entities_count", 0),
            frame_total,
            len(frame_entities),
        )

        stats = {
            "text_entities_count": audio_stats.get("text_entities_count", 0),
            "image_entities_count": len(frame_entities),
            # 方案A 画面不抹除：像素未改动，计数如实为 0。
            "images_masked_count": 0,
            "text_entities": audio_stats.get("text_entities") or [],
            "image_entities": frame_entities,
            "transcript_segments": audio_stats.get("transcript_segments") or [],
        }
        return VideoMaskedOutput(file_path, masked_wav, source_ext, tmp_dir, stage_cb=stage_cb), stats
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise
