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
_logger = logging.getLogger(__name__)

# Entity type mapping: RaNER English labels -> Chinese display names
ENTITY_TYPE_MAP = {
    "PER": "人名",
    "LOC": "地名",
    "GPE": "地名",
    "ORG": "组织机构",
}


def _get_pipeline():
    """Lazy-load the NER pipeline on first call, with Hook to capture logits."""
    global _ner_pipeline
    if _ner_pipeline is None:
        _ner_pipeline = pipeline(
            task=Tasks.named_entity_recognition,
            model=MODEL_PATH,
        )
        # Hook: capture raw logits and offset_mapping from the last inference
        _ner_pipeline._last_logits = None
        _ner_pipeline._last_offset_mapping = None

        original_forward = _ner_pipeline.forward

        def hooked_forward(inputs, **kwargs):
            result = original_forward(inputs, **kwargs)
            _ner_pipeline._last_logits = result.get('logits')
            _ner_pipeline._last_offset_mapping = inputs.get('offset_mapping')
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
                ent["entity_text"], start_char, end_char,
            )
            ent["prob"] = None

    return entities


def _parse_ner_result(result):
    """Parse modelscope NER pipeline output into entity list.

    Each entity carries a `prob` field (softmax confidence of the entity's
    starting token), which is always returned by the ModelScope pipeline
    (return_prob defaults to True). Regular-expression matches have no
    probability and will leave this field as None.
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


def regex_pii_extract(text: str):
    """正则捕获结构化敏感信息：手机号/身份证/邮箱/银行卡/IP地址

    按优先级排序：更具体的类型先匹配，避免重叠误检。
    使用 start-end 区间去重，已有实体被占用的坐标不再重复匹配。
    """
    rules = [
        # 身份证号：最具体，18 位标准格式
        ("身份证号", r"(?<![0-9])[1-9]\d{5}(18|19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])"),
        # 手机号码：11 位，不能是更长数字串的一部分
        ("手机号码", r"(?<![0-9])1[3-9]\d{9}(?![0-9])"),
        # 邮箱：格式独特，不会与其他冲突
        ("邮箱", r"(?<![a-zA-Z0-9_.\-])[a-zA-Z0-9_\-]+@[a-zA-Z0-9_\-]+(\.[a-zA-Z0-9_\-]+)+(?![a-zA-Z0-9_.\-])"),
        # IP地址：格式独特
        ("IP地址", r"(?<![0-9.])(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?![0-9.])"),
        # 银行卡号：16-19 位纯数字，优先级最低
        ("银行卡号", r"(?<![0-9])\d{16,19}(?![0-9])"),
    ]

    res = []
    used_ranges: list[tuple[int, int]] = []

    def _overlaps(start: int, end: int) -> bool:
        return any(start < ue and end > us for us, ue in used_ranges)

    for name, pat in rules:
        for match in re.finditer(pat, text):
            start, end = match.start(), match.end()
            if _overlaps(start, end):
                continue
            res.append(
                {
                    "entity_text": match.group(),
                    "entity_type": name,
                    "start": start,
                    "end": end,
                }
            )
            used_ranges.append((start, end))

    return res


def get_all_sensitive_info(text: str):
    """合并 RaNER 实体 + 正则隐私数据，统一返回"""
    ner_ents = raner_predict(text)
    reg_ents = regex_pii_extract(text)
    return ner_ents + reg_ents
