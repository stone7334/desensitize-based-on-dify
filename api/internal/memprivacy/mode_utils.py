"""PII detection mode routing helpers.

The active text-detection engine is stored in ``code_dictionary`` under
``code_type='piimodeselect'``. The historical scalar values are:

- ``"1"``: RaNER + regex
- ``"2"``: Qwen3-4B-MemPrivacy-4B-RL via the Ollama provider
- ``"3"``: Qwen3-1.7B-MemPrivacy-1.7B-RL via the Ollama provider

This module adds two more forms:

- ``"oc:<provider_id>:<model>"``: any LLM the admin configured under an
  OpenAI-API-compatible provider. ``provider_id`` is the identifier returned by
  ``GET /workspaces/current/model-providers`` (for the bundled plugin:
  ``langgenius/openai_api_compatible/openai_api_compatible``).
- ``"ol:<provider_id>:<model>"``: any model configured under an Ollama
  provider (e.g. ``langgenius/ollama/ollama``). The UI lists every configured
  Ollama model, but only ``llm`` models can actually serve text detection.

Only one mode is active at a time, so the mode string doubles as the routing
key (which provider/model to call) and as the storage selector (which
``document_segments`` column to read/write). ``TEXT_ENTITY_FIELDS`` lists every
text-mode column in fallback priority order, so read paths can still show
historical results after the admin switches engines.

Keep this module dependency-free (no DB, no model-runtime imports) so
controllers, Celery tasks and inference code can import it without cycles.
"""

from __future__ import annotations

OPENAI_COMPATIBLE_MODE_PREFIX = "oc:"

OLLAMA_MODE_PREFIX = "ol:"

OPENAI_COMPATIBLE_ENTITY_FIELD = "sensitive_entities_openai"

OLLAMA_ENTITY_FIELD = "sensitive_entities_ollama"

_OPENAI_COMPATIBLE_PROVIDER_LABEL = "OpenAI-API-compatible"

# Column per built-in mode; anything else (legacy/unknown) falls back to the
# RaNER column, matching the historical ``else`` branches.
_ENTITY_FIELDS = {
    "1": "sensitive_entities",
    "2": "sensitive_entities_memprivacy",
    "3": "sensitive_entities_memprivacy_17b",
}

# Every text-mode column in fallback priority order (RaNER first, then the
# bundled MemPrivacy models, then the dynamic LLM columns). Read paths that
# aggregate across a whole dataset use this so switching the active mode does
# not make previously persisted results disappear.
TEXT_ENTITY_FIELDS: tuple[str, ...] = (
    _ENTITY_FIELDS["1"],
    _ENTITY_FIELDS["2"],
    _ENTITY_FIELDS["3"],
    OPENAI_COMPATIBLE_ENTITY_FIELD,
    OLLAMA_ENTITY_FIELD,
)


def is_openai_compatible_mode(mode: str | None) -> bool:
    """Return ``True`` for ``oc:<provider>:<model>`` modes."""
    return bool(mode) and mode.startswith(OPENAI_COMPATIBLE_MODE_PREFIX)


def parse_openai_compatible_mode(mode: str | None) -> tuple[str, str] | None:
    """Split an ``oc:`` mode into ``(provider_id, model)``.

    Returns ``None`` for non-OpenAI modes or malformed values. ``model`` is
    kept verbatim (``split`` with ``maxsplit=2``) because model names may
    contain ``:`` in theory, while provider ids never do.
    """
    if not is_openai_compatible_mode(mode):
        return None
    parts = str(mode).split(":", 2)
    if len(parts) != 3 or not parts[1] or not parts[2]:
        return None
    return parts[1], parts[2]


def is_llm_mode(mode: str | None) -> bool:
    """Return ``True`` when the mode is served by a generative LLM."""
    return mode in {"2", "3"} or is_openai_compatible_mode(mode) or is_ollama_mode(mode)


def is_ollama_mode(mode: str | None) -> bool:
    """Return ``True`` for ``ol:<provider>:<model>`` modes."""
    return bool(mode) and mode.startswith(OLLAMA_MODE_PREFIX)


def parse_ollama_mode(mode: str | None) -> tuple[str, str] | None:
    """Split an ``ol:`` mode into ``(provider_id, model)``.

    Model names often contain ``:`` (``qwen3.5:4b``), hence ``maxsplit=2``.
    """
    if not is_ollama_mode(mode):
        return None
    parts = str(mode).split(":", 2)
    if len(parts) != 3 or not parts[1] or not parts[2]:
        return None
    return parts[1], parts[2]


def resolve_text_entities_field(mode: str | None) -> str:
    """Return the ``document_segments`` column name for ``mode``.

    OpenAI-API-compatible and dynamic Ollama models get their own columns so
    switching between engines (RaNER / MemPrivacy-4B / MemPrivacy-1.7B /
    OpenAI-compatible / Ollama model) never overwrites another engine's
    persisted result set.
    """
    if is_openai_compatible_mode(mode):
        return OPENAI_COMPATIBLE_ENTITY_FIELD
    if is_ollama_mode(mode):
        return OLLAMA_ENTITY_FIELD
    return _ENTITY_FIELDS.get(mode or "1", "sensitive_entities")


def mode_display_label(mode: str | None) -> str:
    """Human-readable mode label used in error messages."""
    parsed = parse_openai_compatible_mode(mode)
    if parsed:
        return f"{_OPENAI_COMPATIBLE_PROVIDER_LABEL} · {parsed[1]}"
    parsed_ollama = parse_ollama_mode(mode)
    if parsed_ollama:
        return f"Ollama · {parsed_ollama[1]}"
    if mode == "2":
        return "Qwen3-4B-MemPrivacy-4B-RL"
    if mode == "3":
        return "Qwen3-1.7B-MemPrivacy-1.7B-RL"
    return "正则+RaNER模型"


def provider_display_name(mode: str | None) -> str:
    """Provider label shown in configuration hints."""
    if is_openai_compatible_mode(mode):
        return _OPENAI_COMPATIBLE_PROVIDER_LABEL
    return "Ollama"
