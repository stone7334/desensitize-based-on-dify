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
    """Lazy-load the NER pipeline on first call."""
    global _ner_pipeline
    if _ner_pipeline is None:
        _ner_pipeline = pipeline(
            task=Tasks.named_entity_recognition,
            model=MODEL_PATH,
        )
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


def _parse_ner_result(result):
    """Parse modelscope NER pipeline output into entity list."""
    entities = []
    for ent in result.get("output", []):
        raw_type = ent["type"]
        cn_type = ENTITY_TYPE_MAP.get(raw_type, raw_type)
        entities.append(
            {
                "entity_text": ent["span"],
                "entity_type": cn_type,
                "start": int(ent["start"]),
                "end": int(ent["end"]),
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
        return _parse_ner_result(result)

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

        # Adjust coordinates to global positions
        for ent in window_entities:
            all_entities.append(
                {
                    "entity_text": ent["entity_text"],
                    "entity_type": ent["entity_type"],
                    "start": ent["start"] + char_start,
                    "end": ent["end"] + char_start,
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
