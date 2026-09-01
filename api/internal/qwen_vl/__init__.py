"""Qwen2-VL vision-language model integration for document image sensitive
information detection.

Purpose
-------
Detect privacy-sensitive information in images embedded inside document
segments. The module wraps a direct Ollama HTTP call to the locally-hosted
``qwen2-vl-2b-f16`` model (via ``Modelfile`` with ``ADAPTER`` vision encoder),
parses the structured JSON the model returns, and normalizes the output to
the same entity schema used by RaNER and MemPrivacy so the existing
rendering pipeline works without modification.

Architectural note
------------------
Unlike MemPrivacy (which is routed through Dify's ``ModelManager``), this
module talks to Ollama directly over ``http://localhost:11434/api/generate``.
Ollama provider support for ``image_text_to_text`` model types is still
immature, so we bypass Dify's provider layer. Connection URL and model name
live in ``code_dictionary`` (``code_type='qwen2vlmodel'``) for runtime
configuration — no hard-coded values in this file.

Key invariants
--------------
- **Ollama must be running** on the configured URL with a model that has
  vision capabilities (check via ``ollama show <name>`` for the
  ``Capabilities.vision`` line). A missing or mis-configured model raises
  ``ConnectionError`` from ``requests.post``, which the caller is expected
  to catch and log.
- **No text offset support**: entities produced here have ``start=-1`` and
  ``end=-1`` — there is no character offset on an image. The frontend
  distinguishes image entities from text entities by ``source=='qwen2-vl'``
  or ``start===-1``.
- **JSON is free-form**: the model is prompted to return valid JSON but no
  schema enforcement happens on the Ollama side. ``json_repair`` is used
  to be robust against stray characters, extra commas, or trailing prose.
- **Image size limit**: Ollama has no hard byte limit, but sending very
  large images (>20MB) causes OOM or timeouts. The caller is responsible for
  reasonable pre-processing (the PDF/Word extractors store compressed
  PNG/JPEG via pypdfium2 / python-docx, which usually lands under 5MB).
"""

from .qwen_vl_infer import detect_image_sensitive_entities  # noqa: F401
