"""Paint sensitive-info masks directly into image pixels (masked copies).

Purpose
-------
Generate a "burned" copy of a detected image where the sensitive regions are
painted into the pixels themselves (blackout rectangles or translucent
highlight polygons), instead of relying on the frontend SVG overlay.  The
original ``UploadFile`` is never modified — the masked copy is stored under a
dedicated key namespace (``image_mask/<upload_file_id>_<mask_mode>.png``).

Burning happens in the detection paths only (Celery
``run_document_detection_task`` and the legacy sync
``_detect_and_persist_segments`` pre-burn right after entities are
persisted); the view endpoint serves cache reads exclusively via
:func:`load_cached_masked_image` and never burns on demand.

Cross-links
-----------
- Entity/bbox schema comes from ``internal.paddle_ocr.ocr_infer`` /
  ``internal.qwen_vl.qwen_vl_infer`` (0-1000 normalised coordinates).
- Entity colours and masking rules intentionally mirror the frontend
  ``web/app/components/base/image-gallery/bbox-utils.ts`` (ENTITY_COLORS,
  ``bboxToPolygon`` full-image filter, ``pickMaskRects`` char-level rules) so
  a burned copy looks exactly like the overlay the user is replacing.
- The signed endpoint serving these copies lives in
  ``controllers/files/image_preview.py`` (GET /files/<uuid>/masked-image),
  reusing the same HMAC signed-URL mechanism as file-preview because the
  markdown ``<img>`` tag sends no Authorization header.

Key invariants
--------------
- **Coordinate space**: masks are computed on the image **decoded without
  EXIF-orientation correction**.  PaddleOCR decodes via OpenCV (ignoring
  EXIF) and its 0-1000 normalised bboxes are expressed in that space; PIL's
  ``Image.open`` also ignores EXIF unless ``exif_transpose`` is called, so
  the raw decode keeps both worlds aligned.  Do NOT "fix" this with
  ``exif_transpose`` — rotated-phone photos would get shifted masks.
- **Mask mode staleness**: the storage key carries the mask mode, so
  switching the global ``imgmaskmode`` dictionary simply misses the cache and
  re-burns on the next view — no re-detection required.
- **Invalidation**: re-detection and detection-result clearing must call
  :func:`delete_masked_copies` so stale copies never outlive their entities.
- **Engine scope**: only the *currently selected* image-detection engine's
  entities are burned (mirrors
  ``controllers/console/datasets/datasets_segments.py::_resolve_sensitive_entities``),
  keeping the burned copy consistent with what the frontend would overlay.
- Failures never propagate to callers that use this module as a cache layer —
  a missing/broken copy must degrade to 404 (frontend shows an error
  placeholder and does NOT fall back to the original image), not raise.
"""

import io
import logging
import re

from PIL import Image, ImageDraw
from sqlalchemy import select

from extensions.ext_storage import storage
from models.code_dictionary import CodeDictionary

logger = logging.getLogger(__name__)

# Same pattern as ner.py::_FILE_PREVIEW_URL_RE — extracts the UploadFile id
# from Dify file-preview URLs (which may carry signature query params).
_FILE_PREVIEW_URL_RE = re.compile(r"/files/([0-9a-f-]{36})/file-preview")

MASK_MODES = ("highlight", "blackout")
DEFAULT_MASK_MODE = "highlight"

# 0-1000 normalised bbox coordinate space (same constant as ocr_infer).
_BBOX_NORM = 1000.0

# Full-image guard, mirroring the frontend bboxToPolygon: VL 2B sometimes
# returns one document-level bbox for every field; painting it would black
# out the entire image.
_FULL_IMAGE_EPS = 1.0

# Highlight style, matching the frontend overlay: 3px stroke (non-scaling in
# the SVG overlay means 3 real pixels) and fill alpha 0x22 (~13%).
_HIGHLIGHT_STROKE_WIDTH = 3
_HIGHLIGHT_FILL_ALPHA = 0x22

# Entity type → colour.  Copied from the frontend
# bbox-utils.ts ENTITY_COLORS so burned highlight borders match the overlay.
ENTITY_COLORS: dict[str, str] = {
    "人名": "#5b21b6",
    "组织机构": "#15803d",
    "地名": "#c2410c",
    "手机号码": "#1d4ed8",
    "身份证号": "#b91c1c",
    "银行卡号": "#be185d",
    "IP地址": "#0e7490",
    "邮箱": "#4338ca",
    "医疗健康": "#991b1b",
    "密码": "#1f2937",
    "验证码": "#7c2d12",
    "令牌": "#374151",
    "API密钥": "#581c87",
    "其他": "#78350f",
}
_DEFAULT_COLOR = "#78350f"


def get_entity_color(entity_type: str) -> str:
    return ENTITY_COLORS.get(entity_type, _DEFAULT_COLOR)


def get_mask_mode() -> str:
    """Read the global mask-mode selector from the ``imgmaskmode`` dictionary.

    Same dictionary the settings page and the frontend overlay read
    (``bbox-utils.ts::useMaskMode``).  No row / unknown value ⇒
    ``"highlight"``.
    """
    try:
        from extensions.ext_database import db

        entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == "imgmaskmode"))
    except Exception:
        logger.exception("failed to read imgmaskmode dictionary")
        return DEFAULT_MASK_MODE
    if not entry:
        return DEFAULT_MASK_MODE
    value = (entry.code_name or "").strip().lower()
    return value if value in MASK_MODES else DEFAULT_MASK_MODE


def masked_storage_key(upload_file_id: str, mask_mode: str) -> str:
    """Storage key of the burned copy for one source image + mask mode.

    The mode is part of the key so switching the global mask mode can never
    serve a stale copy: the new mode misses the cache and re-burns.
    """
    return f"image_mask/{upload_file_id}_{mask_mode}.png"


def _entity_polygon(entity: dict) -> list[list[float]] | None:
    """Extract the drawable polygon (image coords) from one entity.

    Returns ``None`` when the entity has no usable bbox: malformed data or a
    full-image frame (same guard as the frontend ``bboxToPolygon``).
    """
    bbox = entity.get("image_bbox")
    if not isinstance(bbox, list) or len(bbox) != 4:
        return None

    if all(isinstance(p, (int, float)) for p in bbox):
        x1, y1, x2, y2 = bbox
        if x2 <= x1 or y2 <= y1:
            return None
        if x1 <= 0 and y1 <= 0 and x2 >= _BBOX_NORM - _FULL_IMAGE_EPS and y2 >= _BBOX_NORM - _FULL_IMAGE_EPS:
            return None
        return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]

    if all(isinstance(p, (list, tuple)) and len(p) == 2 for p in bbox):
        return [list(p) for p in bbox]  # type: ignore[arg-type]

    return None


def load_mask_char_rules() -> dict[str, str | None]:
    """Load per-type blackout char-range rules from ``memprivacy_scope_types``.

    Returns two lookups in one dict keyed by lookup key:
      - ``code:<code>``    → rule string (canonical, rename-proof)
      - ``zh:<label_zh>``  → rule string (fallback for entities without a
        ``code`` field: regex-rule entities, pre-scope-table data)
      - ``zh:<alias>``     → rule string (entities may carry a detection-time
        alias as ``entity_type`` — e.g. P301 is stored as「证件号码」but the
        OCR/regex pipeline emits「身份证号」, which is one of its aliases)

    A missing / empty rule means "mask every character" (historical default).
    Failures degrade to an empty dict so burning still works with the default.
    """
    try:
        from extensions.ext_database import db
        from models.memprivacy_scope_type import MemprivacyScopeType

        rows = db.session.query(
            MemprivacyScopeType.code,
            MemprivacyScopeType.label_zh,
            MemprivacyScopeType.aliases,
            MemprivacyScopeType.mask_char_rule,
        ).all()
        rules: dict[str, str | None] = {}
        for code, label_zh, aliases, rule in rows:
            rules[f"code:{code}"] = rule
            if label_zh:
                rules[f"zh:{label_zh}"] = rule
            for alias in (aliases or "").replace("\n", ",").split(","):
                alias = alias.strip()
                if alias:
                    # setdefault: an alias never clobbers a label_zh (or an
                    # earlier alias) already registered under the same key.
                    rules.setdefault(f"zh:{alias}", rule)
        return rules
    except Exception:
        logger.exception("failed to load mask_char_rule from memprivacy_scope_types")
        return {}


def parse_mask_char_rule(rule: str | None) -> tuple[int, int | None] | None:
    """Parse a ``"start,end"`` char-range rule into 1-based inclusive indexes.

    ``"-4,-1"`` → last 4 characters; ``"2,"`` → from the 2nd through the last;
    ``None``/empty/malformed → ``None`` (mask every character, the default).
    """
    if not rule or not rule.strip():
        return None
    parts = rule.strip().split(",")
    if len(parts) != 2:
        return None
    try:
        start = int(parts[0].strip())
    except ValueError:
        return None
    if start == 0:
        return None
    end_str = parts[1].strip()
    if not end_str:
        return (start, None)
    try:
        end = int(end_str)
    except ValueError:
        return None
    if end == 0:
        return (start, None)
    return (start, end)


def _char_mask_rects(entity: dict, char_rules: dict[str, str | None] | None = None) -> list[list[float]] | None:
    """Char-level mask rectangles.

    ``image_char_bboxes`` is one axis-aligned ``[x1, y1, x2, y2]`` (0-1000)
    per character of ``entity_text``.  The character range comes from the
    type's configurable ``mask_char_rule`` (settings UI → type edit modal),
    looked up by ``code`` first (rename-proof) then by Chinese
    ``entity_type`` (regex entities / pre-scope-table data).  No rule → mask
    every matched character (the historical default).  Returns ``None`` when
    the entity has no char data or the configured range selects nothing —
    the caller falls back to filling the whole polygon (fail-closed).

    The returned rectangles are **merged** into one contiguous block and
    slightly padded on both ends so OCR-char-box boundary gaps don't leave
    visible edges of the underlying character exposed:

    * Left edge of the first selected box → midpoint between it and the
      preceding unselected box, or unchanged when selection starts at the
      first character.
    * Right edge of the last selected box → midpoint between it and the
      following unselected box, or all the way to ``image_bbox.x2`` when
      the selection reaches the final character (OCR char boxes are often
      narrower than the containing bbox on the trailing side).
    * Vertical edges come from the entity's ``image_bbox`` so the mask
      spans the full character height regardless of OCR y-coordinate drift.
    """
    chars = entity.get("image_char_bboxes")
    if not isinstance(chars, list) or not chars:
        return None
    rects = [list(c) for c in chars if isinstance(c, (list, tuple)) and len(c) == 4]
    if not rects:
        return None

    # Entity-level bbox (used to clamp the merged mask to full character
    # height and to extend the trailing edge when selection reaches the end).
    bbox = entity.get("image_bbox")
    bbox_x1 = min(p[0] for p in bbox) if bbox else None
    bbox_y1 = min(p[1] for p in bbox) if bbox else None
    bbox_x2 = max(p[0] for p in bbox) if bbox else None
    bbox_y2 = max(p[1] for p in bbox) if bbox else None

    span: tuple[int, int | None] | None = None
    if char_rules:
        code = entity.get("code")
        etype = entity.get("entity_type")
        rule = char_rules.get(f"code:{code}") if code else None
        if rule is None and etype:
            rule = char_rules.get(f"zh:{etype}")
        span = parse_mask_char_rule(rule)

    n = len(rects)
    if span is None:
        # Default: mask every char, merge + pad as below.
        lo, hi = 0, n
    else:
        start, end = span
        lo = (start - 1) if start > 0 else (n + start)
        hi = (end if end > 0 else (n + end + 1)) if end is not None else n
        lo = max(0, lo)
        hi = max(0, hi)

    if lo >= hi:
        # Configured range selects nothing → fail closed: mask the whole entity.
        return [rects[0]] if rects else None

    selected = rects[lo:hi]

    # Merge the selected slice into one contiguous rectangle.  OCR char boxes
    # are already edge-to-edge (prev.x2 == next.x1), so a simple bounding-box
    # merge covers every selected pixel.
    sel_x1 = min(r[0] for r in selected)
    sel_x2 = max(r[2] for r in selected)

    # Pad the left edge: midpoint between selected[0] and the preceding
    # unselected char box, or leave unchanged when we start at index 0.
    if lo > 0:
        prev = rects[lo - 1]
        sel_x1 = (prev[2] + sel_x1) / 2.0

    # Pad the right edge: midpoint between selected[-1] and the following
    # unselected char box.  When the selection reaches the trailing end,
    # extend all the way to bbox.x2 — OCR char boxes are often narrower than
    # the containing polygon on the right (10-15 normalised units is common).
    if hi < n:
        nxt = rects[hi]
        sel_x2 = (sel_x2 + nxt[0]) / 2.0
    elif bbox_x2 is not None:
        sel_x2 = max(sel_x2, bbox_x2)

    # Vertical bounds: use the entity-level bbox so the mask spans the full
    # character height even when OCR y-coordinates are off by a few units.
    if bbox_y1 is not None and bbox_y2 is not None:
        sel_y1, sel_y2 = bbox_y1, bbox_y2
    else:
        sel_y1 = min(r[1] for r in selected)
        sel_y2 = max(r[3] for r in selected)

    return [[sel_x1, sel_y1, sel_x2, sel_y2]]


def burn_masked_image(
    img_bytes: bytes,
    entities: list[dict],
    mask_mode: str,
    char_rules: dict[str, str | None] | None = None,
) -> bytes | None:
    """Paint the mask for ``entities`` onto an in-memory copy of the image.

    Args:
        img_bytes: Raw bytes of the original image (from
            ``storage.load(upload_file.key)``).  Must be tenant-checked
            upstream; this function does not re-verify access.
        entities: Entity dicts as stored in
            ``DocumentSegment.sensitive_entities_image`` (see
            ``ocr_infer.detect_image_sensitive_entities_via_ocr`` for the
            schema).  Only the current engine's entities should be passed.
        mask_mode: ``"blackout"`` (opaque blocks) or ``"highlight"``
            (coloured translucent polygons).
        char_rules: Per-type blackout char-range rules from
            :func:`load_mask_char_rules` (settings-configurable).  ``None``
            or missing keys mean "mask every character" (the default).

    Returns:
        PNG bytes of the masked copy, or ``None`` when the image cannot be
        decoded or no entity carries a usable bbox.
    """
    if not img_bytes:
        return None
    try:
        img = Image.open(io.BytesIO(img_bytes))
        img.load()
    except Exception:
        logger.exception("cannot decode image for mask burning")
        return None

    # Deliberately NO exif_transpose here — see module docstring invariant.
    width, height = img.size
    if width <= 0 or height <= 0:
        return None

    def to_px(v: float, total: int) -> float:
        return max(0.0, min(float(total), v / _BBOX_NORM * total))

    # Work on an RGBA canvas so translucent highlight fills composite
    # correctly; blackout rectangles are simply alpha-255 black.
    rgba = img.convert("RGBA")
    overlay = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    drew_anything = False
    for entity in entities:
        if mask_mode == "blackout":
            rects = _char_mask_rects(entity, char_rules)
            if rects is not None:
                for r in rects:
                    x1, y1, x2, y2 = r
                    px1, py1 = to_px(x1, width), to_px(y1, height)
                    px2, py2 = to_px(x2, width), to_px(y2, height)
                    if px2 <= px1 or py2 <= py1:
                        continue
                    draw.rectangle(
                        (px1, py1, px2, py2),
                        fill=(0, 0, 0, 255),
                    )
                    drew_anything = True
                continue

            polygon = _entity_polygon(entity)
            if polygon is None:
                continue
            pts = [(to_px(x, width), to_px(y, height)) for x, y in polygon]
            draw.polygon(pts, fill=(0, 0, 0, 255))
            drew_anything = True
        else:
            polygon = _entity_polygon(entity)
            if polygon is None:
                continue
            color = get_entity_color(entity.get("entity_type", ""))
            r, g, b = int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)
            pts = [(to_px(x, width), to_px(y, height)) for x, y in polygon]
            draw.polygon(pts, fill=(r, g, b, _HIGHLIGHT_FILL_ALPHA))
            draw.line(
                [*pts, pts[0]],
                fill=(r, g, b, 255),
                width=_HIGHLIGHT_STROKE_WIDTH,
                joint="curve",
            )
            drew_anything = True

    if not drew_anything:
        return None

    composited = Image.alpha_composite(rgba, overlay).convert("RGB")
    buf = io.BytesIO()
    composited.save(buf, format="PNG")
    return buf.getvalue()


def collect_entities_for_image(upload_file_id: str, tenant_id: str) -> list[dict]:
    """Gather the current engine's entities that belong to one image.

    Scans the tenant's segments whose ``sensitive_entities_image`` is set and
    picks the entities whose ``image_url`` points at ``upload_file_id`` —
    restricted to the *currently selected* image-detection engine so a burned
    copy never mixes results from two engines (same semantics as
    ``_resolve_sensitive_entities`` in datasets_segments.py).

    The number of matching rows equals "segments with image detections", which
    is small in practice; the result is cached by the caller via storage.
    """
    # Lazy import to avoid a circular import (ner.py imports this module).
    from controllers.console.raner.ner import (
        ENGINE_TO_SOURCE_KEY,
        get_image_detection_engine,
    )
    from models.dataset import DocumentSegment

    engine = get_image_detection_engine()
    source_key = ENGINE_TO_SOURCE_KEY.get(engine, engine)

    matched: list[dict] = []
    try:
        from extensions.ext_database import db

        rows = db.session.scalars(
            select(DocumentSegment).where(
                DocumentSegment.tenant_id == tenant_id,
                DocumentSegment.sensitive_entities_image.is_not(None),
            )
        ).all()
    except Exception:
        logger.exception("failed to query segments for masked image %s", upload_file_id)
        return []

    for seg in rows:
        raw = seg.sensitive_entities_image
        if not isinstance(raw, dict):
            continue
        for ent in raw.get(source_key) or []:
            if not isinstance(ent, dict):
                continue
            image_url = ent.get("image_url") or ""
            m = _FILE_PREVIEW_URL_RE.search(image_url)
            if m and m.group(1) == upload_file_id:
                matched.append(ent)
    return matched


def _get_upload_file_checked(upload_file_id: str, tenant_id: str):
    """Load the ``UploadFile`` row with tenant isolation (mirrors
    ``ner.py::_resolve_image_to_storage_key`` without the URL round-trip).

    Returns ``None`` when the row is missing or belongs to another tenant —
    callers must treat that as "not found" BEFORE any cache probe, so one
    tenant can never read another tenant's burned copy.
    """
    from extensions.ext_database import db
    from models.model import UploadFile

    try:
        upload_file = db.session.get(UploadFile, upload_file_id)
    except Exception:
        logger.exception("DB error loading UploadFile %s", upload_file_id)
        return None
    if not upload_file:
        return None
    if upload_file.tenant_id and str(upload_file.tenant_id) != tenant_id:
        logger.warning("tenant mismatch for masked image %s", upload_file_id)
        return None
    return upload_file


def load_cached_masked_image(upload_file_id: str, tenant_id: str) -> bytes | None:
    """Return the already-burned copy for one image — cache reads ONLY.

    Serves the view path (``GET /files/<uuid>/masked-image``).  Burning is
    deliberately NOT done here: copies are produced by the detection paths
    (Celery ``run_document_detection_task`` and the legacy sync
    ``_detect_and_persist_segments``) right after entities are written, so a
    page view can never pay the 1–3s burn cost.  Flow:

      1. Tenant-checked ``UploadFile`` lookup — foreign-tenant or unknown ids
         answer ``None`` before any storage access.
      2. Cache probe for the current mask mode.
      3. Miss: fall back to the other mode's cached copy, else ``None`` — the
         caller answers 404 and the frontend shows the error placeholder
         (never the original image).
    """
    upload_file = _get_upload_file_checked(upload_file_id, tenant_id)
    if not upload_file:
        return None

    mode = get_mask_mode()
    key = masked_storage_key(upload_file_id, mode)

    try:
        if storage.exists(key):
            data = storage.load(key, stream=False)
            if isinstance(data, bytes) and data:
                return data
    except Exception:
        logger.exception("failed to load cached masked image %s", key)

    return _fallback_copy(upload_file_id, mode)


def get_or_burn_masked_image(upload_file_id: str, tenant_id: str) -> bytes | None:
    """Return the burned copy for one image, generating and caching it on miss.

    Detection-side helper ONLY (pre-burn after entities are persisted) — the
    view path must use :func:`load_cached_masked_image`, which never burns.

    Flow:
      1. Tenant-checked ``UploadFile`` lookup — a foreign-tenant or unknown
         id answers ``None`` immediately (before the cache probe, so cached
         copies can never leak across tenants).
      2. Cache probe for the *current* mask mode → hit returns immediately.
      3. Miss: collect the current engine's entities for the image from the
         DB, load the original bytes, burn, persist the copy, return it.
      4. No entities / burn failure: fall back to the *other* mode's cached
         copy (covers a mask-mode switch right after a decode failure), then
         ``None`` — the caller must answer 404 so the frontend shows an error
         placeholder (not the original image).

    Concurrency note: two simultaneous cold requests may both burn and both
    ``storage.save``; the writes are idempotent (same output) so no lock is
    needed.
    """
    upload_file = _get_upload_file_checked(upload_file_id, tenant_id)
    if not upload_file:
        return None

    mode = get_mask_mode()
    key = masked_storage_key(upload_file_id, mode)

    try:
        if storage.exists(key):
            data = storage.load(key, stream=False)
            if isinstance(data, bytes) and data:
                return data
    except Exception:
        logger.exception("failed to load cached masked image %s", key)

    entities = collect_entities_for_image(upload_file_id, tenant_id)
    if not entities:
        return _fallback_copy(upload_file_id, mode)

    try:
        raw = storage.load(upload_file.key, stream=False)
    except Exception:
        logger.exception("storage.load failed for key %s", upload_file.key)
        raw = None
    if isinstance(raw, bytes):
        original: bytes = raw
    elif raw is None:
        original = b""
    else:
        # Defensive: some storage backends might return a file-like object.
        try:
            original = raw.read()
        except Exception:
            original = b""
    if not original:
        return _fallback_copy(upload_file_id, mode)

    try:
        png = burn_masked_image(original, entities, mode, char_rules=load_mask_char_rules())
    except Exception:
        logger.exception("mask burning failed for image %s", upload_file_id)
        png = None
    if not png:
        return _fallback_copy(upload_file_id, mode)

    try:
        storage.save(key, png)
    except Exception:
        logger.exception("failed to persist masked copy %s", key)
    return png


def _fallback_copy(upload_file_id: str, current_mode: str) -> bytes | None:
    """Serve the other mode's cached copy when the current-mode burn fails."""
    other = next(m for m in MASK_MODES if m != current_mode)
    key = masked_storage_key(upload_file_id, other)
    try:
        if storage.exists(key):
            data = storage.load(key, stream=False)
            if isinstance(data, bytes) and data:
                return data
    except Exception:
        logger.exception("failed to load fallback masked image %s", key)
    return None


def delete_masked_copies(upload_file_id: str) -> None:
    """Drop every cached burned copy of one image (both mask modes).

    Called when detection re-runs or detection results are cleared so stale
    copies can never outlive the entities they were burned from.  Errors are
    logged, never raised — cleanup must not abort the surrounding operation.
    """
    for mode in MASK_MODES:
        key = masked_storage_key(upload_file_id, mode)
        try:
            storage.delete(key)
        except Exception:
            # Missing key is the common (benign) case; real errors are rare.
            logger.debug("masked copy %s not deleted (missing or storage error)", key)
