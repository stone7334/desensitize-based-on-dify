"""Shared image entity detection for masking pipelines.

Single source of the engine-selection logic previously duplicated in the
docx (and, historically, xlsx) maskers: ``"ocr"`` (PP-OCR + text-mode
pipeline) when configured and available, otherwise Qwen2-VL end-to-end.
Both return the project-wide entity schema with ``image_bbox`` coordinates
as consumed by ``internal.image_mask.burn_in.burn_masked_image``.
"""

import logging
from typing import Any

from internal.qwen_vl.qwen_vl_infer import detect_image_sensitive_entities

logger = logging.getLogger(__name__)


def detect_image_entities(img_bytes: bytes, image_url: str, engine: str, mode: str, tenant_id: str) -> Any:
    """Run the same engine selection as the detection pipeline."""
    # Imported lazily so a missing optional paddleocr install never breaks
    # the module import (mirrors the detection pipeline behaviour).
    from internal.paddle_ocr.ocr_infer import (
        detect_image_sensitive_entities_via_ocr,
        is_ocr_available,
    )

    if engine == "ocr" and is_ocr_available():
        return detect_image_sensitive_entities_via_ocr(img_bytes, image_url, mode=mode, tenant_id=tenant_id)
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
