"""Unit tests for the PII detection mode helpers."""

from internal.memprivacy.mode_utils import (
    is_llm_mode,
    is_ollama_mode,
    is_openai_compatible_mode,
    mode_display_label,
    parse_ollama_mode,
    parse_openai_compatible_mode,
    provider_display_name,
    resolve_text_entities_field,
)

_PROVIDER = "langgenius/openai_api_compatible/openai_api_compatible"
_OLLAMA_PROVIDER = "langgenius/ollama/ollama"


def test_is_openai_compatible_mode():
    assert is_openai_compatible_mode(f"oc:{_PROVIDER}:MemPrivacy-4B-RL") is True
    assert is_openai_compatible_mode("2") is False
    assert is_openai_compatible_mode("") is False
    assert is_openai_compatible_mode(None) is False


def test_parse_openai_compatible_mode():
    assert parse_openai_compatible_mode(f"oc:{_PROVIDER}:MemPrivacy-4B-RL") == (_PROVIDER, "MemPrivacy-4B-RL")
    # Model names may contain ':' — only the first two separators are split.
    assert parse_openai_compatible_mode(f"oc:{_PROVIDER}:model:tag") == (_PROVIDER, "model:tag")
    assert parse_openai_compatible_mode("oc:") is None
    assert parse_openai_compatible_mode(f"oc:{_PROVIDER}:") is None
    assert parse_openai_compatible_mode("2") is None


def test_is_llm_mode():
    assert is_llm_mode("2") is True
    assert is_llm_mode("3") is True
    assert is_llm_mode(f"oc:{_PROVIDER}:MemPrivacy-4B-RL") is True
    assert is_llm_mode(f"ol:{_OLLAMA_PROVIDER}:MemPrivacy-4B-RL") is True
    assert is_llm_mode("1") is False
    assert is_llm_mode(None) is False


def test_ollama_mode():
    assert is_ollama_mode(f"ol:{_OLLAMA_PROVIDER}:qwen3.5:4b") is True
    assert is_ollama_mode("2") is False
    assert is_ollama_mode(f"oc:{_PROVIDER}:MemPrivacy-4B-RL") is False
    # Ollama model names contain ':' — maxsplit=2 keeps them intact.
    assert parse_ollama_mode(f"ol:{_OLLAMA_PROVIDER}:qwen3.5:4b") == (_OLLAMA_PROVIDER, "qwen3.5:4b")
    assert parse_ollama_mode(f"ol:{_OLLAMA_PROVIDER}:") is None
    assert parse_ollama_mode("2") is None


def test_resolve_text_entities_field():
    assert resolve_text_entities_field("1") == "sensitive_entities"
    assert resolve_text_entities_field("2") == "sensitive_entities_memprivacy"
    assert resolve_text_entities_field("3") == "sensitive_entities_memprivacy_17b"
    assert resolve_text_entities_field(f"oc:{_PROVIDER}:MemPrivacy-4B-RL") == "sensitive_entities_openai"
    assert (
        resolve_text_entities_field(f"ol:{_OLLAMA_PROVIDER}:MemPrivacy-4B-RL") == "sensitive_entities_ollama"
    )
    # Unknown/legacy values keep the historical RaNER fallback.
    assert resolve_text_entities_field("unknown") == "sensitive_entities"
    assert resolve_text_entities_field(None) == "sensitive_entities"


def test_display_labels():
    assert mode_display_label("1") == "正则+RaNER模型"
    assert mode_display_label("2") == "Qwen3-4B-MemPrivacy-4B-RL"
    assert mode_display_label("3") == "Qwen3-1.7B-MemPrivacy-1.7B-RL"
    assert "MemPrivacy-4B-RL" in mode_display_label(f"oc:{_PROVIDER}:MemPrivacy-4B-RL")
    assert "qwen3.5:4b" in mode_display_label(f"ol:{_OLLAMA_PROVIDER}:qwen3.5:4b")

    assert provider_display_name("2") == "Ollama"
    assert provider_display_name("3") == "Ollama"
    assert provider_display_name(f"oc:{_PROVIDER}:MemPrivacy-4B-RL") == "OpenAI-API-compatible"
    assert provider_display_name(f"ol:{_OLLAMA_PROVIDER}:qwen3.5:4b") == "Ollama"
