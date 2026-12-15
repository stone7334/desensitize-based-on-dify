"""Local RaNER NER pipeline with sliding-window inference and token-level confidence.

Purpose
-------
Wraps the ModelScope RaNER (BERT+CRF) pipeline to extract named entities and
structured PII (phone/ID/email/IP/bank-card) from text, returning a unified
entity list with character offsets and confidence scores.

Key invariants & gotchas
------------------------
- **Local model only**: the selected directory (dataset settings) points to a
  local model; never download remotely (project hard constraint).
- **Char-by-char tokenization**: the pipeline's tokenizer_config.json sets
  ``is_split_into_words=True``, so text is tokenized character by character.
  One character may still produce several subtokens (sentencepiece based
  XLM-R large does this for most Chinese characters), so token counting and
  window splitting are done per character while accumulating subtoken counts
  (see _count_char_subtokens).  This keeps every window within the model's
  512 position limit and avoids the pipeline's internal attention_mask
  truncation bug.
- **Hook-cached logits**: _get_pipeline() monkey-patches ``forward`` to cache
  raw logits and offset_mapping on the pipeline instance
  (``_last_logits`` / ``_last_offset_mapping``).  _compute_entity_avg_confidence
  reads these to compute the average per-token probability of each entity
  without re-running inference.  Callers must invoke the confidence function
  *immediately after* ``ner_pipeline(text)`` and before the next inference,
  otherwise the cache is overwritten.
- **Sliding window**: texts exceeding MAX_TOKENS_PER_WINDOW (510 content
  subtokens) are split into overlapping character windows (OVERLAP_TOKENS=50).
  Entity coordinates are re-based to global positions, deduplicated by
  (start, end, type), and validated against the original text.
- **Confidence semantics**: RaNER (BERT+CRF) only emits per-token label
  probabilities; there is no native entity-level confidence.  The pipeline
  returns only the starting-token (B-/S-) probability, which underestimates
  long entities.  We approximate entity confidence as the arithmetic mean of
  predicted-label probabilities across all tokens in the entity span.
"""

import gc
import logging
import sys
import threading
import time
import types

# Compatibility shim: modelscope 1.39.0 requires transformers.onnx.OnnxConfig,
# which was removed in transformers >= 4.35. Inject a minimal shim before importing modelscope.
if "transformers.onnx" not in sys.modules:
    _onnx_mod = types.ModuleType("transformers.onnx")

    class _OnnxConfig:
        pass

    _onnx_mod.OnnxConfig = _OnnxConfig
    sys.modules["transformers.onnx"] = _onnx_mod

import re
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from pathlib import Path
from typing import Any

import torch
from modelscope.pipelines import pipeline
from modelscope.utils.constant import Tasks

from internal.memprivacy.mode_utils import is_llm_mode

MAX_TOKENS_PER_WINDOW = 510  # 512 - 2 reserved for [CLS]/[SEP]
OVERLAP_TOKENS = 50
_MODEL_CONFIG_TTL_SECONDS = 3.0

_ner_pipeline = None
_tokenizer = None
_pipeline_path: str | None = None
_pipeline_lock = threading.Lock()
_model_config_cache: dict[str, object] | None = None
_model_config_checked_at = 0.0
_char_token_cache: dict[str, int] = {}
_regex_rules_cache: list[tuple[str, str]] | None = None
_regex_rules_cache_fingerprint: datetime | None = None
_logger = logging.getLogger(__name__)


def _get_selected_model_path() -> str:
    """Return the RaNER directory selected in dataset settings.

    The selection lives in ``code_dictionary`` and can change at runtime, so
    the value is cached for a short TTL instead of being read on every call.
    """
    global _model_config_cache, _model_config_checked_at

    now = time.monotonic()
    if _model_config_cache is None or now - _model_config_checked_at > _MODEL_CONFIG_TTL_SECONDS:
        from internal.raner_local.raner_model_config import get_selected_raner_model

        _model_config_cache = get_selected_raner_model()
        _model_config_checked_at = now

    model_path = str(_model_config_cache.get("path") or "")
    try:
        model_available = bool(model_path) and Path(model_path).is_dir()
    except OSError:
        model_available = False
    if not model_available:
        raise ValueError(
            f"当前检测模式：正则+RaNER模型（实际模型：{model_path or '未配置'}），请确认模型目录存在且可读。"
        )
    return model_path


# Entity type mapping: RaNER English labels -> Chinese display names
ENTITY_TYPE_MAP = {
    "PER": "人名",
    "LOC": "地名",
    "GPE": "地名",
    "ORG": "组织机构",
}


def _ensure_raner_available():
    """Pre-flight check: raise ``ValueError`` if the selected local RaNER
    model directory is missing.

    Used by the streaming endpoint before its first ``yield`` so that any
    model-availability error surfaces as a proper 400 BadRequest before SSE
    headers are written. The actual pipeline is still lazy-loaded via
    ``_get_pipeline`` for inference.
    """
    _get_selected_model_path()


def _get_pipeline():
    """Lazy-load the NER pipeline on first call, with Hook to capture logits.

    The model directory is read from dataset settings. When the admin selects
    a different directory, the cached pipeline is dropped and the next call
    reloads the new model without restarting the API/Celery process.

    Raises ``ValueError`` with a user-facing message if the selected local
    RaNER model directory does not exist or the pipeline cannot be
    constructed, so the controller layer can convert it into a 400
    BadRequest.
    """
    global _ner_pipeline, _pipeline_path, _tokenizer

    model_path = _get_selected_model_path()
    if _ner_pipeline is not None and _pipeline_path != model_path:
        # Drop the cached pipeline on switch; in-flight calls keep their own
        # reference alive until they finish.
        _ner_pipeline = None
        _pipeline_path = None
        _tokenizer = None
        _char_token_cache.clear()
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    if _ner_pipeline is None:
        with _pipeline_lock:
            if _ner_pipeline is None:
                try:
                    ner_pipeline = pipeline(
                        task=Tasks.named_entity_recognition,
                        model=model_path,
                    )
                except Exception as e:
                    raise ValueError(
                        f"当前检测模式：正则+RaNER模型（实际模型：{model_path}），加载模型失败：{e}"
                    )
                # Hook: capture raw logits and offset_mapping from the last inference
                ner_pipeline._last_logits = None
                ner_pipeline._last_offset_mapping = None

                original_forward = ner_pipeline.forward

                def hooked_forward(inputs, **kwargs):
                    result = original_forward(inputs, **kwargs)
                    ner_pipeline._last_logits = result.get("logits")
                    ner_pipeline._last_offset_mapping = inputs.get("offset_mapping")
                    return result

                ner_pipeline.forward = hooked_forward
                _ner_pipeline = ner_pipeline
                _pipeline_path = model_path

    return _ner_pipeline


def _get_tokenizer():
    """Get the tokenizer from the pipeline's preprocessor.

    This ensures we use the exact same tokenizer the pipeline uses,
    avoiding token count discrepancies between AutoTokenizer and the
    pipeline's internal tokenization (which uses is_split_into_words=True
    and tokenizes character by character).
    """
    global _tokenizer
    if _tokenizer is None:
        ner_pipeline = _get_pipeline()
        # The pipeline's preprocessor holds the tokenizer at:
        # preprocessor.nlp_tokenizer.tokenizer
        _tokenizer = ner_pipeline.preprocessor.nlp_tokenizer.tokenizer
    return _tokenizer


def _get_char_subtoken_count(char: str, tokenizer) -> int:
    """Get the number of subtokens for a single character, with caching.

    This matches the pipeline's char-by-char tokenization in
    _tokenize_text_by_words: tokenizer.encode(char, add_special_tokens=False).
    """
    if char not in _char_token_cache:
        subtoken_ids = tokenizer.encode(char, add_special_tokens=False)
        # Pipeline treats empty encodings as UNK (single token)
        _char_token_cache[char] = len(subtoken_ids) if subtoken_ids else 1
    return _char_token_cache[char]


def _count_char_subtokens(text: str, tokenizer) -> list[int]:
    """Return the number of subtokens each character of ``text`` produces.

    The pipeline's preprocessor (is_split_into_words=True) encodes every
    character separately, so these counts mirror exactly what the model will
    receive.  With sentencepiece tokenizers (XLM-R) a single Chinese character
    can map to several subtokens.
    """
    return [_get_char_subtoken_count(char, tokenizer) for char in text]


def _compute_entity_avg_confidence(ner_pipeline: Any, entities: list[dict]) -> list[dict]:
    """Compute average token-level confidence for each entity using cached logits.

    ModelScope Pipeline only returns the probability of the entity's starting
    token (B-/S- label), which significantly underestimates confidence for
    long entities (e.g., organization names spanning 10+ tokens). This function
    uses the logits cached by the Hook in _get_pipeline() to calculate the
    average probability of all tokens within each entity, without re-running
    model inference.

    Args:
        ner_pipeline: The ModelScope pipeline instance with cached logits.
        entities: List of entities with 'start', 'end' character offsets.

    Returns:
        The entities list updated with 'prob' field containing the average
        token confidence (float, 0.0-1.0). Entities for which confidence
        cannot be calculated will have 'prob' set to None.
    """
    if not entities:
        return entities

    # Use cached logits from Hook (no extra inference)
    logits = ner_pipeline._last_logits
    offset_mapping = ner_pipeline._last_offset_mapping

    if logits is None or offset_mapping is None:
        # Fallback: logits not available (should not happen after Hook)
        _logger.warning("Logits/offset_mapping is None in confidence computation, skipping")
        for ent in entities:
            ent["prob"] = None
        return entities

    # Handle batch dimension
    if len(logits.shape) == 3:
        logits = logits[0]
    if len(offset_mapping.shape) == 3:
        offset_mapping = offset_mapping[0]

    # Compute softmax probabilities
    probs = torch.softmax(logits, dim=-1)  # [seq_len, num_labels]
    predictions = logits.argmax(dim=-1)  # [seq_len]

    for ent in entities:
        start_char = ent["start"]
        end_char = ent["end"]

        # Find token indices whose offsets overlap with the entity's character range
        token_indices = []
        for i, (off_start, off_end) in enumerate(offset_mapping):
            token_start = int(off_start)
            token_end = int(off_end)
            # Token overlaps with entity if its range intersects [start_char, end_char]
            if token_start < end_char and token_end > start_char:
                token_indices.append(i)

        if token_indices:
            # Average probability of each token's predicted label
            avg_prob = probs[token_indices, predictions[token_indices]].mean().item()
            ent["prob"] = float(avg_prob)
        else:
            # Fallback: keep None if no tokens found
            _logger.warning(
                "Entity '%s' [%d:%d]: no tokens found in offset_mapping",
                ent["entity_text"],
                start_char,
                end_char,
            )
            ent["prob"] = None

    return entities


def _parse_ner_result(result):
    """Parse modelscope NER pipeline output into entity list.

    Each entity carries a `prob` field (softmax confidence of the entity's
    starting token), which is always returned by the ModelScope pipeline
    (return_prob defaults to True). Regular-expression matches have no
    probability and will leave this field as None.

    The `source` field is set to ``"raner"`` so the frontend can distinguish
    model-detected entities (show confidence) from regex-detected ones
    (show "regex detection" label).
    """
    entities = []
    for ent in result.get("output", []):
        raw_type = ent["type"]
        cn_type = ENTITY_TYPE_MAP.get(raw_type, raw_type)
        # pipeline returns numpy.float32; cast to native float for JSON safety
        prob = ent.get("prob")
        entities.append(
            {
                "entity_text": ent["span"],
                "entity_type": cn_type,
                "start": int(ent["start"]),
                "end": int(ent["end"]),
                "prob": float(prob) if prob is not None else None,
                "source": "raner",
            }
        )
    return entities


def raner_predict(text: str):
    """Extract entities using local RaNER pipeline with sliding window for long texts.

    For texts <= MAX_TOKENS_PER_WINDOW subtokens, processes directly.
    For longer texts, splits into overlapping character windows whose subtoken
    counts stay within MAX_TOKENS_PER_WINDOW, runs NER on each, merges results
    with deduplication, and validates entity text matches original.

    Windows are sized on characters but bounded by subtoken counts, because a
    single character may produce several subtokens (XLM-R).  Sizing windows by
    token indices would round the boundaries up to whole characters and push
    the window past the model's 512 position limit.
    """
    if not text.strip():
        return []

    ner_pipeline = _get_pipeline()
    tokenizer = _get_tokenizer()

    # Count subtokens per character using the pipeline's char-by-char tokenization
    char_token_counts = _count_char_subtokens(text, tokenizer)
    total_tokens = sum(char_token_counts)

    # Short text: process directly
    if total_tokens <= MAX_TOKENS_PER_WINDOW:
        result = ner_pipeline(text)
        entities = _parse_ner_result(result)
        # Recalculate confidence using cached logits (Hook), no extra inference
        entities = _compute_entity_avg_confidence(ner_pipeline, entities)
        return entities

    # Long text: sliding window processing
    _logger.info(
        "NER input has %d subtokens (char-by-char), exceeding max %d, using sliding window",
        total_tokens,
        MAX_TOKENS_PER_WINDOW,
    )

    n_chars = len(text)
    all_entities = []
    char_start = 0

    while char_start < n_chars:
        # Grow the window character by character until the subtoken budget
        # would be exceeded. This guarantees <= MAX_TOKENS_PER_WINDOW content
        # subtokens regardless of how many subtokens each character has.
        used_tokens = 0
        char_end = char_start
        while char_end < n_chars and used_tokens + char_token_counts[char_end] <= MAX_TOKENS_PER_WINDOW:
            used_tokens += char_token_counts[char_end]
            char_end += 1
        if char_end == char_start:
            # A single character above the whole budget cannot happen for
            # BERT/XLM-R, but never loop forever if it does.
            char_end = char_start + 1

        window_text = text[char_start:char_end]

        # Run NER on this window
        result = ner_pipeline(window_text)
        window_entities = _parse_ner_result(result)
        # Compute confidence using this window's cached logits (before next inference overwrites)
        window_entities = _compute_entity_avg_confidence(ner_pipeline, window_entities)

        # Adjust coordinates to global positions
        for ent in window_entities:
            all_entities.append(
                {
                    "entity_text": ent["entity_text"],
                    "entity_type": ent["entity_type"],
                    "start": ent["start"] + char_start,
                    "end": ent["end"] + char_start,
                    "prob": ent.get("prob"),
                    "source": ent.get("source"),
                }
            )

        if char_end >= n_chars:
            break

        # Next window starts about OVERLAP_TOKENS before the end, measured in
        # subtokens so the overlap stays consistent for all tokenizers.
        overlap_tokens = 0
        next_start = char_end
        while next_start > char_start:
            char_tokens = char_token_counts[next_start - 1]
            if overlap_tokens + char_tokens > OVERLAP_TOKENS:
                break
            overlap_tokens += char_tokens
            next_start -= 1
        char_start = next_start if next_start > char_start else char_start + 1

    # Deduplicate entities in overlapping regions by (start, end, type) triple
    seen = set()
    unique_entities = []
    for ent in all_entities:
        key = (ent["start"], ent["end"], ent["entity_type"])
        if key not in seen:
            seen.add(key)
            unique_entities.append(ent)

    # Validate entity text matches original text at the stated position
    validated = []
    dropped = 0
    for ent in unique_entities:
        expected_text = text[ent["start"] : ent["end"]]
        if ent["entity_text"] == expected_text:
            validated.append(ent)
        else:
            # Coordinate mismatch: try to find entity text nearby
            search_start = max(0, ent["start"] - OVERLAP_TOKENS)
            search_end = min(len(text), ent["end"] + OVERLAP_TOKENS)
            idx = text.find(ent["entity_text"], search_start, search_end)
            if idx != -1:
                validated.append(
                    {
                        "entity_text": ent["entity_text"],
                        "entity_type": ent["entity_type"],
                        "start": idx,
                        "end": idx + len(ent["entity_text"]),
                        "prob": ent.get("prob"),
                        "source": ent.get("source"),
                    }
                )
            else:
                dropped += 1

    if dropped:
        _logger.warning(
            "Dropped %d/%d NER entities due to coordinate mismatch after sliding window",
            dropped,
            len(unique_entities),
        )

    return validated


def _get_regex_rules() -> list[tuple[str, str]]:
    """从数据库加载启用的正则规则（按 priority 升序），带进程内缓存。

    缓存指纹为 ``max(updated_at)``：仅当规则被修改时才重新加载全量，
    未变化时每次调用只发起一次 scalar 查询。无降级兜底：表为空时
    返回空列表，``regex_pii_extract`` 将不进行任何正则匹配。

    延迟导入 ``db`` 和 ``SensitiveRegexRule`` 以避免模块加载阶段对
    Flask 应用上下文的依赖，并与 ``_get_pipeline`` 的懒加载模式一致。
    """
    global _regex_rules_cache, _regex_rules_cache_fingerprint
    from sqlalchemy import func, select

    from extensions.ext_database import db
    from models.sensitive_regex_rule import SensitiveRegexRule

    fingerprint = db.session.scalar(select(func.max(SensitiveRegexRule.updated_at)))
    if _regex_rules_cache is not None and _regex_rules_cache_fingerprint == fingerprint:
        return _regex_rules_cache

    rows = db.session.scalars(
        select(SensitiveRegexRule).where(SensitiveRegexRule.enabled == True).order_by(SensitiveRegexRule.priority.asc())
    ).all()
    _regex_rules_cache = [(r.entity_type, r.pattern) for r in rows]
    _regex_rules_cache_fingerprint = fingerprint
    return _regex_rules_cache


def regex_pii_extract(text: str):
    """正则捕获结构化敏感信息：从数据库读取规则，按优先级匹配并去重。

    规则来源于 ``sensitive_regex_rules`` 表（通过 ``_get_regex_rules``
    加载并缓存，按 priority 升序），无硬编码兜底。使用 start-end 区间
    去重，已有实体被占用的坐标不再重复匹配。

    每个实体的 ``source`` 字段设为 ``"regex"``，前端据此显示"正则检测"
    标签（无置信度），与 RaNER 模型检测结果区分。
    """
    rules = _get_regex_rules()

    res = []
    used_ranges: list[tuple[int, int]] = []

    def _overlaps(start: int, end: int) -> bool:
        return any(start < ue and end > us for us, ue in used_ranges)

    for name, pat in rules:
        try:
            compiled = re.compile(pat)
        except re.error:
            _logger.exception("Invalid regex pattern for rule '%s': %s", name, pat)
            continue
        for match in compiled.finditer(text):
            start, end = match.start(), match.end()
            if _overlaps(start, end):
                continue
            res.append(
                {
                    "entity_text": match.group(),
                    "entity_type": name,
                    "start": start,
                    "end": end,
                    "source": "regex",
                }
            )
            used_ranges.append((start, end))

    return res


_detection_usage_sink: ContextVar[list[dict[str, Any]] | None] = ContextVar(
    "detection_usage_sink", default=None
)
"""Per-context collector of detection-call usage metadata.

Set only by :func:`collect_detection_usage`. Masking tasks use it to
aggregate token/latency metrics per file: the per-format maskers call
:func:`get_all_sensitive_info` without asking for metadata, so a parameter
would have to be threaded through every masker. A ContextVar keeps those
pipelines untouched and is safe because all maskers run detection
synchronously in the worker's own context (no thread pools involved).
"""


@contextmanager
def collect_detection_usage() -> Iterator[list[dict[str, Any]]]:
    """Collect usage metadata of every detection call made in this context.

    Yields a list that :func:`get_all_sensitive_info` appends one metadata
    dict to per call (``prompt_tokens`` / ``completion_tokens`` /
    ``total_tokens`` / ``latency``). Callers sum the entries into per-file
    totals; with no active collector the detection path is unchanged.
    """
    sink: list[dict[str, Any]] = []
    token = _detection_usage_sink.set(sink)
    try:
        yield sink
    finally:
        _detection_usage_sink.reset(token)


def get_all_sensitive_info(
    text: str,
    mode: str = "1",
    tenant_id: str | None = None,
    return_metadata: bool = False,
    scope_ctx=None,
):
    """合并敏感信息检测结果，根据 mode 选择检测通道。

    Args:
        text: 待检测的文本。
        mode: 检测模式，读取自 ``code_dictionary`` 表
            ``code_type='piimodeselect'`` 记录的 ``code_name``：
            - ``"1"``: RaNER + 正则（现有逻辑，判别式 NER + 结构化正则兜底）
            - ``"2"``: MemPrivacy-4B-RL（生成式 LLM，通过 Dify 内部 ModelManager 调用，
              不走正则；模型原生覆盖结构化 PII）
            - ``"3"``: MemPrivacy-1.7B-RL（生成式 LLM，参数更少；使用同一套 prompt
              与 taxonomy，仅模型名不同）
            - ``"oc:<provider>:<model>"``: OpenAI-API-compatible 供应商下已配置的
              LLM（同样走生成式 MemPrivacy 管线与 taxonomy）
        tenant_id: 当前租户 ID，MemPrivacy 模式下必需（用于通过 ModelManager
            获取模型实例）。RaNER 模式下忽略此参数。
        return_metadata: 是否返回 token 使用量等元数据。
        scope_ctx: MemPrivacy 任务级类型表快照
            (``internal.memprivacy.memprivacy_infer.MemprivacyScopeContext``)。
            批量调用方应在任务开始时通过 ``load_memprivacy_scope_context()``
            加载一次并传下来，避免每个分段重复读表；``None`` 时由单次调用
            自行加载。RaNER 模式下忽略此参数。

    返回的实体 dict schema 两种模式一致：``entity_text`` / ``entity_type`` /
    ``start`` / ``end`` / ``prob`` / ``source``；MemPrivacy 模式额外携带
    ``privacy_level`` 字段（``"PL1"``–``"PL4"``）。

    当 ``return_metadata=True`` 时返回 ``(entities, metadata)`` 元组。
    若当前上下文开启了 :func:`collect_detection_usage`，即使
    ``return_metadata=False`` 也会向引擎索取 metadata 并追加到收集器。
    """
    # Masking tasks wrap each file in ``collect_detection_usage`` so the
    # per-format maskers record usage without passing a parameter down.
    sink = _detection_usage_sink.get()
    want_metadata = return_metadata or sink is not None

    if is_llm_mode(mode):
        _logger.info("Routing to MemPrivacy mode=%s (tenant_id=%s)", mode, tenant_id)
        from internal.memprivacy.memprivacy_infer import memprivacy_predict

        result = memprivacy_predict(
            text, tenant_id=tenant_id or "", mode=mode, return_metadata=want_metadata, scope_ctx=scope_ctx
        )
        entities, metadata = result if want_metadata else (result, None)
    else:
        _logger.info("Routing to RaNER+regex mode")
        ner_ents = raner_predict(text)
        reg_ents = regex_pii_extract(text)
        entities = ner_ents + reg_ents
        metadata = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0} if want_metadata else None

    if sink is not None and metadata:
        sink.append(metadata)
    if return_metadata:
        return entities, metadata
    return entities
