"""MemPrivacy-4B-RL sensitive information detection via Dify's internal LLM runtime.

Purpose
-------
Detect privacy-sensitive information in text by invoking the MemPrivacy-4B-RL
model that is already configured in Dify's model provider settings (the model
shows up as ``MemPrivacy-4B-RL`` under the Ollama provider in the console).

This module does **not** manage its own HTTP client or model loading — it
routes every call through Dify's ``ModelManager``, reusing the provider
credentials, base URL, and authentication that the admin already configured
in the "Model Provider" screen.

Key invariants & gotchas
------------------------
- **Dify internal only**: the model is reached via ``ModelManager`` /
  ``PluginModelRuntime``. Provider (``"ollama"``) and model name
  (``"MemPrivacy-4B-RL"``) are hard-coded because the user configures them
  through the Dify UI, not through a separate config file.
- **No native offsets**: the model only returns ``original_text`` spans
  without character offsets. ``_locate_and_normalize`` scans the input text
  with ``str.find`` (advancing a cursor to handle repeated occurrences) to
  recover ``start``/``end``. Spans not found in the text (model hallucination
  or minor reformatting) are silently dropped.
- **No native confidence**: generative models do not emit per-token label
  probabilities. ``prob`` is always ``None`` for MemPrivacy entities; the
  frontend shows ``privacy_level`` (PL1-PL4) instead of a confidence
  percentage.
- **Schema alignment**: output dicts mirror the RaNER entity schema
  (``entity_text``, ``entity_type``, ``start``, ``end``, ``prob``, ``source``)
  plus the extra ``privacy_level`` field, so the same storage / rendering
  pipeline works for both engines.
- **LLM response is free-form text**: the model is prompted to output a JSON
  array, but there is no structured-output / schema enforcement layer. The
  raw text is parsed with ``json_repair`` to be robust against stray
  characters, extra commas, or trailing non-JSON content.
- **Editable prompt file**: the prompt lives in ``prompts/detect.txt`` and is
  re-read from disk on every call (no in-memory cache), so console edits
  take effect immediately without a restart. Placeholders ``{real_name}``
  and ``{input_dialogue_content}`` are filled with plain ``str.replace`` —
  never ``str.format`` — so arbitrary braces/JSON examples in the template
  are safe. ``prompts/detect.default.txt`` is the factory backup powering
  the console "reset to default" action and is never written at runtime.
"""

import json
import logging
import operator
import re
from datetime import datetime
from pathlib import Path
from typing import Any

try:
    import json_repair
    _HAS_JSON_REPAIR = True
except ImportError:
    _HAS_JSON_REPAIR = False
    json_repair = None

from graphon.model_runtime.entities.message_entities import UserPromptMessage
from graphon.model_runtime.entities.model_entities import ModelType
from graphon.model_runtime.errors.invoke import (
    InvokeAuthorizationError,
    InvokeError,
)

_logger = logging.getLogger(__name__)

# Hard-coded provider / model name — matches what the user configured in the
# Dify "Model Provider" screen. These can be moved to code_dictionary later.
_PROVIDER = "ollama"
_MODEL_NAMES = {
    "2": "MemPrivacy-4B-RL",
    "3": "MemPrivacy-1.7B-RL",
}
_MODE_LABELS = {
    "1": "正则+RaNER模型",
    "2": "Qwen3-4B-MemPrivacy-4B-RL",
    "3": "Qwen3-1.7B-MemPrivacy-1.7B-RL",
}

# Directory holding prompt template files (shipped with this module).
_PROMPT_DIR = Path(__file__).parent / "prompts"
_PROMPT_FILE = _PROMPT_DIR / "detect.txt"
_DEFAULT_PROMPT_FILE = _PROMPT_DIR / "detect.default.txt"

# Placeholders substituted at runtime. Kept as plain string tokens (filled
# with str.replace, not str.format) so the template can contain arbitrary
# braces / JSON examples without escaping.
_PLACEHOLDER_REAL_NAME = "{real_name}"
_PLACEHOLDER_DIALOGUE = "{input_dialogue_content}"


def _load_prompt_template() -> str:
    """Read the live prompt template from disk (re-read on every call)."""
    return _PROMPT_FILE.read_text(encoding="utf-8")


def get_detection_prompt_files() -> tuple[str, str]:
    """Return ``(current, default)`` prompt texts for the console API.

    ``current`` is the live ``detect.txt`` used by :func:`_build_prompt_messages`;
    ``default`` is the factory backup ``detect.default.txt`` backing the
    console "reset to default" action. Both read fresh from disk.

    Raises:
        OSError: when either prompt file is missing/unreadable; the console
            controller translates this into a 404 response.
    """
    current = _PROMPT_FILE.read_text(encoding="utf-8")
    default = _DEFAULT_PROMPT_FILE.read_text(encoding="utf-8")
    return current.strip(), default.strip()


def save_detection_prompt_file(content: str) -> None:
    """Persist an edited detection prompt back to ``detect.txt``.

    Direct overwrite; :func:`_load_prompt_template` re-reads the file on
    every call, so a saved prompt takes effect without a process restart.
    The caller (console controller) validates ``content`` (non-empty, length
    cap, both placeholders present) before invoking this.
    """
    _PROMPT_FILE.write_text(content, encoding="utf-8")


def _build_prompt_messages(text: str) -> list:
    """Build the prompt messages for MemPrivacy following the official reference.

    The prompt template (``prompts/detect.txt``, synced with
    MemTensor/MemPrivacy ``src/prompts/extract_privacy.txt``) carries two
    placeholders:

    - ``{real_name}`` — the user's verified real full name, used by the
      model to decide whether a name in the dialogue is the user's own
      (tagged ``Real Name``) or a third party's (tagged
      ``Third-Party Identifiable Info``).
    - ``{input_dialogue_content}`` — the dialogue text, JSON-serialised so
      the model sees a clear boundary between instructions and data.

    The official reference implementation (MemTensor/MemPrivacy README and
    ``src/`` writer function) concatenates ``system_prompt + query`` and
    sends the result as a **single user message** — the Qwen3 chat template
    handles the system-role assignment internally via its embedded system
    template. We mirror that exactly to maximise model compatibility and
    avoid double-processing of system instructions.

    Placeholders are filled with ``str.replace`` (not ``str.format``), so
    braces in the template's JSON examples need no escaping.
    """
    template = _load_prompt_template()
    dialogue_content = json.dumps(
        {"role": "user", "content": text},
        ensure_ascii=False,
        indent=2,
    )
    full_prompt = (
        template
        .replace(_PLACEHOLDER_REAL_NAME, "用户")
        .replace(_PLACEHOLDER_DIALOGUE, dialogue_content)
    )
    return [
        UserPromptMessage(content=full_prompt),
    ]


# MemPrivacy English privacy_type labels -> Chinese display names.
# Mirrors the ENTITY_TYPE_MAP pattern in raner_infer.py so the frontend
# ENTITY_CONFIGS table can look up highlight styles by Chinese key.
PRIVACY_TYPE_MAP = {
    # PL4 (Confidential / Credentials)
    "Real Name": "人名",
    "Phone Number": "手机号码",
    "Email": "邮箱",
    "ID Number": "身份证号",
    "Bank Card": "银行卡号",
    "Financial Account": "银行卡号",
    "IP Address": "IP地址",
    "Address": "地名",
    "Location": "地名",
    "Workplace": "组织机构",
    "Organization": "组织机构",
    "Password": "密码",
    "Verification Code": "验证码",
    "Token": "令牌",
    "API Key": "API密钥",
    "Key": "密钥",
    "Private Key": "私钥",
    "Payment Security Code": "支付安全码",
    "Database Connection String": "数据库连接串",
    "Vulnerability Details": "漏洞详情",
    "Business Secret": "商业机密",
    # PL3 (Highly Sensitive PII)
    "Medical Health": "医疗健康",
    "Precise Location": "精确位置",
    "Transaction Record": "交易记录",
    "Assets/Income": "资产收入",
    "Itinerary/Trajectory": "行程轨迹",
    "Biometrics": "生物特征",
    "Communication Content": "通信内容",
    "Sensitive Identity": "敏感身份",
    "Judicial Record": "司法记录",
    # PL2 (Identifiable PII)
    "Detailed Address": "详细地址",
    "Account ID": "账号标识",
    "Username": "用户名",
    "Network Identifier": "网络标识",
    "Identity Background": "身份背景",
    "Relationship Info": "关系信息",
}


def _strip_think_block(content: str) -> str:
    """Remove ``<think>...</think>`` reasoning blocks from the model output.

    Qwen3-family models may emit a chain-of-thought block even when not
    explicitly requested. Stripping it makes JSON parsing robust.
    """
    return re.sub(
        r"<think>.*?</think>",
        "",
        content,
        flags=re.DOTALL | re.IGNORECASE,
    ).strip()


def _locate_and_normalize(text: str, raw_items: list[dict]) -> list[dict]:
    """Convert raw model output into the RaNER-compatible entity schema.

    For each item the model returned, locate ``original_text`` inside the
    input ``text`` to recover character offsets. Since the same span may
    appear multiple times in the text (e.g. a name mentioned twice), we
    scan the entire text and create a separate entity for every occurrence.

    Spans that cannot be found (hallucination / reformatting) are dropped.

    Adds ``source="memprivacy"`` and ``prob=None`` so the frontend can
    distinguish MemPrivacy entities from RaNER / regex ones, and carries
    over ``privacy_level`` (PL1-PL4) as an extra field.
    """
    entities: list[dict] = []

    for item in raw_items:
        span = item.get("original_text", "")
        if not span:
            continue

        raw_type = item.get("privacy_type", "")
        cn_type = PRIVACY_TYPE_MAP.get(raw_type, raw_type or "其他")

        # Find ALL occurrences of this span in the input text.
        search_start = 0
        found_any = False
        while True:
            idx = text.find(span, search_start)
            if idx == -1:
                break
            entities.append(
                {
                    "entity_text": span,
                    "entity_type": cn_type,
                    "start": idx,
                    "end": idx + len(span),
                    "prob": None,
                    "source": "memprivacy",
                    "privacy_level": item.get("privacy_level"),
                }
            )
            found_any = True
            search_start = idx + len(span)

        if not found_any:
            _logger.debug(
                "Dropping MemPrivacy entity '%s' not found in input text",
                span,
            )

    # Sort by start offset so the frontend renderer processes entities
    # in document order (required by buildTokensFromEntities).
    entities.sort(key=operator.itemgetter("start"))
    return entities


def _ensure_model_available(tenant_id: str, mode: str = "2") -> None:
    """Pre-flight check: raise ``ValueError`` if the MemPrivacy model for
    ``mode`` is not configured in Dify's model provider settings.

    Used by the streaming endpoint before its first ``yield`` so that any
    model-availability error surfaces as a proper 400 BadRequest before SSE
    headers are written. The actual ModelManager lookup is cached on the
    manager side, so doing it once here is essentially free.
    """
    model_name = _MODEL_NAMES.get(mode, _MODEL_NAMES["2"])
    from core.model_manager import ModelManager

    try:
        model_manager = ModelManager.for_tenant(tenant_id=tenant_id)
        model_manager.get_model_instance(
            tenant_id=tenant_id,
            model_type=ModelType.LLM,
            provider=_PROVIDER,
            model=model_name,
        )
    except Exception:
        _logger.exception("MemPrivacy model not configured (mode=%s, model=%s)", mode, model_name)
        label = _MODE_LABELS.get(mode, f"模式{mode}")
        raise ValueError(
            f"当前检测模式：{label}（实际模型：{model_name}），"
            f"请在 设置 → 模型供应商 → Ollama 中添加模型「{model_name}」。"
        )


def memprivacy_predict(
    text: str,
    tenant_id: str,
    mode: str = "2",
    return_metadata: bool = False,
) -> list[dict] | tuple[list[dict], dict]:
    """Detect sensitive information in ``text`` via MemPrivacy model.

    The model variant is selected by ``mode``:
    - ``mode="2"``: MemPrivacy-4B-RL
    - ``mode="3"``: MemPrivacy-1.7B-RL

    The model is invoked through Dify's internal ``ModelManager``, which
    picks up the provider credentials that the admin configured in the
    "Model Provider" screen. No separate HTTP client is managed here.

    Returns a list of entity dicts in the same schema as ``raner_predict``:
    ``{entity_text, entity_type, start, end, prob, source}``, plus the extra
    ``privacy_level`` field (``"PL1"``–``"PL4"`` or ``None``).

    If ``return_metadata=True``, returns a tuple ``(entities, metadata)``
    where ``metadata`` contains token usage statistics (``prompt_tokens`` /
    ``completion_tokens`` / ``total_tokens``) plus a ``context_size``
    snapshot taken from the Ollama credential, so callers can persist and
    later audit whether the context window was hit.

    If the model invocation fails or returns an unparseable response, an
    empty list is returned (or ``([], {})`` when ``return_metadata=True``).
    This mirrors the failure semantics of ``raner_predict`` (which returns
    ``[]`` on model errors) so callers need not distinguish the two engines.
    """
    if not text.strip():
        return ([], {}) if return_metadata else []

    model_name = _MODEL_NAMES.get(mode, _MODEL_NAMES["2"])
    _logger.info("MemPrivacy predict using mode=%s, model=%s", mode, model_name)

    from core.model_manager import ModelManager

    try:
        model_manager = ModelManager.for_tenant(tenant_id=tenant_id)
        model_instance = model_manager.get_model_instance(
            tenant_id=tenant_id,
            model_type=ModelType.LLM,
            provider=_PROVIDER,
            model=model_name,
        )
    except Exception:
        _logger.exception("Failed to get MemPrivacy model instance (mode=%s, model=%s)", mode, model_name)
        label = _MODE_LABELS.get(mode, f"模式{mode}")
        raise ValueError(
            f"当前检测模式：{label}（实际模型：{model_name}），"
            f"请在 设置 → 模型供应商 → Ollama 中添加模型「{model_name}」。"
        )

    # Snapshot the configured Ollama context window (the "模型上下文长度"
    # credential, passed to Ollama as ``num_ctx``). Callers persist this
    # alongside the token usage so the "did this call hit the window"
    # question can be audited even after the credential changes.
    credentials = getattr(model_instance, "credentials", None) or {}
    raw_context_size = credentials.get("context_size")
    try:
        context_size = int(raw_context_size) if raw_context_size not in (None, "") else None
    except (TypeError, ValueError):
        context_size = None

    prompt_messages = _build_prompt_messages(text)
    _logger.debug("MemPrivacy prompt built (mode=%s, model=%s, text_len=%d)", mode, model_name, len(text))

    model_parameters = {
        "max_tokens": 4096,
        "temperature": 0.1,
        "top_p": 0.1,
        "repetition_penalty": 1.05,
    }
    # The Ollama plugin treats the credential ``context_size`` as metadata only
    # and never forwards it, so pass it explicitly as ``num_ctx`` (model
    # parameters map 1:1 into the Ollama request ``options``).
    if context_size is not None:
        model_parameters["num_ctx"] = context_size

    token_metadata = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "context_size": context_size}

    try:
        response = model_instance.invoke_llm(
            prompt_messages=list(prompt_messages),
            model_parameters=model_parameters,
            stream=False,
        )
        if hasattr(response, 'usage') and response.usage:
            usage = response.usage
            token_metadata = {
                "prompt_tokens": getattr(usage, 'prompt_tokens', 0) or 0,
                "completion_tokens": getattr(usage, 'completion_tokens', 0) or 0,
                "total_tokens": getattr(usage, 'total_tokens', 0) or 0,
                "context_size": context_size,
                "latency": getattr(usage, 'latency', None),
                "time_to_first_token": getattr(usage, 'time_to_first_token', None),
                "time_to_generate": getattr(usage, 'time_to_generate', None),
            }
            _logger.info(
                "MemPrivacy token usage: prompt=%d, completion=%d, total=%d, "
                "latency=%r, time_to_first_token=%r, time_to_generate=%r",
                token_metadata["prompt_tokens"],
                token_metadata["completion_tokens"],
                token_metadata["total_tokens"],
                token_metadata["latency"],
                token_metadata["time_to_first_token"],
                token_metadata["time_to_generate"],
            )
    except (InvokeAuthorizationError, InvokeError) as e:
        _logger.exception(
            "MemPrivacy model invocation failed (mode=%s, model=%s, error_type=%s)",
            mode, model_name, type(e).__name__,
        )
        # Do not swallow invocation errors: the detection loop decides
        # whether this is environment-level (server unavailable -> abort
        # the whole task) or a per-segment failure (fail the file,
        # continue with the next one).
        raise
    except Exception as e:
        _logger.exception(
            "MemPrivacy model invocation failed unexpectedly (mode=%s, model=%s, error_type=%s)",
            mode, model_name, type(e).__name__,
        )
        raise

    answer = response.message.get_text_content() if response.message else ""
    _logger.debug("MemPrivacy raw response (mode=%s, model=%s, len=%d): %.200s", mode, model_name, len(answer), answer)
    answer = _strip_think_block(answer)

    if not answer:
        _logger.warning("MemPrivacy returned empty content (mode=%s, model=%s)", mode, model_name)
        raise ValueError("MemPrivacy returned empty content")

    try:
        raw_items = json.loads(answer)
    except json.JSONDecodeError:
        if _HAS_JSON_REPAIR:
            try:
                raw_items = json_repair.loads(answer)
            except Exception:
                _logger.exception(
                    "MemPrivacy returned unparseable JSON (length=%d): %.200s",
                    len(answer),
                    answer,
                )
                raise ValueError("MemPrivacy returned unparseable JSON")
        else:
            _logger.warning(
                "MemPrivacy returned invalid JSON and json_repair is not available (length=%d): %.200s",
                len(answer),
                answer,
            )
            raise ValueError("MemPrivacy returned invalid JSON")

    if not isinstance(raw_items, list):
        _logger.warning(
            "MemPrivacy returned non-array JSON: %s",
            type(raw_items).__name__,
        )
        raise ValueError("MemPrivacy returned non-array JSON")

    entities = _locate_and_normalize(text, raw_items)

    _logger.info(
        "MemPrivacy detected %d/%d entities (dropped %d not found in text)",
        len(entities),
        len(raw_items),
        len(raw_items) - len(entities),
    )

    if return_metadata:
        return entities, token_metadata
    return entities


_TRUNCATION_MARGIN_TOKENS = 64
"""Safety margin for the precomputed ``truncated`` flag.

A call is flagged as truncated when ``total_tokens`` reaches within this
many tokens of the credential ``context_size``. The margin avoids the
astronomically rare false positive of an input that exactly fills the
window without truncation; token counts are Ollama's own (exact), so a
tighter margin would also be defensible.
"""


def apply_segment_token_usage(seg: Any, mode: str, metadata: dict | None) -> None:
    """Merge one detection call's token usage into ``seg.detection_token_usage``.

    The column is a JSON object keyed by PII mode so different engines never
    clobber each other's records. Each record carries the credential
    ``context_size`` snapshot and a precomputed ``truncated`` flag so
    consumers can audit whether the Ollama context window was hit without
    re-implementing the math.

    No-op when ``metadata`` carries no LLM token counts — the RaNER path
    (mode "1") returns zeroed metadata, so the column stays NULL there.

    Args:
        seg: ORM segment object with a ``detection_token_usage`` attribute
            (``DocumentSegment``; duck-typed to keep this module decoupled
            from the model layer).
        mode: PII mode key (``"2"`` / ``"3"``).
        metadata: token metadata dict produced by :func:`memprivacy_predict`.
    """
    if not metadata:
        return
    total_tokens = int(metadata.get("total_tokens", 0) or 0)
    if total_tokens <= 0:
        return
    raw_context_size = metadata.get("context_size")
    try:
        context_size = int(raw_context_size) if raw_context_size not in (None, "") else None
    except (TypeError, ValueError):
        context_size = None
    usage_map = dict(getattr(seg, "detection_token_usage", None) or {})
    usage_map[str(mode)] = {
        "prompt_tokens": int(metadata.get("prompt_tokens", 0) or 0),
        "completion_tokens": int(metadata.get("completion_tokens", 0) or 0),
        "total_tokens": total_tokens,
        "context_size": context_size,
        "latency": float(metadata.get("latency", 0) or 0),
        "truncated": bool(context_size and total_tokens >= context_size - _TRUNCATION_MARGIN_TOKENS),
        "detected_at": datetime.utcnow().isoformat(),
    }
    seg.detection_token_usage = usage_map


def _parse_int_from_error(pattern: str, message: str) -> int | None:
    match = re.search(pattern, message)
    if not match:
        return None
    try:
        return int(match.group(1))
    except (TypeError, ValueError):
        return None


def record_failed_segment_usage(seg, mode, error, latency: float = 0.0) -> None:
    """Persist a failure record for a segment whose detection raised.

    Mirrors :func:`apply_segment_token_usage` so the UI can show the yellow
    token-usage badge for failed chunks too. When the backend error is
    Ollama's exceed-context 400 response, ``n_prompt_tokens`` / ``n_ctx`` are
    parsed out of the message; otherwise zeros/None are stored.

    Args:
        seg: ORM segment object with a ``detection_token_usage`` attribute.
        mode: PII mode key (``"1"`` / ``"2"`` / ``"3"``).
        error: the caught exception (its text is persisted, truncated).
        latency: seconds spent on the failed attempt.
    """
    message = str(error or "")
    # The error text embeds nested JSON at varying escape depths (e.g.
    # ``n_prompt_tokens\\\":5446``); flatten it before matching.
    flat = message.replace("\\", "").replace('"', "")
    prompt_tokens = _parse_int_from_error(r'n_prompt_tokens\s*:\s*(\d+)', flat)
    if prompt_tokens is None:
        prompt_tokens = _parse_int_from_error(r'request \((\d+) tokens\)', message)
    context_size = _parse_int_from_error(r'n_ctx\s*:\s*(\d+)', flat)
    if context_size is None:
        context_size = _parse_int_from_error(r'context size \((\d+) tokens\)', message)
    total_tokens = prompt_tokens or 0
    usage_map = dict(getattr(seg, "detection_token_usage", None) or {})
    usage_map[str(mode)] = {
        "prompt_tokens": total_tokens,
        "completion_tokens": 0,
        "total_tokens": total_tokens,
        "context_size": context_size,
        "latency": float(latency or 0),
        "truncated": True,
        "failed": True,
        "error": message[:200],
        "detected_at": datetime.utcnow().isoformat(),
    }
    seg.detection_token_usage = usage_map
