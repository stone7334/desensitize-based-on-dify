"""Ollama-based Qwen2-VL-2B sensitive image detection.

Wraps a direct ``requests.post`` to the local Ollama instance and normalises
the free-form JSON response into the project-wide entity schema so it lands
in the same storage / rendering pipeline as RaNER and MemPrivacy.

Connection info lives in the ``code_dictionary`` table under
``code_type='qwen2vlmodel'``:

    code_name = "qwen2-vl-2b-f16"     # Ollama model name
    code_value = "http://localhost:11434"  # Ollama base URL

A missing entry falls back to the defaults above so a freshly-installed
instance works out of the box.  A single row covers both the model name and
the URL (``code_value`` = URL, ``code_name`` = model name) — the same
two-field trick used by ``ranermodel``.
"""

from __future__ import annotations

import base64
import json
import logging
import re
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, TypedDict

import requests

try:
    import json_repair

    _HAS_JSON_REPAIR = True
except ImportError:  # pragma: no cover - json_repair is listed in requirements
    _HAS_JSON_REPAIR = False
    json_repair = None

_logger = logging.getLogger(__name__)

# Defaults used when the code_dictionary row hasn't been seeded yet.
_DEFAULT_OLLAMA_URL = "http://localhost:11434"
_DEFAULT_MODEL_NAME = "qwen2-vl-2b-f16"

# Ollama request tuning defaults.  num_ctx=8192 matches the Modelfile;
# images are encoded as JPEG before upload so they stay well below the
# window budget.  All four values are overridable via code_dictionary
# (code_type='qwenvlopts', code_name = JSON string).
_DEFAULT_VL_OPTS: dict[str, Any] = {
    "num_ctx": 8192,
    "temperature": 0,
    "top_p": 0.1,
    "seed": 42,
}
_DEFAULT_TIMEOUT = 180  # seconds — Qwen2-VL-2B on CPU is slow

# Directory holding prompt templates.
_PROMPT_DIR = Path(__file__).parent / "prompts"
_PROMPT_FILE = _PROMPT_DIR / "detect.txt"
_DEFAULT_PROMPT_FILE = _PROMPT_DIR / "detect.default.txt"


class ImageEntity(TypedDict, total=False):
    """Entity dict that mirrors the text-mode schema + image-specific fields."""

    entity_text: str
    entity_type: str
    start: int
    end: int
    prob: float | None
    source: str
    image_url: str
    image_bbox: list[float] | None


class ImageInferenceError(Exception):
    """Raised when Ollama is unreachable or returns a malformed response."""


# ---------------------------------------------------------------------------
# Config helpers
# ---------------------------------------------------------------------------


def _get_ollama_config() -> tuple[str, str]:
    """Return (base_url, model_name) — base_url is a hard-coded default;
    model_name is read from ``code_dictionary`` (``code_type='qwen2vlmodel'``)
    so users can swap the model name without restarting the API process.

    ``code_dictionary`` schema (row for ``code_type='qwen2vlmodel'``):
        code_name = "qwen2-vl-2b-f16"  # Ollama model name

    Ollama URL always defaults to localhost:11434 — the code_dictionary
    table has no column long enough for a URL.  Override the hard-coded
    constant ``_DEFAULT_OLLAMA_URL`` below if you need a non-default URL.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    row = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == "qwen2vlmodel"))
    model = (row.code_name or "").strip() if row else ""
    if not model:
        model = _DEFAULT_MODEL_NAME
    return _DEFAULT_OLLAMA_URL, model


def _get_vl_options() -> dict[str, Any]:
    """Return the Ollama ``options`` block for VL inference.

    Reads ``code_type='qwenvlopts'`` from ``code_dictionary`` — ``code_name``
    is a JSON object like ``{"temperature":0,"top_p":0.1,"seed":42,"num_ctx":8192}``.
    Missing keys or a missing row fall back to ``_DEFAULT_VL_OPTS``.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    opts = dict(_DEFAULT_VL_OPTS)
    try:
        row = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == "qwenvlopts"))
        if row and row.code_name:
            parsed = json.loads(row.code_name)
            if isinstance(parsed, dict):
                for key in opts:
                    if key in parsed:
                        opts[key] = type(opts[key])(parsed[key])
    except Exception as exc:
        _logger.warning(
            "Failed to read qwenvlopts from code_dictionary, using defaults: %s",
            exc,
        )
    return opts


# ---------------------------------------------------------------------------
# Prompt
# ---------------------------------------------------------------------------


def _load_prompt() -> str:
    prompt_path = _PROMPT_FILE
    try:
        return prompt_path.read_text(encoding="utf-8").strip()
    except OSError:
        _logger.warning("Qwen2-VL prompt file missing at %s; using inline fallback", prompt_path)
        return "检测这张图片中的敏感个人信息或企业机密内容，返回严格 JSON。"


def get_detection_prompt_files() -> tuple[str, str]:
    """Return ``(current, default)`` prompt texts for the console API.

    ``current`` is the live ``detect.txt`` used by :func:`_load_prompt`;
    ``default`` is the factory backup ``detect.default.txt`` backing the
    console "reset to default" action. Both read fresh from disk so callers
    always observe the latest saved state.

    Raises:
        OSError: when either prompt file is missing/unreadable; the console
            controller translates this into a 404 response.
    """
    current = _PROMPT_FILE.read_text(encoding="utf-8")
    default = _DEFAULT_PROMPT_FILE.read_text(encoding="utf-8")
    return current.strip(), default.strip()


def save_detection_prompt_file(content: str) -> None:
    """Persist an edited detection prompt back to ``detect.txt``.

    Direct overwrite; :func:`_load_prompt` re-reads the file on every
    inference call, so a saved prompt takes effect without a process
    restart. The caller (console controller) is responsible for validating
    ``content`` (non-empty, length cap) before invoking this.
    """
    _PROMPT_FILE.write_text(content, encoding="utf-8")


# ---------------------------------------------------------------------------
# Response parsing
# ---------------------------------------------------------------------------

_JSON_OBJECT_RE = re.compile(r"\{[\s\S]*\}")


def _parse_response(raw: str) -> dict[str, Any]:
    """Parse Ollama's free-form text into a structured dict.

    The model is told to return pure JSON but occasionally wraps it in
    prose or Markdown code fences.  We try three strategies:

    1. ``json_repair`` on the full text (handles stray commas / unquoted keys).
    2. Find the first ``{...}`` block and parse that.
    3. If both fail, return an empty ``{"has_sensitive": false}`` dict so the
       caller can gracefully produce zero entities.
    """
    if _HAS_JSON_REPAIR:
        try:
            repaired = json_repair.repair_json(raw, return_objects=True)
            if isinstance(repaired, dict):
                return repaired
        except Exception as exc:
            _logger.warning("json_repair failed for Qwen2-VL output: %s", exc)

    match = _JSON_OBJECT_RE.search(raw)
    if match:
        try:
            return json.loads(match.group())
        except json.JSONDecodeError as exc:
            _logger.warning("JSON parse failed on extracted block: %s (block=%r)", exc, match.group()[:120])

    _logger.warning("Could not parse Qwen2-VL response as JSON: %r", raw[:200])
    return {"has_sensitive": False, "items": []}


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def detect_image_sensitive_entities(
    image_bytes: bytes,
    image_url: str,
    *,
    ollama_url: str | None = None,
    model_name: str | None = None,
) -> list[ImageEntity]:
    """Call the Qwen2-VL-2B model via Ollama and normalise entities.

    Args:
        image_bytes: Raw image bytes.  Will be base64-encoded for Ollama.
        image_url: The ``/files/.../file-preview`` URL this image came from.
            Echoed back into every entity so the frontend can match entities
            to their source image.
        ollama_url: Override Ollama base URL (defaults to code_dictionary).
        model_name: Override Ollama model name (defaults to code_dictionary).

    Returns:
        A list of entity dicts; empty list when the model found nothing or
        when the response was unparseable.  **Does not raise** on Ollama
        errors — a failing image is silently skipped so one bad chunk does
        not abort the whole document detection run.
    """
    prompt = _load_prompt()
    url = ollama_url or _DEFAULT_OLLAMA_URL
    model = model_name or _DEFAULT_MODEL_NAME

    # Lazily read from DB on first call if the caller didn't override.
    if ollama_url is None or model_name is None:
        try:
            cfg_url, cfg_model = _get_ollama_config()
            url = ollama_url or cfg_url
            model = model_name or cfg_model
        except Exception as exc:
            _logger.warning(
                "Failed to read qwen2vlmodel from code_dictionary, using in-memory defaults (%s, %s): %s",
                _DEFAULT_OLLAMA_URL,
                _DEFAULT_MODEL_NAME,
                exc,
            )

    payload = {
        "model": model,
        "prompt": prompt,
        "images": [base64.b64encode(image_bytes).decode("ascii")],
        "stream": False,
        "options": _get_vl_options(),
    }

    started = time.perf_counter()
    try:
        resp = requests.post(
            f"{url.rstrip('/')}/api/generate",
            json=payload,
            timeout=_DEFAULT_TIMEOUT,
        )
        resp.raise_for_status()
    except requests.RequestException as exc:
        _logger.warning("Ollama request failed for Qwen2-VL: %s", exc)
        return []

    try:
        data = resp.json()
    except json.JSONDecodeError:
        _logger.warning("Ollama returned non-JSON body for Qwen2-VL")
        return []

    raw_text = data.get("response", "")
    latency_s = time.perf_counter() - started
    _logger.info(
        "Qwen2-VL inference done in %.1fs (model=%s, image_url=%s)",
        latency_s,
        model,
        image_url,
    )

    parsed = _parse_response(raw_text)
    if not parsed.get("has_sensitive") and not parsed.get("items"):
        return []

    entities: list[ImageEntity] = []
    for item in parsed.get("items", []) or []:
        if not isinstance(item, dict):
            continue
        raw_value = str(item.get("value") or item.get("text") or "").strip()
        if not raw_value:
            continue

        bbox = item.get("bbox")
        normalised_bbox: list[float] | None = None
        if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
            try:
                normalised_bbox = [float(bbox[i]) for i in range(4)]
                # Defensive: reject whole-image boxes (no localisation) so
                # the frontend overlay doesn't cover the entire image.
                if normalised_bbox == [0.0, 0.0, 1000.0, 1000.0]:
                    normalised_bbox = None
            except (TypeError, ValueError):
                normalised_bbox = None

        try:
            prob = float(item.get("confidence", 0.0))
        except (TypeError, ValueError):
            prob = None

        entities.append(
            {
                "entity_text": raw_value,
                "entity_type": str(item.get("type") or item.get("label") or "其他"),
                "start": -1,
                "end": -1,
                "prob": prob,
                "source": "qwen2-vl",
                "image_url": image_url,
                "image_bbox": normalised_bbox,
            }
        )

    return entities


# ---------------------------------------------------------------------------
# Metadata helper
# ---------------------------------------------------------------------------


def collect_image_metadata(
    image_bytes: bytes,
    image_url: str,
    latency_s: float,
    entities: list[ImageEntity],
) -> dict[str, Any]:
    """Return a ``detection_token_usage``-style metadata dict for image
    detection so the calling code can write it into
    ``DocumentSegment.detection_token_usage`` keyed by mode ``"image"``
    (parallel to modes "1"/"2"/"3").
    """
    return {
        "latency": round(latency_s, 3),
        "entity_count": len(entities),
        "image_bytes": len(image_bytes),
        "image_url": image_url,
        "detected_at": datetime.now(UTC).isoformat(),
    }
