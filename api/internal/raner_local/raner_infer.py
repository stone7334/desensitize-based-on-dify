"""Local RaNER NER pipeline with sliding-window inference and token-level confidence.

Purpose
-------
Wraps the ModelScope RaNER (BERT+CRF) pipeline to extract named entities and
structured PII (phone/ID/email/IP/bank-card) from text, returning a unified
entity list with character offsets and confidence scores.

Key invariants & gotchas
------------------------
- **Local model only**: MODEL_PATH points to a local directory; never download
  remotely (project hard constraint).
- **Char-by-char tokenization**: the pipeline's tokenizer_config.json sets
  ``is_split_into_words=True``, so text is tokenized character by character.
  Token counting and window splitting must match this to avoid the pipeline's
  internal attention_mask truncation bug (see _build_token_to_char_map).
- **Hook-cached logits**: _get_pipeline() monkey-patches ``forward`` to cache
  raw logits and offset_mapping on the pipeline instance
  (``_last_logits`` / ``_last_offset_mapping``).  _compute_entity_avg_confidence
  reads these to compute the average per-token probability of each entity
  without re-running inference.  Callers must invoke the confidence function
  *immediately after* ``ner_pipeline(text)`` and before the next inference,
  otherwise the cache is overwritten.
- **Sliding window**: texts exceeding MAX_TOKENS_PER_WINDOW (510) are split
  into overlapping windows (OVERLAP_TOKENS=50).  Entity coordinates are
  re-based to global positions, deduplicated by (start, end, type), and
  validated against the original text.
- **Confidence semantics**: RaNER (BERT+CRF) only emits per-token label
  probabilities; there is no native entity-level confidence.  The pipeline
  returns only the starting-token (B-/S-) probability, which underestimates
  long entities.  We approximate entity confidence as the arithmetic mean of
  predicted-label probabilities across all tokens in the entity span.
"""

import logging
import sys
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

MODEL_PATH = "D:/models/raner_ner/raner_named-entity-recognition_chinese-base-generic"
MAX_TOKENS_PER_WINDOW = 510  # 512 - 2 reserved for [CLS]/[SEP]
OVERLAP_TOKENS = 50

_ner_pipeline = None
_tokenizer = None
_char_token_cache: dict[str, int] = {}
_regex_rules_cache: list[tuple[str, str]] | None = None
_regex_rules_cache_fingerprint: datetime | None = None
_logger = logging.getLogger(__name__)

# Entity type mapping: RaNER English labels -> Chinese display names
ENTITY_TYPE_MAP = {
    "PER": "人名",
    "LOC": "地名",
    "GPE": "地名",
    "ORG": "组织机构",
}


def _ensure_raner_available():
    """Pre-flight check: raise ``ValueError`` if the local RaNER model dir
    is missing.

    Used by the streaming endpoint before its first ``yield`` so that any
    model-availability error surfaces as a proper 400 BadRequest before SSE
    headers are written. The actual pipeline is still lazy-loaded via
    ``_get_pipeline`` for inference.
    """
    if not Path(MODEL_PATH).exists():
        raise ValueError(f"当前检测模式：正则+RaNER模型（实际模型：{MODEL_PATH}），请确认模型目录存在且可读。")


def _get_pipeline():
    """Lazy-load the NER pipeline on first call, with Hook to capture logits.

    Raises ``ValueError`` with a user-facing message if the local RaNER
    model directory does not exist or the pipeline cannot be constructed,
    so the controller layer can convert it into a 400 BadRequest.
    """
    global _ner_pipeline
    if _ner_pipeline is None:
        if not Path(MODEL_PATH).exists():
            raise ValueError(f"当前检测模式：正则+RaNER模型（实际模型：{MODEL_PATH}），请确认模型目录存在且可读。")
        try:
            _ner_pipeline = pipeline(
                task=Tasks.named_entity_recognition,
                model=MODEL_PATH,
            )
        except Exception as e:
            raise ValueError(f"当前检测模式：正则+RaNER模型（实际模型：{MODEL_PATH}），加载模型失败：{e}")
        # Hook: capture raw logits and offset_mapping from the last inference
        _ner_pipeline._last_logits = None
        _ner_pipeline._last_offset_mapping = None

        original_forward = _ner_pipeline.forward

        def hooked_forward(inputs, **kwargs):
            result = original_forward(inputs, **kwargs)
            _ner_pipeline._last_logits = result.get("logits")
            _ner_pipeline._last_offset_mapping = inputs.get("offset_mapping")
            return result

        _ner_pipeline.forward = hooked_forward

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


def _build_token_to_char_map(text: str, tokenizer) -> list[int]:
    """Build token-to-character position mapping using char-by-char tokenization.

    This exactly matches the pipeline's tokenization method when
    is_split_into_words=True (which is set in tokenizer_config.json).
    The pipeline converts text to a char list and encodes each char separately.

    Returns a list where token_to_char[j] gives the character index of the j-th token.
    """
    token_to_char: list[int] = []
    for char_idx, char in enumerate(text):
        count = _get_char_subtoken_count(char, tokenizer)
        for _ in range(count):
            token_to_char.append(char_idx)
    return token_to_char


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

    For texts <= MAX_TOKENS_PER_WINDOW tokens, processes directly.
    For longer texts, splits into overlapping windows, runs NER on each,
    merges results with deduplication, and validates entity text matches original.

    Token counting uses the same char-by-char method as the pipeline's preprocessor
    (is_split_into_words=True), ensuring window sizes match exactly what the
    pipeline can handle without triggering its internal attention_mask truncation bug.
    """
    if not text.strip():
        return []

    ner_pipeline = _get_pipeline()
    tokenizer = _get_tokenizer()

    # Build token-to-char mapping using the pipeline's char-by-char tokenization
    token_to_char = _build_token_to_char_map(text, tokenizer)
    total_tokens = len(token_to_char)

    # Short text: process directly
    if total_tokens <= MAX_TOKENS_PER_WINDOW:
        result = ner_pipeline(text)
        entities = _parse_ner_result(result)
        # Recalculate confidence using cached logits (Hook), no extra inference
        entities = _compute_entity_avg_confidence(ner_pipeline, entities)
        return entities

    # Long text: sliding window processing
    _logger.info(
        "NER input has %d tokens (char-by-char), exceeding max %d, using sliding window",
        total_tokens,
        MAX_TOKENS_PER_WINDOW,
    )

    step = MAX_TOKENS_PER_WINDOW - OVERLAP_TOKENS
    all_entities = []
    start = 0

    while start < total_tokens:
        end = min(start + MAX_TOKENS_PER_WINDOW, total_tokens)

        # Map token range to character range
        char_start = token_to_char[start]
        char_end = token_to_char[end - 1] + 1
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

        start += step
        if end == total_tokens:
            break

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

    if mode in {"2", "3"}:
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
