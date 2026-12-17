"""Mask audio files for the doc-masking pipeline (FunASR SenseVoiceSmall).

The audio masker is the speech sibling of the TXT masker
(:mod:`internal.txt_mask.masker`): instead of reading characters it

  1. decodes the source audio to 16 kHz mono via the ``ffmpeg`` CLI (all
     model-supported containers — wav/mp3/flac/m4a/aac/ogg/opus/amr — are
     normalised through the same path, so model code only ever sees PCM);
  2. splits the waveform into sentence segments with the local fsmn-vad
     model (timestamps in ms, 10 ms units) — one VAD segment is one
     ``paragraph`` for the shared progress/`location` conventions;
  3. transcribes each segment with SenseVoiceSmall (numpy slice per
     segment, ``language`` / ``use_itn`` from the settings tab) and strips
     the rich transcription tags;
  4. feeds the segment texts to the SAME detection entry
     (``get_all_sensitive_info``) with the same "\\n"-join batching
     contract as the TXT masker: entities fully inside one segment are
     mapped back to segment-local char offsets, entities crossing a
     segment boundary are recorded for audit only;
  5. writes a masked copy ``<原名>_脱敏_<时间戳>.<原扩展名>``: the
     sensitive spans are replaced — either silenced (samples zeroed) or
     filled with a sine-wave beep, per the 脱敏替换音 setting — either
     per-entity time ranges (linear interpolation of char offsets inside
     the VAD segment) or the whole host segment, per the 脱敏静音策略
     setting.

Settings (知识库设置 → 音频检测模型, all read per-call from
``code_dictionary`` like every other masker setting):

- ``audiodetect``  master toggle ("true"/"false", missing row → disabled);
- ``audioasropts`` JSON blob {language, use_itn, device,
  vad_max_single_segment_time};
- ``audiomaskmode`` "entity" (default) | "segment" (整句段静音).
- ``audiomasksound`` "silence" (default) | "beep" (蜂鸣音替换).
- ``audiomaskbeepamp`` float in [0.05, 1.0], default 0.5 — 蜂鸣音音量.
- ``audiomaskfadems`` int in [0, 50], default 2 — 蜂鸣音首尾淡入淡出时长
  (ms)，0 表示不淡化。
- ``audiomaskpadms`` int in [0, 3000], default 60 — 敏感实体脱敏区间的
  首尾边界补偿 (ms)，避免短音节(单字)的送气/尾音泄漏。
- ``audiomodelroot`` 本地 FunASR 模型根目录 (default
  ``D:/models/funasr``)，其下需包含 ``SenseVoiceSmall`` 与
  ``speech_fsmn_vad_zh-cn-16k-common-pytorch`` 两个模型目录；
  修改后需重启 API/worker 使已缓存的模型单例重新加载。

The masker never modifies the original file and never writes the masked
copy itself: it returns an :class:`AudioMaskedOutput` whose ``save()`` the
worker calls through the unified ``masked_obj.save(output_path)`` path
(wav re-encoded directly via soundfile; other containers via one ffmpeg
encode from a temp 16 kHz wav — .amr additionally forces 8 kHz mono
because AMR-NB cannot carry 16 kHz).

Transcript bookkeeping: the VAD segments are returned via
``stats["transcript_segments"]`` (``[{index, start_ms, end_ms, text}]``)
and persisted on the task-file row's ``transcript_segments`` column so the
preview page can render the sentence list and drive playback highlight.
"""

import contextvars
import io
import json
import logging
import math
import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from internal.image_mask.burn_in import load_mask_char_rules, parse_mask_char_rule
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    load_batch_max_chars,
    load_batch_split,
    load_para_split,
    split_text_by_chars,
)
from internal.raner_local.raner_infer import get_all_sensitive_info
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

# 音频模型（SenseVoiceSmall + fsmn-vad）实际执行音频/视频脱敏时的标识值，
# 落库到脱敏任务文件行（``audio_model``），供橙色版本行显示音频模型徽标。
AUDIO_MODEL_USAGE_KEY = "SenseVoiceSmall"

# Per-context list of audio model names actually used by ``mask_audio_file``
# calls. Maskers resolve models independently, so a ContextVar lets the masking
# task worker persist the audio model per task-file row without threading a
# parameter through the video masker (which delegates to ``mask_audio_file``).
_audio_model_sink: contextvars.ContextVar[list[str] | None] = contextvars.ContextVar(
    "_audio_model_sink", default=None
)


@contextmanager
def collect_audio_model_usage() -> Iterator[list[str]]:
    """Collect the audio model name for every audio masking call in this context.

    Yields a list appended with ``AUDIO_MODEL_USAGE_KEY`` once
    ``mask_audio_file`` passes the model availability check (SenseVoiceSmall +
    fsmn-vad really ran). Empty for files that never ran the audio pipeline
    (txt/csv/image, or a video without an audio track).
    """
    sink: list[str] = []
    token = _audio_model_sink.set(sink)
    try:
        yield sink
    finally:
        _audio_model_sink.reset(token)


# Local model directories (same hard constraint as raner_infer: local only,
# never download remotely). The root is configurable via code_dictionary
# ``audiomodelroot`` (settings → 音频检测模型设置 → 音频模型选择); the two
# model directories below are resolved under that root at load time.
_DEFAULT_AUDIO_MODELS_ROOT = "D:/models/funasr"
SENSEVOICE_MODEL_DIR_NAME = "SenseVoiceSmall"
VAD_MODEL_DIR_NAME = "speech_fsmn_vad_zh-cn-16k-common-pytorch"

# Containers SenseVoiceSmall/fsmn-vad accept after the ffmpeg normalisation
# step. Decode AND encode both go through ffmpeg (except plain wav, which
# soundfile writes directly), so support == whatever the local ffmpeg build
# ships; the set below is what mainstream Windows builds handle.
AUDIO_EXTENSIONS: set[str] = {"wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "amr"}

# ASR model constants.
_SAMPLE_RATE = 16000
# Segments shorter than this many samples (10 ms) are still transcribed —
# SenseVoice handles them, they just usually return empty text.
_MIN_SEGMENT_SAMPLES = 1

# code_dictionary ``code_type`` values (settings UI: 音频检测模型 tab).
AUDIO_DETECT_ENABLED_CODE_TYPE = "audiodetect"
AUDIO_ASR_OPTS_CODE_TYPE = "audioasropts"
AUDIO_MASK_MODE_CODE_TYPE = "audiomaskmode"
AUDIO_MASK_SOUND_CODE_TYPE = "audiomasksound"
AUDIO_BEEP_AMPLITUDE_CODE_TYPE = "audiomaskbeepamp"
AUDIO_BEEP_FADE_CODE_TYPE = "audiomaskfadems"
AUDIO_MASK_PAD_CODE_TYPE = "audiomaskpadms"
AUDIO_MODEL_ROOT_CODE_TYPE = "audiomodelroot"

# audioasropts JSON defaults + clamps (mirrored by the settings tab UI).
DEFAULT_ASR_OPTS: dict = {
    "language": "auto",  # auto | zh | en | yue | ja | ko
    "use_itn": True,  # 口语数字→阿拉伯数字，正则才能命中手机号/银行卡号
    "device": "auto",  # auto | cpu
    "vad_max_single_segment_time": 60000,  # ms
}
_LANGUAGE_CHOICES = {"auto", "zh", "en", "yue", "ja", "ko"}
_VAD_MAX_MIN, _VAD_MAX_MAX = 5000, 120000

# audiomaskmode values.
SILENCE_MODE_ENTITY = "entity"  # 仅敏感词时间区间静音 (recommended default)
SILENCE_MODE_SEGMENT = "segment"  # 整句段静音

# audiomasksound values: what to replace the masked spans with.
MASK_SOUND_SILENCE = "silence"  # 静音（采样归零，默认）
MASK_SOUND_BEEP = "beep"  # 蜂鸣音（正弦波填充）

# Beep parameters. The default amplitude (-6 dBFS) is clearly audible over
# speech without clipping; the default 2 ms fade keeps edge clicks away while
# leaving enough headroom for short spans (a few-tens-of-ms sensitive word) to
# carry a flat-top beep instead of being attenuated to near-silence.
_BEEP_FREQ_HZ = 800
_DEFAULT_BEEP_AMPLITUDE = 0.5
# Fade (ms) applied at each edge of a beep span to avoid start/stop clicks.
# Configurable via code_dictionary ``audiomaskfadems``: 0 removes the fade
# entirely (max beep coverage of the span edges, slightly clickier).
_DEFAULT_BEEP_FADE_MS = 2
_BEEP_FADE_MIN, _BEEP_FADE_MAX = 0, 50
# Clamp range for the user-configurable amplitude (code_dictionary).
_BEEP_AMP_MIN, _BEEP_AMP_MAX = 0.05, 1.0

# SenseVoice's CTC alignment bounds only a char's core pronunciation, so a
# short syllable's onset / tail (co-articulation, frame quantisation) leaks
# past it — audible as a not-quite-covered single-char beep. Each entity span
# is padded by this margin (configurable via code_dictionary ``audiomaskpadms``)
# on both edges, clamped to the host VAD segment so the beep never bleeds into
# the neighbouring segment.
_DEFAULT_ENTITY_MASK_PAD_MS = 60
_ENTITY_MASK_PAD_MIN, _ENTITY_MASK_PAD_MAX = 0, 3000

# Lazy FunASR singletons (device is resolved once at first load; changing
# the device setting requires a worker restart, matching how the other
# local pipelines behave).
_asr_model = None
_vad_model = None


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving the audio extension.

    ``rec.mp3`` → ``rec_脱敏_20261019_153000.mp3`` (same naming rule as the
    docx / txt / image maskers).
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


# ---------------------------------------------------------------------------
# Settings loaders (code_dictionary, read per call — same as txt/pdf maskers)
# ---------------------------------------------------------------------------


def load_audio_detect_enabled() -> bool:
    """Load the audio-detection master toggle.

    ``audiodetect`` stores "true"/"false"; a missing row defaults to
    **disabled**, mirroring the image-detection toggle: a new capability
    must be explicitly opted into before masking runs.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_DETECT_ENABLED_CODE_TYPE)
    )
    if entry is None:
        return False
    return entry.code_name.strip().lower() in ("1", "true", "yes", "on")


def load_audio_asr_opts() -> dict:
    """Load the audioasropts JSON blob with defaults + clamping.

    Malformed JSON / out-of-range values fall back per-key to the defaults
    instead of failing the file — these are quality/speed knobs, not safety
    settings (the detection + masking behaviour itself never depends on
    them being "correct").
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    opts = dict(DEFAULT_ASR_OPTS)
    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_ASR_OPTS_CODE_TYPE)
    )
    if entry is None:
        return opts
    try:
        parsed = json.loads(entry.code_name)
    except (TypeError, ValueError):
        logger.warning("audioasropts is not valid JSON, using defaults")
        return opts
    if not isinstance(parsed, dict):
        return opts

    language = str(parsed.get("language", opts["language"])).strip().lower()
    opts["language"] = language if language in _LANGUAGE_CHOICES else "auto"

    opts["use_itn"] = bool(parsed.get("use_itn", opts["use_itn"]))

    device = str(parsed.get("device", opts["device"])).strip().lower()
    opts["device"] = device if device in ("auto", "cpu") else "auto"

    try:
        vad_max = int(parsed.get("vad_max_single_segment_time", opts["vad_max_single_segment_time"]))
    except (TypeError, ValueError):
        vad_max = DEFAULT_ASR_OPTS["vad_max_single_segment_time"]
    opts["vad_max_single_segment_time"] = max(_VAD_MAX_MIN, min(_VAD_MAX_MAX, vad_max))
    return opts


def load_audio_mask_mode() -> str:
    """Load the silence strategy: ``entity`` (仅敏感词区间) | ``segment``.

    Missing row defaults to ``entity`` — the recommended behaviour keeps
    the rest of the speech audible. Truthy fallbacks for legacy
    spellings are accepted the same way as ``load_pdf_blackbox_enabled``.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_MASK_MODE_CODE_TYPE)
    )
    if entry is None:
        return SILENCE_MODE_ENTITY
    return SILENCE_MODE_SEGMENT if entry.code_name.strip().lower() == SILENCE_MODE_SEGMENT else SILENCE_MODE_ENTITY


def load_audio_mask_sound() -> str:
    """Load the replacement sound for masked spans.

    ``silence`` (default) zeroes the samples — the original behaviour;
    ``beep`` fills the spans with a short sine-wave tone so listeners
    clearly perceive where the sensitive content was redacted.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_MASK_SOUND_CODE_TYPE)
    )
    if entry is None:
        return MASK_SOUND_SILENCE
    value = entry.code_name.strip().lower()
    return MASK_SOUND_BEEP if value == MASK_SOUND_BEEP else MASK_SOUND_SILENCE


def load_audio_beep_amplitude() -> float:
    """Load the beep amplitude from code_dictionary.

    Missing / malformed row falls back to ``_DEFAULT_BEEP_AMPLITUDE``.
    Values are clamped to ``[_BEEP_AMP_MIN, _BEEP_AMP_MAX]``.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_BEEP_AMPLITUDE_CODE_TYPE)
    )
    if entry is None:
        return _DEFAULT_BEEP_AMPLITUDE
    try:
        amp = float(entry.code_name)
    except (TypeError, ValueError):
        return _DEFAULT_BEEP_AMPLITUDE
    return max(_BEEP_AMP_MIN, min(_BEEP_AMP_MAX, amp))


def load_audio_beep_fade_ms() -> int:
    """Load the beep edge-fade duration (ms) from code_dictionary.

    Missing / malformed row falls back to ``_DEFAULT_BEEP_FADE_MS``; clamped to
    ``[_BEEP_FADE_MIN, _BEEP_FADE_MAX]``. A value of 0 disables the fade.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_BEEP_FADE_CODE_TYPE)
    )
    if entry is None:
        return _DEFAULT_BEEP_FADE_MS
    try:
        fade = int(float(entry.code_name))
    except (TypeError, ValueError):
        return _DEFAULT_BEEP_FADE_MS
    return max(_BEEP_FADE_MIN, min(_BEEP_FADE_MAX, fade))


def load_audio_model_root() -> str:
    """Load the local FunASR model root directory.

    Reads ``code_dictionary.audiomodelroot`` (settings → 音频检测模型设置 →
    音频模型选择). Missing/blank/erroring rows fall back to
    ``_DEFAULT_AUDIO_MODELS_ROOT``.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    try:
        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_MODEL_ROOT_CODE_TYPE)
        )
        raw = entry.code_name.strip() if entry is not None and entry.code_name else ""
    except Exception as e:
        logger.warning("读取 code_dictionary.audiomodelroot 失败，回退默认模型目录：%s", e)
        raw = ""
    return raw or _DEFAULT_AUDIO_MODELS_ROOT


def get_sensevoice_model_path() -> str:
    """Resolved SenseVoiceSmall model directory under the configured root."""
    return os.path.join(load_audio_model_root(), SENSEVOICE_MODEL_DIR_NAME)


def get_vad_model_path() -> str:
    """Resolved fsmn-vad model directory under the configured root."""
    return os.path.join(load_audio_model_root(), VAD_MODEL_DIR_NAME)


def load_audio_entity_mask_pad_ms() -> int:
    """Load the entity-span boundary padding (ms) from code_dictionary.

    The masked beep/silence span gets this many ms added on each side so a
    short syllable's onset / tail (which SenseVoice's CTC alignment leaves
    outside the char's core time) is fully covered. Missing / malformed row
    falls back to ``_DEFAULT_ENTITY_MASK_PAD_MS``; clamped to
    ``[_ENTITY_MASK_PAD_MIN, _ENTITY_MASK_PAD_MAX]``.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == AUDIO_MASK_PAD_CODE_TYPE)
    )
    if entry is None:
        return _DEFAULT_ENTITY_MASK_PAD_MS
    try:
        pad = int(float(entry.code_name))
    except (TypeError, ValueError):
        return _DEFAULT_ENTITY_MASK_PAD_MS
    return max(_ENTITY_MASK_PAD_MIN, min(_ENTITY_MASK_PAD_MAX, pad))


# ---------------------------------------------------------------------------
# Model availability + lazy singletons
# ---------------------------------------------------------------------------


def _ensure_audio_models_available() -> None:
    """Pre-flight check: raise ``ValueError`` when a local model dir is
    missing or the switch is off, so the worker marks the file FAILED with
    a user-actionable message (same contract as
    ``raner_infer._ensure_raner_available``)."""
    if not load_audio_detect_enabled():
        raise ValueError(
            "音频检测模型未开启：请在知识库设置「音频检测模型」中开启音频检测开关后重试"
        )
    model_root = load_audio_model_root()
    for path in (
        os.path.join(model_root, SENSEVOICE_MODEL_DIR_NAME),
        os.path.join(model_root, VAD_MODEL_DIR_NAME),
    ):
        if not Path(path).exists():
            raise ValueError(f"音频检测模型目录不存在：{path}，请先手动下载模型到该目录。")


def _resolve_device(device_opt: str) -> str:
    import torch

    if device_opt == "cpu":
        return "cpu"
    return "cuda:0" if torch.cuda.is_available() else "cpu"


def _get_asr_model():
    """Lazy-load the SenseVoiceSmall model (singleton per worker)."""
    global _asr_model
    if _asr_model is None:
        from funasr import AutoModel

        device = _resolve_device(load_audio_asr_opts()["device"])
        model_path = get_sensevoice_model_path()
        logger.info("Loading SenseVoiceSmall from %s (device=%s)", model_path, device)
        _asr_model = AutoModel(
            model=model_path,
            device=device,
            disable_update=True,
            disable_pbar=True,
            log_level="ERROR",
        )
    return _asr_model


def _get_vad_model():
    """Lazy-load the fsmn-vad model (singleton per worker)."""
    global _vad_model
    if _vad_model is None:
        from funasr import AutoModel

        device = _resolve_device(load_audio_asr_opts()["device"])
        model_path = get_vad_model_path()
        logger.info("Loading fsmn-vad from %s (device=%s)", model_path, device)
        _vad_model = AutoModel(
            model=model_path,
            device=device,
            disable_update=True,
            disable_pbar=True,
            log_level="ERROR",
        )
    return _vad_model


def _strip_rich_tags(text: str) -> str:
    """Strip SenseVoice rich-transcription special tokens.

    ``rich_transcription_postprocess`` handles the official tags
    (``<|zh|>`` / ``<|EMO_UNKNOWN|>`` / …); the regex pass below is a
    safety net for tag shapes the helper does not know.
    """
    cleaned = text
    try:
        from funasr.utils.postprocess_utils import rich_transcription_postprocess

        cleaned = rich_transcription_postprocess(cleaned)
    except ImportError:
        logger.warning("funasr.utils.postprocess_utils unavailable, falling back to regex tag strip")
    import re

    return re.sub(r"<\|[^|>]*\|>", "", cleaned)


# ---------------------------------------------------------------------------
# ffmpeg decode / encode helpers
# ---------------------------------------------------------------------------


def _require_ffmpeg() -> str:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise MaskingDetectionError(
            "未检测到 ffmpeg（音频解码/编码依赖），请安装 ffmpeg 并加入 PATH 后重试"
        )
    return ffmpeg


def _decode_to_wav(ffmpeg: str, file_path: str, tmp_dir: str) -> str:
    """Decode any supported container to 16 kHz mono PCM wav in ``tmp_dir``.

    Normalising every format through this single path keeps the model code
    format-agnostic and sidesteps per-container decoder availability inside
    the Python audio libraries.
    """
    wav_path = os.path.join(tmp_dir, "decoded_16k.wav")
    cmd = [ffmpeg, "-y", "-nostdin", "-i", file_path, "-vn", "-ac", "1", "-ar", str(_SAMPLE_RATE), wav_path]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
    except subprocess.TimeoutExpired as exc:
        raise MaskingDetectionError(f"ffmpeg 解码超时（>1800s）：{file_path}") from exc
    if proc.returncode != 0 or not os.path.isfile(wav_path):
        tail = (proc.stderr or "")[-500:]
        raise MaskingDetectionError(f"ffmpeg 解码失败：{file_path}\n{tail}")
    return wav_path


def _encode_from_wav(ffmpeg: str, wav_path: str, output_path: str) -> None:
    """Encode the masked 16 kHz wav into the original container format.

    ``.amr`` (AMR-NB) only supports 8 kHz mono, so it is force-resampled;
    if the local ffmpeg build lacks the AMR encoder the error surfaces in
    the file's ``error_message`` (same failure contract as any masker).
    """
    ext = os.path.splitext(output_path)[1].lower().lstrip(".")
    cmd = [ffmpeg, "-y", "-nostdin", "-i", wav_path]
    if ext == "amr":
        cmd += ["-ar", "8000", "-ac", "1", "-c:a", "libopencore_amrnb"]
    cmd.append(output_path)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1800)
    except subprocess.TimeoutExpired as exc:
        raise MaskingDetectionError(f"ffmpeg 编码超时（>1800s）：{output_path}") from exc
    if proc.returncode != 0 or not os.path.isfile(output_path):
        tail = (proc.stderr or "")[-500:]
        raise MaskingDetectionError(f"ffmpeg 编码失败：{output_path}\n{tail}")


def _read_wav_samples(wav_path: str) -> tuple["object", int]:
    """Read the normalised wav as float32 mono ``(samples, sample_rate)``.

    numpy/torchaudio-free on purpose: soundfile ships with funasr and reads
    PCM wav natively.
    """
    import numpy as np
    import soundfile as sf

    data, sr = sf.read(wav_path, dtype="float32", always_2d=True)
    mono = np.mean(data, axis=1)
    return mono, int(sr)


# ---------------------------------------------------------------------------
# Entity helpers (TXT-masker semantics, retargeted to time ranges)
# ---------------------------------------------------------------------------


def _entity_mask_span(entity: dict, char_rules: dict[str, str | None] | None) -> tuple[int, int] | None:
    """Char span ``[start, end)`` to silence for one segment entity.

    Local copy of the TXT/DOCX ``_entity_mask_span`` contract: resolve the
    type's ``mask_char_rule`` (code first, zh-label fallback), no rule →
    mask the whole entity (fail closed). ``None`` = structurally invalid.
    """
    try:
        ent_start = int(entity["start"])
        ent_end = int(entity["end"])
    except (KeyError, TypeError, ValueError):
        return None
    if ent_end <= ent_start:
        return None
    ent_len = ent_end - ent_start

    span: tuple[int, int] | None = None
    if char_rules:
        code = entity.get("code")
        etype = entity.get("entity_type")
        rule = char_rules.get(f"code:{code}") if code else None
        if rule is None and etype:
            rule = char_rules.get(f"zh:{etype}")
        parsed = parse_mask_char_rule(rule)
        if parsed is not None:
            start, end = parsed  # 1-based inclusive
            lo = (start - 1) if start > 0 else (ent_len + start)
            hi = ent_len if end is None else (end if end > 0 else (ent_len + end + 1))
            lo = max(0, min(lo, ent_len))
            hi = max(0, min(hi, ent_len))
            if lo < hi:
                span = (ent_start + lo, ent_start + hi)
            else:
                # Bad config → mask whole entity (fail closed).
                span = (ent_start, ent_end)
    return span if span is not None else (ent_start, ent_end)


def _merge_ms_ranges(ranges: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Merge ``[start_ms, end_ms)`` ranges into non-overlapping spans."""
    clean = sorted((s, e) for s, e in ranges if 0 < s < e)
    if not clean:
        return []
    merged: list[tuple[int, int]] = [clean[0]]
    for start, end in clean[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))
    return merged


def _char_offsets_to_ms(seg_start_ms: int, seg_end_ms: int, start: int, end: int, seg_len: int) -> tuple[int, int]:
    """Linearly interpolate char offsets into the segment's time range.

    Same mapping the preview uses to draw tokens: the segment text is
    spread evenly over ``[seg_start_ms, seg_end_ms)``. Used only as a
    fallback when SenseVoice's CTC alignment timestamps are unavailable.
    """
    if seg_len <= 0 or seg_end_ms <= seg_start_ms:
        return seg_start_ms, seg_end_ms
    t0 = seg_start_ms + int((start / seg_len) * (seg_end_ms - seg_start_ms))
    t1 = seg_start_ms + math.ceil((end / seg_len) * (seg_end_ms - seg_start_ms))
    return t0, min(t1, seg_end_ms)


# Max alignment units we still treat as SenseVoice's leading rich-transcription
# special tokens (<|zh|> / <|NEUTRAL|> / <|Speech|> / <|withitn|>) that sit
# before the spoken chars in the timestamp array. Anything larger is an
# ITN / sub-word count difference and is handled by index scaling.
_MAX_LEADING_TAG_UNITS = 8


def _char_offsets_to_ms_precise(
    timestamps: list[list[int]] | None,
    text_len: int,
    start: int,
    end: int,
    fallback_seg: tuple[int, int],
) -> tuple[int, int]:
    """Map char offsets ``[start, end)`` to ms using SenseVoice's alignment.

    ``timestamps[j]`` is the ``[start_ms, end_ms]`` of the j-th alignment unit
    (already shifted to absolute file time). The unit count rarely equals the
    stripped ``text_len``: SenseVoice emits its four leading rich-transcription
    tags as alignment units, and ITN / sub-word tokenisation shifts the count
    too. Trusting the timestamps only on an exact length match — and otherwise
    spreading the text evenly over the whole VAD segment — is what made the
    masked beep drift further off the later the span sat in the segment (long
    VAD segments are common). We now anchor to the spoken timing in every case:

    * exact match → 1:1 char ↔ unit;
    * a small surplus (≤ ``_MAX_LEADING_TAG_UNITS``) → drop the leading tag
      units and map 1:1;
    * any other mismatch → scale the char offsets onto the timestamp axis.

    Uniform-segment interpolation is used only when timestamps are missing.
    """
    if timestamps and text_len > 0 and 0 <= start < end <= text_len:
        unit_total = len(timestamps)
        surplus = unit_total - text_len
        if surplus == 0:
            j0, j1 = start, end - 1
        elif 0 < surplus <= _MAX_LEADING_TAG_UNITS:
            j0, j1 = start + surplus, end - 1 + surplus
        else:
            j0 = start * unit_total // text_len
            j1 = max(j0, (end - 1) * unit_total // text_len)
        j0 = max(0, min(j0, unit_total - 1))
        j1 = max(j0, min(j1, unit_total - 1))
        try:
            t0 = int(timestamps[j0][0])
            t1 = int(timestamps[j1][1])
            if t1 > t0:
                return t0, t1
        except (IndexError, TypeError, ValueError):
            pass
    return _char_offsets_to_ms(fallback_seg[0], fallback_seg[1], start, end, text_len)


def _zero_samples(samples: "object", sr: int, ranges_ms: list[tuple[int, int]]) -> None:
    """Zero (silence) the given ms ranges in the mono waveform, in place."""
    import numpy as np

    for start_ms, end_ms in ranges_ms:
        s_idx = max(0, int(start_ms * sr / 1000))
        e_idx = min(len(samples), max(s_idx + 1, int(end_ms * sr / 1000)))
        if s_idx < e_idx:
            samples[s_idx:e_idx] = np.zeros(e_idx - s_idx, dtype=samples.dtype)


def _fill_beep_samples(
    samples: "object", sr: int, ranges_ms: list[tuple[int, int]],
    amplitude: float = _DEFAULT_BEEP_AMPLITUDE, fade_ms: int = _DEFAULT_BEEP_FADE_MS,
) -> None:
    """Fill the given ms ranges with a sine-wave beep, in place.

    A short fade in/out is applied at the span edges to avoid the
    discontinuity click that a hard-started tone produces (``fade_ms`` = 0
    disables it). The beep is generated per-span so phase continuity across
    gaps doesn't matter.
    """
    import numpy as np

    fade_samples = max(0, int(fade_ms * sr / 1000))
    for start_ms, end_ms in ranges_ms:
        s_idx = max(0, int(start_ms * sr / 1000))
        e_idx = min(len(samples), max(s_idx + 1, int(end_ms * sr / 1000)))
        if s_idx >= e_idx:
            continue
        span_len = e_idx - s_idx
        t = np.arange(span_len, dtype=np.float64) / sr
        beep = (amplitude * np.sin(2.0 * np.pi * _BEEP_FREQ_HZ * t)).astype(samples.dtype)
        # Apply linear fade in/out (clamped to span length).
        fade_in = min(fade_samples, span_len // 2)
        fade_out = min(fade_samples, span_len - fade_in)
        if fade_in > 0:
            beep[:fade_in] *= np.linspace(0.0, 1.0, fade_in, dtype=samples.dtype)
        if fade_out > 0:
            beep[-fade_out:] *= np.linspace(1.0, 0.0, fade_out, dtype=samples.dtype)
        samples[s_idx:e_idx] = beep


# ---------------------------------------------------------------------------
# Detection batching (TXT-masker contract, mapped to segments)
# ---------------------------------------------------------------------------


def _detect_segments(
    segment_texts: list[str],
    mode: str,
    tenant_id: str,
    scope_ctx,
    batch_split: bool,
    batch_max_chars: int,
    para_split: bool,
    batch_progress_cb: Callable[[int, int], None] | None = None,
) -> tuple[list[dict], list[dict]]:
    """Detect entities over the VAD segment texts and map them back.

    Batching mirrors :mod:`internal.txt_mask.masker` with a VAD segment as
    the "paragraph": when ``para_split`` is on, an over-``batch_max_chars``
    segment is first cut at sentence/line soft boundaries; the slices are
    then joined with ``"\\n"`` into ≤ ``batch_max_chars`` batches (or sent
    one-per-call when ``batch_split`` is off). Entities fully inside one
    joined slice get the slice's in-batch and in-segment offsets added so
    they end up segment-local. Cross-slice/segment entities are returned
    separately for audit and are never silenced — exactly the DOCX
    cross-paragraph rule.

    Returns ``(segment_entities, cross_boundary)`` where
    ``segment_entities[i]`` are entities of segment ``i`` with segment-local
    ``start``/``end`` offsets.
    """
    separator = "\n"
    items: list[tuple[int, str]] = [(i, t) for i, t in enumerate(segment_texts) if t]
    if not items:
        return [], []

    # Each unit is one model call: a list of (seg_idx, slice_start, slice_text).
    units: list[list[tuple[int, int, str]]] = []
    batch: list[tuple[int, int, str]] = []
    batch_chars = 0
    for seg_idx, text in items:
        spans = split_text_by_chars(text, batch_max_chars) if para_split else [(0, len(text))]
        for span_start, span_end in spans:
            slice_text = text[span_start:span_end]
            if not batch_split:
                units.append([(seg_idx, span_start, slice_text)])
                continue
            sep_len = len(separator) if batch else 0
            if batch and batch_chars + sep_len + len(slice_text) > batch_max_chars:
                units.append(batch)
                batch = []
                batch_chars = 0
                sep_len = 0
            batch.append((seg_idx, span_start, slice_text))
            batch_chars += sep_len + len(slice_text)
    if batch:
        units.append(batch)

    segment_entities: dict[int, list[dict]] = {}
    cross_boundary: list[tuple[dict, int]] = []

    batch_total = len(units)
    if batch_progress_cb is not None:
        batch_progress_cb(0, batch_total)

    for done, batch_items in enumerate(units, start=1):
        merged_text = separator.join(t for _, _, t in batch_items)
        try:
            entities = get_all_sensitive_info(merged_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
        except Exception:
            logger.exception("Failed to detect audio segment batch of %d slices", len(batch_items))
            raise
        if not entities:
            if batch_progress_cb is not None:
                batch_progress_cb(done, batch_total)
            continue

        # [start, end) of each slice inside the joined batch text.
        offset = 0
        boundaries: list[tuple[int, int, int, int]] = []
        for seg_idx, slice_start, text in batch_items:
            end = offset + len(text)
            boundaries.append((offset, end, seg_idx, slice_start))
            offset = end + len(separator)

        for ent in entities:
            try:
                ent_start = int(ent["start"])
                ent_end = int(ent["end"])
            except (KeyError, TypeError, ValueError):
                continue
            for b_start, b_end, seg_idx, slice_start in boundaries:
                if ent_start >= b_start and ent_end <= b_end:
                    local_ent = dict(ent)
                    local_ent["start"] = ent_start - b_start + slice_start
                    local_ent["end"] = ent_end - b_start + slice_start
                    segment_entities.setdefault(seg_idx, []).append(local_ent)
                    break
            else:
                # Cross-slice/segment entity: attach where it starts; audit only.
                for _b_start, b_end, seg_idx, _slice_start in boundaries:
                    if ent_start < b_end:
                        cross_boundary.append((ent, seg_idx))
                        break

        if batch_progress_cb is not None:
            batch_progress_cb(done, batch_total)

    return segment_entities, cross_boundary


# ---------------------------------------------------------------------------
# Output object
# ---------------------------------------------------------------------------


class AudioMaskedOutput:
    """In-memory masked waveform, written via :meth:`save`.

    Owns the temp decode dir created by :func:`mask_audio_file` and removes
    it after the (single) save — the worker calls ``save(output_path)``
    exactly once through the unified ``masked_obj.save()`` path.
    """

    def __init__(self, samples: "object", sample_rate: int, source_ext: str, tmp_dir: str) -> None:
        self._samples = samples
        self._sample_rate = sample_rate
        self._source_ext = source_ext
        self._tmp_dir = tmp_dir
        self._saved = False

    @property
    def sample_rate(self) -> int:
        return self._sample_rate

    def save(self, output_path: str) -> None:
        """Write the masked waveform, keeping the original extension.

        ``.wav`` is written directly by soundfile (16-bit PCM); every other
        container is encoded by one ffmpeg call from a temp wav.

        ``_saved`` is flipped **only after** the write succeeds so that a
        caller whose first attempt fails (e.g. ``_masked_obj_to_bytes``
        tries ``save(BytesIO())`` and the type mismatch surfaces before
        anything is written) can retry with a real disk path — the outer
        fallback expects to be able to call ``save(tmp_path)`` after a
        failed in-memory probe.
        """
        if self._saved:
            raise RuntimeError("AudioMaskedOutput.save() must be called exactly once")
        try:
            import soundfile as sf

            if self._source_ext == "wav":
                sf.write(output_path, self._samples, self._sample_rate, subtype="PCM_16")
            else:
                ffmpeg = _require_ffmpeg()
                tmp_wav = os.path.join(self._tmp_dir, "masked_16k.wav")
                sf.write(tmp_wav, self._samples, self._sample_rate, subtype="PCM_16")
                _encode_from_wav(ffmpeg, tmp_wav, output_path)
        except Exception:
            # Leave ``_saved`` as False so the caller can retry (notably the
            # doc-masking task's disk fallback in ``_upload_output_to_storage``).
            raise
        else:
            self._saved = True
        finally:
            shutil.rmtree(self._tmp_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def mask_audio_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    stage_cb: Callable[[str, int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[AudioMaskedOutput, dict]:
    """Mask one audio file in memory and return its output object + stats.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  When bytes
    are passed the caller must additionally supply ``file_ext`` (lowercase,
    no leading dot, e.g. ``"wav"``).  The decoder stage still materialises
    the bytes into a temp file because ``ffmpeg`` only opens disk paths.

    Never modifies ``file_path`` and never writes the masked copy — the
    worker calls ``AudioMaskedOutput.save(output_path)``.
    """
    import io as _io
    # ---- 归一化输入 ------------------------------------------------------
    _tmp_input_to_cleanup: str | None = None
    if isinstance(file_path, bytes):
        _bytes = file_path
    elif isinstance(file_path, _io.IOBase):
        _bytes = file_path.read()
    else:
        _bytes = None

    if file_ext is None and isinstance(file_path, str):
        file_ext = os.path.splitext(file_path)[1].lower().lstrip(".")

    # ffmpeg 必须磁盘路径 — bytes 输入先临时落盘
    _tmp_prep_dir: str | None = None
    if _bytes is not None:
        _tmp_prep_dir = tempfile.mkdtemp(prefix="dify_mask_audio_prep_")
        _tmp_input_to_cleanup = os.path.join(_tmp_prep_dir, f"input.{file_ext or 'wav'}")
        Path(_tmp_input_to_cleanup).write_bytes(_bytes)
        file_path = _tmp_input_to_cleanup

    import numpy as np

    source_ext = file_ext or os.path.splitext(file_path)[1].lower().lstrip(".")
    if source_ext not in AUDIO_EXTENSIONS:
        raise ValueError(f"不支持的音频格式：{source_ext}")

    _ensure_audio_models_available()

    # 模型可用后才记录：该文件/视频音轨确实走了音频（SenseVoiceSmall +
    # fsmn-vad）链路；关闭开关或目录缺失时 _ensure_audio_models_available
    # 已抛错，不会写入。
    audio_sink = _audio_model_sink.get()
    if audio_sink is not None:
        audio_sink.append(AUDIO_MODEL_USAGE_KEY)

    opts = load_audio_asr_opts()
    mask_mode = load_audio_mask_mode()
    mask_sound = load_audio_mask_sound()
    beep_amplitude = load_audio_beep_amplitude()
    beep_fade_ms = load_audio_beep_fade_ms()
    entity_mask_pad_ms = load_audio_entity_mask_pad_ms()
    char_rules = load_mask_char_rules()

    # ---- 1. Decode to 16 kHz mono ----------------------------------------
    tmp_dir = tempfile.mkdtemp(prefix="dify_mask_audio_")
    try:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during audio masking")
        ffmpeg = _require_ffmpeg()
        wav_path = _decode_to_wav(ffmpeg, file_path, tmp_dir)
        samples, sr = _read_wav_samples(wav_path)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    if stage_cb is not None:
        stage_cb("decode", 1, 1)

    # ---- 2. VAD segmentation ---------------------------------------------
    vad_model = _get_vad_model()
    vad_res = vad_model.generate(
        input=samples,
        cache={},
        max_single_segment_time=opts["vad_max_single_segment_time"],
    )
    raw_segments = []
    if vad_res and len(vad_res) > 0:
        raw_segments = vad_res[0].get("value") or []
    # fsmn-vad timestamps are ms (10 ms units → already ms).
    segments: list[tuple[int, int]] = []
    for pair in raw_segments:
        try:
            s_ms, e_ms = int(pair[0]), int(pair[1])
        except (TypeError, ValueError):
            continue
        if e_ms > s_ms:
            segments.append((s_ms, e_ms))

    seg_total = len(segments)
    if progress_cb is not None:
        progress_cb(0, seg_total)
    if stage_cb is not None:
        stage_cb("vad", 1, 1)
        stage_cb("asr", 0, seg_total)

    # ---- 3. Per-segment SenseVoiceSmall transcription ---------------------
    segment_texts: list[str] = []
    # Per-segment char-level timestamps from SenseVoice's CTC alignment
    # (output_timestamp=True). The model receives a slice of the waveform
    # starting at ``s_ms``, so its returned timestamps are relative to the
    # slice start — we shift each pair by ``s_ms`` to get absolute file time.
    segment_words: list[list[str] | None] = []
    segment_timestamps: list[list[list[int]] | None] = []
    asr_model = _get_asr_model()
    for done, (s_ms, e_ms) in enumerate(segments, start=1):
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during audio transcription")
        s_idx = max(0, int(s_ms * sr / 1000))
        e_idx = min(len(samples), max(s_idx + _MIN_SEGMENT_SAMPLES, int(e_ms * sr / 1000)))
        text = ""
        words: list[str] | None = None
        timestamps: list[list[int]] | None = None
        if e_idx > s_idx:
            slice_np = np.ascontiguousarray(samples[s_idx:e_idx])
            asr_res = asr_model.generate(
                input=slice_np,
                cache={},
                language=opts["language"],
                use_itn=opts["use_itn"],
                batch_size_s=60,
                output_timestamp=True,
            )
            if asr_res and len(asr_res) > 0:
                r0 = asr_res[0]
                text = _strip_rich_tags(str(r0.get("text") or "")).strip()
                words = r0.get("words")
                raw_ts = r0.get("timestamp")
                # Shift slice-relative timestamps to absolute file time.
                if raw_ts:
                    timestamps = [[int(p[0]) + s_ms, int(p[1]) + s_ms] for p in raw_ts]
        segment_texts.append(text)
        segment_words.append(words)
        segment_timestamps.append(timestamps)
        if progress_cb is not None:
            progress_cb(done, seg_total)
        if stage_cb is not None:
            stage_cb("asr", done, seg_total)

    # ---- 4. Detection over segment texts (batched, TXT contract) ---------
    batch_split = load_batch_split()
    batch_max_chars = load_batch_max_chars()
    para_split = load_para_split()
    detect_stage_cb = (
        (lambda done, total: stage_cb("detect", done, total)) if stage_cb is not None else None
    )
    segment_entities, cross_boundary = _detect_segments(
        segment_texts,
        mode,
        tenant_id,
        scope_ctx,
        batch_split,
        batch_max_chars,
        para_split,
        batch_progress_cb=detect_stage_cb,
    )

    # ---- 5. Entity details + silence ranges -------------------------------
    text_details: list[dict] = []
    entity_ranges_ms: list[tuple[int, int]] = []
    host_segments: set[int] = set()

    for seg_idx in sorted(segment_entities):
        s_ms, e_ms = segments[seg_idx]
        seg_len = len(segment_texts[seg_idx])
        seg_timestamps = segment_timestamps[seg_idx]
        for ent in segment_entities[seg_idx]:
            mask_span = _entity_mask_span(ent, char_rules)
            host_segments.add(seg_idx)
            if mask_span is not None:
                t0, t1 = _char_offsets_to_ms_precise(
                    seg_timestamps, seg_len, mask_span[0], mask_span[1], (s_ms, e_ms),
                )
                # Pad both edges so a short syllable's onset / tail is covered
                # too, clamped to the host segment (no bleed into neighbours).
                t0 = max(s_ms, t0 - entity_mask_pad_ms)
                t1 = min(e_ms, t1 + entity_mask_pad_ms)
                entity_ranges_ms.append((t0, t1))
                ent["mask_start"] = mask_span[0]
                ent["mask_end"] = mask_span[1]
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    # paragraph_index mirrors the TXT/DOCX location contract;
                    # segment_index is the audio-native alias.
                    "location": {"in_table": False, "paragraph_index": seg_idx, "segment_index": seg_idx},
                }
            )

    for ent, seg_idx in cross_boundary:
        text_details.append(
            {
                **ent,
                "kind": "text",
                "location": {"in_table": False, "paragraph_index": seg_idx, "segment_index": seg_idx},
            }
        )

    if mask_mode == SILENCE_MODE_SEGMENT:
        silence_ranges = [segments[i] for i in sorted(host_segments)]
    else:
        silence_ranges = entity_ranges_ms

    transcript_segments = [
        {
            "index": i,
            "start_ms": segments[i][0],
            "end_ms": segments[i][1],
            "text": segment_texts[i],
            "timestamps": segment_timestamps[i],
        }
        for i in range(seg_total)
    ]

    # ---- 6. Mask the waveform (silence or beep, per setting) -------------
    masked_samples = np.copy(samples)
    merged_ranges = _merge_ms_ranges(silence_ranges)
    if mask_sound == MASK_SOUND_BEEP:
        _fill_beep_samples(masked_samples, sr, merged_ranges, amplitude=beep_amplitude, fade_ms=beep_fade_ms)
    else:
        _zero_samples(masked_samples, sr, merged_ranges)

    if stage_cb is not None:
        stage_cb("mask", 1, 1)

    logger.info(
        "Masked audio in memory %s (segments=%d, text_entities=%d, silence_mode=%s, mask_sound=%s, beep_amp=%.2f)",
        file_path if isinstance(file_path, str) else "bytes-input",
        seg_total,
        len(text_details),
        mask_mode,
        mask_sound,
        beep_amplitude,
    )

    stats = {
        "text_entities_count": len(text_details),
        "image_entities_count": 0,
        "images_masked_count": 0,
        "text_entities": text_details,
        "image_entities": [],
        "transcript_segments": transcript_segments,
    }
    if _tmp_prep_dir is not None:
        shutil.rmtree(_tmp_prep_dir, ignore_errors=True)

    return AudioMaskedOutput(masked_samples, sr, source_ext, tmp_dir), stats
