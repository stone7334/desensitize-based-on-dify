"""Shared image entity detection for masking pipelines.

Single source of the engine-selection logic used by both the detection
pipeline and every masking pipeline. Supported ``engine`` values (stored in
``code_dictionary.imgdetectengine``):

- ``"ocr"``: PP-OCR + text-mode pipeline (when paddleocr is available)
- ``"vl"``: legacy local Ollama Qwen2-VL (``code_dictionary.qwen2vlmodel``)
- ``"ol:<provider>:<model>"``: a model configured under an Ollama provider
- ``"oc:<provider>:<model>"``: a multimodal LLM under an OpenAI-API-compatible
  provider

All return the project-wide entity schema with ``image_bbox`` coordinates as
consumed by ``internal.image_mask.burn_in.burn_masked_image``.

When an ``"ocr"`` setting cannot actually run (paddleocr missing) the call
falls back to the legacy Qwen2-VL path; :func:`resolve_effective_image_engine`
exposes that mapping so callers can record the engine that really ran.
:func:`collect_image_engine_usage` lets the masking task worker persist that
value per task-file row without threading a parameter through every masker.
"""

import contextvars
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from internal.memprivacy.mode_utils import parse_ollama_mode, parse_openai_compatible_mode
from internal.qwen_vl.qwen_vl_infer import (
    detect_image_sensitive_entities,
    detect_image_sensitive_entities_via_openai_compatible,
)

logger = logging.getLogger(__name__)

# Per-context list of effective image-engine values actually used by
# ``detect_image_entities`` calls. Maskers resolve the engine independently,
# so a ContextVar keeps the collector out of their signatures.
_image_engine_sink: contextvars.ContextVar[list[str] | None] = contextvars.ContextVar(
    "_image_engine_sink", default=None
)


@contextmanager
def collect_image_engine_usage() -> Iterator[list[str]]:
    """Collect the effective engine of every image detection call in this context.

    Yields a list appended with one engine string per ``detect_image_entities``
    call (empty when the masked file never ran image detection — e.g. plain
    text files). With no active collector the detection path is unchanged.
    """
    sink: list[str] = []
    token = _image_engine_sink.set(sink)
    try:
        yield sink
    finally:
        _image_engine_sink.reset(token)


def resolve_effective_image_engine(engine: str | None) -> str:
    """Return the engine string :func:`detect_image_entities` actually runs.

    Blank/``None`` normalises to the legacy Qwen2-VL path (``"vl"``); an
    ``"ocr"`` setting whose paddleocr install is unavailable also resolves to
    ``"vl"`` because the detection branches fall back to Qwen2-VL.
    """
    effective = (engine or "").strip() or "vl"
    if effective == "ocr":
        try:
            from internal.paddle_ocr.ocr_infer import is_ocr_available

            if not is_ocr_available():
                return "vl"
        except Exception:
            logger.warning("Failed to probe paddleocr availability, assuming unavailable")
            return "vl"
    return effective


def record_image_engine_usage(engine: str) -> None:
    """Explicitly record ``engine`` as having run image detection in this context.

    Some pipelines pin a fixed image model and call the OCR module directly
    instead of :func:`detect_image_entities` — e.g. video 画面文字检测 always
    uses PP-OCR. They call this so ``collect_image_engine_usage`` still reports
    the engine for the task-file row badge.
    """
    sink = _image_engine_sink.get()
    if sink is not None:
        sink.append(engine)


def _resolve_ollama_connection(tenant_id: str, provider: str, model: str) -> tuple[str, str]:
    """Return ``(base_url, api_key)`` for an Ollama provider/model credential."""
    base_url = ""
    api_key = ""
    try:
        from graphon.model_runtime.entities.model_entities import ModelType
        from services.model_provider_service import ModelProviderService

        service = ModelProviderService()
        try:
            credential = service.get_model_credential(
                tenant_id=tenant_id,
                provider=provider,
                model_type=ModelType.LLM.value,
                model=model,
                credential_id=None,
            )
            credentials = (credential or {}).get("credentials") or {}
            base_url = credentials.get("base_url") or credentials.get("api_base_url") or ""
            api_key = credentials.get("api_key") or ""
        except Exception:
            logger.exception(
                "Failed to read Ollama model credential (provider=%s, model=%s)", provider, model
            )

        if not base_url:
            provider_credentials = service.get_provider_credential(tenant_id=tenant_id, provider=provider) or {}
            base_url = provider_credentials.get("base_url") or provider_credentials.get("api_base_url") or ""
            api_key = api_key or provider_credentials.get("api_key") or ""
    except Exception:
        logger.exception("Failed to resolve Ollama provider %s", provider)
    return (
        base_url.strip() if isinstance(base_url, str) else "",
        api_key.strip() if isinstance(api_key, str) else "",
    )


def detect_image_entities(img_bytes: bytes, image_url: str, engine: str, mode: str, tenant_id: str) -> Any:
    """Run the same engine selection as the detection pipeline."""
    effective = resolve_effective_image_engine(engine)
    sink = _image_engine_sink.get()
    if sink is not None:
        sink.append(effective)

    if effective == "ocr":
        # Imported lazily so a missing optional paddleocr install never breaks
        # the module import (mirrors the detection pipeline behaviour).
        from internal.paddle_ocr.ocr_infer import detect_image_sensitive_entities_via_ocr

        return detect_image_sensitive_entities_via_ocr(img_bytes, image_url, mode=mode, tenant_id=tenant_id)

    ollama_parsed = parse_ollama_mode(effective)
    if ollama_parsed:
        provider, model = ollama_parsed
        base_url, api_key = _resolve_ollama_connection(tenant_id, provider, model)
        return detect_image_sensitive_entities(
            img_bytes,
            image_url,
            ollama_url=base_url or None,
            model_name=model,
            api_key=api_key or None,
        )

    openai_parsed = parse_openai_compatible_mode(effective)
    if openai_parsed:
        provider, model = openai_parsed
        return detect_image_sensitive_entities_via_openai_compatible(
            img_bytes, image_url, provider, model, tenant_id
        )

    return detect_image_sensitive_entities(img_bytes, image_url)


def get_image_engine() -> str | None:
    """Read the configured image detection engine (same source as detection)."""
    try:
        # Shared with the detection pipeline (controller-level helper).
        from controllers.console.raner.ner import get_image_detection_engine

        return get_image_detection_engine()
    except Exception:
        logger.warning("Failed to read image detection engine, falling back to Qwen2-VL")
        return None
