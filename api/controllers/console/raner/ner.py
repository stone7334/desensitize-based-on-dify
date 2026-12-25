import json
import logging
import mimetypes
import operator
import os
import re
import time
from datetime import datetime
from pathlib import Path
from uuid import UUID

from flask import Response, request, stream_with_context
from flask_restx import Resource, fields
from pydantic import BaseModel, Field
from sqlalchemy import or_, select, type_coerce, update
from sqlalchemy.dialects.postgresql import JSONB
from werkzeug.exceptions import Forbidden, InternalServerError, NotFound

import services
from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.error import ModelNotConfiguredError
from controllers.console.wraps import account_initialization_required, setup_required
from core.rag.index_processor.constant.index_type import IndexStructureType
from extensions.ext_database import db
from extensions.ext_storage import storage
from graphon.model_runtime.errors.invoke import (
    InvokeAuthorizationError,
    InvokeServerUnavailableError,
)
from internal.image_detect import detect_image_entities as _detect_image_entities_dispatch
from internal.image_mask.burn_in import delete_masked_copies, get_or_burn_masked_image
from internal.memprivacy.memprivacy_infer import (
    ScopeContextError,
    apply_segment_token_usage,
    load_memprivacy_scope_context,
    record_failed_segment_usage,
)
from internal.memprivacy.mode_utils import TEXT_ENTITY_FIELDS, is_llm_mode, resolve_text_entities_field
from internal.paddle_ocr.ocr_infer import (
    OcrModelsRootError,
    detect_image_sensitive_entities_via_ocr,
    is_ocr_available,
)
from internal.qwen_vl.qwen_vl_infer import (
    get_detection_prompt_files,
    save_detection_prompt_file,
)
from libs.datetime_utils import beijing_now, beijing_to_timestamp
from libs.login import current_account_with_tenant, login_required
from models.dataset import Document, DocumentSegment
from models.doc_masking_task import DocMaskingTaskFile
from models.enums import SegmentStatus
from models.model import UploadFile
from services.custom_role_service import CustomRoleService
from services.dataset_service import DatasetService, DocumentService
from services.entities.knowledge_entities.knowledge_entities import (
    DataSource,
    FileInfo,
    InfoList,
    KnowledgeConfig,
    ProcessRule,
)
from services.file_service import FileService

# ---------------------------------------------------------------------------
# Local-file browse helpers (shared between Browse API and Local Detect API)
# ---------------------------------------------------------------------------

logger = logging.getLogger(__name__)

# Settings-page write actions guarded by the role's ``buttons`` permissions.
# ``code_dictionary`` is shared by many settings cards, so each code_type maps
# to the specific save button/card that writes it.
_CODE_TYPE_BUTTON_PERMISSIONS: dict[str, str] = {
    "piimodeselect": "text.save_detection_model",
    "textmaskfullchar": "text.save_mask_style",
    "textmaskhalfchar": "text.save_mask_style",
    "pdfblackboxfill": "text.save_mask_style",
    "xlsxrowlimit": "xlsx.save_row_limit",
    "xlsxsegment": "xlsx.save_row_limit",
    "xlsxheaderrows": "xlsx.save_row_level",
    "xlsxmultihead": "xlsx.save_row_level",
    "xlsxcolph": "xlsx.save_row_level",
    "xlsxmergedcell": "xlsx.save_row_level",
    "xlsxdelimiter": "xlsx.save_row_level",
    "xlsxcellfallback": "xlsx.save_cell_fallback",
    "xsltonlytext": "xlsx.save_cell_fallback",
    "xlsxskipblank": "xlsx.save_cell_fallback",
    "xlsxskipformula": "xlsx.save_cell_fallback",
    "xlsxmaskrulesrc": "xlsx.save_output",
    "xlsxformulacell": "xlsx.save_output",
    "xlsxbatchsplit": "xlsx.save_output",
    "xlsxmaxchars": "xlsx.save_output",
    "wpdfbatch": "wordpdf.save",
    "wpdfmaxchars": "wordpdf.save",
    "wpdfparasplit": "wordpdf.save",
    "imgdetect": "image.save_settings",
    "imgmaskmode": "image.save_settings",
    "imgdetectengine": "image.save_engine",
    "ocrpdxroot": "image.save_engine",
    "qwenvlopts": "image.save_vl_prompt",
    "imgocrbatch": "image.save_ocr_batch",
    "imgocrmaxchars": "image.save_ocr_batch",
    "imgocrparasplit": "image.save_ocr_batch",
    "imgfacemask": "face.save_settings",
    "imgfaceconf": "face.save_settings",
    "imgfacetiledconf": "face.save_settings",
    "imgfacemodeldir": "face.save_model",
    "audiodetect": "audio.save_asr",
    "audioasropts": "audio.save_asr",
    "audiomaskmode": "audio.save_strategy",
    "audiomaskpadms": "audio.save_strategy",
    "audiomasksound": "audio.save_sound",
    "audiomaskbeepamp": "audio.save_sound",
    "audiomaskfadems": "audio.save_sound",
    "audiomodelroot": "audio.save_model",
    "videoframedetect": "video.save_basic",
    "videoframeinterval": "video.save_basic",
    "videomaxkeyframes": "video.save_basic",
    "videoframemaxwidth": "video.save_basic",
    "videoframeroundup": "video.save_basic",
    "videoframededup": "video.save_dedup",
    "videodedupthreshold": "video.save_dedup",
    "videodeduppixdiff": "video.save_dedup",
    "videoframerefine": "video.save_refine",
    "videorefinefps": "video.save_refine",
    "videorefinewidth": "video.save_refine",
    "videorefinediff": "video.save_refine",
    "videominrowratio": "video.save_mask",
    "videoframemask": "video.save_mask",
    "videomaskpad": "video.save_mask",
    "ocrbatch": "video.save_ocr_batch",
    "ocrmaxchars": "video.save_ocr_batch",
    "ocrparasplit": "video.save_ocr_batch",
}


def _require_button_permission(button_key: str) -> None:
    """Reject settings writes the current member's role has not been granted."""
    account, tenant_id = current_account_with_tenant()
    if not CustomRoleService.can_account_use_button(tenant_id, account.id, button_key):
        raise Forbidden("当前角色无权限")


LOCAL_FILE_ALLOWED_EXTENSIONS: set[str] = {"doc", "docx", "pdf", "txt", "xls", "xlsx", "csv", "html", "htm"}

# Extra extensions the local-file browse endpoint lists only for the
# doc-masking page (``masking=1`` query param).  PPTX files can be masked
# (internal.pptx_mask) but the kind=2 upload-and-index detection pipeline
# parses documents through the knowledge-base extractors, whose pptx path
# (UnstructuredPPTXExtractor) needs a configured unstructured API — so pptx
# stays out of LOCAL_FILE_ALLOWED_EXTENSIONS (which also gates kind=2 task
# creation).  The kind=3 offline pipeline (tasks/offline_detection_task.py)
# detects pptx directly via internal.pptx_mask.mask_pptx_file instead and
# needs no extractor; detection-side entry points widen the allowed set
# with LOCAL_FILE_DETECTION_EXTRA_EXTENSIONS below.  Audio containers are
# masked by internal.audio_mask (FunASR SenseVoiceSmall, ffmpeg
# decode/encode) — same masking-only restriction.  Video containers are
# masked by internal.video_mask (方案A), which reuses the audio pipeline
# for the track and adds a PP-OCR 画面文字 report for keyframes.
LOCAL_FILE_BROWSE_MASKING_EXTRA_EXTENSIONS: set[str] = {
    "pptx", "jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff",
    "wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "amr",
    "mp4", "mov", "m4v", "mkv", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts",
}

# Extra extensions supported only by the kind=3 offline detection pipeline
# (文档敏感信息检测（批次）):
# - pptx is detected in place by internal.pptx_mask.mask_pptx_file (text +
#   slide-image coverage identical to the doc-masking pipeline, which is
#   the reference standard).
# - standalone images are detected by internal.image_mask.mask_image_file
#   (whole-image OCR / Qwen2-VL + 0-1000 bbox entities, same schema the
#   masking pipeline stores).
# - audio containers are detected by internal.audio_mask (FunASR SenseVoiceSmall,
#   ffmpeg decode) — same pipeline the masking task uses.
# - video containers are detected by internal.video_mask (方案A), which
#   reuses the audio pipeline for the track and adds PP-OCR keyframe OCR.
#   (masking would silence the audio track; detection-only never writes a
#   masked copy.)
# Only the kind=3 entry points union this set in — kind=2
# (upload→index→detect via the knowledge-base extractors) must keep
# rejecting these because the extractors don't support them.
LOCAL_FILE_DETECTION_EXTRA_EXTENSIONS: set[str] = {
    "pptx",
    "jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff",
    # Audio containers — detected by internal.audio_mask.
    "wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "amr",
    # Video containers — detected by internal.video_mask (方案A).
    "mp4", "mov", "m4v", "mkv", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts",
}


def _get_local_file_browse_roots() -> list[str]:
    """Return the allowed root paths for local file browsing.

    Priority:
    1. ``LOCAL_FILE_BROWSE_ROOTS`` env var (comma separated).
    2. Windows drive roots (C:/, D:/, ...) that actually exist.
    """
    env_roots = os.environ.get("LOCAL_FILE_BROWSE_ROOTS")
    if env_roots:
        return [r.strip() for r in env_roots.split(",") if r.strip()]

    roots: list[str] = []

    # Windows drive letters
    if os.name == "nt":
        for letter in "CDEFGHIJKLMNOPQRSTUVWXYZ":
            drive = f"{letter}:/"
            is_dir = os.path.isdir(drive)
            if is_dir:
                roots.append(drive)

    # Deduplicate preserving order, normalize to realpath
    seen: set[str] = set()
    normalized: list[str] = []
    for r in roots:
        try:
            rp = os.path.realpath(r)
        except Exception:
            rp = r
        is_dir = os.path.isdir(rp)
        if rp not in seen and is_dir:
            seen.add(rp)
            # On Windows normalize to lowercase for case-insensitive matching later
            if os.name == "nt":
                rp = rp.lower()
            normalized.append(rp)

    return normalized


def _validate_local_path(raw_path: str) -> str:
    """Validate and normalize a user-supplied local filesystem path.

    Raises ``Forbidden`` for path traversal / out-of-whitelist paths;
    raises ``NotFound`` when the path does not exist or is not a directory.
    """
    if not raw_path:
        raise Forbidden("Path is required")

    # Block path traversal attempts (before any normalization)
    if ".." in raw_path.replace("\\", "/").split("/"):
        raise Forbidden("Invalid path: traversal segments are not allowed.")

    # Normalize separators and resolve symlinks/dots
    try:
        normalized = os.path.realpath(raw_path)
    except Exception as e:
        logger.exception("Failed to normalize path: %s", raw_path)
        raise Forbidden("Invalid path") from e

    if not os.path.exists(normalized):
        raise NotFound("Path does not exist")

    if not os.path.isdir(normalized):
        raise Forbidden("Path is not a directory")

    # On Windows normalize to lowercase for case-insensitive comparison
    if os.name == "nt":
        normalized = normalized.lower()

    # Must start with one of the allowed roots
    allowed_roots = _get_local_file_browse_roots()
    logger.info("Validating path: raw=%s, normalized=%s, roots=%s", raw_path, normalized, allowed_roots)
    in_whitelist = False
    for root in allowed_roots:
        # Normalize for comparison: ensure root ends with sep for child-path checks
        if normalized == root:
            in_whitelist = True
            break
        child_prefix = root if root.endswith(("/", "\\")) else root + os.sep
        if normalized.startswith(child_prefix):
            in_whitelist = True
            break
    if not in_whitelist:
        logger.warning("Path outside allowed scope: normalized=%s, roots=%s", normalized, allowed_roots)
        raise Forbidden(f"Path is outside the allowed access scope. normalized={normalized}, roots={allowed_roots}")

    return normalized


def _guess_mime_type_from_ext(extension: str) -> str:
    """Best-effort MIME guess with explicit overrides for Office types."""
    ext = extension.lower().lstrip(".")
    overrides = {
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pdf": "application/pdf",
        "txt": "text/plain",
        "csv": "text/csv",
    }
    if ext in overrides:
        return overrides[ext]
    guessed, _ = mimetypes.guess_type("f." + ext)
    return guessed or "application/octet-stream"


def _get_raner_funcs():
    """延迟导入：仅在首次调用时加载 torch/transformers，避免 Dify 启动阻塞"""
    from internal.raner_local.raner_infer import get_all_sensitive_info, raner_predict, regex_pii_extract

    return raner_predict, regex_pii_extract, get_all_sensitive_info


def get_current_pii_mode() -> str:
    """从 ``code_dictionary`` 表读取当前敏感信息检测模式。

    查询 ``code_type='piimodeselect'`` 的记录，返回其 ``code_name``：
    - ``"1"``: 正则 + RaNER 模型
    - ``"2"``: Qwen3-4B-MemPrivacy-4B-RL
    - ``"3"``: Qwen3-1.7B-MemPrivacy-1.7B-RL
    - ``"oc:<provider>:<model>"``: OpenAI-API-compatible 供应商下已配置的 LLM
    - ``"ol:<provider>:<model>"``: Ollama 供应商下已配置的模型

    无记录时默认返回 ``"1"``（保持现有行为，向后兼容）。
    """
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == "piimodeselect"))
    mode = entry.code_name if entry else "1"
    return mode


def get_image_detection_enabled() -> bool:
    """Read the image-detection toggle from ``code_dictionary``.

    Unlike :func:`get_current_pii_mode` (which selects a **single** text-mode
    engine), this toggle is **orthogonal** — any PII mode (1/2/3) can run
    alongside image detection.  When enabled and a segment contains markdown
    image references, each image is sent to Qwen2-VL-2B and the returned
    entities are written to ``sensitive_entities_image``.

    ``code_dictionary`` row:
        code_type = "imgdetect"
        code_name = "true" / "false"    (string, not bool — matches existing
                                          convention used by piimodeselect)

    No row ⇒ defaults to ``False`` so existing deployments behave identically
    until an admin explicitly opts in.
    """
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == "imgdetect"))
    if not entry:
        return False
    return (entry.code_name or "").strip().lower() == "true"


def get_image_detection_engine() -> str:
    """Read the image-detection engine selector from ``code_dictionary``.

    Orthogonal to :func:`get_current_pii_mode`: this selector only affects
    image detection / OCR and never changes the text-detection model stored in
    ``piimodeselect``.

    - ``"ocr"``: PP-OCRv6-medium row-level OCR → run the text-mode pipeline
      on the concatenated OCR text → map entities back to OCR rows for bbox
      positioning
    - ``"ol:<provider>:<model>"``: a model configured under an Ollama provider
      (e.g. Qwen2-VL) called directly with the image payload
    - ``"oc:<provider>:<model>"``: a multimodal model configured under an
      OpenAI-API-compatible provider
    - ``"vl"``: legacy Qwen2-VL-2B behaviour (kept for backwards compatibility)

    ``code_dictionary`` row:
        code_type = "imgdetectengine"
        code_name = "ocr" / "ol:<provider>:<model>" / "oc:<provider>:<model>" / "vl"

    No row or an invalid value defaults to ``"vl"`` so existing deployments
    behave identically until an admin saves a selection.
    """
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == "imgdetectengine"))
    if not entry:
        return "vl"
    value = (entry.code_name or "").strip()
    if value.lower() == "ocr":
        return "ocr"
    if value.lower() == "vl":
        return "vl"
    if value.startswith(("ol:", "oc:")):
        parts = value.split(":", 2)
        if len(parts) == 3 and parts[1] and parts[2]:
            return value
    return "vl"


# Matches markdown image references: ![alt](url)
# Supports both http(s):// absolute URLs and Dify's internal /files/<id>/file-preview
# relative paths. Query strings / fragments on the URL are preserved because
# file-preview endpoints sometimes sign URLs with short-lived tokens.
_MARKDOWN_IMAGE_RE = re.compile(r"!\[[^\]]*\]\((https?://[^\s)]+|/files/[^\s)]+)\)")

# URL pattern used by Dify for stored file previews:
#   /files/{upload_file_id}/file-preview
_FILE_PREVIEW_URL_RE = re.compile(r"/files/([0-9a-f-]{36})/file-preview")


def _extract_markdown_images(content: str) -> list[str]:
    """Extract all markdown image URLs from a segment's content."""
    if not content:
        return []
    return _MARKDOWN_IMAGE_RE.findall(content)


def _resolve_image_to_storage_key(image_url: str, tenant_id: str) -> bytes | None:
    """Given a Dify file-preview URL, return the raw image bytes.

    Flow: URL → upload_file_id → ``UploadFile`` row → ``storage.load(key)``.
    Returns ``None`` if the URL doesn't match the expected pattern, the row
    is missing, tenant isolation fails, or storage raises.  Callers should
    treat ``None`` as a silent skip — one broken image must not abort the
    whole segment.
    """
    m = _FILE_PREVIEW_URL_RE.search(image_url)
    if not m:
        logger.debug("Image URL does not match /files/<id>/file-preview pattern: %s", image_url)
        return None

    upload_file_id = m.group(1)
    try:
        upload_file = db.session.get(UploadFile, upload_file_id)
    except Exception:
        logger.exception("DB error loading UploadFile %s", upload_file_id)
        return None

    if not upload_file:
        logger.debug("UploadFile %s not found for image URL %s", upload_file_id, image_url)
        return None

    # Tenant isolation — same pattern as FilePreviewQuery.
    if upload_file.tenant_id and str(upload_file.tenant_id) != tenant_id:
        logger.warning("UploadFile tenant mismatch for image %s", upload_file_id)
        return None

    try:
        data = storage.load(upload_file.key, stream=False)
    except Exception:
        logger.exception("storage.load failed for key %s", upload_file.key)
        return None

    if isinstance(data, bytes):
        return data
    if data is None:
        return None
    # Defensive: some storage backends might return a file-like object.
    try:
        return data.read()
    except Exception:
        return None


def _format_text_with_entities(text: str, entities: list[dict]) -> str:
    """将原文中的实体用 <【类型】>实体</类型> 标签包裹返回

    按 start 倒序插入，避免坐标偏移。重叠实体取第一个。
    """
    if not entities:
        return text

    sorted_ents = sorted(entities, key=operator.itemgetter("start"), reverse=True)

    result = text
    last_end = len(result) + 1
    for ent in sorted_ents:
        start = ent["start"]
        end = ent["end"]
        if end > last_end:
            continue
        label = f"<【{ent['entity_type']}】>{ent['entity_text']}</【{ent['entity_type']}】>"
        result = result[:start] + label + result[end:]
        last_end = start

    return result


class NerTextPayload(BaseModel):
    text: str = Field(description="Input text for NER extraction", min_length=1)
    format: str = Field(
        default="json",
        description="Return format: 'json' (separate), 'all' (combined), 'text' (formatted)",
    )


register_schema_model(console_ns, NerTextPayload)


@console_ns.route("/inner/raner/ner")
class NerApi(Resource):
    @console_ns.doc("raner_ner_extract")
    @console_ns.doc(description="Extract entities with format parameter")
    @console_ns.expect(console_ns.models[NerTextPayload.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Extract named entities and PII from text.

        Detection engine is selected by the ``piimodeselect`` entry in
        ``code_dictionary`` (see ``get_current_pii_mode``):
        - mode ``"1"``: RaNER + regex (default)
        - mode ``"2"``: MemPrivacy-4B-RL via Dify's internal ModelManager

        format parameter controls the response shape:
        - 'json' (default): returns separate entities and pii_entities lists
          (RaNER mode only; MemPrivacy mode returns everything in 'entities')
        - 'all': returns single combined entities list
        - 'text': returns original text with entities wrapped in <【type】> tags

        Returns:
            dict: entity results or formatted text
        """
        args = NerTextPayload.model_validate(request.get_json(silent=True) or {})
        text = args.text
        output_format = args.format

        current_user, current_tenant_id = current_account_with_tenant()
        raner_predict, regex_pii_extract, get_all_sensitive_info = _get_raner_funcs()
        mode = get_current_pii_mode()

        if output_format == "text":
            try:
                all_ents = get_all_sensitive_info(text, mode=mode, tenant_id=current_tenant_id)
            except ValueError as e:
                raise ModelNotConfiguredError(str(e))
            except (InvokeAuthorizationError, InvokeServerUnavailableError):
                # Environment-level fault: surface as a 500 instead of
                # silently returning an empty result.
                logger.exception("Model service unavailable during NER extraction")
                raise
            except ScopeContextError as e:
                # Taxonomy outage must surface, never degrade to "no entities".
                logger.exception("Detection taxonomy unavailable during NER extraction")
                raise InternalServerError(str(e))
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            formatted = _format_text_with_entities(text, all_ents)
            return {"formatted_text": formatted}, 200

        if output_format == "all":
            try:
                all_ents = get_all_sensitive_info(text, mode=mode, tenant_id=current_tenant_id)
            except ValueError as e:
                raise ModelNotConfiguredError(str(e))
            except (InvokeAuthorizationError, InvokeServerUnavailableError):
                logger.exception("Model service unavailable during NER extraction")
                raise
            except ScopeContextError as e:
                logger.exception("Detection taxonomy unavailable during NER extraction")
                raise InternalServerError(str(e))
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            return {"entities": all_ents}, 200

        # MemPrivacy / OpenAI-API-compatible mode: single combined list, no separate regex entities.
        if is_llm_mode(mode):
            try:
                all_ents = get_all_sensitive_info(text, mode=mode, tenant_id=current_tenant_id)
            except ValueError as e:
                raise ModelNotConfiguredError(str(e))
            except (InvokeAuthorizationError, InvokeServerUnavailableError):
                logger.exception("Model service unavailable during MemPrivacy detection")
                raise
            except ScopeContextError as e:
                logger.exception("Detection taxonomy unavailable during MemPrivacy detection")
                raise InternalServerError(str(e))
            except Exception:
                logger.exception("MemPrivacy detection failed")
                all_ents = []
            return {
                "entities": all_ents,
                "pii_entities": [],
            }, 200

        # default (RaNER mode): separate NER entities and PII entities
        try:
            ner_ents = raner_predict(text)
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        except Exception:
            logger.exception("RaNER model inference failed")
            ner_ents = []

        try:
            pii_ents = regex_pii_extract(text)
        except Exception:
            logger.exception("Regex PII extraction failed")
            pii_ents = []

        return {
            "entities": ner_ents,
            "pii_entities": pii_ents,
        }, 200


def _clear_detection_results(
    document_id: str,
    mode: str,
    clear_image: bool = True,
    engine: str | None = None,
) -> None:
    """Clear stored detection results (text + image) for every segment of a
    document.

    Shared by the "clear results" endpoint and the "detect and save" path so
    the two never drift apart (e.g. one forgets to drop masked-image copies).

    Does NOT commit — the caller controls the transaction.

    Args:
        document_id: Document whose segment results should be wiped.
        mode: Active PII detection mode (``"1"`` / ``"2"`` / ``"3"`` /
            ``"oc:<provider>:<model>"`` / ``"ol:<provider>:<model>"``). The
            text-mode column matching this
            mode is set to ``NULL``.
        clear_image: When ``True`` (default), also drop the current image
            engine's entities, token-usage record and burned masked copies.
            Set to ``False`` to leave image results untouched.
        engine: Image engine whose results to clear (``"vl"`` / ``"ocr"``).
            Defaults to the currently configured engine when omitted.
    """
    text_col = getattr(DocumentSegment, resolve_text_entities_field(mode))

    db.session.execute(
        update(DocumentSegment).where(DocumentSegment.document_id == document_id).values({text_col: None})
    )
    segments = (
        db.session.execute(select(DocumentSegment).where(DocumentSegment.document_id == document_id))
        .scalars()
        .all()
    )

    image_engine = engine or get_image_detection_engine()
    source_key = ENGINE_TO_SOURCE_KEY.get(image_engine, image_engine)

    for seg in segments:
        # Strip the text-mode token-usage record.
        usage = seg.detection_token_usage
        if usage and mode in usage:
            usage = dict(usage)
            del usage[mode]
            seg.detection_token_usage = usage or None

        if not clear_image:
            continue

        # Drop the current engine's image entities (other engines' results
        # coexist in the dict-valued column and are left intact).
        existing = _normalize_image_ents(seg.sensitive_entities_image)
        if source_key in existing:
            # Burned copies are keyed by image uuid — deleting them makes the
            # masked-image endpoint 404 so the frontend falls back to the
            # original image (plus SVG overlay when entities reappear).
            for ent in existing[source_key]:
                if isinstance(ent, dict):
                    m = _FILE_PREVIEW_URL_RE.search(ent.get("image_url") or "")
                    if m:
                        delete_masked_copies(m.group(1))
            del existing[source_key]
            seg.sensitive_entities_image = existing or None

        # Drop the matching image token-usage record (only for this engine).
        usage = seg.detection_token_usage
        if usage and usage.get("image", {}).get("engine") == source_key:
            usage = dict(usage)
            del usage["image"]
            seg.detection_token_usage = usage or None


def _detect_and_persist_segments(
    document_id: str,
    tenant_id: str,
    scope_ctx=None,
) -> tuple[int, int, int]:
    """Detect sensitive entities in all completed segments of a document and
    write the entity list (type + start/end offsets) to the segment.

    The target column is selected by the current PII detection mode:
    - mode ``"1"`` (RaNER + regex): writes to ``sensitive_entities``
    - mode ``"2"`` (MemPrivacy):   writes to ``sensitive_entities_memprivacy``
    - mode ``"3"`` (MemPrivacy 1.7B): writes to ``sensitive_entities_memprivacy_17b``
    - mode ``"oc:..."`` (OpenAI-API-compatible): writes to ``sensitive_entities_openai``
    - mode ``"ol:..."`` (Ollama model): writes to ``sensitive_entities_ollama``

    The columns are independent — switching mode does not overwrite the
    other engine's previously persisted results, so toggling back and forth
    preserves both datasets without re-running detection.

    The original ``content`` is NEVER mutated — the frontend renders
    highlights purely from the coordinate data, so vector indexes remain
    valid and the raw text stays intact.

    Args:
        document_id: Document whose segments should be annotated.
        tenant_id: Tenant scope for the segment query.
        scope_ctx: MemPrivacy taxonomy snapshot loaded ONCE by the caller
            (``load_memprivacy_scope_context``) for the whole task — the
            per-segment loop must not re-read the table for every chunk.
            ``None`` for RaNER mode.

    Returns:
        ``(updated, failed, total)`` — segments with entity data written,
        segments where detection raised, and total segments scanned.
    """
    segments = db.session.scalars(
        select(DocumentSegment)
        .where(
            DocumentSegment.document_id == document_id,
            DocumentSegment.tenant_id == tenant_id,
            DocumentSegment.enabled == True,
            DocumentSegment.status == SegmentStatus.COMPLETED,
        )
        .order_by(DocumentSegment.position.asc())
    ).all()

    _, _, get_all_sensitive_info = _get_raner_funcs()
    mode = get_current_pii_mode()
    image_enabled = get_image_detection_enabled()
    if is_llm_mode(mode) and scope_ctx is None:
        # Defensive: callers are expected to preload (so a taxonomy outage
        # surfaces before any work starts), but keep single-call semantics.
        scope_ctx = load_memprivacy_scope_context()

    # Wipe previous results (text entities + current image engine's entities,
    # token-usage records and burned masked copies) before re-detecting.
    _clear_detection_results(document_id, mode, clear_image=image_enabled)

    updated = 0
    failed = 0
    for seg in segments:
        raw = seg.content
        if not raw.strip():
            continue
        started = time.perf_counter()
        try:
            # ---- Step 1: text-mode detection (existing) --------------------
            ents, metadata = get_all_sensitive_info(
                raw, mode=mode, tenant_id=tenant_id, return_metadata=True, scope_ctx=scope_ctx
            )
            setattr(seg, resolve_text_entities_field(mode), ents or None)
            apply_segment_token_usage(seg, mode, metadata)

            # ---- Step 2: image detection (optional, orthogonal) -------------
            if image_enabled:
                _run_image_detection(seg, tenant_id, mode=mode)

            updated += 1
        except ValueError as e:
            logger.exception("Model unavailable during detection (segment %s, mode %s)", seg.id, mode)
            record_failed_segment_usage(seg, mode, e, time.perf_counter() - started)
            failed += 1
        except Exception as e:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            record_failed_segment_usage(seg, mode, e, time.perf_counter() - started)
            failed += 1

    try:
        db.session.commit()
    except Exception:
        logger.exception("Database commit failed during detection")
        db.session.rollback()
        raise

    # Pre-burn masked copies for every image that got sensitive entities, so
    # the first time a user opens the document the masked-image endpoint hits
    # the storage cache directly instead of burning on the fly (which caused
    # a 1–3s delay and could flash the original image). Failures here are
    # non-fatal — the endpoint still falls back to lazy burn on the next view.
    if image_enabled:
        for seg in segments:
            image_ents = seg.sensitive_entities_image
            if not isinstance(image_ents, dict):
                continue
            uuids: set[str] = set()
            for ents in image_ents.values():
                for ent in ents or []:
                    m = _FILE_PREVIEW_URL_RE.search((ent or {}).get("image_url") or "")
                    if m:
                        uuids.add(m.group(1))
            for image_uuid in uuids:
                try:
                    # Re-detection must re-burn: drop the cached copy first so
                    # the new burn reflects the current settings (mask char
                    # rules, engine, …) instead of a cache hit of the old one.
                    delete_masked_copies(image_uuid)
                    get_or_burn_masked_image(image_uuid, tenant_id)
                except Exception:
                    logger.exception("pre-burn masked image failed for %s", image_uuid)

    return updated, failed, len(segments)


# Map the image-detection engine selector value (``"vl"`` / ``"ocr"``) to the
# source-key string used inside ``sensitive_entities_image`` dict.  Each
# entity also carries a ``source`` field with the same value so the UI can
# distinguish which engine produced which entity.
ENGINE_TO_SOURCE_KEY: dict[str, str] = {
    "vl": "qwen2-vl",
    "ocr": "pp-ocrv6-medium",
}


def _normalize_image_ents(raw):
    """Normalise ``sensitive_entities_image`` to a dict keyed by source.

    Accepts ``None`` → returns ``{}``; a dict is returned as-is.  Callers
    use this so merge/delete-by-key operations never blow up on ``None``.
    """
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return raw
    return {}


def _segment_image_entities(seg) -> list:
    """Return image-detection entities for the *currently selected* engine.

    ``sensitive_entities_image`` is a dict keyed by engine source (see
    :data:`ENGINE_TO_SOURCE_KEY`). Only the entry matching the image engine
    the user currently has selected is returned — this mirrors the merge
    the segment-list endpoint performs in
    ``controllers/console/datasets/datasets_segments.py._resolve_sensitive_entities``
    (``sensitive_entities = text_ents + image_ents``), so the "all entities"
    endpoint counts exactly the entities the user can see rendered on the
    segment cards (bbox overlay on the image), regardless of the active
    text-detection mode (RaNER/MemPrivacy).
    """
    raw_image = seg.sensitive_entities_image
    if not isinstance(raw_image, dict):
        return []
    engine = get_image_detection_engine()
    source_key = ENGINE_TO_SOURCE_KEY.get(engine, engine)
    return raw_image.get(source_key) or []


def _run_image_detection(seg: DocumentSegment, tenant_id: str, *, mode: str = "1") -> None:
    """Detect sensitive entities in images embedded in a segment's content.

    Engine selection comes from :func:`get_image_detection_engine`:

    - ``"vl"``: Qwen2-VL-2B direct end-to-end detection (existing behaviour).
      Each image is POSTed to the local Ollama instance and the JSON response
      is normalised to the project-wide entity schema.  ``mode`` is ignored
      in this branch — the VL model produces entities directly, no text-mode
      triage is layered on top.
    - ``"ocr"``: PP-OCRv6-medium row-level OCR → run the text-mode pipeline
      (mode 1/2/3, ``oc:...`` or ``ol:...``) on the concatenated OCR text → map entities back to OCR
      rows for bbox positioning.  ``mode`` is forwarded to the OCR pipeline
      so the same triage logic (RaNER+regex / MemPrivacy) used for the
      segment's text content also applies to image-extracted text.  If
      paddleocr is not installed (``is_ocr_available() is False``), this
      branch logs a warning and falls back to VL.

    A no-op when the segment has no markdown image references, or when every
    referenced image fails to load.  On success the accumulated entity list is
    written to ``seg.sensitive_entities_image`` and a lightweight latency
    record is appended to ``seg.detection_token_usage["image"]`` (the call
    does not go through Dify's LLM runtime so token counts are not
    available — latency and entity count are what we track).

    Ordinary per-image errors are logged and never re-raised — one bad image
    or a transient Ollama/PaddleOCR hiccup must not abort the text-mode
    detection already written for the same segment. ``OcrModelsRootError``
    (missing/unreadable PP-OCR model dir) is the exception: it is re-raised
    so the segment/task fails loudly instead of silently skipping OCR.
    """
    urls = _extract_markdown_images(seg.content)
    if not urls:
        # No images in this segment — only clear the current engine's key
        # from the existing dict, leave other engines' results intact.
        current_engine = get_image_detection_engine()
        existing = _normalize_image_ents(seg.sensitive_entities_image)
        source_key = ENGINE_TO_SOURCE_KEY.get(current_engine, current_engine)
        if source_key in existing:
            del existing[source_key]
        seg.sensitive_entities_image = existing or None
        return

    engine = get_image_detection_engine()
    if engine == "ocr" and not is_ocr_available():
        logger.warning(
            "imgdetectengine=ocr but paddleocr is not installed; falling back to Qwen2-VL for segment %s", seg.id
        )
        engine = "vl"

    all_image_ents: list[dict] = []
    started = time.perf_counter()
    for url in urls:
        img_bytes = _resolve_image_to_storage_key(url, tenant_id)
        if not img_bytes:
            continue
        try:
            if engine == "ocr":
                ents = detect_image_sensitive_entities_via_ocr(img_bytes, url, mode=mode, tenant_id=tenant_id)
            else:
                ents = _detect_image_entities_dispatch(img_bytes, url, engine, mode, tenant_id)
            if ents:
                all_image_ents.extend(ents)
        except OcrModelsRootError:
            # PP-OCR 模型目录配置缺失/不可读必须让检测失败报错，不能像普通
            # 单张图片识别异常那样只记日志继续。
            raise
        except Exception:
            logger.exception(
                "%s detection failed for image %s (segment %s)",
                "PP-OCRv6" if engine == "ocr" else engine,
                url,
                seg.id,
            )
        # Any burned masked copy of this image is now potentially stale
        # (entities changed, or the attempt failed while old results remain).
        # Drop the cache so the next view re-burns from the stored results —
        # see internal/image_mask/burn_in.py for the lazy-burn contract.
        m = _FILE_PREVIEW_URL_RE.search(url)
        if m:
            delete_masked_copies(m.group(1))

    # Merge into dict keyed by source engine — preserves results from other
    # engines that may have been run previously.
    source_key = ENGINE_TO_SOURCE_KEY.get(engine, engine)
    existing = _normalize_image_ents(seg.sensitive_entities_image)
    if all_image_ents:
        existing[source_key] = all_image_ents
    elif source_key in existing:
        del existing[source_key]
    seg.sensitive_entities_image = existing or None

    # Append image-detection metadata (latency only — no token counts for
    # Ollama/PaddleOCR direct calls).
    if seg.sensitive_entities_image is None or source_key not in existing:
        return
    usage = dict(seg.detection_token_usage) if seg.detection_token_usage else {}
    usage["image"] = {
        "engine": source_key,
        "latency": round(time.perf_counter() - started, 3),
        "entity_count": len(existing[source_key]),
        "detected_at": beijing_now().isoformat(),
    }
    seg.detection_token_usage = usage


# [2026-10-21 注释] 路由 detect-sensitive-save — 前端无任何按钮调用，同步阻塞且不走 Celery，
# 与"检测并保存"（Celery run_document_detection_task）功能重叠。暂注释，需要时放开装饰器即可。
# @console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/detect-sensitive-save")
class DatasetSensitiveDetectSaveApi(Resource):
    @console_ns.doc("dataset_sensitive_detect_save")
    @console_ns.doc(description="Detect sensitive info in all document segments and persist annotated content")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, document_id: UUID):
        """Detect sensitive entities in every completed segment of a document and
        persist annotated content to the database.

        See ``_detect_and_persist_segments`` for detection semantics and the
        rationale for not refreshing the vector index.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        # check dataset
        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        # check document
        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        # editor role required (mirrors segment update endpoint)
        if not current_user.is_dataset_editor:
            raise Forbidden()

        mode = get_current_pii_mode()

        # Taxonomy snapshot for the whole task — loaded ONCE before the sweep
        # so a taxonomy outage surfaces as an error instead of silently
        # failing every segment (or worse, degrading to a default type set).
        scope_ctx = None
        if is_llm_mode(mode):
            scope_ctx = load_memprivacy_scope_context()

        try:
            updated, failed, total = _detect_and_persist_segments(
                document_id_str, current_tenant_id, scope_ctx=scope_ctx
            )
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        except ScopeContextError as e:
            logger.exception("Detection taxonomy unavailable during batch detection")
            raise InternalServerError(str(e))
        return {"updated": updated, "failed": failed, "total": total}, 200


def _stream_detect_and_persist(document_id: str, tenant_id: str, scope_ctx=None):
    """Generator that detects sensitive entities segment-by-segment and yields
    SSE-formatted progress events.

    Used by the streaming detection endpoint so the frontend can render a
    live progress indicator (``current/total``) while MemPrivacy inference
    is running — each chunk can take several seconds because it is an LLM
    call, so a single blocking HTTP response would feel frozen.

    Yields ``data: {json}\\n\\n`` lines with one of these shapes:
    - ``{"event": "start", "total": N, "mode": "2"}``
    - ``{"event": "progress", "current": i, "total": N, "segment_id": "...", "entities": k}``
    - ``{"event": "done", "updated": U, "failed": F, "total": N}``

    The DB commit happens at the end (after the loop) so partial failures
    don't leave half-written rows.
    """
    segments = db.session.scalars(
        select(DocumentSegment)
        .where(
            DocumentSegment.document_id == document_id,
            DocumentSegment.tenant_id == tenant_id,
            DocumentSegment.enabled == True,
            DocumentSegment.status == SegmentStatus.COMPLETED,
        )
        .order_by(DocumentSegment.position.asc())
    ).all()

    # Filter out empty segments up front so "total" reflects real work.
    pending = [(i + 1, seg) for i, seg in enumerate(segments) if seg.content and seg.content.strip()]
    total = len(pending)

    _, _, get_all_sensitive_info = _get_raner_funcs()
    mode = get_current_pii_mode()
    image_enabled = get_image_detection_enabled()

    # Image column is no longer bulk-cleared — merge/remove per-engine-key
    # happens inside ``_run_image_detection`` so results from multiple
    # engines can coexist.

    # Strip token-usage records — text mode key + "image" key when enabled.
    for seg in segments:
        usage_map = seg.detection_token_usage
        if not usage_map:
            continue
        to_remove = {mode}
        if image_enabled:
            to_remove.add("image")
        seg.detection_token_usage = {k: v for k, v in usage_map.items() if k not in to_remove}

    yield f"data: {json.dumps({'event': 'start', 'total': total, 'mode': mode, 'image_detection': image_enabled})}\n\n"

    updated = 0
    failed = 0
    for idx, seg in pending:
        raw = seg.content
        started = time.perf_counter()
        try:
            ents, metadata = get_all_sensitive_info(
                raw, mode=mode, tenant_id=tenant_id, return_metadata=True, scope_ctx=scope_ctx
            )
            setattr(seg, resolve_text_entities_field(mode), ents or None)
            apply_segment_token_usage(seg, mode, metadata)

            # ---- Step 2: image detection (optional, orthogonal) -------------
            if image_enabled:
                _run_image_detection(seg, tenant_id, mode=mode)

            updated += 1
            ent_count = len(ents) if ents else 0
        except (InvokeAuthorizationError, InvokeServerUnavailableError) as e:
            # Environment-level fault (model backend down / auth broken):
            # emit a dedicated event and abort detection.  Callers that
            # batch multiple documents watch for this event and stop
            # processing the remaining ones.  Persist segments detected
            # so far before returning (the end-of-loop commit is skipped).
            logger.exception("Model service unavailable (segment %s, mode %s)", seg.id, mode)
            try:
                db.session.commit()
            except Exception:
                logger.exception("Commit failed before model-unavailable abort")
                db.session.rollback()
            abort_payload = {
                "event": "model_unavailable",
                "segment_id": str(seg.id),
                "message": str(e),
            }
            yield f"data: {json.dumps(abort_payload)}\n\n"
            return
        except ValueError as e:
            logger.exception("Detection failed for streaming segment (segment %s, mode %s)", seg.id, mode)
            record_failed_segment_usage(seg, mode, e, time.perf_counter() - started)
            failed += 1
            ent_count = 0
        except Exception as e:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            record_failed_segment_usage(seg, mode, e, time.perf_counter() - started)
            failed += 1
            ent_count = 0

        progress_payload = {
            "event": "progress",
            "current": idx,
            "total": total,
            "segment_id": seg.id,
            "entities": ent_count,
        }
        yield f"data: {json.dumps(progress_payload)}\n\n"

    try:
        db.session.commit()
    except Exception:
        logger.exception("Database commit failed during streaming detection")
        db.session.rollback()
        yield f"data: {json.dumps({'event': 'done', 'updated': updated, 'failed': failed + 1, 'total': total})}\n\n"
        return

    yield f"data: {json.dumps({'event': 'done', 'updated': updated, 'failed': failed, 'total': total})}\n\n"


def _stream_detect_preview(
    document_id: str,
    tenant_id: str,
    segment_ids: list[str] | None = None,
    scope_ctx=None,
):
    """Generator that detects sensitive entities segment-by-segment and yields
    SSE-formatted progress events **without persisting results to the database**.

    Powers the "检测仅浏览" button on the document detail page. Unlike
    :func:`_stream_detect_and_persist`, this generator:

    - Reads ``seg.get_sign_content()`` (signed URLs) instead of ``seg.content``
      so image references in the formatted text remain valid for the frontend
      preview renderer.
    - Does **not** write ``sensitive_entities_*`` columns, token-usage records,
      or image-detection results to the database.
    - Includes a ``formatted_text`` field in every ``progress`` event so the
      frontend can render annotations immediately in memory.

    Yields ``data: {json}\\n\\n`` lines with one of these shapes:
    - ``{"event": "start", "total": N, "mode": "2"}``
    - ``{"event": "progress", "current": i, "total": N, "segment_id": "...", "entities": k, "formatted_text": "..."}``
    - ``{"event": "done", "updated": U, "failed": F, "total": N}``
    - ``{"event": "model_unavailable", "segment_id": "...", "message": "..."}``
    """
    segment_query = (
        select(DocumentSegment)
        .where(
            DocumentSegment.document_id == document_id,
            DocumentSegment.tenant_id == tenant_id,
            DocumentSegment.enabled == True,
            DocumentSegment.status == SegmentStatus.COMPLETED,
        )
        .order_by(DocumentSegment.position.asc())
    )
    if segment_ids:
        segment_query = segment_query.where(DocumentSegment.id.in_(segment_ids))
    segments = db.session.scalars(segment_query).all()

    # Filter out empty segments up front so "total" reflects real work.
    pending = [(i + 1, seg) for i, seg in enumerate(segments) if seg.content and seg.content.strip()]
    total = len(pending)

    _, _, get_all_sensitive_info = _get_raner_funcs()
    mode = get_current_pii_mode()

    yield f"data: {json.dumps({'event': 'start', 'total': total, 'mode': mode})}\n\n"

    updated = 0
    failed = 0
    for idx, seg in pending:
        # Use sign_content (signed URLs) so image references in the formatted
        # text remain valid for the frontend preview renderer.
        raw = seg.get_sign_content()
        try:
            ents, _ = get_all_sensitive_info(
                raw, mode=mode, tenant_id=tenant_id, return_metadata=True, scope_ctx=scope_ctx
            )
            formatted = _format_text_with_entities(raw, ents or [])
            updated += 1
            ent_count = len(ents) if ents else 0
        except (InvokeAuthorizationError, InvokeServerUnavailableError) as e:
            # Environment-level fault (model backend down / auth broken):
            # emit a dedicated event and abort detection.
            logger.exception("Model service unavailable during preview (segment %s, mode %s)", seg.id, mode)
            payload = {'event': 'model_unavailable', 'segment_id': str(seg.id), 'message': str(e)}
            yield f"data: {json.dumps(payload)}\n\n"
            return
        except Exception:
            logger.exception("Sensitive detection failed for preview segment %s", seg.id)
            failed += 1
            ent_count = 0
            formatted = raw

        progress_payload = {
            "event": "progress",
            "current": idx,
            "total": total,
            "segment_id": str(seg.id),
            "entities": ent_count,
            "formatted_text": formatted,
        }
        yield f"data: {json.dumps(progress_payload)}\n\n"

    yield f"data: {json.dumps({'event': 'done', 'updated': updated, 'failed': failed, 'total': total})}\n\n"


# [2026-10-21 注释] 路由 detect-sensitive-save-stream — 前端无任何按钮调用，SSE 流式检测并存库但不走 Celery。
# "检测并保存"已统一走 Celery。暂注释，需要时放开装饰器即可。
# @console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/detect-sensitive-save-stream")
class DatasetSensitiveDetectSaveStreamApi(Resource):
    @console_ns.doc("dataset_sensitive_detect_save_stream")
    @console_ns.doc(description="Detect sensitive info with streaming progress events (SSE)")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, document_id: UUID):
        """Stream sensitive-entity detection progress as Server-Sent Events.

        Designed for MemPrivacy mode where each chunk is an LLM call and can
        take several seconds. The response is a ``text/event-stream`` of
        ``data: {json}`` lines (see ``_stream_detect_and_persist`` for the
        event schema). The frontend reads these to render a live
        ``current/total`` progress indicator next to the detect button.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        if not current_user.is_dataset_editor:
            raise Forbidden()

        mode = get_current_pii_mode()

        # Pre-check model availability BEFORE constructing the streaming
        # Response so that model-availability errors surface as a proper
        # 400 JSON response instead of an SSE stream.
        scope_ctx = None
        try:
            if is_llm_mode(mode):
                from internal.memprivacy.memprivacy_infer import _ensure_model_available

                _ensure_model_available(tenant_id=current_tenant_id, mode=mode)
                # Taxonomy snapshot for the whole task — loaded once here so
                # a taxonomy outage surfaces as a JSON error instead of
                # killing the stream mid-flight.
                scope_ctx = load_memprivacy_scope_context()
            else:
                from internal.raner_local.raner_infer import _ensure_raner_available

                _ensure_raner_available()
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        except ScopeContextError as e:
            logger.exception("Detection taxonomy unavailable before streaming task")
            raise InternalServerError(str(e))

        return Response(
            stream_with_context(_stream_detect_and_persist(document_id_str, current_tenant_id, scope_ctx=scope_ctx)),
            mimetype="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",  # disable nginx buffering
            },
        )


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/detect-preview-stream")
class DatasetSensitiveDetectPreviewStreamApi(Resource):
    @console_ns.doc("dataset_sensitive_detect_preview_stream")
    @console_ns.doc(description="Stream sensitive-entity detection progress (SSE) without persisting results")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, document_id: UUID):
        """Stream sensitive-entity detection progress as Server-Sent Events
        **without saving results to the database**.

        Powers the "检测仅浏览" button on the document detail page. Unlike
        :class:`DatasetSensitiveDetectSaveStreamApi`, this endpoint:

        - Does not write ``sensitive_entities_*`` columns or token-usage records.
        - Does not run image detection.
        - Sends ``formatted_text`` in every ``progress`` event so the frontend
          can render annotations immediately in memory.

        Pass an optional JSON body ``{"segment_ids": ["..."]}`` to restrict the
        sweep to specific segments (the current page); omit it to detect the
        whole document.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        if not current_user.is_dataset_editor:
            raise Forbidden()

        # Optional segment restriction (current page only).
        body = request.get_json(silent=True) or {}
        raw_ids = body.get("segment_ids")
        if raw_ids and isinstance(raw_ids, list):
            segment_ids = [sid.strip() for sid in raw_ids if isinstance(sid, str) and sid.strip()] or None
        else:
            segment_ids = None

        mode = get_current_pii_mode()

        # Pre-check model availability BEFORE constructing the streaming
        # Response so that model-availability errors surface as a proper
        # 400 JSON response instead of an SSE stream.
        scope_ctx = None
        try:
            if is_llm_mode(mode):
                from internal.memprivacy.memprivacy_infer import _ensure_model_available

                _ensure_model_available(tenant_id=current_tenant_id, mode=mode)
                scope_ctx = load_memprivacy_scope_context()
            else:
                from internal.raner_local.raner_infer import _ensure_raner_available

                _ensure_raner_available()
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        except ScopeContextError as e:
            logger.exception("Detection taxonomy unavailable before preview streaming task")
            raise InternalServerError(str(e))

        return Response(
            stream_with_context(
                _stream_detect_preview(document_id_str, current_tenant_id, segment_ids, scope_ctx=scope_ctx)
            ),
            mimetype="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )


@console_ns.route("/inner/raner/code-dictionary")
class CodeDictionaryApi(Resource):
    @console_ns.doc("get_code_dictionary")
    @console_ns.doc(description="Get enabled code dictionary entries by type")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Get enabled code dictionary entries filtered by code_type.

        Returns a list of enabled entries matching the given code_type
        (default: 'ranermodel'). Used by the frontend to display
        RaNER model paths in dataset settings.
        """
        from models.code_dictionary import CodeDictionary

        code_type = request.args.get("code_type", "ranermodel")

        entries = db.session.scalars(
            select(CodeDictionary)
            .where(
                CodeDictionary.code_type == code_type,
                CodeDictionary.enabled == True,
            )
            .order_by(CodeDictionary.sort_order.asc())
        ).all()

        return {
            "entries": [
                {
                    "id": entry.id,
                    "code_type": entry.code_type,
                    "type_name": entry.type_name,
                    "code_level1": entry.code_level1,
                    "code_level2": entry.code_level2,
                    "code_name": entry.code_name,
                    "sort_order": entry.sort_order,
                }
                for entry in entries
            ],
            "total": len(entries),
        }, 200

    @console_ns.doc("save_pii_detection_mode")
    @console_ns.doc(description="Save PII detection mode selection (raner or memprivacy)")
    @console_ns.expect(
        console_ns.model(
            "SavePIIDetectionModeRequest",
            {
                "code_type": fields.String(
                    required=True,
                    description="Code type identifier (e.g., 'piimodeselect')",
                ),
                "code_name": fields.String(
                    required=True,
                    description=(
                        "Selected mode value: '1' for raner, '2' for MemPrivacy-4B, '3' for MemPrivacy-1.7B, "
                        "'oc:<provider>:<model>' for an OpenAI-API-compatible model, "
                        "'ol:<provider>:<model>' for an Ollama model"
                    ),
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Save a scalar setting row to code_dictionary table.

        If an entry with the given code_type already exists, updates its code_name.
        Otherwise creates a new entry. The special code_type 'piimodeselect'
        stores the user's choice between:
        - ``"1"``: RaNER + regex
        - ``"2"``: Qwen3-4B-MemPrivacy-4B-RL
        - ``"3"``: Qwen3-1.7B-MemPrivacy-1.7B-RL
        - ``"oc:<provider>:<model>"``: OpenAI-API-compatible 已配置模型
        - ``"ol:<provider>:<model>"``: Ollama 已配置模型

        Generic scalar settings (xlsx/word-pdf segmentation, text mask style)
        use dedicated code_type values and store their raw value in code_name.

        code_name whitespace policy: values containing non-whitespace content
        are trimmed as before; whitespace-only values are preserved verbatim
        because the text-mask replacement characters are spaces (full-width
        U+3000 / ASCII U+0020), which ``str.strip()`` would erase.
        """
        from models.code_dictionary import CodeDictionary

        data = request.json
        code_type = data.get("code_type", "").strip()
        button_key = _CODE_TYPE_BUTTON_PERMISSIONS.get(code_type)
        if button_key:
            _require_button_permission(button_key)
        raw_code_name = data.get("code_name", "")
        stripped_code_name = raw_code_name.strip()
        code_name = stripped_code_name or raw_code_name

        if not code_type or code_name == "":
            return {"error": "code_type and code_name are required"}, 400

        existing = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == code_type))

        if existing:
            existing.code_name = code_name
            existing.updated_at = beijing_now()
        else:
            new_entry = CodeDictionary(
                code_type=code_type,
                type_name="PII Detection Mode",
                code_level1="default",
                code_level2="",
                code_name=code_name,
                enabled=True,
                sort_order=0,
            )
            db.session.add(new_entry)

        db.session.commit()

        return {
            "code_type": code_type,
            "code_name": code_name,
        }, 200


@console_ns.route("/inner/raner/ollama-timeout")
class OllamaTimeoutApi(Resource):
    """Read and save the Ollama plugin HTTP read timeout (seconds).

    The timeout is hard-coded in the installed ``langgenius/ollama`` plugin;
    saving rewrites the plugin working copy and cached zip package (see
    :mod:`internal.ollama_plugin_config`). The plugin daemon must be restarted
    for the new value to take effect, and upper-layer timeouts
    (``PLUGIN_DAEMON_TIMEOUT`` / plugin daemon max execution timeout) still cap
    the effective value.
    """

    @console_ns.doc("get_ollama_timeout")
    @console_ns.doc(description="Read the installed Ollama plugin HTTP read timeout")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        from internal.ollama_plugin_config import (
            DEFAULT_OLLAMA_TIMEOUT,
            MAX_OLLAMA_TIMEOUT,
            MIN_OLLAMA_TIMEOUT,
            OLLAMA_TIMEOUT_CODE_TYPE,
            read_plugin_timeout,
        )
        from models.code_dictionary import CodeDictionary

        plugin_timeout = read_plugin_timeout()
        timeout = plugin_timeout
        if timeout is None:
            row = db.session.scalar(
                select(CodeDictionary).where(CodeDictionary.code_type == OLLAMA_TIMEOUT_CODE_TYPE)
            )
            try:
                timeout = int(row.code_name) if row and row.code_name else DEFAULT_OLLAMA_TIMEOUT
            except (TypeError, ValueError):
                timeout = DEFAULT_OLLAMA_TIMEOUT
        return {
            "timeout": timeout,
            "default": DEFAULT_OLLAMA_TIMEOUT,
            "min": MIN_OLLAMA_TIMEOUT,
            "max": MAX_OLLAMA_TIMEOUT,
            "plugin_available": plugin_timeout is not None,
        }, 200

    @console_ns.doc("save_ollama_timeout")
    @console_ns.doc(description="Patch the installed Ollama plugin HTTP read timeout")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        from internal.ollama_plugin_config import (
            MAX_OLLAMA_TIMEOUT,
            MIN_OLLAMA_TIMEOUT,
            OLLAMA_TIMEOUT_CODE_TYPE,
            OllamaPluginTimeoutError,
            apply_plugin_timeout,
        )
        from models.code_dictionary import CodeDictionary

        _require_button_permission("text.save_ollama_timeout")
        data = request.get_json(silent=True) or {}
        raw_timeout = data.get("timeout")
        if isinstance(raw_timeout, bool):
            raw_timeout = None
        try:
            timeout = int(raw_timeout)
        except (TypeError, ValueError):
            return {"error": "timeout must be an integer number of seconds"}, 400
        if timeout < MIN_OLLAMA_TIMEOUT or timeout > MAX_OLLAMA_TIMEOUT:
            return {
                "error": f"timeout must be between {MIN_OLLAMA_TIMEOUT} and {MAX_OLLAMA_TIMEOUT} seconds"
            }, 400

        try:
            apply_plugin_timeout(timeout)
        except OllamaPluginTimeoutError as exc:
            logger.exception("Failed to patch Ollama plugin timeout to %ss", timeout)
            return {"error": str(exc)}, 500

        existing = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == OLLAMA_TIMEOUT_CODE_TYPE)
        )
        if existing:
            existing.code_name = str(timeout)
            existing.updated_at = beijing_now()
        else:
            db.session.add(CodeDictionary(
                code_type=OLLAMA_TIMEOUT_CODE_TYPE,
                type_name="Ollama Timeout",
                code_level1="default",
                code_level2="",
                code_name=str(timeout),
                enabled=True,
                sort_order=0,
            ))
        db.session.commit()
        return {"timeout": timeout}, 200


@console_ns.route("/inner/raner/raner-models")
class RanerModelsApi(Resource):
    """Read and save the three selectable local RaNER model directories.

    Model paths/labels are stored in ``code_dictionary`` (see
    ``internal.raner_local.raner_model_config``). Saving rejects the request
    when the selected slot points to a missing directory, so detection cannot
    be switched to a non-existent model by accident.
    """

    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        from internal.raner_local.raner_model_config import (
            get_raner_model_list,
            get_selected_raner_model_key,
        )

        return {
            "models": get_raner_model_list(),
            "selected": get_selected_raner_model_key(),
        }, 200

    @console_ns.expect(
        console_ns.model(
            "SaveRanerModelsRequest",
            {
                "models": fields.List(
                    fields.Nested(
                        console_ns.model(
                            "RanerModelItem",
                            {
                                "key": fields.String(required=True, description="Slot key: 01/02/03"),
                                "label": fields.String(required=True, description="Display label"),
                                "path": fields.String(required=True, description="Absolute directory path"),
                            },
                        )
                    ),
                    required=True,
                ),
                "selected": fields.String(required=True, description="Selected slot key: 01/02/03"),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        from internal.raner_local.raner_model_config import (
            DEFAULT_RANER_MODELS,
            RANER_MODEL_SELECT_TYPE,
            RANER_MODEL_TYPE,
            RANER_MODEL_TYPE_NAME,
            get_raner_model_list,
            get_selected_raner_model_key,
        )
        from models.code_dictionary import CodeDictionary

        _require_button_permission("text.save_detection_model")
        data = request.json or {}
        raw_models = data.get("models") or []
        selected = str(data.get("selected") or "").strip()
        valid_keys = {item[0] for item in DEFAULT_RANER_MODELS}

        normalized: dict[str, tuple[str, str]] = {}
        for item in raw_models:
            if not isinstance(item, dict):
                return {"error": "models must be a list of objects"}, 400
            key = str(item.get("key") or "").strip()
            label = str(item.get("label") or "").strip()
            path = str(item.get("path") or "").strip().replace("\\", "/")
            if key not in valid_keys or not label or not path:
                return {"error": "每个模型需要提供有效的 key、label 和 path"}, 400
            normalized[key] = (label, path)

        if set(normalized.keys()) != valid_keys:
            return {"error": "必须提交 01、02、03 三个模型配置"}, 400
        if selected not in valid_keys:
            return {"error": "selected 必须是 01、02、03 之一"}, 400

        selected_path = normalized[selected][1]
        try:
            selected_is_dir = Path(selected_path).is_dir()
        except OSError:
            selected_is_dir = False
        if not selected_is_dir:
            return {"error": f"选中的模型目录不存在：{selected_path}"}, 400

        existing_rows = db.session.scalars(
            select(CodeDictionary).where(CodeDictionary.code_type == RANER_MODEL_TYPE)
        ).all()
        existing_by_key: dict[str, CodeDictionary] = {}
        for row in existing_rows:
            if row.code_level1 in valid_keys:
                existing_by_key.setdefault(row.code_level1, row)
            else:
                # Drop legacy/extra slots so only the three configured rows remain.
                db.session.delete(row)

        for key in sorted(valid_keys):
            label, path = normalized[key]
            row = existing_by_key.get(key)
            if row:
                row.type_name = RANER_MODEL_TYPE_NAME
                row.code_level2 = label
                row.code_name = path
                row.enabled = True
                row.sort_order = int(key)
                row.updated_at = beijing_now()
            else:
                db.session.add(
                    CodeDictionary(
                        code_type=RANER_MODEL_TYPE,
                        type_name=RANER_MODEL_TYPE_NAME,
                        code_level1=key,
                        code_level2=label,
                        code_name=path,
                        enabled=True,
                        sort_order=int(key),
                    )
                )

        selection = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == RANER_MODEL_SELECT_TYPE)
        )
        if selection:
            selection.code_name = selected
            selection.updated_at = beijing_now()
        else:
            db.session.add(
                CodeDictionary(
                    code_type=RANER_MODEL_SELECT_TYPE,
                    type_name=RANER_MODEL_TYPE_NAME,
                    code_level1="default",
                    code_level2="",
                    code_name=selected,
                    enabled=True,
                    sort_order=0,
                )
            )

        db.session.commit()

        return {
            "models": get_raner_model_list(),
            "selected": get_selected_raner_model_key(),
        }, 200


@console_ns.route("/inner/raner/face-model")
class FaceModelApi(Resource):
    """Effective face-detection model directory for the dataset settings UI."""

    @console_ns.doc("get_face_model")
    @console_ns.doc(description="Get the effective MediaPipe BlazeFace model directory and file path")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        from internal.face_mask.detector import get_face_model_dir, get_face_model_path

        model_dir = get_face_model_dir()
        model_path = get_face_model_path()
        return {
            "model_dir": model_dir,
            "model_path": model_path,
            "exists": Path(model_path).exists(),
        }, 200


@console_ns.route("/inner/raner/browse-directories")
class BrowseDirectoriesApi(Resource):
    """Read-only machine directory browser used by the RaNER model picker.

    An empty ``path`` lists the available drive roots (Windows) or ``/``.
    Any other ``path`` must be an existing directory; its immediate
    sub-directories are returned. File contents are never exposed.
    """

    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        import string

        raw_path = (request.args.get("path") or "").strip()

        if not raw_path:
            directories: list[dict[str, str]] = []
            if os.name == "nt":
                for letter in string.ascii_uppercase:
                    root = f"{letter}:/"
                    try:
                        if Path(root).exists():
                            directories.append({"name": root, "path": root})
                    except OSError:
                        continue
            else:
                directories.append({"name": "/", "path": "/"})
            return {"current": "", "parent": None, "directories": directories}, 200

        try:
            current = Path(raw_path).resolve()
        except OSError:
            return {"error": f"目录不可访问：{raw_path}"}, 400
        if not current.is_dir():
            return {"error": f"目录不存在：{raw_path}"}, 400

        directories = []
        try:
            entries = sorted(current.iterdir(), key=lambda item: item.name.lower())
        except OSError as e:
            return {"error": f"无法读取目录：{e}"}, 400

        for entry in entries:
            try:
                if entry.is_dir():
                    directories.append({"name": entry.name, "path": str(entry).replace("\\", "/")})
            except OSError:
                continue

        parent = None
        if current.parent != current:
            parent = str(current.parent).replace("\\", "/")

        return {
            "current": str(current).replace("\\", "/"),
            "parent": parent,
            "directories": directories,
        }, 200


@console_ns.route("/inner/raner/openai-compatible-models")
class OpenAICompatibleModelsApi(Resource):
    """List LLM models under OpenAI-API-compatible providers.

    The settings page shows these as extra PII detection options below the
    three built-in radios. For every model the response includes the endpoint
    URL of the active model credential (falling back to the provider
    credential) plus the configured context window and max output tokens, so
    admins can tell exactly what a model points at and how it is sized.
    Credentials are read through the model-provider service, which returns the
    URL verbatim and keeps secrets (``api_key``) obfuscated.
    """

    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        from graphon.model_runtime.entities.model_entities import ModelType
        from services.model_provider_service import ModelProviderService

        def int_or_none(value) -> int | None:
            try:
                return int(value) if value not in (None, "") else None
            except (TypeError, ValueError):
                return None

        _, tenant_id = current_account_with_tenant()
        service = ModelProviderService()
        providers = service.get_provider_list(tenant_id=tenant_id)

        models: list[dict[str, object]] = []
        for provider in providers:
            label_en = provider.label.en_us if provider.label else ""
            if "openai_api_compatible" not in provider.provider and label_en != "OpenAI-API-compatible":
                continue

            for model in provider.custom_configuration.custom_models or []:
                if model.model_type != ModelType.LLM:
                    continue

                credential_values: dict = {}
                api_base_url = ""
                try:
                    credential = service.get_model_credential(
                        tenant_id=tenant_id,
                        provider=provider.provider,
                        model_type=ModelType.LLM.value,
                        model=model.model,
                        credential_id=model.current_credential_id,
                    )
                    credentials = (credential or {}).get("credentials") or {}
                    credential_values = credentials
                    url = next(
                        (
                            credentials.get(key)
                            for key in ("api_base_url", "base_url", "api_base", "endpoint_url")
                            if isinstance(credentials.get(key), str) and credentials.get(key)
                        ),
                        "",
                    )
                    if url:
                        api_base_url = url
                    else:
                        # Keep the key list (never the values) in the log so a
                        # plugin schema rename is easy to diagnose.
                        _logger.warning(
                            "OpenAI-compatible model credential has no api_base_url "
                            "(provider=%s, model=%s, keys=%s)",
                            provider.provider,
                            model.model,
                            list(credentials.keys()),
                        )
                except Exception:
                    _logger.exception(
                        "Failed to read model credential (provider=%s, model=%s)", provider.provider, model.model
                    )

                if not api_base_url:
                    try:
                        provider_credentials = (
                            service.get_provider_credential(tenant_id=tenant_id, provider=provider.provider) or {}
                        )
                        url = provider_credentials.get("api_base_url")
                        if isinstance(url, str):
                            api_base_url = url
                    except Exception:
                        _logger.exception("Failed to read provider credential (provider=%s)", provider.provider)

                models.append(
                    {
                        "provider": provider.provider,
                        "model": model.model,
                        "api_base_url": api_base_url,
                        "context_size": int_or_none(credential_values.get("context_size")),
                        "max_tokens_to_sample": int_or_none(credential_values.get("max_tokens_to_sample")),
                    }
                )

        models.sort(key=operator.itemgetter("model", "provider"))
        return {"models": models}


@console_ns.route("/inner/raner/ollama-models")
class OllamaModelsApi(Resource):
    """List every model configured under an Ollama provider.

    The settings page renders these as additional single-select PII detection
    options below the RaNER radio. All configured models are returned (each
    entry carries ``model_type``) so the UI can show embedding models as
    disabled; only ``llm`` models can actually serve text detection.
    """

    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        from services.model_provider_service import ModelProviderService

        def int_or_none(value) -> int | None:
            try:
                return int(value) if value not in (None, "") else None
            except (TypeError, ValueError):
                return None

        _, tenant_id = current_account_with_tenant()
        service = ModelProviderService()

        models: list[dict[str, object]] = []
        for provider in service.get_provider_list(tenant_id=tenant_id):
            label_en = provider.label.en_us if provider.label else ""
            if "ollama" not in provider.provider.lower() and label_en != "Ollama":
                continue

            # Ollama's base URL normally lives on each model credential, but a
            # provider-level ``base_url`` (when present) is used as fallback.
            provider_credentials: dict = {}
            try:
                provider_credentials = service.get_provider_credential(
                    tenant_id=tenant_id, provider=provider.provider
                ) or {}
            except Exception:
                _logger.exception("Failed to read Ollama provider credential (provider=%s)", provider.provider)

            for model in provider.custom_configuration.custom_models or []:
                model_type = model.model_type.value
                api_base_url = ""
                context_size = None
                max_tokens = None
                try:
                    credential = service.get_model_credential(
                        tenant_id=tenant_id,
                        provider=provider.provider,
                        model_type=model_type,
                        model=model.model,
                        credential_id=model.current_credential_id,
                    )
                    credentials = (credential or {}).get("credentials") or {}
                    url = credentials.get("base_url") or credentials.get("api_base_url") or ""
                    if isinstance(url, str):
                        api_base_url = url
                    context_size = int_or_none(credentials.get("context_size"))
                    # Ollama custom models store "最大 token 上限" as ``max_tokens``.
                    max_tokens = int_or_none(credentials.get("max_tokens"))
                except Exception:
                    _logger.exception(
                        "Failed to read Ollama model credential (provider=%s, model=%s)",
                        provider.provider,
                        model.model,
                    )

                if not api_base_url:
                    url = provider_credentials.get("base_url") or provider_credentials.get("api_base_url") or ""
                    if isinstance(url, str):
                        api_base_url = url

                models.append(
                    {
                        "provider": provider.provider,
                        "model": model.model,
                        "model_type": model_type,
                        "api_base_url": api_base_url,
                        "context_size": context_size,
                        "max_tokens": max_tokens,
                    }
                )

        models.sort(key=operator.itemgetter("model", "provider"))
        return {"models": models}


@console_ns.route("/inner/raner/vl-prompt")
class VlPromptApi(Resource):
    """Read/write the Qwen2-VL image-detection prompt file (``detect.txt``).

    The prompt lives on disk (``api/internal/qwen_vl/prompts/detect.txt``)
    and ``_load_prompt()`` re-reads it on every inference call, so saving
    here takes effect immediately without a restart. The factory default is
    backed up in ``detect.default.txt`` (created at development time, never
    written at runtime) and powers the console "reset to default" action.
    """

    MAX_PROMPT_LENGTH = 20000

    @console_ns.doc("get_vl_prompt")
    @console_ns.doc(description="Get the current and default image-detection prompt")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Return the live prompt, the factory default, and whether customized."""
        try:
            current, default = get_detection_prompt_files()
        except OSError:
            return {"error": "Prompt file is missing or unreadable"}, 404

        return {
            "content": current,
            "default_content": default,
            "is_custom": current != default,
        }, 200

    @console_ns.doc("save_vl_prompt")
    @console_ns.doc(description="Save an edited image-detection prompt to detect.txt")
    @console_ns.expect(
        console_ns.model(
            "SaveVlPromptRequest",
            {
                "content": fields.String(
                    required=True,
                    description="Full prompt text to persist (non-empty, <= 20000 chars)",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Persist the edited prompt back to ``detect.txt`` (immediate effect)."""
        _require_button_permission("image.save_vl_prompt")
        data = request.json or {}
        content = (data.get("content") or "").strip()

        if not content:
            return {"error": "content is required"}, 400
        if len(content) > self.MAX_PROMPT_LENGTH:
            return {"error": f"content exceeds {self.MAX_PROMPT_LENGTH} characters"}, 400

        try:
            save_detection_prompt_file(content)
        except OSError:
            return {"error": "Prompt file is not writable"}, 500

        return {"success": True}, 200


@console_ns.route("/inner/raner/memprivacy-prompt/preview")
class MemprivacyPromptPreviewApi(Resource):
    """Render the full MemPrivacy prompt template from the current DB config.

    Read-only preview powering the settings screen's "Prompt 预览" button.
    Renders exactly what the next detection task would send to the model:
    the DB-assembled base (seven fixed sections + PL level manuals + the
    checked types — unchecked types are simply absent from the manual; there
    is no separate detection-scope block). No dialogue content is involved —
    the ``{real_name}`` / ``{input_dialogue_content}`` placeholders are
    returned intact. Callers should save before previewing so the rendered
    text mirrors the stored configuration.
    """

    @console_ns.doc("preview_memprivacy_prompt")
    @console_ns.doc(description="Assemble and return the current MemPrivacy prompt template")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        from internal.memprivacy.memprivacy_infer import (
            ScopeContextError,
            load_memprivacy_scope_context,
            render_prompt_template,
        )
        from internal.memprivacy.prompt_assembler import PromptAssemblyError

        try:
            # Loaded first as a taxonomy sanity guard (empty/corrupt tables
            # surface as a 500 with the loader's message, not a silent
            # near-empty prompt).
            load_memprivacy_scope_context()
            assembled = render_prompt_template()
        except (PromptAssemblyError, ScopeContextError) as e:
            return {"error": str(e)}, 500
        return {"assembled": assembled}, 200


@console_ns.route("/inner/raner/memprivacy-prompt-levels/<string:level>")
class MemprivacyPromptLevelApi(Resource):
    """Edit one Privacy Level section's English text (heading/definition/core).

    Saves to ``memprivacy_prompt_levels``; the prompt is assembled from this
    table on every detection call, so the change reaches the model on the
    next detection run (no restart).
    """

    @console_ns.doc("update_memprivacy_prompt_level")
    @console_ns.doc(description="Update a Privacy Level section's English prompt text")
    @console_ns.expect(
        console_ns.model(
            "UpdateMemprivacyPromptLevelRequest",
            {
                "heading_en": fields.String(required=False, description="Heading text after 'PLx: '"),
                "heading_tag_en": fields.String(required=False, description="Trailing parenthetical"),
                "definition_en": fields.String(required=False, description="Definition line body"),
                "core_standard_en": fields.String(required=False, description="Core Standard line body"),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, level: str):
        from models.memprivacy_prompt_level import MemprivacyPromptLevel

        _require_button_permission("mp.edit_level")
        level = (level or "").strip().upper()
        row = db.session.get(MemprivacyPromptLevel, level)
        if not row:
            return {"error": "Level not found"}, 404

        data = request.json or {}
        editable = ("heading_en", "heading_tag_en", "definition_en", "core_standard_en")
        for col in editable:
            if col in data:
                value = str(data[col] or "").strip()
                if not value:
                    return {"error": f"{col} cannot be empty"}, 400
                setattr(row, col, value)
        row.is_customized = True

        db.session.commit()
        # The prompt is assembled from these tables on every detection call,
        # so the edit reaches the model on the next run without any rewrite.
        return {"success": True, "level": row.level}, 200


def _normalize_identifier_kind(value: object) -> str | None:
    """Normalize the GB/T 42460 identifier-category value.

    Accepts ``"direct"`` / ``"quasi"`` (case-insensitive); any other value
    (empty string, None, unknown) maps to ``None`` = not an identifier,
    which is how security credentials / communication content are stored.
    """
    text = str(value or "").strip().lower()
    if text in {"direct", "quasi"}:
        return text
    return None


@console_ns.route("/inner/raner/memprivacy-scope")
class MemprivacyScopeApi(Resource):
    """Read/write the MemPrivacy detection taxonomy (text modes 2/3).

    The full taxonomy — the 28 factory Standard Type Tags plus any
    admin-defined custom types — lives in the ``memprivacy_scope_types``
    table (``models/memprivacy_scope_type.py``), which is the single source
    of truth at runtime. GET returns every row with its ``enabled`` flag
    (the settings-table checkbox); POST persists the checkbox state in bulk.
    Custom type CRUD lives in ``MemprivacyCustomTypesApi`` /
    ``MemprivacyCustomTypeApi`` below.

    Detection-time enforcement lives in ``memprivacy_infer``: the enabled set
    is injected into the prompt as a detection-scope block AND applied as a
    post-filter on model output. RaNER/regex mode (mode 1) is unaffected.
    """

    @console_ns.doc("get_memprivacy_scope")
    @console_ns.doc(description="Get the MemPrivacy detection taxonomy with per-type enabled flags")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Return all scope types (factory + custom) with their enabled state."""
        from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context
        from models.memprivacy_prompt_level import MemprivacyPromptLevel

        ctx = load_memprivacy_scope_context()

        types = [
            {
                "id": str(t["id"]) if t["id"] else "",
                "code": str(t["code"]),
                "privacy_level": str(t["privacy_level"]),
                "label_en": str(t["label_en"]),
                "label_zh": str(t["label_zh"]),
                "group": str(t["group"]),
                "group_en": str(t.get("group_en") or ""),
                "rule": str(t["rule"]),
                "rule_en": str(t.get("rule_en") or ""),
                "rule_note_en": str(t.get("rule_note_en") or ""),
                "aliases": list(t["aliases"]),
                "mask_char_rule": str(t.get("mask_char_rule") or ""),
                "identifier_kind": str(t.get("identifier_kind") or ""),
                "is_builtin": bool(t["is_builtin"]),
                "enabled": bool(t["enabled"]),
                "ui_disabled": bool(t.get("ui_disabled") or False),
                "sort_order": int(t.get("sort_order") or 0),
            }
            for t in ctx.types
        ]

        # Privacy Level section English text (structured prompt assembly).
        levels = [
            {
                "level": row.level,
                "heading_en": row.heading_en,
                "heading_tag_en": row.heading_tag_en,
                "definition_en": row.definition_en,
                "core_standard_en": row.core_standard_en,
                "bullet_sep": row.bullet_sep,
                "is_customized": bool(row.is_customized),
            }
            for row in db.session.scalars(select(MemprivacyPromptLevel)).all()
        ]
        levels.sort(key=operator.itemgetter("level"), reverse=True)

        # Read-only fixed sections (core principles / PL1 negatives /
        # granularity rules / few-shot example …) shown in the settings UI
        # for reference. They live in code_dictionary (code_type='mpstatic');
        # a failure to load degrades to an empty dict so the taxonomy
        # management above still loads.
        static_sections: dict[str, str] = {}
        static_tips: dict[str, str] = {}
        try:
            from internal.memprivacy.prompt_assembler import load_static_sections

            static_sections = load_static_sections()
        except Exception:
            logger.exception("Failed to load static prompt sections for settings UI")

        # Per-section Chinese tooltip text (code_type='mptip'). Admin-editable
        # in the settings UI; absent rows degrade to empty strings so the
        # Infotip simply shows nothing instead of breaking the page.
        try:
            from models.code_dictionary import CodeDictionary

            tip_rows = db.session.scalars(select(CodeDictionary).where(CodeDictionary.code_type == "mptip")).all()
            static_tips = {row.code_level1: (row.code_content or "") for row in tip_rows}
        except Exception:
            logger.exception("Failed to load static prompt section tips for settings UI")

        # ``configured`` kept for frontend compatibility; the taxonomy is now
        # always table-driven so it is always true.
        return {
            "configured": True,
            "types": types,
            "levels": levels,
            "static_sections": static_sections,
            "static_tips": static_tips,
            "total": len(types),
        }, 200

    @console_ns.doc("save_memprivacy_scope")
    @console_ns.doc(description="Persist the enabled MemPrivacy detection-scope type codes")
    @console_ns.expect(
        console_ns.model(
            "SaveMemprivacyScopeRequest",
            {
                "codes": fields.List(
                    fields.String(),
                    required=True,
                    description="Canonical scope codes (e.g. 'P401') that are enabled",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Persist checkbox state onto the ``memprivacy_scope_types`` rows."""
        _require_button_permission("mp.save_apply")
        from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context
        from models.memprivacy_scope_type import MemprivacyScopeType

        data = request.json or {}
        codes = data.get("codes")
        if not isinstance(codes, list):
            return {"error": "codes must be a list of scope type codes"}, 400

        # Load once: guarantees the table is seeded and gives the valid set.
        ctx = load_memprivacy_scope_context()
        selected = {str(c).strip() for c in codes}

        rows = db.session.scalars(select(MemprivacyScopeType)).all()
        enabled_count = 0
        for row in rows:
            # ui_disabled types are permanently retired: force them off
            # regardless of what the client sends.
            if row.ui_disabled:
                row.enabled = False
            else:
                row.enabled = row.code in selected
            if row.enabled:
                enabled_count += 1
        db.session.commit()

        return {"success": True, "configured": True, "enabled_count": enabled_count}, 200


@console_ns.route("/inner/raner/memprivacy-scope-snapshots")
class MemprivacyScopeSnapshotsApi(Resource):
    """Named snapshots of the MemPrivacy checkbox selection (text modes 2/3).

    The settings screen used to keep exactly one selection: saving overwrote
    ``memprivacy_scope_types.enabled``. Admins can now save several selections
    under their own names (e.g. ``aaa`` with 10 checked types, ``bbb`` with 20)
    and restore one later.

    Invariants:

    - A snapshot is **not** the live detection config. Detection keeps reading
      ``memprivacy_scope_types.enabled``; loading a snapshot only restores the
      checkboxes in the UI, and the admin presses Save to persist it.
    - ``codes`` is a JSON array of scope type codes with no foreign key to the
      taxonomy, so deleting a type never blocks on old snapshots. Both write
      and load tolerate codes that no longer exist.
    - ``name`` is unique: posting an existing name overwrites that row and the
      response reports ``overwritten=True`` so the UI can warn.
    """

    @console_ns.doc("list_memprivacy_scope_snapshots")
    @console_ns.doc(description="List saved MemPrivacy scope snapshots (newest first)")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Return every snapshot with its checked codes, newest first."""
        from models.memprivacy_scope_snapshot import MemprivacyScopeSnapshot

        rows = db.session.scalars(
            select(MemprivacyScopeSnapshot).order_by(MemprivacyScopeSnapshot.updated_at.desc())
        ).all()

        return {
            "snapshots": [
                {
                    "id": str(row.id),
                    "name": row.name,
                    "codes": row.code_list,
                    "enabled_count": int(row.enabled_count or 0),
                    "created_at": row.created_at.isoformat() if row.created_at else None,
                    "updated_at": row.updated_at.isoformat() if row.updated_at else None,
                }
                for row in rows
            ],
            "total": len(rows),
        }, 200

    @console_ns.doc("save_memprivacy_scope_snapshot")
    @console_ns.doc(description="Save (or overwrite by name) a MemPrivacy scope snapshot")
    @console_ns.expect(
        console_ns.model(
            "SaveMemprivacyScopeSnapshotRequest",
            {
                "name": fields.String(required=True, description="Unique snapshot display name"),
                "codes": fields.List(
                    fields.String(),
                    required=True,
                    description="Checked scope type codes (e.g. 'P401')",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Upsert a snapshot by name; the live enabled flags are untouched."""
        _require_button_permission("mp.save_snapshot")
        from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context
        from models.memprivacy_scope_snapshot import MemprivacyScopeSnapshot

        data = request.json or {}
        name = str(data.get("name") or "").strip()
        codes = data.get("codes")
        if not name:
            return {"error": "name is required"}, 400
        if len(name) > 128:
            return {"error": "name must be at most 128 characters"}, 400
        if not isinstance(codes, list):
            return {"error": "codes must be a list of scope type codes"}, 400

        # Keep only codes the taxonomy still knows about: a snapshot must not
        # claim to hold types that were deleted between save and now.
        ctx = load_memprivacy_scope_context()
        valid = {str(t["code"]) for t in ctx.types}
        normalized = [str(code).strip() for code in codes if str(code).strip() in valid]

        row = db.session.scalars(
            select(MemprivacyScopeSnapshot).where(MemprivacyScopeSnapshot.name == name)
        ).first()
        overwritten = row is not None
        if row is None:
            row = MemprivacyScopeSnapshot(name=name)
            db.session.add(row)
        row.name = name
        row.set_codes(normalized)
        db.session.commit()

        return {
            "success": True,
            "id": str(row.id),
            "name": row.name,
            "enabled_count": int(row.enabled_count or 0),
            "overwritten": overwritten,
        }, 200


@console_ns.route("/inner/raner/memprivacy-scope-snapshots/<snapshot_id>")
class MemprivacyScopeSnapshotApi(Resource):
    """Delete one saved MemPrivacy scope snapshot.

    Deletion is a hard row delete and deliberately does not touch
    ``memprivacy_scope_types.enabled`` — removing a saved snapshot must never
    change what the detector currently uses.
    """

    @console_ns.doc("delete_memprivacy_scope_snapshot")
    @console_ns.doc(description="Delete a saved MemPrivacy scope snapshot")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, snapshot_id: str):
        """Delete the snapshot row; the live enabled flags stay as they are."""
        _require_button_permission("mp.delete_snapshot")
        from models.memprivacy_scope_snapshot import MemprivacyScopeSnapshot

        row = db.session.get(MemprivacyScopeSnapshot, snapshot_id)
        if not row:
            return {"error": "Snapshot not found"}, 404

        db.session.delete(row)
        db.session.commit()
        return {"message": "Snapshot deleted successfully"}, 204


# The seven fixed prompt sections (code_type='mpstatic') plus their Chinese
# tooltip text (code_type='mptip') share the same code_level1 keys. Editable
# one section at a time from the settings UI.
_STATIC_SECTION_KEYS = frozenset(
    (
        "role_task",
        "core_principles",
        "pl1_negatives",
        "granularity",
        "output_format",
        "few_shot",
        "input_anchor",
    )
)


@console_ns.route("/inner/raner/memprivacy-static-sections/<string:key>")
class MemprivacyStaticSectionApi(Resource):
    """Edit one fixed prompt section's English body and/or its Chinese tooltip.

    Both payloads live in ``code_dictionary``:
    - the prompt body on ``code_type='mpstatic'`` (``code_content``),
    - the UI tooltip on ``code_type='mptip'`` (``code_content``).

    Either field may be sent alone; an empty string is rejected so the admin
    cannot wipe a section by mistake. Changes reach the model on the next
    detection call (prompt is assembled from the DB every time).
    """

    @console_ns.doc("update_memprivacy_static_section")
    @console_ns.doc(description="Update one fixed prompt section's English body and/or Chinese tooltip")
    @console_ns.expect(
        console_ns.model(
            "UpdateMemprivacyStaticSectionRequest",
            {
                "content": fields.String(required=False, description="English prompt body for this section"),
                "tip": fields.String(required=False, description="Chinese tooltip text shown in the settings UI"),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, key: str):
        from models.code_dictionary import CodeDictionary

        key = (key or "").strip()
        if key not in _STATIC_SECTION_KEYS:
            return {"error": f"Unknown static section key: {key}"}, 400

        data = request.json or {}
        content = data.get("content")
        tip = data.get("tip")
        if content is None and tip is None:
            return {"error": "At least one of 'content' or 'tip' must be provided"}, 400
        if content is not None:
            _require_button_permission("mp.save_static_section")
        if tip is not None:
            _require_button_permission("mp.edit_static_tip")

        if content is not None:
            content = str(content or "").strip()
            if not content:
                return {"error": "content cannot be empty"}, 400
        if tip is not None:
            tip = str(tip or "").strip()
            # tip may legitimately be empty (admin cleared it); allow that.

        changed = False

        if content is not None:
            row = db.session.scalars(
                select(CodeDictionary).where(
                    CodeDictionary.code_type == "mpstatic",
                    CodeDictionary.code_level1 == key,
                )
            ).first()
            if not row:
                return {"error": f"Static section row not found for key: {key}"}, 404
            row.code_content = content
            changed = True

        if tip is not None:
            row = db.session.scalars(
                select(CodeDictionary).where(
                    CodeDictionary.code_type == "mptip",
                    CodeDictionary.code_level1 == key,
                )
            ).first()
            if row is None:
                # Tip row may not exist yet (admin is adding a tooltip for
                # the first time); create it on demand.
                row = CodeDictionary(
                    code_type="mptip",
                    type_name="MemPrivacy段落提示",
                    code_level1=key,
                    code_level2=None,
                    code_name=key,
                    code_content=tip,
                    enabled=True,
                    sort_order=0,
                )
                db.session.add(row)
            else:
                row.code_content = tip
            changed = True

        if changed:
            db.session.commit()
        return {"success": True, "key": key}, 200


@console_ns.route("/inner/raner/memprivacy-custom-types")
class MemprivacyCustomTypesApi(Resource):
    """Create admin-defined sensitive types for the MemPrivacy taxonomy.

    Custom rows get a generated ``C0xx`` code (isolated from the builtin
    ``P2xx/P3xx/P4xx`` space) and are inserted with ``enabled=True`` so they
    appear pre-checked in the scope table. Their ``rule`` text is injected
    into the detection prompt (see ``MemprivacyScopeContext``) so the model
    knows the tag; the label/aliases feed the output normaliser.
    """

    @console_ns.doc("create_memprivacy_custom_type")
    @console_ns.doc(description="Create a custom sensitive type")
    @console_ns.expect(
        console_ns.model(
            "CreateMemprivacyCustomTypeRequest",
            {
                "label_en": fields.String(required=True, description="English tag the model emits"),
                "label_zh": fields.String(required=True, description="Chinese display name"),
                "privacy_level": fields.String(required=True, description="PL2 / PL3 / PL4"),
                "group": fields.String(required=False, description="Theme group in the settings table"),
                "group_en": fields.String(required=False, description="English group label rendered into the prompt"),
                "rule": fields.String(required=False, description="Chinese detection summary"),
                "rule_en": fields.String(required=False, description="English rule fragment rendered into the prompt"),
                "rule_note_en": fields.String(required=False, description="Optional *[Note]* sub-bullet"),
                "aliases": fields.List(fields.String(), required=False, description="Variant labels"),
                "identifier_kind": fields.String(
                    required=False,
                    description="GB/T 42460 identifier category: 'direct' / 'quasi' / empty (not an identifier)",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Create a custom type row."""
        _require_button_permission("mp.add_type")
        from sqlalchemy import func as sa_func

        from models.memprivacy_scope_type import MemprivacyScopeType

        data = request.json or {}
        label_en = str(data.get("label_en") or "").strip()
        label_zh = str(data.get("label_zh") or "").strip()
        privacy_level = str(data.get("privacy_level") or "").strip().upper()
        identifier_kind = _normalize_identifier_kind(data.get("identifier_kind"))

        if not label_en or not label_zh:
            return {"error": "label_en and label_zh are required"}, 400
        if privacy_level not in {"PL2", "PL3", "PL4"}:
            return {"error": "privacy_level must be one of PL2, PL3, PL4"}, 400

        # The English tag doubles as the output normaliser key: it must not
        # collide with any existing tag or alias.
        existing_labels = {row.label_en.casefold() for row in db.session.scalars(select(MemprivacyScopeType)).all()}
        if label_en.casefold() in existing_labels:
            return {"error": f"A type with the tag '{label_en}' already exists"}, 409

        aliases = [str(a).strip() for a in (data.get("aliases") or []) if str(a).strip()]

        # Next free C-number: scan existing custom codes (C001, C002, ...).
        max_num = 0
        for code in db.session.scalars(
            select(MemprivacyScopeType.code).where(MemprivacyScopeType.code.like("C%"))
        ).all():
            suffix = str(code)[1:]
            if suffix.isdigit():
                max_num = max(max_num, int(suffix))
        code = f"C{max_num + 1:03d}"

        max_sort = db.session.scalar(select(sa_func.max(MemprivacyScopeType.sort_order))) or 0

        row = MemprivacyScopeType(
            code=code,
            privacy_level=privacy_level,
            label_en=label_en,
            label_zh=label_zh,
            group_name=str(data.get("group") or "").strip(),
            group_en=(str(data.get("group_en") or "").strip() or None),
            rule=str(data.get("rule") or "").strip(),
            rule_en=(str(data.get("rule_en") or "").strip() or None),
            rule_note_en=(str(data.get("rule_note_en") or "").strip() or None),
            aliases=",".join(aliases),
            identifier_kind=identifier_kind,
            is_builtin=False,
            sort_order=int(max_sort) + 1,
            enabled=True,
        )
        db.session.add(row)
        db.session.commit()

        return {"id": str(row.id), "code": row.code, "label_en": row.label_en}, 201


@console_ns.route("/inner/raner/memprivacy-custom-types/<type_id>")
class MemprivacyCustomTypeApi(Resource):
    """Edit / delete a taxonomy row.

    PUT is allowed for BOTH builtin and custom rows (the admin can rename,
    regroup or re-describe factory types — the taxonomy is fully
    table-driven). DELETE is restricted to custom rows: factory types are
    part of the product's detection contract and cannot be removed, only
    disabled via the scope checkbox.
    """

    @console_ns.doc("update_memprivacy_custom_type")
    @console_ns.doc(description="Update a sensitive type (builtin or custom)")
    @console_ns.expect(
        console_ns.model(
            "UpdateMemprivacyCustomTypeRequest",
            {
                "label_en": fields.String(required=False),
                "label_zh": fields.String(required=False),
                "privacy_level": fields.String(required=False),
                "group": fields.String(required=False),
                "group_en": fields.String(required=False),
                "rule": fields.String(required=False),
                "rule_en": fields.String(required=False),
                "rule_note_en": fields.String(required=False),
                "aliases": fields.List(fields.String(), required=False),
                "sort_order": fields.Integer(required=False),
                "identifier_kind": fields.String(
                    required=False,
                    description="GB/T 42460 identifier category: 'direct' / 'quasi' / empty (not an identifier)",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, type_id: str):
        """Update a taxonomy row."""
        from models.memprivacy_scope_type import MemprivacyScopeType

        _require_button_permission("mp.edit_type")
        row = db.session.get(MemprivacyScopeType, type_id)
        if not row:
            return {"error": "Type not found"}, 404
        if row.ui_disabled:
            return {"error": "This type is permanently disabled and cannot be edited"}, 403

        data = request.json or {}

        if "privacy_level" in data:
            level = str(data["privacy_level"] or "").strip().upper()
            if level not in {"PL2", "PL3", "PL4"}:
                return {"error": "privacy_level must be one of PL2, PL3, PL4"}, 400
            row.privacy_level = level

        if "label_en" in data:
            new_label = str(data["label_en"] or "").strip()
            if not new_label:
                return {"error": "label_en cannot be empty"}, 400
            clash = (
                db.session.query(MemprivacyScopeType)
                .filter(
                    MemprivacyScopeType.id != row.id,
                    db.func.lower(MemprivacyScopeType.label_en) == new_label.casefold(),
                )
                .first()
            )
            if clash:
                return {"error": f"A type with the tag '{new_label}' already exists"}, 409
            row.label_en = new_label

        if "label_zh" in data:
            new_zh = str(data["label_zh"] or "").strip()
            if not new_zh:
                return {"error": "label_zh cannot be empty"}, 400
            row.label_zh = new_zh

        if "group" in data:
            row.group_name = str(data["group"] or "").strip()
        if "group_en" in data:
            row.group_en = str(data["group_en"] or "").strip() or None
        if "rule" in data:
            row.rule = str(data["rule"] or "").strip()
        if "rule_en" in data:
            row.rule_en = str(data["rule_en"] or "").strip() or None
        if "rule_note_en" in data:
            row.rule_note_en = str(data["rule_note_en"] or "").strip() or None
        if "aliases" in data:
            aliases = [str(a).strip() for a in (data.get("aliases") or []) if str(a).strip()]
            row.aliases = ",".join(aliases)
        if "mask_char_rule" in data:
            # Empty string clears the rule (mask every character, the
            # default); otherwise it must parse as "start,end" char indexes.
            raw_rule = str(data.get("mask_char_rule") or "").strip()
            if not raw_rule:
                row.mask_char_rule = None
            else:
                from internal.image_mask.burn_in import parse_mask_char_rule

                if parse_mask_char_rule(raw_rule) is None:
                    return {"error": "mask_char_rule must be \"start,end\" (e.g. \"-4,-1\" or \"2,\")"}, 400
                row.mask_char_rule = raw_rule
        if "sort_order" in data:
            try:
                sort_order = int(data["sort_order"])
            except (TypeError, ValueError):
                return {"error": "sort_order must be an integer"}, 400
            if sort_order < 0:
                return {"error": "sort_order must be >= 0"}, 400
            row.sort_order = sort_order
        if "identifier_kind" in data:
            row.identifier_kind = _normalize_identifier_kind(data["identifier_kind"])

        db.session.commit()
        # Builtin text fields are read from this table when the prompt is
        # assembled at detection time, so edits take effect on the next run.
        return {"id": str(row.id), "code": row.code, "label_en": row.label_en, "label_zh": row.label_zh}, 200

    @console_ns.doc("delete_memprivacy_custom_type")
    @console_ns.doc(description="Delete a sensitive type (builtin and ui-disabled rows included)")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, type_id: str):
        """Delete a taxonomy row — builtin and ui-disabled rows included.

        Deletion is a hard row delete: memprivacy_scope_types is not referenced
        by any foreign key, and the detection prompt is re-assembled from the
        DB on the next run, so the removed type simply stops appearing there.
        Rows still ticked in some saved scope stop being effective as soon as
        the row is gone; historical results keep their code/label snapshots.
        Note the post-filter treats a now-unknown code emitted by the model as
        an unknown NEW type (fail-open) — that is pre-existing behaviour, not
        specific to deletion.
        """
        from models.memprivacy_scope_type import MemprivacyScopeType

        _require_button_permission("mp.delete_type")
        row = db.session.get(MemprivacyScopeType, type_id)
        if not row:
            return {"error": "Type not found"}, 404

        db.session.delete(row)
        db.session.commit()
        return {"message": "Type deleted successfully"}, 204


@console_ns.route("/inner/raner/sensitive-regex-rules")
class SensitiveRegexRulesApi(Resource):
    @console_ns.doc("get_sensitive_regex_rules")
    @console_ns.doc(description="Get all sensitive regex rules for management UI")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Get all sensitive regex rules ordered by priority (for management)."""
        from models.sensitive_regex_rule import SensitiveRegexRule

        rules = db.session.scalars(select(SensitiveRegexRule).order_by(SensitiveRegexRule.priority.asc())).all()

        return {
            "rules": [
                {
                    "id": rule.id,
                    "name": rule.name,
                    "entity_type": rule.entity_type,
                    "pattern": rule.pattern,
                    "priority": rule.priority,
                    "enabled": rule.enabled,
                    "description": rule.description,
                }
                for rule in rules
            ],
            "total": len(rules),
        }, 200

    @console_ns.doc("create_sensitive_regex_rule")
    @console_ns.doc(description="Create a new sensitive regex rule")
    @console_ns.expect(
        console_ns.model(
            "CreateSensitiveRegexRuleRequest",
            {
                "name": fields.String(required=True, description="Rule display name"),
                "entity_type": fields.String(required=True, description="Entity type identifier"),
                "pattern": fields.String(required=True, description="Regex pattern string"),
                "priority": fields.Integer(required=False, default=0, description="Match priority (lower = first)"),
                "enabled": fields.Boolean(required=False, default=True, description="Whether the rule is enabled"),
                "description": fields.String(required=False, description="Rule description"),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Create a new sensitive regex rule."""
        import re

        _require_button_permission("text.save_regex_rule")
        data = request.json
        name = data.get("name", "").strip()
        entity_type = data.get("entity_type", "").strip()
        pattern = data.get("pattern", "").strip()

        if not name or not entity_type or not pattern:
            return {"error": "name, entity_type, and pattern are required"}, 400

        try:
            re.compile(pattern)
        except re.error as e:
            return {"error": f"Invalid regex pattern: {e}"}, 400

        from models.sensitive_regex_rule import SensitiveRegexRule

        rule = SensitiveRegexRule(
            name=name,
            entity_type=entity_type,
            pattern=pattern,
            priority=data.get("priority", 0),
            enabled=data.get("enabled", True),
            description=data.get("description", ""),
        )
        db.session.add(rule)
        db.session.commit()

        return {
            "id": rule.id,
            "name": rule.name,
            "entity_type": rule.entity_type,
            "pattern": rule.pattern,
            "priority": rule.priority,
            "enabled": rule.enabled,
            "description": rule.description,
        }, 201


@console_ns.route("/inner/raner/sensitive-regex-rules/<rule_id>")
class SensitiveRegexRuleApi(Resource):
    @console_ns.doc("update_sensitive_regex_rule")
    @console_ns.doc(description="Update an existing sensitive regex rule")
    @console_ns.expect(
        console_ns.model(
            "UpdateSensitiveRegexRuleRequest",
            {
                "name": fields.String(required=False),
                "entity_type": fields.String(required=False),
                "pattern": fields.String(required=False),
                "priority": fields.Integer(required=False),
                "enabled": fields.Boolean(required=False),
                "description": fields.String(required=False),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, rule_id: str):
        """Update an existing sensitive regex rule."""
        import re

        from models.sensitive_regex_rule import SensitiveRegexRule

        _require_button_permission("text.save_regex_rule")
        rule = db.session.get(SensitiveRegexRule, rule_id)
        if not rule:
            return {"error": "Rule not found"}, 404

        data = request.json

        pattern = data.get("pattern")
        if pattern:
            try:
                re.compile(pattern)
            except re.error as e:
                return {"error": f"Invalid regex pattern: {e}"}, 400

        for field in ("name", "entity_type", "pattern", "priority", "enabled", "description"):
            if field in data:
                setattr(rule, field, data[field])

        db.session.commit()

        return {
            "id": rule.id,
            "name": rule.name,
            "entity_type": rule.entity_type,
            "pattern": rule.pattern,
            "priority": rule.priority,
            "enabled": rule.enabled,
            "description": rule.description,
        }, 200

    @console_ns.doc("delete_sensitive_regex_rule")
    @console_ns.doc(description="Delete a sensitive regex rule")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, rule_id: str):
        """Delete a sensitive regex rule."""
        from models.sensitive_regex_rule import SensitiveRegexRule

        _require_button_permission("text.delete_regex_rule")
        rule = db.session.get(SensitiveRegexRule, rule_id)
        if not rule:
            return {"error": "Rule not found"}, 404

        db.session.delete(rule)
        db.session.commit()

        return {"message": "Rule deleted successfully"}, 204


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/clear-sensitive")
class DatasetClearSensitiveApi(Resource):
    @console_ns.doc("dataset_clear_sensitive")
    @console_ns.doc(
        description="Clear sensitive detection results for the current text mode and/or image engine.",
        params={
            "dataset_id": "Dataset ID",
            "document_id": "Document ID",
            "mode": "Text PII mode to clear (1=RaNER, 2=MP-4B, 3=MP-1.7B). If omitted, uses current setting.",
            "engine": "Image engine key to clear (qwen2-vl or pp-ocrv6-medium). If omitted, uses current setting.",
            "clear_image": "Whether to also clear image detection results (default true).",
        },
    )
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, document_id: UUID):
        """Remove sensitive entities produced by the active text mode and/or
        image engine from every segment of this document.

        Text-mode clearing: the column matching the active PII mode is set
        to ``NULL`` for every segment.  Other modes' columns stay untouched.

        Image-mode clearing: the dict key matching the active image engine is
        deleted from ``sensitive_entities_image``.  Other engine keys stay.
        If the resulting dict is empty the whole column is set to ``NULL``.
        """
        current_user, _ = current_account_with_tenant()

        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        # Determine which text-mode column to clear.
        mode = request.args.get("mode") or get_current_pii_mode()
        clear_image = request.args.get("clear_image", "true").lower() != "false"
        engine = request.args.get("engine") or get_image_detection_engine()

        # Wipe text entities (and, when clear_image, the current engine's
        # image entities, token-usage records and burned masked copies).
        _clear_detection_results(document_id, mode, clear_image=clear_image, engine=engine)

        db.session.commit()
        return {"message": "Detection results cleared", "mode": mode}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/sensitive-entities")
class DatasetSensitiveEntitiesApi(Resource):
    @console_ns.doc("dataset_sensitive_entities")
    @console_ns.doc(description="Get all sensitive entities across all document segments")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, document_id: UUID):
        """Return a flattened list of every sensitive entity stored in the
        segment JSON field, together with the segment position and id so the
        frontend can jump to it.

        The source column is selected by the current PII detection mode:
        - mode ``"1"`` (RaNER + regex): reads ``sensitive_entities``
        - mode ``"2"`` (MemPrivacy 4B): reads ``sensitive_entities_memprivacy``
        - mode ``"3"`` (MemPrivacy 1.7B): reads ``sensitive_entities_memprivacy_17b``
        - mode ``"oc:..."`` (OpenAI-API-compatible): reads ``sensitive_entities_openai``
        - mode ``"ol:..."`` (Ollama model): reads ``sensitive_entities_ollama``

        In addition, image-detection entities from ``sensitive_entities_image``
        (for the currently selected image engine — Qwen2-VL or PP-OCRv6) are
        appended in the exact same order as the segment-list merge
        (``text_ents + image_ents``, see
        ``controllers/console/datasets/datasets_segments.py._resolve_sensitive_entities``)
        so ``entity_index`` stays aligned with the merged array the segment
        cards render. Image entities carry ``image_url`` so the frontend can
        badge them; segments that contain image entities only (no text hits)
        are included as well.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        # Pick the column matching the active mode so the frontend shows the
        # entities produced by the engine the user currently has selected.
        mode = get_current_pii_mode()
        target_attr = resolve_text_entities_field(mode)
        target_column = getattr(DocumentSegment, target_attr)

        segments = db.session.scalars(
            select(DocumentSegment)
            .where(
                DocumentSegment.document_id == document_id_str,
                DocumentSegment.tenant_id == current_tenant_id,
                DocumentSegment.enabled == True,
                DocumentSegment.status == SegmentStatus.COMPLETED,
                or_(
                    target_column.isnot(None),
                    DocumentSegment.sensitive_entities_image.isnot(None),
                ),
            )
            .order_by(DocumentSegment.position.asc())
        ).all()

        entities = []
        for seg in segments:
            text_ents = getattr(seg, target_attr) or []
            image_ents = _segment_image_entities(seg)
            if not text_ents and not image_ents:
                continue
            # Ordering MUST match the segment-list merge (text first, image
            # second) so entity_index points at the same entity in the merged
            # ``sensitive_entities`` array the segment cards render.
            for idx, ent in enumerate(list(text_ents) + list(image_ents)):
                entities.append(
                    {
                        "segment_id": seg.id,
                        "segment_position": seg.position,
                        "entity_index": idx,
                        "entity_text": ent.get("entity_text", ""),
                        "entity_type": ent.get("entity_type", ""),
                        "code": ent.get("code"),
                        "start": ent.get("start", 0),
                        "end": ent.get("end", 0),
                        "prob": ent.get("prob"),
                        "source": ent.get("source"),
                        "privacy_level": ent.get("privacy_level"),
                        "image_url": ent.get("image_url"),
                        # Image-detection entities carry a normalised 0-1000 bbox
                        # (and per-char bboxes for OCR engines) so the frontend
                        # can overlay a field-level highlight on the image when
                        # the user clicks the entity in the detection-result list.
                        "image_bbox": ent.get("image_bbox"),
                        "image_char_bboxes": ent.get("image_char_bboxes"),
                    }
                )

        return {
            "entities": entities,
            "total": len(entities),
        }, 200


# [2026-10-21 注释] 路由 batch-detect-sensitive-stream — 前端无任何按钮调用，多文档 SSE 流式检测并存库但不走 Celery。
# 批量检测已统一走 Celery。暂注释，需要时放开装饰器即可。
# @console_ns.route("/datasets/<uuid:dataset_id>/documents/batch-detect-sensitive-stream")
class BatchSensitiveDetectSaveStreamApi(Resource):
    @console_ns.doc("batch_sensitive_detect_save_stream")
    @console_ns.doc(description="Detect sensitive info across multiple documents with SSE progress")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @console_ns.expect(
        console_ns.model(
            "BatchDetectRequest",
            {
                "document_ids": fields.List(
                    fields.String(required=True),
                    required=True,
                    description="List of document IDs",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        """Stream sensitive-entity detection progress for multiple documents.

        Iterates over each selected document, running the existing
        ``_stream_detect_and_persist`` per document, and yields SSE events
        with both document-level and segment-level progress so the frontend
        can render a multi-level progress bar.

        Event schema::

            {"event": "batch_start", "total_documents": N, "mode": "3"}
            {"event": "document_start", "current_doc": i, "total_documents": N, "document_id": "..."}
            {"event": "progress", "current": i, "total": M, "segment_id": "...", "entities": k,
             "document_id": "...", "current_doc": ci, "total_documents": N}
            {"event": "document_done", "current_doc": i, "total_documents": N, "document_id": "...",
             "updated": U, "failed": F}
            {"event": "batch_done", "total_documents": N, "total_updated": U, "total_failed": F}
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        if not current_user.is_dataset_editor:
            raise Forbidden()

        data = request.json or {}
        document_ids = data.get("document_ids", [])
        if not document_ids:
            return {"error": "document_ids is required"}, 400

        mode = get_current_pii_mode()

        # Pre-check model availability + load the taxonomy snapshot ONCE for
        # the whole multi-document batch, before constructing the stream so
        # outages surface as JSON errors instead of killing the SSE mid-flight.
        scope_ctx = None
        try:
            if is_llm_mode(mode):
                from internal.memprivacy.memprivacy_infer import _ensure_model_available

                _ensure_model_available(tenant_id=current_tenant_id, mode=mode)
                scope_ctx = load_memprivacy_scope_context()
            else:
                from internal.raner_local.raner_infer import _ensure_raner_available

                _ensure_raner_available()
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        except ScopeContextError as e:
            logger.exception("Detection taxonomy unavailable before batch stream")
            raise InternalServerError(str(e))

        # Validate all document IDs exist in this dataset
        for doc_id in document_ids:
            doc = DocumentService.get_document(dataset_id_str, doc_id)
            if not doc:
                raise NotFound(f"Document {doc_id} not found in this dataset.")

        def _batch_stream():
            total_docs = len(document_ids)
            batch_start_evt = {
                "event": "batch_start",
                "total_documents": total_docs,
                "mode": mode,
            }
            yield f"data: {json.dumps(batch_start_evt)}\n\n"

            total_updated = 0
            total_failed = 0

            for doc_idx, doc_id in enumerate(document_ids):
                doc_start_evt = {
                    "event": "document_start",
                    "current_doc": doc_idx + 1,
                    "total_documents": total_docs,
                    "document_id": doc_id,
                }
                yield f"data: {json.dumps(doc_start_evt)}\n\n"

                # Run per-document detection using the existing generator
                batch_aborted = False
                for event_line in _stream_detect_and_persist(doc_id, current_tenant_id, scope_ctx=scope_ctx):
                    # Parse the inner event to enrich with doc-level progress
                    try:
                        inner_json = event_line.strip()
                        inner_json = inner_json.removeprefix("data: ")
                        evt = json.loads(inner_json)
                        if evt.get("event") == "model_unavailable":
                            # Model backend down: abort the whole batch.
                            evt["document_id"] = doc_id
                            evt["current_doc"] = doc_idx + 1
                            evt["total_documents"] = total_docs
                            yield f"data: {json.dumps(evt)}\n\n"
                            batch_aborted = True
                            break
                        # Enrich progress events with document-level counters
                        if evt.get("event") == "progress":
                            evt["document_id"] = doc_id
                            evt["current_doc"] = doc_idx + 1
                            evt["total_documents"] = total_docs
                        elif evt.get("event") == "done":
                            total_updated += evt.get("updated", 0)
                            total_failed += evt.get("failed", 0)
                            evt["document_id"] = doc_id
                            evt["current_doc"] = doc_idx + 1
                            evt["total_documents"] = total_docs
                            yield f"data: {json.dumps(evt)}\n\n"
                            break  # inner done event ends this document
                        yield f"data: {json.dumps(evt)}\n\n"
                    except Exception:
                        yield event_line
                if batch_aborted:
                    batch_done_evt = {
                        "event": "batch_done",
                        "total_documents": total_docs,
                        "total_updated": total_updated,
                        "total_failed": total_failed,
                        "aborted": True,
                        "error": "Model service unavailable",
                    }
                    yield f"data: {json.dumps(batch_done_evt)}\n\n"
                    return

            batch_done_evt = {
                "event": "batch_done",
                "total_documents": total_docs,
                "total_updated": total_updated,
                "total_failed": total_failed,
            }
            yield f"data: {json.dumps(batch_done_evt)}\n\n"

        return Response(
            stream_with_context(_batch_stream()),
            mimetype="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )


@console_ns.route("/datasets/<uuid:dataset_id>/sensitive-entities-summary")
class SensitiveEntitiesSummaryApi(Resource):
    @console_ns.doc("sensitive_entities_summary")
    @console_ns.doc(description="Get cross-document sensitive entity summary for a dataset")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        """Return aggregate sensitive entity statistics across all documents
        in a dataset, filtered by the current PII detection mode.

        Each segment contributes the entities of the active mode when present;
        otherwise the first non-empty text column in ``TEXT_ENTITY_FIELDS``
        priority order is used. That fallback keeps historical results visible
        after the admin switches detection engines, while a per-segment choice
        prevents double counting the same segment across modes.

        Returns:
            - ``document_count``: total documents in the dataset
            - ``detected_count``: documents with at least one detected entity
            - ``hit_count``: total entities across all detected documents
            - ``entity_type_distribution``: top N entity types with counts
            - ``top_documents``: documents ranked by entity count
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        mode = get_current_pii_mode()
        target_attr = resolve_text_entities_field(mode)
        fallback_attrs = tuple(attr for attr in TEXT_ENTITY_FIELDS if attr != target_attr)

        # Get all completed segments holding entities for the active mode, any
        # fallback text mode, or image entities for the currently selected image
        # engine, so image-only hits are counted the same way the all-entities
        # endpoint lists them.
        segments = db.session.scalars(
            select(DocumentSegment).where(
                DocumentSegment.dataset_id == dataset_id_str,
                DocumentSegment.tenant_id == current_tenant_id,
                DocumentSegment.enabled == True,
                DocumentSegment.status == SegmentStatus.COMPLETED,
                or_(
                    *(getattr(DocumentSegment, attr).isnot(None) for attr in TEXT_ENTITY_FIELDS),
                    DocumentSegment.sensitive_entities_image.isnot(None),
                ),
            )
        ).all()

        # Aggregate by document
        doc_entity_counts: dict[str, int] = {}
        entity_type_counts: dict[str, int] = {}
        total_entities = 0

        for seg in segments:
            # text entities for the active PII mode, falling back per segment to
            # the first non-empty column of another mode + image entities for the
            # currently selected image engine (same merge as segment cards)
            seg_text_entities = getattr(seg, target_attr) or []
            if not seg_text_entities:
                for attr in fallback_attrs:
                    candidate = getattr(seg, attr) or []
                    if candidate:
                        seg_text_entities = candidate
                        break
            seg_entities = seg_text_entities + _segment_image_entities(seg)
            if not seg_entities:
                continue
            doc_id = seg.document_id
            doc_entity_counts[doc_id] = doc_entity_counts.get(doc_id, 0) + len(seg_entities)
            total_entities += len(seg_entities)
            for ent in seg_entities:
                etype = ent.get("entity_type", "未知")
                entity_type_counts[etype] = entity_type_counts.get(etype, 0) + 1

        # Sort entity types by count desc
        sorted_types = sorted(entity_type_counts.items(), key=operator.itemgetter(1), reverse=True)
        entity_type_distribution = [{"entity_type": t, "count": c} for t, c in sorted_types[:20]]

        # Sort top documents by entity count desc
        sorted_docs = sorted(doc_entity_counts.items(), key=operator.itemgetter(1), reverse=True)
        top_documents = [{"document_id": d, "entity_count": c} for d, c in sorted_docs[:50]]

        return {
            "document_count": len({seg.document_id for seg in segments}) or len(doc_entity_counts),
            "detected_count": len(doc_entity_counts),
            "hit_count": total_entities,
            "entity_type_distribution": entity_type_distribution,
            "top_documents": top_documents,
            "mode": mode,
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/documents/browse-local")
class LocalFileBrowseApi(Resource):
    @console_ns.doc("browse_local_files")
    @console_ns.doc(description="Browse local filesystem directories and list scan-able files")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        """Return the folder tree (sub-directories) and a paginated list of
        files matching the allowed extensions under a given local path.

        Query parameters:
            - ``path``: absolute directory path to browse (required)
            - ``page``: 1-based page index for the file list (default 1)
            - ``limit``: files per page (default 10, max 2000); pass ``0``
              to return every matching file in one response without paging
              (used by the doc-masking file list, which has no pager UI)

        Response ``files.data[]`` items:
            - ``name`` / ``absolute_path`` / ``extension`` / ``size`` / ``mtime``
            - ``document_id``: id of the dataset Document previously detected for
              this local file (matched via ``doc_metadata.local_file_path``);
              ``null`` when the file has not been detected
            - ``upload_time`` / ``char_count`` / ``available``: populated from the
              matched document when present, otherwise ``null``
        """
        current_user, _current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        if not current_user.is_dataset_editor:
            raise Forbidden()

        raw_path = request.args.get("path") or ""
        try:
            page = max(1, int(request.args.get("page", 1)))
        except (TypeError, ValueError):
            page = 1
        try:
            limit = int(request.args.get("limit", 10))
        except (TypeError, ValueError):
            limit = 10
        # limit=0 disables file paging (single full listing); non-zero keeps
        # the classic page slice with a sane ceiling.
        limit = max(0, min(limit, 2000))
        # masking=1 widens the listed extensions with masking-only formats
        # (pptx) — detection task creation still rejects them.
        allowed_extensions = LOCAL_FILE_ALLOWED_EXTENSIONS
        if (request.args.get("masking") or "").strip() in ("1", "true", "yes"):
            allowed_extensions = LOCAL_FILE_ALLOWED_EXTENSIONS | LOCAL_FILE_BROWSE_MASKING_EXTRA_EXTENSIONS

        # ---- Special case: root-level browsing (no path specified) ----------
        # Return the allowed browse roots (e.g. Windows drives) as folders so
        # the frontend tree can render them as top-level selectable nodes.
        if not raw_path:
            allowed_roots = _get_local_file_browse_roots()
            root_folders: list[dict] = []
            for root in allowed_roots:
                root_display = root
                try:
                    if os.path.isdir(root):
                        has_children = False
                        try:
                            with os.scandir(root) as inner:
                                for _ in inner:
                                    has_children = True
                                    break
                        except (PermissionError, OSError):
                            pass
                        display_name = root.rstrip("/\\")
                        if display_name.endswith(":\\"):
                            display_name = display_name  # keep "d:\" shape for display
                        else:
                            display_name = os.path.basename(root.rstrip("/\\")) or root
                        root_folders.append(
                            {
                                "name": display_name,
                                "path": root,
                                "has_children": has_children,
                            }
                        )
                except (PermissionError, OSError):
                    continue
            return {
                "current_path": "",
                "parent_path": None,
                "folders": root_folders,
                "files": {
                    "total": 0,
                    "page": 1,
                    "limit": limit,
                    "data": [],
                },
            }, 200

        dir_path = _validate_local_path(raw_path)

        # ---- 1. enumerate sub folders (only those that have at least one
        # child entry: either a sub-directory or a matching file) ----------
        folders: list[dict] = []
        files: list[dict] = []
        try:
            with os.scandir(dir_path) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            # Skip directories we cannot stat or scan
                            try:
                                entry.stat()
                            except (PermissionError, OSError):
                                continue
                            # has_children: scan at most one level to decide
                            has_children = False
                            try:
                                with os.scandir(entry.path) as inner:
                                    for _ in inner:
                                        has_children = True
                                        break
                            except (PermissionError, OSError):
                                has_children = False
                            folders.append(
                                {
                                    "name": entry.name,
                                    "path": entry.path,
                                    "has_children": has_children,
                                }
                            )
                        elif entry.is_file(follow_symlinks=False):
                            ext = os.path.splitext(entry.name)[1].lstrip(".").lower()
                            if ext not in allowed_extensions:
                                continue
                            try:
                                stat = entry.stat()
                                size = int(stat.st_size)
                                mtime = int(stat.st_mtime)
                            except OSError:
                                size = 0
                                mtime = 0
                            files.append(
                                {
                                    "name": entry.name,
                                    "absolute_path": os.path.normcase(os.path.normpath(entry.path)),
                                    "extension": ext,
                                    "size": size,
                                    "mtime": mtime,
                                }
                            )
                    except (PermissionError, OSError):
                        # skip entries we cannot read
                        continue
        except (PermissionError, OSError) as e:
            logger.warning("Cannot scan directory %s: %s, returning empty result", dir_path, e)
            return {
                "current_path": raw_path,
                "parent_path": (
                    os.path.dirname(raw_path) if raw_path and raw_path != os.path.dirname(raw_path) else None
                ),
                "folders": [],
                "files": {
                    "total": 0,
                    "page": page,
                    "limit": limit,
                    "data": [],
                },
            }, 200

        folders.sort(key=lambda x: x["name"].lower())
        files.sort(key=lambda x: x["name"].lower())

        # ---- 2. paginate files --------------------------------------------
        # With limit=0 the full listing is returned (no slicing).
        total = len(files)
        if limit > 0:
            start_idx = (page - 1) * limit
            end_idx = start_idx + limit
            page_files = files[start_idx:end_idx]
        else:
            page_files = files

        # ---- 2.1 query documents that have been detected for these files -
        if page_files:
            file_paths = [f["absolute_path"] for f in page_files]
            try:
                # push the path filter down to SQL (JSONB ->>) so only matched
                # rows are returned, instead of loading all metadata documents.
                # AdjustedJSON delegates to native JSONB on PostgreSQL; the
                # type_coerce gives us the JSONB comparator for .astext
                doc_meta_jsonb = type_coerce(Document.doc_metadata, JSONB())
                local_path_expr = doc_meta_jsonb["local_file_path"].astext
                rows = db.session.execute(
                    select(
                        Document.id,
                        Document.created_at,
                        Document.word_count,
                        Document.enabled,
                        local_path_expr.label("local_file_path"),
                    ).where(
                        Document.dataset_id == dataset.id,
                        local_path_expr.in_(file_paths),
                    )
                ).all()
                path_to_file = {f["absolute_path"]: f for f in page_files}
                for row in rows:
                    f = path_to_file.get(row.local_file_path)
                    if f is not None:
                        f["document_id"] = row.id
                        f["upload_time"] = beijing_to_timestamp(row.created_at) if row.created_at else None
                        f["char_count"] = row.word_count if row.word_count is not None else None
                        f["available"] = row.enabled
            except Exception:
                logger.exception("Failed to query document metadata")

        # ---- 2.2 mark files related to the doc-masking pipeline -----------
        # Source files that already produced a masked copy -> "masked";
        # masked copies themselves -> "masked_copy".  Stored paths keep the
        # original letter case while browse-side paths are os.path.normcase'd
        # (lowercase on Windows), so match case-insensitively on nt.  The
        # masked-copy marker is a property of the physical file, so scope by
        # tenant only — visible from any dataset browsing the same folder.
        # A source can have several masked outputs (repeated runs), so the
        # time shown is the LATEST completion per file — aggregating here
        # instead of letting the unordered result rows overwrite each other.
        if page_files:
            try:
                rows = db.session.execute(
                    select(
                        DocMaskingTaskFile.file_path,
                        DocMaskingTaskFile.output_path,
                        DocMaskingTaskFile.masked_at,
                    ).where(
                        DocMaskingTaskFile.tenant_id == _current_tenant_id,
                        DocMaskingTaskFile.status == "masked",
                    )
                ).all()
                norm = (lambda p: p.lower()) if os.name == "nt" else (lambda p: p)
                page_by_path = {norm(f["absolute_path"]): f for f in page_files}
                latest_masked_at: dict[str, datetime] = {}
                for row in rows:
                    masked_at = row.masked_at
                    for raw_path in (row.file_path, row.output_path):
                        if not raw_path or masked_at is None:
                            continue
                        key = norm(raw_path)
                        if key not in page_by_path:
                            continue
                        previous = latest_masked_at.get(key)
                        if previous is None or masked_at > previous:
                            latest_masked_at[key] = masked_at
                    if row.file_path:
                        src = page_by_path.get(norm(row.file_path))
                        if src is not None:
                            src["masked"] = True
                    if row.output_path:
                        out = page_by_path.get(norm(row.output_path))
                        if out is not None:
                            out["masked_copy"] = True
                for key, masked_at in latest_masked_at.items():
                    page_by_path[key]["masked_at"] = beijing_to_timestamp(masked_at)
            except Exception:
                logger.exception("Failed to query doc masking task files")

        # ---- 3. compute parent_path (null if the current dir is itself a
        # configured root, otherwise the real parent inside allowed roots) -
        parent_path: str | None = None
        parent = os.path.dirname(dir_path)
        if parent and parent != dir_path:
            try:
                parent_real = os.path.realpath(parent)
                if os.name == "nt":
                    parent_real = parent_real.lower()
                allowed_roots = _get_local_file_browse_roots()
                for root in allowed_roots:
                    root_clean = root.rstrip("/\\")
                    if (
                        parent_real == root
                        or parent_real.startswith(root_clean + os.sep)
                        or parent_real.startswith(root + os.sep)
                    ):
                        parent_path = parent_real
                        break
            except Exception:
                parent_path = None

        return {
            "current_path": dir_path,
            "parent_path": parent_path,
            "folders": folders,
            "files": {
                "total": total,
                "page": page,
                "limit": limit,
                "data": page_files,
            },
        }, 200


# [2026-10-21 注释] 路由 batch-detect-local-stream — 前端无任何按钮调用，
# 本地文件 SSE 流式（含上传+索引+检测）但不走 Celery。批量检测已统一走 Celery。
# 暂注释，需要时放开装饰器即可。
# @console_ns.route("/datasets/<uuid:dataset_id>/documents/batch-detect-local-stream")
class BatchLocalFileDetectStreamApi(Resource):
    @console_ns.doc("batch_local_file_sensitive_detect_save_stream")
    @console_ns.doc(description="Upload local files to dataset then run batch sensitive detection with SSE progress")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @console_ns.expect(
        console_ns.model(
            "BatchLocalDetectRequest",
            {
                "local_file_paths": fields.List(
                    fields.String(required=True), required=True, description="Absolute local file paths"
                ),
                "mode": fields.String(
                    required=False,
                    description="Detection mode override (1/2/3, oc:<provider>:<model> or ol:<provider>:<model>)",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        """Stream batch detection for files read directly from the server's local disk.

        Each file goes through: validate → read bytes → create UploadFile → build
        KnowledgeConfig → save_document_with_dataset_id → wait for indexing →
        reuse ``_stream_detect_and_persist`` → emit SSE events.

        Event schema (same shape as existing batch stream, extra upload_progress
        event is optional):

            {"event": "batch_start", "total_documents": N, "mode": "..."}
            {"event": "document_start", "current_doc": i, "total_documents": N, "path": "..."}
            {"event": "upload_progress", "current_doc": i, "total_documents": N, "stage": "uploading"}
            {"event": "upload_progress", "current_doc": i, "total_documents": N, "stage": "indexing"}
            {"event": "progress", "current": m, "total": M, "segment_id": "...", "entities": k,
             "document_id": "...", "current_doc": i, "total_documents": N}
            {"event": "document_done", "current_doc": i, "total_documents": N,
             "document_id": "...", "updated": U, "failed": F}
            {"event": "batch_done", "total_documents": N, "total_updated": U, "total_failed": F}
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        if not current_user.is_dataset_editor:
            raise Forbidden()

        data = request.json or {}
        local_file_paths_raw: list[str] = data.get("local_file_paths") or []
        if not local_file_paths_raw:
            return {"error": "local_file_paths is required"}, 400

        # Dedup while preserving order
        seen_paths: set[str] = set()
        local_file_paths: list[str] = []
        for p in local_file_paths_raw:
            rp = os.path.realpath(p) if os.path.exists(p) else p
            if rp not in seen_paths:
                seen_paths.add(rp)
                local_file_paths.append(p)

        mode: str = data.get("mode") or get_current_pii_mode()

        # ---- Pre-check model availability (identical pattern to existing API)
        scope_ctx = None
        try:
            if is_llm_mode(mode):
                from internal.memprivacy.memprivacy_infer import _ensure_model_available

                _ensure_model_available(tenant_id=current_tenant_id, mode=mode)
                # Taxonomy snapshot ONCE for the whole batch (see stream API).
                scope_ctx = load_memprivacy_scope_context()
            else:
                from internal.raner_local.raner_infer import _ensure_raner_available

                _ensure_raner_available()
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        except ScopeContextError as e:
            logger.exception("Detection taxonomy unavailable before local-file batch")
            raise InternalServerError(str(e))

        # ---- Validate each file early: extension + existence + within whitelist
        validated: list[tuple[str, str]] = []  # (normalized_path, ext)
        for raw_p in local_file_paths:
            if ".." in raw_p.replace("\\", "/").split("/"):
                raise Forbidden(f"Invalid path (traversal not allowed): {raw_p}")
            try:
                norm = os.path.realpath(raw_p)
            except Exception as e:
                logger.exception("Invalid path %s", raw_p)
                raise Forbidden(f"Invalid path: {raw_p}") from e
            if not os.path.isfile(norm):
                raise NotFound(f"File not found: {raw_p}")
            ext = os.path.splitext(norm)[1].lstrip(".").lower()
            if ext not in LOCAL_FILE_ALLOWED_EXTENSIONS:
                raise Forbidden(f"Unsupported file extension .{ext} for file: {raw_p}")
            # Reuse path whitelist check: validate the *parent directory*
            parent_dir = os.path.dirname(norm) or norm
            # Run through the validator (will raise Forbidden/NotFound on violations)
            _validate_local_path(parent_dir)
            validated.append((norm, ext))

        # ---- Fallback doc_form when the dataset does not already define one
        default_doc_form = (
            dataset.doc_form if getattr(dataset, "doc_form", None) else IndexStructureType.PARAGRAPH_INDEX
        )
        default_indexing = (
            dataset.indexing_technique.value if getattr(dataset, "indexing_technique", None) else "economy"
        )

        # ---------------------------------------------------------------------
        def _wait_for_indexing(document_id: str, timeout_s: float = 120.0, poll_s: float = 0.5) -> bool:
            import time

            from models.dataset import Document
            from models.enums import IndexingStatus

            deadline = time.monotonic() + timeout_s
            while time.monotonic() < deadline:
                doc = db.session.scalar(select(Document).where(Document.id == document_id).limit(1))
                if not doc:
                    return False
                status = doc.indexing_status
                if status == IndexingStatus.COMPLETED:
                    return True
                if status == IndexingStatus.ERROR:
                    return False
                db.session.close()
                time.sleep(poll_s)
            return False

        def _batch_stream():
            total_docs = len(validated)
            batch_start_evt = {
                "event": "batch_start",
                "total_documents": total_docs,
                "mode": mode,
            }
            yield f"data: {json.dumps(batch_start_evt)}\n\n"

            total_updated = 0
            total_failed = 0

            for doc_idx, (abs_path, ext) in enumerate(validated):
                file_basename = os.path.basename(abs_path)
                doc_start_evt = {
                    "event": "document_start",
                    "current_doc": doc_idx + 1,
                    "total_documents": total_docs,
                    "path": abs_path,
                }
                yield f"data: {json.dumps(doc_start_evt)}\n\n"

                doc_id: str | None = None
                file_updated = 0
                file_failed = 1
                batch_aborted = False

                try:
                    # ---- Stage A: read bytes + size limit
                    upload_evt = {
                        "event": "upload_progress",
                        "current_doc": doc_idx + 1,
                        "total_documents": total_docs,
                        "stage": "uploading",
                    }
                    yield f"data: {json.dumps(upload_evt)}\n\n"
                    try:
                        from configs import dify_config  # type: ignore

                        size_limit_bytes = int(dify_config.UPLOAD_FILE_SIZE_LIMIT) * 1024 * 1024
                    except Exception:
                        size_limit_bytes = 100 * 1024 * 1024

                    content_bytes = Path(abs_path).read_bytes()
                    if len(content_bytes) > size_limit_bytes:
                        raise ValueError(f"File too large (limit {size_limit_bytes // 1024 // 1024}MB)")
                    if len(content_bytes) == 0:
                        raise ValueError("File is empty")

                    mime = _guess_mime_type_from_ext(ext)

                    # ---- Stage B: create UploadFile record
                    fs = FileService(db.engine)
                    upload_file = fs.upload_file(
                        filename=file_basename,
                        content=content_bytes,
                        mimetype=mime,
                        user=current_user,
                        source="datasets",
                    )
                    upload_file_id = upload_file.id

                    # ---- Stage C: build KnowledgeConfig (identical structure to
                    # service_api/dataset/document.py example) -----------------
                    data_source_obj = DataSource(
                        info_list=InfoList(
                            data_source_type="upload_file",
                            file_info_list=FileInfo(file_ids=[upload_file_id]),
                        )
                    )
                    process_rule_obj = ProcessRule(mode="automatic")

                    from internal.masking_common import load_segment_only_enabled

                    knowledge_config = KnowledgeConfig(
                        duplicate=False,
                        indexing_technique=default_indexing,  # type: ignore[arg-type]
                        data_source=data_source_obj,
                        process_rule=process_rule_obj,
                        doc_form=default_doc_form,
                        doc_language=getattr(dataset, "doc_language", "English") or "English",
                        embedding_model=getattr(dataset, "embedding_model", None),
                        embedding_model_provider=getattr(dataset, "embedding_model_provider", None),
                        segment_only=load_segment_only_enabled(),
                    )

                    # ---- Stage D: save document to dataset (triggers indexing)
                    documents, _batch = DocumentService.save_document_with_dataset_id(
                        dataset=dataset,
                        knowledge_config=knowledge_config,
                        account=current_user,
                        dataset_process_rule=None,
                        created_from="web",
                    )
                    if not documents:
                        raise ValueError("Document was not created")
                    doc_id = documents[0].id

                    # ---- Save local file path to doc_metadata for mapping ----
                    try:
                        normalized_path = os.path.normcase(os.path.normpath(abs_path))
                        doc_obj = db.session.query(Document).filter(Document.id == doc_id).first()
                        if doc_obj:
                            metadata = doc_obj.doc_metadata or {}
                            metadata["local_file_path"] = normalized_path
                            doc_obj.doc_metadata = metadata
                            db.session.commit()
                    except Exception:
                        logger.exception("Failed to save local_file_path to doc_metadata")

                    # ---- Send mapping event so frontend can build path→docId map ----
                    mapping_evt = {
                        "event": "document_id_mapping",
                        "current_doc": doc_idx + 1,
                        "total_documents": total_docs,
                        "path": os.path.normcase(os.path.normpath(abs_path)),
                        "document_id": doc_id,
                    }
                    yield f"data: {json.dumps(mapping_evt)}\n\n"

                    # ---- Stage E: wait for indexing completion
                    indexing_evt = {
                        "event": "upload_progress",
                        "current_doc": doc_idx + 1,
                        "total_documents": total_docs,
                        "stage": "indexing",
                    }
                    yield f"data: {json.dumps(indexing_evt)}\n\n"
                    indexing_ok = _wait_for_indexing(doc_id)
                    if not indexing_ok:
                        raise ValueError("Document indexing timed out or failed")

                    # ---- Stage F: reuse existing detection generator
                    file_updated_count = 0
                    file_failed_count = 0
                    for event_line in _stream_detect_and_persist(doc_id, current_tenant_id, scope_ctx=scope_ctx):
                        try:
                            inner_json = event_line.strip()
                            inner_json = inner_json.removeprefix("data: ")
                            evt = json.loads(inner_json)
                            if evt.get("event") == "model_unavailable":
                                # Model backend down: abort the whole batch.
                                evt["document_id"] = doc_id
                                evt["current_doc"] = doc_idx + 1
                                evt["total_documents"] = total_docs
                                yield f"data: {json.dumps(evt)}\n\n"
                                batch_aborted = True
                                break
                            if evt.get("event") == "progress":
                                evt["document_id"] = doc_id
                                evt["current_doc"] = doc_idx + 1
                                evt["total_documents"] = total_docs
                                yield f"data: {json.dumps(evt)}\n\n"
                            elif evt.get("event") == "done":
                                file_updated_count = int(evt.get("updated", 0))
                                file_failed_count = int(evt.get("failed", 0))
                                evt["document_id"] = doc_id
                                evt["current_doc"] = doc_idx + 1
                                evt["total_documents"] = total_docs
                                yield f"data: {json.dumps(evt)}\n\n"
                                break
                        except Exception:
                            # pass through unparsable lines unchanged
                            yield event_line

                    file_updated = file_updated_count
                    file_failed = file_failed_count
                except Exception as exc:
                    logger.exception("Local file detection failed: %s", abs_path)
                    # Fail this document but continue the batch
                finally:
                    total_updated += file_updated
                    total_failed += file_failed
                    doc_done_evt = {
                        "event": "document_done",
                        "current_doc": doc_idx + 1,
                        "total_documents": total_docs,
                        "document_id": doc_id or "",
                        "updated": file_updated,
                        "failed": file_failed,
                    }
                    yield f"data: {json.dumps(doc_done_evt)}\n\n"

                if batch_aborted:
                    batch_done_evt = {
                        "event": "batch_done",
                        "total_documents": total_docs,
                        "total_updated": total_updated,
                        "total_failed": total_failed,
                        "aborted": True,
                        "error": "Model service unavailable",
                    }
                    yield f"data: {json.dumps(batch_done_evt)}\n\n"
                    return

            batch_done_evt = {
                "event": "batch_done",
                "total_documents": total_docs,
                "total_updated": total_updated,
                "total_failed": total_failed,
            }
            yield f"data: {json.dumps(batch_done_evt)}\n\n"

        return Response(
            stream_with_context(_batch_stream()),
            mimetype="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )
