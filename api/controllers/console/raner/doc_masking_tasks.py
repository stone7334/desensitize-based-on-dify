"""Batch docx masking task CRUD controller (批量文档脱敏).

REST endpoints for managing docx masking tasks: create, list, detail,
delete, run (async via Celery), progress polling and best-effort stop.

Mirrors the structure of ``detection_tasks.py`` but is a standalone
masking pipeline: files are NOT uploaded/indexed — the Celery worker
writes a masked copy next to each original docx on local disk.
"""

import io
import logging
import mimetypes
import os
import pathlib
import tempfile
from datetime import datetime
from typing import Any
from urllib.parse import quote, unquote
from uuid import UUID

from flask import request, send_file
from flask_restx import Resource
from PIL import Image
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select

from controllers.common.errors import DocConversionFailedError
from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from core.rag.extractor.doc_converter import (
    DocConversionError,
    convert_doc_to_docx,
    convert_pptx_to_pdf,
    convert_xls_bytes_to_xlsx_bytes,
)
from extensions.ext_database import db
from internal.doc_masking_params.loader import (
    build_custom_snapshot,
    build_global_snapshot,
    get_task_params_row,
    is_params_editable,
)
from internal.doc_masking_params.schema import SCHEMA_VERSION
from internal.txt_mask.text_encoding import read_text_file
from libs.login import current_account_with_tenant, login_required
from models.account import TenantAccountJoin, TenantAccountRole
from models.dataset import Dataset, Document
from models.detection_task import DetectionTask, TaskStatus
from models.doc_masking_task import (
    DocMaskingTask,
    DocMaskingTaskFile,
    DocMaskingTaskFileStatus,
    DocMaskingTaskStatus,
)
from models.doc_masking_task_params import DocMaskingTaskParams, DocMaskingTaskParamsSource
from services.custom_role_service import CustomRoleService
from services.dataset_service import DatasetService
from services.delete_audit_service import DeleteAuditService
from services.file_manager_service import FileManagerService

from .ner import (
    _validate_local_path,
    get_current_pii_mode,
)

logger = logging.getLogger(__name__)

# 文档库文件标识（与检测任务保持一致）：
# ``filemanager://<file_id>/<original_name>``
LIBRARY_FILE_PREFIX = "filemanager://"


def _parse_library_file_ref(raw: str) -> str | None:
    """从文档库标识中取出 file_id；非标识返回 None。"""
    if not raw.startswith(LIBRARY_FILE_PREFIX):
        return None
    file_id = raw[len(LIBRARY_FILE_PREFIX):].split("/", 1)[0].strip()
    return file_id or None


def _looks_like_storage_key(path: str) -> bool:
    """Return True when ``path`` looks like an opendal storage key rather
    than a local absolute path or a filemanager:// identifier.

    Local absolute paths start with ``X:\\`` / ``X:/`` on Windows, ``/`` on
    POSIX. Identifiers start with the prefix above. Anything else (no
    drive letter, no leading slash, no prefix) is treated as a storage
    key — both the original uploaded file keys (``user_uploads/...``) and
    our masked-copy keys (``masked/{tenant}/{task}/{file}/...``).
    """
    if path.startswith(LIBRARY_FILE_PREFIX):
        return False
    if os.path.isabs(path):
        return False
    # Windows-style drive absolute: ``C:\...`` or ``C:/...``
    if len(path) >= 2 and path[1] == ":" and path[0].isalpha():
        return False
    return True


# Masking supports Word (.docx + legacy .doc), Excel (.xlsx + legacy .xls),
# PDF (.pdf, image-based/scanned files), PowerPoint (.pptx), plain-text
# (.txt, decoded by internal.txt_mask then always re-served as UTF-8) and
# HTML (.html / .htm, decoded by internal.html_mask) documents.
# Legacy .doc is converted to .docx on the fly by doc_converter.convert_doc_to_docx
# (LibreOffice headless) before the python-docx-based masker touches it; likewise
# .xls is converted to .xlsx by doc_converter.convert_xls_to_xlsx.  PPTX is
# masked in place by internal.pptx_mask (OOXML edit, no conversion).  HTML
# masking rewrites visible text nodes in place and syncs the sibling
# ``<stem>.files`` resource directory (images burned, other assets copied)
# with all references rewritten to the new resource dir.  Audio containers
# are masked by internal.audio_mask (fsmn-vad segmentation + SenseVoiceSmall
# transcription + sensitive-span silencing; decode/encode via ffmpeg CLI)
# behind the 音频检测模型 settings toggle.  Videos are masked by
# internal.video_mask (方案A): the same audio pipeline runs on the extracted
# audio track and keyframes additionally yield a 画面文字 detection report
# (PP-OCR, no pixel redaction, video stream copied not re-encoded).
DOC_MASKING_ALLOWED_EXTENSIONS: set[str] = {
    "docx", "doc", "xlsx", "xls", "pdf", "pptx", "txt", "csv", "html", "htm",
    "jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff",
    "wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "amr",
    "mp4", "mov", "m4v", "mkv", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts",
}


# ---------------------------------------------------------------------------
# Request / Response Schemas (Pydantic)
# ---------------------------------------------------------------------------


class CreateDocMaskingTaskRequest(BaseModel):
    name: str = Field(..., description="Task name", max_length=255)
    description: str | None = Field(default=None, description="Task description")
    file_paths: list[str] = Field(..., description="Absolute local docx file paths to mask")
    params_source: str = Field(
        default="global",
        description="参数来源：global 基础参数（默认，首次执行时按系统设置生成快照）/ custom 自定义参数快照",
    )
    params: dict[str, Any] | None = Field(
        default=None,
        description="自定义参数的归一化设置对象（params_source=custom 时必填）",
    )


register_schema_model(console_ns, CreateDocMaskingTaskRequest)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _convert_tiff_to_png_bytes(path: str) -> bytes:
    """Transcode a (single-frame) TIFF to PNG bytes for browser preview.

    Chrome/Edge/Firefox have no TIFF decoder in ``<img>`` (only macOS Safari
    renders it natively), so .tif/.tiff files come back blank while jpg/png/
    bmp/webp work. This is a preview-only transport conversion, exactly like
    the .doc→docx / .xls→xlsx / .pptx→pdf branches below: the on-disk
    original and the masked copy both keep their .tif/.tiff extension.

    Coordinate invariant: the image masker burns bboxes in the raw (non-EXIF-
    rotated) pixel space and the frontend renders with
    ``image-orientation: none``. Pillow's ``Image.open`` does NOT transpose
    EXIF orientation either, so the PNG keeps the same dimensions/coordinate
    space and every 0–1000 normalised bbox stays aligned.
    """
    with Image.open(path) as img:
        # Modes every mainstream browser decodes from PNG. Bilevel scans
        # (CCITT G3/G4 → mode "1"), greyscale ("L"), palette ("P") and RGB/A
        # pass through untouched; CMYK / 16-bit integer / Lab etc. flatten
        # to RGB. Multi-frame TIFFs are out of masking scope (the masker
        # rejects them); Image.save(PNG) naturally emits the first frame.
        if img.mode not in ("1", "L", "P", "RGB", "RGBA"):
            img = img.convert("RGB")
        buffer = io.BytesIO()
        img.save(buffer, format="PNG")
        return buffer.getvalue()


def _serialize_task_file(f: DocMaskingTaskFile) -> dict:
    """Convert a DocMaskingTaskFile row to a JSON-serialisable dict."""
    return {
        "id": f.id,
        "task_id": f.task_id,
        "file_path": f.file_path,
        "file_name": f.file_name,
        "file_size": f.file_size,
        "status": f.status,
        # 该版本脱敏时实际使用的 RaNER 槽位（base/large/简历）；历史行与
        # 非 RaNER 模式为 None，前端回退为通用文案。
        "raner_model_key": f.raner_model_key,
        # 该版本实际调用图像检测所使用的引擎值；未调用图像检测（txt/csv/
        # audio 等）与历史行为 None，前端不显示图像模型徽标。
        "image_engine": f.image_engine,
        # 该版本实际走音频模型链路时记录的模型标识（当前为 SenseVoiceSmall）；
        # 未走音频链路与历史行为 None，前端不显示音频模型徽标。
        "audio_model": f.audio_model,
        # 该版本实际调用人像检测模型时记录的标识（当前为 BlazeFace）；
        # 开关关闭、无可处理图片与历史行为 None，前端不显示人像模型徽标。
        "face_model": f.face_model,
        "output_path": f.output_path,
        "output_file_name": f.output_file_name,
        "text_entities_count": f.text_entities_count,
        "image_entities_count": f.image_entities_count,
        "images_masked_count": f.images_masked_count,
        # LLM usage collected while masking this file (same口径 as the
        # detection task files): Tokens = prompt + completion, 速率 is derived
        # client-side from total_tokens / file elapsed, and 生成速率 is the
        # conservative lower bound completion_tokens / summed per-call latency.
        "total_tokens": f.total_tokens,
        "completion_tokens": f.completion_tokens,
        "llm_latency": f.llm_latency,
        "generation_rate": (
            round(f.completion_tokens / f.llm_latency, 2) if f.completion_tokens and f.llm_latency else None
        ),
        "progress_history": f.progress_history,
        "error_message": f.error_message,
        "masked_at": f.masked_at.isoformat() if f.masked_at else None,
        "started_at": f.started_at.isoformat() if f.started_at else None,
        "completed_at": f.completed_at.isoformat() if f.completed_at else None,
        "created_at": f.created_at.isoformat() if f.created_at else None,
        "updated_at": f.updated_at.isoformat() if f.updated_at else None,
    }


_UNSET = object()


def _serialize_task(
    task: DocMaskingTask,
    include_files: bool = False,
    files: list | None = None,
    usage_totals: dict[str, Any] | None = None,
    params_row: Any = _UNSET,
    params_by_task: dict[str, Any] | None = None,
) -> dict:
    """Convert a DocMaskingTask row to a JSON-serialisable dict."""
    result: dict[str, Any] = {}
    try:
        result = {
            "id": task.id,
            "dataset_id": task.dataset_id,
            "name": task.name,
            "description": task.description,
            "status": task.status,
            "mode": task.mode,
            # RaNER 模式下实际使用的模型槽位；前端结合 mode 解析为
            # 「正则+RANER模型（中文通用领域base/large/…）」，避免只显示 "1"。
            "raner_model_key": task.raner_model_key,
            "total_files": task.total_files,
            "completed_files": task.completed_files,
            "failed_files": task.failed_files,
            "current_file_index": task.current_file_index,
            "current_file_name": task.current_file_name,
            "current_paragraph_index": task.current_paragraph_index,
            "current_paragraph_total": task.current_paragraph_total,
            "current_stage": task.current_stage,
            "started_at": task.started_at.isoformat() if task.started_at else None,
            "completed_at": task.completed_at.isoformat() if task.completed_at else None,
            "processing_started_at": (task.processing_started_at.isoformat() if task.processing_started_at else None),
            "created_by": task.created_by,
            "created_at": task.created_at.isoformat() if task.created_at else None,
            "updated_at": task.updated_at.isoformat() if task.updated_at else None,
        }
    except Exception:
        logger.exception("[_serialize_task] Error serializing doc masking task %s", task.id)
        return {"id": getattr(task, "id", "unknown"), "error": "Serialization failed"}

    # 参数来源标记（列表、详情、轮询共用）：基础参数任务在首次派发执行时
    # 生成 source='global' 的快照行，执行前则没有 params 行。
    try:
        resolved_params_row = params_row
        if resolved_params_row is _UNSET:
            if params_by_task is not None:
                resolved_params_row = params_by_task.get(str(task.id))
            else:
                resolved_params_row = db.session.scalar(
                    select(DocMaskingTaskParams).where(DocMaskingTaskParams.task_id == task.id)
                )
    except Exception:
        logger.exception("[_serialize_task] Failed to load params row for doc masking task %s", task.id)
        resolved_params_row = None
    is_custom_params = (
        resolved_params_row is not None
        and getattr(resolved_params_row, "source", DocMaskingTaskParamsSource.GLOBAL)
        == DocMaskingTaskParamsSource.CUSTOM
    )
    result["params_source"] = (
        DocMaskingTaskParamsSource.CUSTOM if is_custom_params else DocMaskingTaskParamsSource.GLOBAL
    )
    result["params_editable"] = bool(
        is_custom_params and is_params_editable(task, resolved_params_row)
    )
    result["params_frozen_at"] = (
        resolved_params_row.frozen_at.isoformat()
        if resolved_params_row is not None and resolved_params_row.frozen_at is not None
        else None
    )

    # Resolve file rows (used both for `files` output and for LLM-usage totals).
    resolved_files: list[DocMaskingTaskFile] | None = files
    if include_files and resolved_files is None:
        try:
            resolved_files = db.session.scalars(
                select(DocMaskingTaskFile)
                .where(DocMaskingTaskFile.task_id == task.id)
                .order_by(DocMaskingTaskFile.created_at.asc(), DocMaskingTaskFile.id.asc())
            ).all()
        except Exception:
            logger.exception("[_serialize_task] Failed to load files for doc masking task %s", task.id)
            resolved_files = []

    # Task-level LLM usage = sum of per-file metrics (mirrors detection task serializer).
    if usage_totals is None and resolved_files is not None:
        usage_totals = _sum_file_usage(resolved_files)
    result["total_tokens"] = (usage_totals or {}).get("total_tokens", 0)
    result["total_completion_tokens"] = (usage_totals or {}).get("total_completion_tokens")
    result["total_llm_latency"] = (usage_totals or {}).get("total_llm_latency")

    if include_files:
        result["files"] = [_serialize_task_file(f) for f in (resolved_files or [])]

    return result


def _sum_file_usage(files: list[DocMaskingTaskFile]) -> dict[str, Any]:
    """Aggregate per-file LLM-usage metrics into task-level totals."""
    total_tokens = 0
    completion_tokens = 0.0
    llm_latency = 0.0
    for f in files:
        total_tokens += f.total_tokens or 0
        completion_tokens += f.completion_tokens or 0
        llm_latency += f.llm_latency or 0
    return {
        "total_tokens": int(total_tokens),
        "total_completion_tokens": completion_tokens or None,
        "total_llm_latency": llm_latency or None,
    }


def _validate_docx_file_paths(paths: list[str]) -> list[tuple[str, str]]:
    """Validate and normalise a list of local docx file paths.

    Same safety rules as the detection pipeline (no traversal, must live
    inside the configured browse roots), restricted to ``.docx`` files.
    Returns ``(normalized_path, extension)`` tuples, deduplicated.
    """
    validated: list[tuple[str, str]] = []
    seen: set[str] = set()
    for raw in paths:
        if ".." in raw.replace("\\", "/").split("/"):
            from werkzeug.exceptions import Forbidden

            raise Forbidden(f"Invalid path (traversal not allowed): {raw}")
        try:
            norm = os.path.realpath(raw)
        except Exception:
            logger.exception("Invalid path %s", raw)
            from werkzeug.exceptions import Forbidden

            raise Forbidden(f"Invalid path: {raw}")
        if not os.path.isfile(norm):
            from werkzeug.exceptions import NotFound

            raise NotFound(f"File not found: {raw}")
        ext = os.path.splitext(norm)[1].lstrip(".").lower()
        if ext not in DOC_MASKING_ALLOWED_EXTENSIONS:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(f"Unsupported file extension .{ext} for file: {raw}")
        parent_dir = os.path.dirname(norm) or norm
        _validate_local_path(parent_dir)
        if norm not in seen:
            seen.add(norm)
            validated.append((norm, ext))
    return validated


def _validate_local_file_path(raw_path: str, allowed_extensions: set[str]) -> str:
    """Validate a single local file path for download.

    Reuses the same safety model as ``_validate_local_path``: no traversal,
    parent directory must live inside the configured browse roots, the file
    must exist, and its extension must be in ``allowed_extensions``.

    Returns the normalised absolute path.
    """
    if not raw_path:
        from werkzeug.exceptions import Forbidden

        raise Forbidden("Path is required")

    if ".." in raw_path.replace("\\", "/").split("/"):
        from werkzeug.exceptions import Forbidden

        raise Forbidden(f"Invalid path (traversal not allowed): {raw_path}")

    try:
        normalized = os.path.realpath(raw_path)
    except Exception:
        logger.exception("Failed to normalize path: %s", raw_path)
        from werkzeug.exceptions import Forbidden

        raise Forbidden("Invalid path")

    if not os.path.exists(normalized):
        from werkzeug.exceptions import NotFound

        raise NotFound("File not found")

    if not os.path.isfile(normalized):
        from werkzeug.exceptions import Forbidden

        raise Forbidden("Path is not a file")

    ext = os.path.splitext(normalized)[1].lstrip(".").lower()
    if ext not in allowed_extensions:
        from werkzeug.exceptions import Forbidden

        raise Forbidden(f"Unsupported file extension .{ext}")

    # Parent directory must be within the allowed browse roots
    parent_dir = os.path.dirname(normalized) or normalized
    _validate_local_path(parent_dir)

    return normalized


def _get_task_or_404(task_id: str, tenant_id: str, dataset_id: str) -> DocMaskingTask:
    task = db.session.scalar(
        select(DocMaskingTask).where(
            DocMaskingTask.id == task_id,
            DocMaskingTask.tenant_id == tenant_id,
            DocMaskingTask.dataset_id == dataset_id,
        )
    )
    if not task:
        from werkzeug.exceptions import NotFound

        raise NotFound("Task not found.")
    return task


def _check_dataset_permission(dataset_id_str: str, current_user) -> Dataset:
    dataset = DatasetService.get_dataset(dataset_id_str)
    if not dataset:
        from werkzeug.exceptions import NotFound

        raise NotFound("Dataset not found.")
    try:
        DatasetService.check_dataset_permission(dataset, current_user)
    except Exception as e:
        from werkzeug.exceptions import Forbidden

        raise Forbidden(str(e))
    if not current_user.is_dataset_editor:
        from werkzeug.exceptions import Forbidden

        raise Forbidden()
    return dataset


def _can_view_across_datasets(current_user, current_tenant_id: str) -> bool:
    """Whether the current member checked the ``cross_dataset_view`` pseudo-menu.

    Resolves the member's ``TenantAccountJoin`` (built-in role + layered
    custom role) the same way the workspace info endpoint does, then defers
    to ``CustomRoleService.can_view_across_datasets``. Members without a join
    row (or with an unknown role value) fall back to False so the lookup
    stays dataset-scoped.
    """
    join = db.session.scalar(
        select(TenantAccountJoin)
        .where(
            TenantAccountJoin.tenant_id == current_tenant_id,
            TenantAccountJoin.account_id == current_user.id,
        )
        .limit(1)
    )
    if join is None:
        return False
    try:
        role = TenantAccountRole(join.role)
    except ValueError:
        return False
    return CustomRoleService.can_view_across_datasets(current_tenant_id, role, join.custom_role_id)


# ---------------------------------------------------------------------------
# API Endpoints
# ---------------------------------------------------------------------------


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks")
class DocMaskingTaskListApi(Resource):
    """List and create docx masking tasks for a dataset."""

    @console_ns.doc("list_doc_masking_tasks")
    @console_ns.doc(description="List all docx masking tasks for a dataset")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        page = request.args.get("page", default=1, type=int)
        limit = request.args.get("limit", default=20, type=int)
        page = max(page, 1)
        limit = min(max(limit, 1), 100)

        query = select(DocMaskingTask).where(
            DocMaskingTask.tenant_id == current_tenant_id,
            DocMaskingTask.dataset_id == dataset_id_str,
        )

        # Optional filters, mirroring DetectionTaskListApi:
        # - name: case-insensitive partial match on task name
        # - date_from / date_to: ISO date bounds on created_at
        name_filter = request.args.get("name", "").strip()
        if name_filter:
            query = query.where(DocMaskingTask.name.ilike(f"%{name_filter}%"))

        date_from = request.args.get("date_from", "").strip()
        if date_from:
            try:
                query = query.where(DocMaskingTask.created_at >= datetime.fromisoformat(date_from))
            except ValueError:
                pass

        date_to = request.args.get("date_to", "").strip()
        if date_to:
            try:
                query = query.where(DocMaskingTask.created_at <= datetime.fromisoformat(date_to))
            except ValueError:
                pass

        total_count = db.session.scalar(select(func.count()).select_from(query.subquery())) or 0

        tasks = db.session.scalars(
            query.order_by(DocMaskingTask.created_at.desc()).offset((page - 1) * limit).limit(limit)
        ).all()

        # 批量读取参数快照行，供列表展示参数来源（自定义/基础参数）与冻结/可编辑标记。
        params_by_task: dict[str, Any] = {}
        if tasks:
            params_rows = db.session.scalars(
                select(DocMaskingTaskParams).where(
                    DocMaskingTaskParams.task_id.in_([t.id for t in tasks])
                )
            ).all()
            params_by_task = {str(row.task_id): row for row in params_rows}

        # One grouped aggregate query for task-level LLM usage across the page.
        usage_by_task: dict[str, dict[str, Any]] = {}
        if tasks:
            task_ids = [t.id for t in tasks]
            agg_rows = db.session.execute(
                select(
                    DocMaskingTaskFile.task_id,
                    func.coalesce(func.sum(DocMaskingTaskFile.total_tokens), 0).label("total_tokens"),
                    func.sum(DocMaskingTaskFile.completion_tokens).label("completion_tokens"),
                    func.sum(DocMaskingTaskFile.llm_latency).label("llm_latency"),
                )
                .where(DocMaskingTaskFile.task_id.in_(task_ids))
                .group_by(DocMaskingTaskFile.task_id)
            ).all()
            for task_id, total_tokens, completion_tokens, llm_latency in agg_rows:
                usage_by_task[str(task_id)] = {
                    "total_tokens": int(total_tokens or 0),
                    "total_completion_tokens": completion_tokens or None,
                    "total_llm_latency": llm_latency or None,
                }

        return {
            "tasks": [
                _serialize_task(
                    t,
                    usage_totals=usage_by_task.get(str(t.id)),
                    params_by_task=params_by_task,
                )
                for t in tasks
            ],
            "total": total_count,
            "page": page,
            "limit": limit,
        }, 200

    @console_ns.doc("create_doc_masking_task")
    @console_ns.doc(description="Create a new docx masking task with local files")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @console_ns.expect(console_ns.models[CreateDocMaskingTaskRequest.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        """Create a docx masking task and its file entries (pending)."""
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        args = CreateDocMaskingTaskRequest.model_validate(request.get_json(silent=True) or {})

        if not args.file_paths:
            return {"error": "file_paths is required"}, 400

        # 文档库标识与本地绝对路径可混用。
        library_refs: list[str] = []
        local_paths: list[str] = []
        for raw in args.file_paths:
            if _parse_library_file_ref(raw):
                library_refs.append(raw)
            else:
                local_paths.append(raw)

        validated = _validate_docx_file_paths(local_paths)

        # 解析文档库标识：校验归属当前用户/数据集、扩展名受支持，并
        # 归一化为 ``filemanager://<file_id>/<original_name>``。
        resolved_library: list[tuple[str, str, int | None]] = []
        seen_library_ids: set[str] = set()
        for raw in library_refs:
            file_id = _parse_library_file_ref(raw)
            if not file_id or file_id in seen_library_ids:
                continue
            row = FileManagerService.get_file(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                file_id=file_id,
            )
            if row is None:
                from werkzeug.exceptions import NotFound
                raise NotFound(f"File not found: {raw}")
            ext = (row.ext or "").lower().lstrip(".")
            if not ext:
                ext = os.path.splitext(row.original_name)[1].lstrip(".").lower()
            if ext not in DOC_MASKING_ALLOWED_EXTENSIONS:
                from werkzeug.exceptions import Forbidden
                raise Forbidden(f"Unsupported file extension .{ext} for file: {row.original_name}")
            seen_library_ids.add(file_id)
            resolved_library.append((
                f"{LIBRARY_FILE_PREFIX}{row.id}/{row.original_name}",
                row.original_name,
                row.size_bytes,
            ))

        # 参数来源：基础参数（默认，首次派发执行时按系统当前设置生成 global 快照）
        # 或自定义参数快照（创建时生成，首次派发执行时冻结）。
        params_source = (args.params_source or DocMaskingTaskParamsSource.GLOBAL).strip().lower()
        if params_source not in (DocMaskingTaskParamsSource.GLOBAL, DocMaskingTaskParamsSource.CUSTOM):
            return {"error": "params_source 必须为 global 或 custom"}, 400
        custom_snapshot: tuple[dict[str, Any], dict[str, Any]] | None = None
        if params_source == DocMaskingTaskParamsSource.CUSTOM:
            if not isinstance(args.params, dict):
                return {"error": "使用自定义参数时 params 必填"}, 400
            try:
                normalized, _raw, params_json, prompt_snapshot, params_hash = build_custom_snapshot(args.params)
            except ValueError as exc:
                return {"error": str(exc)}, 400
            custom_snapshot = (
                {
                    "params": params_json,
                    "prompt_snapshot": prompt_snapshot,
                    "params_hash": params_hash,
                },
                normalized,
            )
            task_mode = normalized["text"]["pii_mode"]
        else:
            task_mode = get_current_pii_mode()

        task = DocMaskingTask(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            name=args.name,
            description=args.description,
            status=DocMaskingTaskStatus.PENDING,
            mode=task_mode,
            total_files=len(validated) + len(resolved_library),
            created_by=current_user.id,
        )
        db.session.add(task)
        db.session.flush()

        if custom_snapshot is not None:
            snapshot_payload = custom_snapshot[0]
            db.session.add(
                DocMaskingTaskParams(
                    task_id=task.id,
                    tenant_id=current_tenant_id,
                    created_by=current_user.id,
                    params=snapshot_payload["params"],
                    params_hash=snapshot_payload["params_hash"],
                    source=DocMaskingTaskParamsSource.CUSTOM,
                    schema_version=SCHEMA_VERSION,
                    prompt_snapshot=snapshot_payload["prompt_snapshot"],
                    frozen_at=None,
                )
            )

        for abs_path, _ext in validated:
            file_name = os.path.basename(abs_path)
            try:
                file_size = os.path.getsize(abs_path)
            except OSError:
                file_size = None
            task_file = DocMaskingTaskFile(
                task_id=task.id,
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                file_path=abs_path,
                file_name=file_name,
                file_size=file_size,
                status=DocMaskingTaskFileStatus.PENDING,
            )
            db.session.add(task_file)

        # 文档库文件行：file_path 存稳定标识；output_path 最终会存
        # 脱敏文件的 storage_key。
        for library_path, library_name, library_size in resolved_library:
            task_file = DocMaskingTaskFile(
                task_id=task.id,
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                file_path=library_path,
                file_name=library_name,
                file_size=library_size,
                status=DocMaskingTaskFileStatus.PENDING,
            )
            db.session.add(task_file)

        try:
            db.session.commit()
        except Exception:
            logger.exception("Failed to create doc masking task")
            db.session.rollback()
            raise

        db.session.refresh(task)
        return _serialize_task(task), 201


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/<uuid:task_id>")
class DocMaskingTaskDetailApi(Resource):
    """Get or delete a single docx masking task."""

    @console_ns.doc("get_doc_masking_task")
    @console_ns.doc(description="Get docx masking task detail with per-file status")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)
        task = _get_task_or_404(str(task_id), current_tenant_id, dataset_id_str)

        return _serialize_task(task, include_files=True), 200

    @console_ns.doc("delete_doc_masking_task")
    @console_ns.doc(description="Delete a docx masking task and its file records")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, task_id: UUID):
        """Delete the task rows.

        Masked copies on local disk are deliberately NOT deleted — they
        are user-facing artifacts sitting next to the original files.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)
        task = _get_task_or_404(str(task_id), current_tenant_id, dataset_id_str)

        if task.status in (DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED):
            return {"error": "Task is running, stop it first."}, 400

        db.session.execute(delete(DocMaskingTaskParams).where(DocMaskingTaskParams.task_id == task.id))
        db.session.execute(delete(DocMaskingTaskFile).where(DocMaskingTaskFile.task_id == task.id))
        db.session.delete(task)
        db.session.commit()

        return {"success": True}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/batch-delete")
class DocMaskingTaskBatchDeleteApi(Resource):
    """Delete multiple docx masking tasks at once."""

    @console_ns.doc("batch_delete_doc_masking_tasks")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        payload = request.get_json(silent=True) or {}
        task_ids = payload.get("task_ids") or []
        if not isinstance(task_ids, list) or not task_ids:
            return {"error": "task_ids is required"}, 400

        tasks = db.session.scalars(
            select(DocMaskingTask).where(
                DocMaskingTask.id.in_(task_ids),
                DocMaskingTask.tenant_id == current_tenant_id,
                DocMaskingTask.dataset_id == dataset_id_str,
            )
        ).all()

        deletable = [t for t in tasks if t.status not in (DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED)]
        for task in deletable:
            db.session.execute(delete(DocMaskingTaskParams).where(DocMaskingTaskParams.task_id == task.id))
            db.session.execute(delete(DocMaskingTaskFile).where(DocMaskingTaskFile.task_id == task.id))
            db.session.delete(task)
        db.session.commit()

        return {"success": True, "deleted_count": len(deletable)}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/<uuid:task_id>/run")
class DocMaskingTaskRunApi(Resource):
    """Trigger asynchronous execution of a docx masking task."""

    @console_ns.doc("run_doc_masking_task")
    @console_ns.doc(description="Start async execution of a docx masking task via Celery")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

        _check_dataset_permission(dataset_id_str, current_user)
        task = _get_task_or_404(task_id_str, current_tenant_id, dataset_id_str)

        if task.status in (DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED):
            return {"error": "Task is already running."}, 400

        # 参数快照：基础参数任务首次派发执行时，按系统当前设置生成一份
        # source='global' 的快照并立即冻结；自定义任务沿用创建时的快照，
        # 同样在首次派发时冻结。后续执行/重跑一律走快照，不再读取实时全局
        # 设置；并以快照中的检测模式为准同步 task.mode，保证列表展示与执行
        # 口径一致。
        from libs.datetime_utils import beijing_now

        params_row = get_task_params_row(task_id_str, current_tenant_id)
        if params_row is None:
            try:
                _normalized, _raw, params_json, prompt_snapshot, params_hash = build_global_snapshot()
            except ValueError as exc:
                return {"error": str(exc)}, 400
            params_row = DocMaskingTaskParams(
                task_id=task.id,
                tenant_id=current_tenant_id,
                created_by=current_user.id,
                params=params_json,
                params_hash=params_hash,
                source=DocMaskingTaskParamsSource.GLOBAL,
                schema_version=SCHEMA_VERSION,
                prompt_snapshot=prompt_snapshot,
                frozen_at=beijing_now(),
            )
            db.session.add(params_row)
        elif params_row.frozen_at is None:
            params_row.frozen_at = beijing_now()
        snapshot_settings = (
            params_row.params.get("settings") if isinstance(params_row.params, dict) else None
        )
        snapshot_mode = (
            (snapshot_settings.get("text") or {}).get("pii_mode")
            if isinstance(snapshot_settings, dict)
            else None
        )
        if isinstance(snapshot_mode, str) and snapshot_mode:
            task.mode = snapshot_mode

        # Reset in-flight / previously-failed / interrupted files back to
        # PENDING so a restart retries everything that has not succeeded yet,
        # while MASKED rows are preserved (already done). INTERRUPTED rows
        # must be covered here too — not only in the worker's claim-time
        # reset — because the task flips to QUEUED/RUNNING immediately below:
        # without this the detail panel keeps rendering 已中断 plus the red
        # "Task interrupted by user" bar for the whole wait. The stale error
        # message, progress trail and usage totals are cleared alongside,
        # mirroring the worker's claim-time reset, so a reset file renders as
        # a fresh pending row.
        db.session.execute(
            DocMaskingTaskFile.__table__.update()
            .where(
                DocMaskingTaskFile.task_id == task_id_str,
                DocMaskingTaskFile.status.in_(
                    [
                        DocMaskingTaskFileStatus.MASKING,
                        DocMaskingTaskFileStatus.FAILED,
                        DocMaskingTaskFileStatus.INTERRUPTED,
                    ]
                ),
            )
            .values(
                status=DocMaskingTaskFileStatus.PENDING,
                error_message=None,
                progress_history=None,
                total_tokens=0,
                completion_tokens=None,
                llm_latency=None,
                # A re-run starts timing from scratch: stale start/finish
                # timestamps from the previous failed run must not leak into
                # this run's elapsed time.
                started_at=None,
                completed_at=None,
            )
        )

        completed_count = (
            db.session.scalar(
                select(func.count(DocMaskingTaskFile.id)).where(
                    DocMaskingTaskFile.task_id == task_id_str,
                    DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
                )
            )
            or 0
        )
        failed_count = (
            db.session.scalar(
                select(func.count(DocMaskingTaskFile.id)).where(
                    DocMaskingTaskFile.task_id == task_id_str,
                    DocMaskingTaskFile.status == DocMaskingTaskFileStatus.FAILED,
                )
            )
            or 0
        )

        # Pre-seed current_stage so the frontend can render the 5 audio or
        # 9 video stage bars on the very first poll, instead of showing the
        # single generic paragraph bar during the worker's cold start wait.
        first_ext = None
        first_file = db.session.scalar(
            select(DocMaskingTaskFile.file_name)
            .where(DocMaskingTaskFile.task_id == task_id_str)
            .order_by(DocMaskingTaskFile.created_at.asc(), DocMaskingTaskFile.id.asc())
            .limit(1)
        )
        if first_file:
            first_ext = os.path.splitext(first_file)[1].lower().lstrip(".")
        stage_seed = None
        if first_ext:
            from internal.audio_mask.masker import AUDIO_EXTENSIONS as AUDIO_EXTS
            from internal.video_mask.masker import VIDEO_EXTENSIONS as VIDEO_EXTS

            if first_ext in AUDIO_EXTS:
                stage_seed = "decode"
            elif first_ext in VIDEO_EXTS:
                stage_seed = "v_decode"

        # Task-level started_at is left NULL until the worker derives this
        # run's first actual file start (never queue time, never a previous
        # run's timestamp); processing_started_at is cleared here as well so
        # the queued/running UI cannot fall back to the old run's time.
        #
        # Unified busy check across the three task families sharing the
        # ``dataset`` Celery queue (文档速检 / 文档敏感信息检测 / 文档敏感信息
        # 脱敏): if any of them is executing, this dispatch waits behind it
        # and must render 排队中 (QUEUED); when nothing is executing the
        # worker claims the job almost immediately, so the task renders 脱敏中
        # (RUNNING) right away. The worker re-writes RUNNING on claim, so both
        # paths converge. A stale RUNNING row left by a crashed worker could
        # produce a false 排队中 here; ``worker_init`` recovery clears those.
        masking_running = (
            db.session.scalar(
                select(func.count(DocMaskingTask.id)).where(
                    DocMaskingTask.id != task_id_str,
                    DocMaskingTask.status == DocMaskingTaskStatus.RUNNING,
                )
            )
            or 0
        )
        detection_running = (
            db.session.scalar(select(func.count(DetectionTask.id)).where(DetectionTask.status == TaskStatus.RUNNING))
            or 0
        )
        indexing_docs = (
            db.session.scalar(
                select(func.count(Document.id)).where(
                    Document.indexing_status.in_(["parsing", "cleaning", "splitting", "indexing"]),
                    Document.is_paused.is_not(True),
                )
            )
            or 0
        )
        initial_status = (
            DocMaskingTaskStatus.QUEUED
            if (masking_running or detection_running or indexing_docs)
            else DocMaskingTaskStatus.RUNNING
        )

        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(DocMaskingTask.id == task_id_str)
            .values(
                # QUEUED when another task occupies the shared dataset queue,
                # RUNNING otherwise; the worker flips QUEUED → RUNNING when it
                # actually claims the job.
                status=initial_status,
                mode=task.mode,
                current_file_index=0,
                current_file_name=None,
                current_paragraph_index=0,
                current_paragraph_total=0,
                current_stage=stage_seed,
                completed_files=completed_count,
                failed_files=failed_count,
                started_at=None,
                processing_started_at=None,
                completed_at=None,
            )
        )
        db.session.commit()

        # 每个任务派发前都已有冻结快照（基础/自定义），统一走快照执行入口。
        from tasks.doc_masking_custom_task import run_doc_masking_custom_task

        run_doc_masking_custom_task.delay(task_id_str)

        db.session.refresh(task)
        return _serialize_task(task), 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/<uuid:task_id>/progress")
class DocMaskingTaskProgressApi(Resource):
    """Poll real-time progress of a docx masking task."""

    @console_ns.doc("get_doc_masking_task_progress")
    @console_ns.doc(description="Get current progress of a running docx masking task")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        task = _get_task_or_404(str(task_id), current_tenant_id, dataset_id_str)

        files = db.session.scalars(
            select(DocMaskingTaskFile)
            .where(DocMaskingTaskFile.task_id == task.id)
            .order_by(DocMaskingTaskFile.created_at.asc(), DocMaskingTaskFile.id.asc())
        ).all()

        return {
            "task": _serialize_task(task, files=files),
            "files": [_serialize_task_file(f) for f in files],
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/by-file")
class DocMaskingTaskByFileApi(Resource):
    """Find the latest masked output for a given original file path.

    Used by the before/after comparison page. Reads the ``output_path``
    stored on the latest ``masked`` task-file row whose ``file_path`` matches
    the original. Matching is case-insensitive because the browse API returns
    Windows drive letters lower-cased (``d:\\...``) via ``os.path.normcase``
    while task rows store the realpath casing (``D:\\...``); the Windows
    filesystem itself is case-insensitive. Returns ``null`` when no completed
    masked copy exists.

    Scoping: rows are filtered to the URL dataset by default. Members whose
    custom role checked the ``cross_dataset_view`` pseudo-menu may resolve
    masked copies recorded under ANY dataset of the same tenant — the output
    is a physical file next to the original, visible from every dataset
    browsing the same folder (same convention as ``mappings``).
    """

    @console_ns.doc("get_doc_masking_task_by_file")
    @console_ns.doc(description="Find the latest masked task file for an original file path")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "file_path": "Absolute original file path"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        file_path = request.args.get("file_path") or ""
        if not file_path:
            return {"error": "file_path is required"}, 400

        # 指定 task_file_id 时精确取该历史版本（列表「点哪行看哪行」），
        # 否则回退到该源文件的最新 MASKED 版本。
        task_file_id = (request.args.get("task_file_id") or "").strip()
        if task_file_id:
            row = db.session.execute(
                select(DocMaskingTaskFile).where(
                    DocMaskingTaskFile.id == task_file_id,
                    DocMaskingTaskFile.tenant_id == current_tenant_id,
                    DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
                    DocMaskingTaskFile.output_path.is_not(None),
                ).limit(1)
            ).scalar_one_or_none()
            if row and (
                _can_view_across_datasets(current_user, current_tenant_id)
                or row.dataset_id == dataset_id_str
            ):
                return {"file": _serialize_task_file(row)}, 200
            return {"file": None}, 200

        if file_path.startswith(LIBRARY_FILE_PREFIX):
            # 文档库标识没有本地路径可校验；归属/存在性由 FileManagerService
            # 在创建任务时已经保证，这里直接用字符串匹配。
            normalized = file_path.strip()
            conditions = [
                DocMaskingTaskFile.tenant_id == current_tenant_id,
                DocMaskingTaskFile.file_path == normalized,
                DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
                DocMaskingTaskFile.output_path.is_not(None),
            ]
        else:
            # 本地绝对路径：校验白名单 / 穿越 / 扩展名。
            normalized = _validate_local_file_path(file_path, DOC_MASKING_ALLOWED_EXTENSIONS)
            conditions = [
                DocMaskingTaskFile.tenant_id == current_tenant_id,
                # Case-insensitive path match (Windows drive-letter casing)
                func.lower(DocMaskingTaskFile.file_path) == normalized.lower(),
                DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
                DocMaskingTaskFile.output_path.is_not(None),
            ]
        # Dataset-scoped by default; the cross_dataset_view pseudo-menu lifts
        # the scoping to the whole tenant (see class docstring).
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DocMaskingTaskFile.dataset_id == dataset_id_str)

        row = db.session.execute(
            select(DocMaskingTaskFile)
            .where(*conditions)
            .order_by(DocMaskingTaskFile.completed_at.desc().nullslast(), DocMaskingTaskFile.id.desc())
            .limit(1)
        ).scalar_one_or_none()

        if not row:
            return {"file": None}, 200

        return {"file": _serialize_task_file(row)}, 200


def _snapshot_scope_enabled_count(params: Any) -> int | None:
    """Count enabled MemPrivacy scope types in a custom task's frozen snapshot.

    Mirrors the settings page's "已选 X / Y 项" definition (``enabled`` and
    not admin-locked ``ui_disabled``). Returns ``None`` when the snapshot
    carries no scope taxonomy so the UI omits the count instead of showing 0.
    """
    if not isinstance(params, dict):
        return None
    raw = params.get("raw")
    if not isinstance(raw, dict):
        return None
    scope_rows = raw.get("memprivacy_scope_types")
    if not isinstance(scope_rows, list):
        return None
    return sum(
        1
        for item in scope_rows
        if isinstance(item, dict) and item.get("enabled") and not item.get("ui_disabled")
    )


def _build_masking_mappings(raw_paths: list[str], tenant_id: str) -> dict[str, list[dict]]:
    """Validate ``raw_paths`` and aggregate their MASKED task-file rows.

    Paths failing the browse-root whitelist (stale/deleted between browse
    and this call) are skipped individually so the rest of the batch still
    resolves.  Keys use the same normalisation as ``by-file`` (library
    identifiers as-is, local paths lower-cased on Windows).
    """
    if not raw_paths:
        return {}

    # Validate each path against the browse-root whitelist (traversal,
    # existence and extension — same checks as the by-file endpoint).
    # A batch listing must not fail as a whole when one path went stale
    # (deleted/renamed between browse and this call) — skip just that
    # path so the rest of the page still gets its version badges.
    from werkzeug.exceptions import HTTPException

    normalized_paths: list[str] = []
    for raw in raw_paths:
        if raw.startswith(LIBRARY_FILE_PREFIX):
            # 文档库标识没有本地路径可校验，原样保留。
            normalized_paths.append(raw.strip())
            continue
        try:
            normalized_paths.append(
                _validate_local_file_path(raw, DOC_MASKING_ALLOWED_EXTENSIONS)
            )
        except HTTPException:
            logger.warning("Skipping invalid path in mappings batch: %s", raw)
    if not normalized_paths:
        return {}

    # 区分 filemanager:// 标识 和 本地路径：标识不走 func.lower()，
    # 本地路径（Windows）走 lower 保持大小写不敏感。
    lib_paths = [p for p in normalized_paths if p.startswith(LIBRARY_FILE_PREFIX)]
    local_paths = [p for p in normalized_paths if not p.startswith(LIBRARY_FILE_PREFIX)]
    where_clauses = []
    if lib_paths:
        where_clauses.append(DocMaskingTaskFile.file_path.in_(lib_paths))
    if local_paths:
        where_clauses.append(func.lower(DocMaskingTaskFile.file_path).in_([p.lower() for p in local_paths]))
    if not where_clauses:
        return {}

    rows = db.session.execute(
        select(
            DocMaskingTaskFile.file_path.label("file_path"),
            DocMaskingTaskFile.id.label("task_file_id"),
            DocMaskingTaskFile.task_id.label("task_id"),
            DocMaskingTaskFile.output_path.label("output_path"),
            DocMaskingTaskFile.output_file_name.label("output_file_name"),
            DocMaskingTaskFile.file_size.label("file_size"),
            DocMaskingTaskFile.masked_at.label("masked_at"),
            DocMaskingTaskFile.text_entities_count.label("text_entities_count"),
            DocMaskingTaskFile.image_entities_count.label("image_entities_count"),
            DocMaskingTaskFile.raner_model_key.label("raner_model_key"),
            DocMaskingTaskFile.image_engine.label("image_engine"),
            DocMaskingTaskFile.audio_model.label("audio_model"),
            DocMaskingTaskFile.face_model.label("face_model"),
            DocMaskingTask.name.label("task_name"),
            DocMaskingTask.mode.label("mode"),
            DocMaskingTaskParams.source.label("params_source"),
        )
        .join(DocMaskingTask, DocMaskingTask.id == DocMaskingTaskFile.task_id)
        # 任务级自定义参数快照最多一条（task_id 唯一）；基础参数任务没有该行，
        # 左连接后 params_source 为 NULL，按 global 处理。
        .outerjoin(DocMaskingTaskParams, DocMaskingTaskParams.task_id == DocMaskingTask.id)
        .where(
            DocMaskingTaskFile.tenant_id == tenant_id,
            DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
            DocMaskingTaskFile.output_path.is_not(None),
            db.or_(*where_clauses),
        )
        # Oldest first: the file list renders versions chronologically
        # and marks the final entry as the latest version.
        .order_by(DocMaskingTaskFile.masked_at.asc().nullslast(), DocMaskingTaskFile.id.asc())
    ).all()

    # 任务快照（自定义/基础参数首次执行时生成）里冻结的敏感信息范围选中数
    # （仅 MemPrivacy 模式读取范围）。
    from internal.memprivacy.mode_utils import is_llm_mode

    scope_task_ids = {row.task_id for row in rows if is_llm_mode(row.mode)}
    scope_counts: dict[str, int] = {}
    if scope_task_ids:
        params_rows = db.session.execute(
            select(DocMaskingTaskParams.task_id, DocMaskingTaskParams.params).where(
                DocMaskingTaskParams.tenant_id == tenant_id,
                DocMaskingTaskParams.task_id.in_(scope_task_ids),
            )
        ).all()
        for task_id, params in params_rows:
            count = _snapshot_scope_enabled_count(params)
            if count is not None:
                scope_counts[task_id] = count

    def _norm_key(p: str) -> str:
        """Filemanager:// identifiers are stable & case-sensitive;
        local absolute paths stay Windows-case-folded."""
        if p.startswith(LIBRARY_FILE_PREFIX):
            return p
        return p.lower() if os.name == "nt" else p

    mappings: dict[str, list[dict]] = {}
    for row in rows:
        key = _norm_key(row.file_path)
        mappings.setdefault(key, []).append(
            {
                "task_file_id": row.task_file_id,
                "task_id": row.task_id,
                "task_name": row.task_name,
                "mode": row.mode,
                "raner_model_key": row.raner_model_key,
                "image_engine": row.image_engine,
                "audio_model": row.audio_model,
                "face_model": row.face_model,
                "scope_enabled_count": scope_counts.get(row.task_id) if is_llm_mode(row.mode) else None,
                "output_path": row.output_path,
                "output_file_name": row.output_file_name,
                "file_size": row.file_size,
                "masked_at": row.masked_at.isoformat() if row.masked_at else None,
                "text_entities_count": row.text_entities_count,
                "image_entities_count": row.image_entities_count,
                "params_source": (
                    DocMaskingTaskParamsSource.CUSTOM
                    if row.params_source == DocMaskingTaskParamsSource.CUSTOM
                    else DocMaskingTaskParamsSource.GLOBAL
                ),
            }
        )

    return mappings


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/mappings")
class DocMaskingTaskMappingsApi(Resource):
    """Return ALL masked outputs for a batch of original file paths.

    A green source file can be masked repeatedly across different tasks;
    every successful run writes one ``masked`` task-file row with a
    distinct timestamped ``output_path``.  This endpoint aggregates those
    rows into a ``normalised source path -> outputs[]`` map (1:N), which
    feeds the file list's version-count badge and expandable masked-copy
    children.

    The single matching key is the normalised absolute path, compared
    case-insensitively on Windows (browse paths are normcase'd while
    stored paths keep realpath casing) — the same convention as
    ``by-file`` and the browse-local masked markers.  Response keys use
    that same norm convention so the client can look rows up by
    ``absolute_path`` without re-normalising.  Rows are tenant-scoped
    (not dataset-scoped) because the output is a physical file visible
    from any dataset browsing the same folder.

    Both GET (repeatable query params, capped at 200 paths for URL safety)
    and POST (JSON ``{"file_paths": [...]}``, capped at 1000) are supported.
    Long path lists must use POST: gunicorn rejects request lines over
    4094 bytes by default, which a folder of ~30 library paths already
    exceeds.  The file list's version badge now comes from
    ``file-manager/files`` (``masked_version_count``); this endpoint is
    called lazily per file when a row is expanded, plus by the model
    comparison page.
    """

    @console_ns.doc("get_doc_masking_task_mappings")
    @console_ns.doc(description="List every masked output for a batch of original file paths")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "file_paths": "Absolute original file paths (repeatable)"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        _check_dataset_permission(str(dataset_id), current_user)

        # Legacy query-param variant; capped defensively because the whole
        # path list travels in the request line.
        raw_paths = request.args.getlist("file_paths")[:200]
        return {"mappings": _build_masking_mappings(raw_paths, current_tenant_id)}, 200

    @console_ns.doc("post_doc_masking_task_mappings")
    @console_ns.doc(description="List every masked output for a batch of original file paths (JSON body)")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        _check_dataset_permission(str(dataset_id), current_user)

        payload = request.get_json(silent=True) or {}
        raw = payload.get("file_paths") or []
        if not isinstance(raw, list):
            return {"error": "file_paths must be a list"}, 400
        raw_paths = [p for p in raw if isinstance(p, str)][:1000]
        return {"mappings": _build_masking_mappings(raw_paths, current_tenant_id)}, 200


def _entity_list(value: Any) -> list[dict]:
    """Normalise a nullable JSON entity column to a list of dicts."""
    return value if isinstance(value, list) else []


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-task-files/<uuid:file_id>/entities")
class DocMaskingTaskFileEntitiesApi(Resource):
    """Return the detected-entity detail stored for one masked task file.

    Feeds the future docx-masking type sidebar. Text entities carry a docx
    ``location`` (paragraph / table-row-column); image entities carry the
    image part ordinal/name and a 0-1000 ``image_bbox``. Rows masked before
    the detail columns existed return empty lists.

    Scoping follows ``by-file``: dataset-scoped by default, lifted to the
    whole tenant for members whose custom role checked the
    ``cross_dataset_view`` pseudo-menu (otherwise the sidebar would 404
    exactly when the cross-dataset preview starts working).
    """

    @console_ns.doc("get_doc_masking_task_file_entities")
    @console_ns.doc(description="Get detected sensitive-entity detail for a masked task file")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "file_id": "Doc masking task file ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, file_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        conditions = [
            DocMaskingTaskFile.id == str(file_id),
            DocMaskingTaskFile.tenant_id == current_tenant_id,
        ]
        # Mirrors ``by-file``: dataset-scoped unless the member's custom role
        # checked the cross_dataset_view pseudo-menu.
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DocMaskingTaskFile.dataset_id == dataset_id_str)

        row = db.session.scalar(select(DocMaskingTaskFile).where(*conditions))
        if not row:
            return {"error": "Task file not found"}, 404

        text_entities = _entity_list(row.masked_text_entities)
        image_entities = _entity_list(row.masked_image_entities)
        # Audio masking only: VAD sentence segments for playback highlight
        # (empty list for non-audio files / pre-migration rows).
        transcript_segments = row.transcript_segments if isinstance(row.transcript_segments, list) else []
        # Video masking only: complete OCR text of every stable picture
        # (empty list for non-video files / pre-migration rows).
        frame_ocr_segments = row.frame_ocr_segments if isinstance(row.frame_ocr_segments, list) else []
        return {
            "file_id": row.id,
            "task_id": row.task_id,
            "file_name": row.file_name,
            "status": row.status,
            "text_entities": text_entities,
            "image_entities": image_entities,
            "text_entities_count": len(text_entities),
            "image_entities_count": len(image_entities),
            "images_masked_count": row.images_masked_count or 0,
            "transcript_segments": transcript_segments,
            "frame_ocr_segments": frame_ocr_segments,
        }, 200


# ----------------------------------------------------------------------
# 单个脱敏副本（文件清单里的橙色历史版本行）删除
# ----------------------------------------------------------------------

# 删除审计的「菜单」口径：脱敏副本在「文档敏感信息脱敏（批次）」页删除，
# 与文档管理的删除审计区分开，数据审计页可按 menu_code 过滤。
MASKED_DELETE_MENU_CODE = "doc_masking.batch"
MASKED_DELETE_MENU_NAME = "文档敏感信息脱敏（批次）"
MASKED_DELETE_SYSTEM_METHOD = "controllers.console.raner.doc_masking_tasks.DocMaskingTaskFileApi.delete"


def _delete_masked_artifact(output_path: str) -> bool:
    """删除脱敏产物本体（storage 对象或旧的本地磁盘文件）。

    ``output_path`` 在文档库模式存 storage key
    （``masked_outputs/<tenant>/<task>/<file>/...``），历史本地模式存源文件
    旁的绝对路径。本地路径仍走与下载/预览一致的白名单校验（防穿越、父目录
    必须在允许的浏览根下、扩展名合法）；文件已被手工删掉时视为已清理。

    返回是否清理成功（供审计记录 ``storage_deleted``）。失败只记日志、不回滚
    已提交的数据库删除——与文档管理的删除口径一致。
    """
    from werkzeug.exceptions import NotFound

    try:
        if _looks_like_storage_key(output_path):
            from extensions.ext_storage import storage as _storage

            # 对象已不存在（被手工/上游清理过）视为已清理，不报“清理失败”。
            if not _storage.exists(output_path):
                return True
            _storage.delete(output_path)
            return True
        try:
            normalized = _validate_local_file_path(output_path, DOC_MASKING_ALLOWED_EXTENSIONS)
        except NotFound:
            return True
        os.remove(normalized)
        return True
    except Exception:
        logger.exception("Failed to delete masked artifact %s", output_path)
        return False


def _recount_task_files(task_id: str) -> None:
    """按文件行重算任务的三个计数列（调用方负责 commit）。

    ``total_files`` / ``completed_files`` / ``failed_files`` 是落库的计数，
    删掉文件行后不会自动变化。这里沿用 worker 收尾时的同一口径（分别 count
    全部 / masked / failed），避免任务列表出现「3 个文件 / 已完成 4 个」。

    任务行本身不删：即使被删到 0 个文件，也只在任务列表里显示 0 文件。
    """
    total = db.session.scalar(
        select(func.count(DocMaskingTaskFile.id)).where(DocMaskingTaskFile.task_id == task_id)
    ) or 0
    completed = db.session.scalar(
        select(func.count(DocMaskingTaskFile.id)).where(
            DocMaskingTaskFile.task_id == task_id,
            DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
        )
    ) or 0
    failed = db.session.scalar(
        select(func.count(DocMaskingTaskFile.id)).where(
            DocMaskingTaskFile.task_id == task_id,
            DocMaskingTaskFile.status == DocMaskingTaskFileStatus.FAILED,
        )
    ) or 0
    db.session.execute(
        DocMaskingTask.__table__.update()
        .where(DocMaskingTask.id == task_id)
        .values(total_files=int(total), completed_files=int(completed), failed_files=int(failed))
    )


def _record_masked_delete_audit(
    *,
    current_user,
    tenant_id: str,
    dataset_id: str,
    snapshot: dict[str, Any],
    artifact_deleted: bool,
) -> None:
    """写一条脱敏副本删除审计（独立事务，失败不影响删除响应）。"""
    forwarded_for = request.headers.get("X-Forwarded-For", "")
    operator_ip = forwarded_for.split(",")[0].strip() if forwarded_for else request.remote_addr
    storage_key = snapshot.get("storage_key")
    DeleteAuditService.record_file_deletions(
        tenant_id=tenant_id,
        dataset_id=dataset_id,
        operator_id=current_user.id,
        operator_name=current_user.name,
        snapshots=[snapshot],
        storage_results={storage_key: artifact_deleted} if storage_key else {},
        operation_type="single",
        operator_ip=operator_ip,
        user_agent=(request.headers.get("User-Agent") or "")[:512] or None,
        menu_code=MASKED_DELETE_MENU_CODE,
        menu_name=MASKED_DELETE_MENU_NAME,
        system_method=MASKED_DELETE_SYSTEM_METHOD,
        page_route=request.headers.get("X-Page-Route"),
        api_method=request.method,
        api_path=request.path,
        request_id=request.headers.get("X-Request-Id"),
        table_name="datasets_doc_masking_task_files",
    )


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-task-files/<uuid:file_id>")
class DocMaskingTaskFileApi(Resource):
    """删除单个脱敏副本（文件清单里的橙色历史版本行）。

    一个脱敏副本 = ``datasets_doc_masking_task_files`` 的一行：状态/进度/
    错误、文本与图片实体明细、转写与画面文字、阶段轨迹、LLM 用量、产物路径
    全部挂在这一行上，删行即全部清除；**产物本体不在这张表里**——文档库模式
    是 storage 对象，历史本地模式是源文件旁的磁盘文件，因此删行之后还要清理
    一次产物（``_delete_masked_artifact``）。

    只允许删除 ``masked`` 且带产物的行：pending/masking 行没有副本、且可能
    正被 worker 写入。

    已知历史问题（本次不改）：任务级删除 / 批量删除任务只删数据库行，不清理
    storage 里的脱敏产物，会留下孤儿对象。
    """

    @console_ns.doc("delete_doc_masking_task_file")
    @console_ns.doc(description="Delete one masked copy (task-file row + its artifact)")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "file_id": "Doc masking task file ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, file_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        conditions = [
            DocMaskingTaskFile.id == str(file_id),
            DocMaskingTaskFile.tenant_id == current_tenant_id,
        ]
        # 与 ``by-file`` / ``entities`` 一致：默认按数据集限定，勾选了
        # cross_dataset_view 伪菜单的成员放开到整个租户。
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DocMaskingTaskFile.dataset_id == dataset_id_str)

        row = db.session.scalar(select(DocMaskingTaskFile).where(*conditions))
        if not row:
            return {"error": "Task file not found"}, 404
        if row.status != DocMaskingTaskFileStatus.MASKED or not row.output_path:
            return {"error": "Only completed masked copies can be deleted."}, 400

        output_path = row.output_path
        task_id = row.task_id
        output_name = row.output_file_name or os.path.basename(output_path)
        # 审计快照必须在删行之前采集——删完这些字段就没了。
        snapshot: dict[str, Any] = {
            "file_id": row.id,
            "file_name": output_name,
            "file_ext": os.path.splitext(output_name)[1].lstrip(".").lower() or None,
            "file_size_bytes": row.file_size,
            "file_hash": None,
            "folder_id": None,
            "folder_path": None,
            # 产物位置：storage key 或（本地模式）绝对路径，审计里按原值留痕。
            "storage_key": output_path,
        }

        db.session.delete(row)
        _recount_task_files(task_id)
        db.session.commit()

        # 产物清理放在 commit 之后：数据库是唯一真相，产物删除失败只影响
        # 审计结果字段，不回滚已删除的行。
        artifact_deleted = _delete_masked_artifact(output_path)
        _record_masked_delete_audit(
            current_user=current_user,
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            snapshot=snapshot,
            artifact_deleted=artifact_deleted,
        )

        return {
            "success": True,
            "task_file_id": str(file_id),
            "task_id": task_id,
            "artifact_deleted": artifact_deleted,
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/<uuid:task_id>/stop")
class DocMaskingTaskStopApi(Resource):
    """Mark a running docx masking task as interrupted (best-effort stop)."""

    @console_ns.doc("stop_doc_masking_task")
    @console_ns.doc(description="Mark a running docx masking task as interrupted")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)
        task = _get_task_or_404(str(task_id), current_tenant_id, dataset_id_str)

        if task.status not in (DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED):
            return {"error": "Task is not running."}, 400

        task.status = DocMaskingTaskStatus.INTERRUPTED
        # Settle unfinished files to INTERRUPTED in the same transaction: the
        # worker polls the interrupt flag only at file boundaries and returns
        # without touching file rows, so the in-flight MASKING row and queued
        # PENDING rows would otherwise render as 脱敏中/排队中 forever (even
        # after page reloads) until a re-run resets them — the re-run reset
        # already covers INTERRUPTED rows.  If the worker is mid-file when
        # the flag lands, it still completes that file and truthfully marks
        # it MASKED, overwriting this settle.
        db.session.execute(
            DocMaskingTaskFile.__table__.update()
            .where(
                DocMaskingTaskFile.task_id == task.id,
                DocMaskingTaskFile.status.in_([DocMaskingTaskFileStatus.PENDING, DocMaskingTaskFileStatus.MASKING]),
            )
            .values(status=DocMaskingTaskFileStatus.INTERRUPTED)
        )
        db.session.commit()

        return _serialize_task(task), 200


@console_ns.route("/datasets/<uuid:dataset_id>/documents/local-file-download")
class LocalFileDownloadApi(Resource):
    """Stream a single local file (docx/doc/xlsx/xls/pdf/pptx/tif/tiff + web
    images) for preview.

    Used by the doc-masking before/after comparison page to render both the
    original and the masked copy (Word via ``docx-preview``, Excel via
    Univer, PDF via react-pdf-highlighter). The path is validated against
    the configured browse roots and restricted to
    ``.docx``/``.doc``/``.xlsx``/``.xls``/``.pdf``/``.pptx``/image formats.
    Legacy ``.doc`` files are converted to ``.docx`` and legacy ``.xls``
    files to ``.xlsx`` on the fly before streaming, so the frontend only
    ever receives OOXML bytes; ``.pptx`` files are converted to ``.pdf`` on
    the fly (slide N → page N) so they reuse the PDF compare view;
    ``.tif``/``.tiff`` files are transcoded to ``.png`` on the fly because
    Chromium/Firefox cannot decode TIFF in ``<img>``. All conversions are
    preview-only — the on-disk files are never modified.
    """

    @console_ns.doc("download_local_file")
    @console_ns.doc(
        description="Stream a local docx/xlsx/xls file by absolute path, filemanager:// identifier, or storage key"
    )
    @console_ns.doc(
        params={"dataset_id": "Dataset ID", "path": "Local path, filemanager://<id>/<name>, or storage key"}
    )
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, _current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        raw_path = request.args.get("path") or ""
        if not raw_path:
            return {"error": "path is required"}, 400

        from extensions.ext_storage import storage as _storage

        # 三种来源统一解析成 ``(_raw_bytes, file_name, ext, _from_storage)``。
        # 所有 storage 来源直接走 ``load_once`` 全量入内存——彻底绕开
        # Windows 上文件锁 + 临时文件生命周期管理，也比 download→写盘→读盘
        # 少了两次磁盘 I/O。本地绝对路径也统一读成 bytes，后续 send_file
        # 全部喂 BytesIO，避免任何文件句柄残留。
        if raw_path.startswith(LIBRARY_FILE_PREFIX):
            # 文档库标识：取 file_id → FileManagerService → storage_key
            file_id = _parse_library_file_ref(raw_path)
            if not file_id:
                return {"error": "Invalid filemanager:// identifier"}, 400
            row = FileManagerService.get_file(
                tenant_id=str(current_user.current_tenant_id),
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                file_id=file_id,
            )
            if row is None:
                return {"error": "File not found"}, 404
            file_name = row.original_name
            ext = (row.ext or "").lower().lstrip(".") or os.path.splitext(file_name)[1].lstrip(".").lower()
            try:
                _raw_bytes = _storage.load_once(row.storage_key)
            except Exception as dl_err:
                return {"error": f"Failed to load file from storage: {dl_err}"}, 502
            _from_storage = True
        elif _looks_like_storage_key(raw_path):
            # storage_key（可能是原 user_uploads 也可能是我们自己写的
            # masked/{...} 脱敏副本）。
            if not _storage.exists(raw_path):
                return {"error": "File not found in storage"}, 404
            file_name = os.path.basename(raw_path)
            ext = os.path.splitext(raw_path)[1].lower().lstrip(".")
            try:
                _raw_bytes = _storage.load_once(raw_path)
            except Exception as dl_err:
                return {"error": f"Failed to load file from storage: {dl_err}"}, 502
            _from_storage = True
        else:
            # 本地绝对路径：原来的校验/白名单逻辑。
            normalized = _validate_local_file_path(raw_path, DOC_MASKING_ALLOWED_EXTENSIONS)
            file_name = os.path.basename(normalized)
            ext = os.path.splitext(normalized)[1].lower().lstrip(".")
            _raw_bytes = pathlib.Path(normalized).read_bytes()
            _from_storage = False

        # Legacy .doc is converted to .docx on the fly so the frontend
        # (docx-preview) receives OOXML bytes — the exact same function
        # (convert_doc_to_docx) the docx masker uses for its .doc→.docx
        # conversion, keeping the preview and masking pipelines consistent.
        if ext == "doc":
            try:
                with tempfile.TemporaryDirectory(prefix="dify_preview_doc_") as tmp_dir:
                    # storage 来源先把 bytes 写进磁盘路径给 libreoffice；
                    # 本地来源 normalized 已经是路径，直接用。
                    if _from_storage:
                        input_path = os.path.join(tmp_dir, "input.doc")
                        pathlib.Path(input_path).write_bytes(_raw_bytes)
                    else:
                        input_path = normalized
                    docx_path = convert_doc_to_docx(input_path, output_dir=tmp_dir)
                    docx_bytes = pathlib.Path(docx_path).read_bytes()
            except DocConversionError as doc_conversion_error:
                raise DocConversionFailedError(str(doc_conversion_error))
            download_name = os.path.splitext(file_name)[0] + ".docx"
            return send_file(
                io.BytesIO(docx_bytes),
                mimetype="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                as_attachment=False,
                download_name=download_name,
            )

        # Legacy .xls is converted to .xlsx on the fly so the frontend
        # (Univer / exceljs) receives OOXML bytes — the same path the
        # dataset upload pipeline takes in FileService.upload_file.
        if ext == "xls":
            try:
                xlsx_bytes = convert_xls_bytes_to_xlsx_bytes(_raw_bytes)
            except DocConversionError as doc_conversion_error:
                raise DocConversionFailedError(str(doc_conversion_error))
            download_name = os.path.splitext(file_name)[0] + ".xlsx"
            return send_file(
                io.BytesIO(xlsx_bytes),
                mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                as_attachment=False,
                download_name=download_name,
            )

        if ext == "pdf":
            # PDF is served as-is (no conversion); the frontend uses
            # react-pdf-highlighter for both preview and compare.
            return send_file(
                io.BytesIO(_raw_bytes),
                mimetype="application/pdf",
                as_attachment=False,
                download_name=file_name,
            )

        # .pptx is converted to .pdf on the fly so the frontend can reuse
        # the react-pdf-highlighter compare view (slide N → PDF page N).
        # Masking never converts — this is preview-only rendering.
        if ext == "pptx":
            try:
                with tempfile.TemporaryDirectory(prefix="dify_preview_pptx_") as tmp_dir:
                    if _from_storage:
                        input_path = os.path.join(tmp_dir, "input.pptx")
                        pathlib.Path(input_path).write_bytes(_raw_bytes)
                    else:
                        input_path = normalized
                    pdf_path = convert_pptx_to_pdf(input_path, output_dir=tmp_dir)
                    pdf_bytes = pathlib.Path(pdf_path).read_bytes()
            except DocConversionError as doc_conversion_error:
                raise DocConversionFailedError(str(doc_conversion_error))
            download_name = os.path.splitext(file_name)[0] + ".pdf"
            return send_file(
                io.BytesIO(pdf_bytes),
                mimetype="application/pdf",
                as_attachment=False,
                download_name=download_name,
            )

        # .tif/.tiff are transcoded to PNG on the fly for preview only —
        # Chromium/Firefox <img> has no TIFF decoder. Disk files (original
        # and masked copy) stay .tif/.tiff; both windows of the compare view
        # fetch through this endpoint, so this one branch covers them both.
        if ext in ("tif", "tiff"):
            try:
                if _from_storage:
                    with tempfile.TemporaryDirectory(prefix="dify_preview_tif_") as tmp_dir:
                        input_path = os.path.join(tmp_dir, f"input.{ext}")
                        pathlib.Path(input_path).write_bytes(_raw_bytes)
                        png_bytes = _convert_tiff_to_png_bytes(input_path)
                else:
                    png_bytes = _convert_tiff_to_png_bytes(normalized)
            except Exception as tiff_error:
                raise DocConversionFailedError(str(tiff_error)) from tiff_error
            download_name = os.path.splitext(file_name)[0] + ".png"
            return send_file(
                io.BytesIO(png_bytes),
                mimetype="image/png",
                as_attachment=False,
                download_name=download_name,
            )

        # Standalone images are served as-is with their correct MIME type so
        # the frontend <img> tag can render both the original and the burned
        # masked copy (image-file-compare.tsx).
        image_mimetypes = {
            "jpg": "image/jpeg",
            "jpeg": "image/jpeg",
            "png": "image/png",
            "bmp": "image/bmp",
            "webp": "image/webp",
        }
        if ext in image_mimetypes:
            return send_file(
                io.BytesIO(_raw_bytes),
                mimetype=image_mimetypes[ext],
                as_attachment=False,
                download_name=file_name,
            )

        # Plain-text / CSV files are decoded on the server (UTF-8/BOM/GB18030/…)
        # and always re-served as UTF-8 so the browser-based compare view
        # (txt-file-compare.tsx) can render both the original and the masked
        # copy with identical offsets. The on-disk encoding is preserved by
        # the masker; only the preview bytes are re-encoded. csv is served
        # through the same text branch (additive, for the 文档禁传检测
        # preview — the masking pipeline itself never touches csv).
        if ext in ("txt", "csv"):
            if _from_storage:
                with tempfile.TemporaryDirectory(prefix="dify_preview_txt_") as tmp_dir:
                    input_path = os.path.join(tmp_dir, f"input.{ext}")
                    pathlib.Path(input_path).write_bytes(_raw_bytes)
                    text, _codec = read_text_file(input_path)
            else:
                text, _codec = read_text_file(normalized)
            # send_file appends "; charset=utf-8" itself for in-memory bytes;
            # passing an explicit charset here would duplicate it.
            return send_file(
                io.BytesIO(text.encode("utf-8")),
                mimetype="text/plain",
                as_attachment=False,
                download_name=file_name,
            )

        # Audio files are served as-is with their correct MIME type so the
        # frontend <audio> element can play both the original and the
        # silenced masked copy (audio-file-compare.tsx). No conversion —
        # browsers decode mainstream containers natively.
        audio_mimetypes = {
            "wav": "audio/wav",
            "mp3": "audio/mpeg",
            "flac": "audio/flac",
            "m4a": "audio/mp4",
            "aac": "audio/aac",
            "ogg": "audio/ogg",
            "opus": "audio/ogg",
            "amr": "audio/amr",
        }
        if ext in audio_mimetypes:
            return send_file(
                io.BytesIO(_raw_bytes),
                mimetype=audio_mimetypes[ext],
                as_attachment=False,
                download_name=file_name,
            )

        mimetype = (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            if ext == "xlsx"
            else "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )
        return send_file(
            io.BytesIO(_raw_bytes),
            mimetype=mimetype,
            as_attachment=False,
            download_name=file_name,
        )


def _html_resource_dir_for(html_path: str) -> str | None:
    """Return the absolute path of the sibling resource dir, or None.

    Accepts both ``<stem>.files`` (dot) and ``<stem>_files`` (underscore,
    the browser "save complete webpage" convention); ``.files`` wins when
    both exist.

    NOTE (future): this helper walks the local file system — it is specific
    to the masking pipeline, which writes masked copies next to originals
    on disk.  When masking is migrated to the file-manager / UploadFolder
    model (sibling ``.files`` folders represented as UserUploadFolder rows,
    not physical directories), replace both ``html-preview`` and
    ``html-resource`` endpoints here with the UUID-based
    ``controllers.console.raner.file_manager.FileManagerHtmlResourceApi``
    and its folder-tree-based helpers.  The three pure-logic helpers below
    (``_rewrite_html_refs_to_api`` / ``_is_html_resource_ref`` /
    ``_html_rel_path``) are shared and stay — only the resource lookup
    source swaps from ``os.path.join`` + ``realpath`` to the folder tree.
    """
    directory = os.path.dirname(html_path)
    stem = os.path.splitext(os.path.basename(html_path))[0]
    for suffix in (".files", "_files"):
        candidate = os.path.join(directory, f"{stem}{suffix}")
        if os.path.isdir(candidate):
            return candidate
    return None


def _rewrite_html_refs_to_api(
    tree, old_dir_name: str, dataset_id: str, html_path: str
) -> None:
    """Rewrite every resource-dir reference to an absolute API resource URL.

    Used only when serving an HTML file for in-browser preview (the on-disk
    masked HTML keeps relative references so the package stays portable).
    """
    base = request.host_url.rstrip("/")
    resource_route = (
        f"{base}/console/api/datasets/{dataset_id}/doc-masking-tasks/html-resource"
    )
    ref_attrs = ("src", "href", "data-src", "data-original", "poster")
    for element in tree.iter():
        for attr in ref_attrs:
            val = element.get(attr)
            if val and _is_html_resource_ref(val, old_dir_name):
                rel = _html_rel_path(val, old_dir_name)
                element.set(attr, f"{resource_route}?path={quote(html_path)}&rel={quote(rel)}")
        srcset = element.get("srcset")
        if srcset:
            new_parts = []
            for part in srcset.split(","):
                tokens = part.strip().split()
                if not tokens:
                    new_parts.append(part)
                    continue
                if _is_html_resource_ref(tokens[0], old_dir_name):
                    rel = _html_rel_path(tokens[0], old_dir_name)
                    tokens[0] = f"{resource_route}?path={quote(html_path)}&rel={quote(rel)}"
                new_parts.append(" ".join(tokens))
            element.set("srcset", ", ".join(new_parts))


def _is_html_resource_ref(value: str, resource_dir_name: str) -> bool:
    if not value:
        return False
    norm = unquote(value).lstrip("./\\")
    for sep in ("/", "\\"):
        idx = norm.find(sep)
        if idx != -1:
            head = norm[:idx]
            break
    else:
        head = norm
    return head.lower() == resource_dir_name.lower()


def _html_rel_path(value: str, resource_dir_name: str) -> str:
    norm = unquote(value)
    work = norm
    while work[:2] in ("./", ".\\"):
        work = work[2:]
    for sep in ("/", "\\"):
        idx = work.find(sep)
        if idx != -1:
            return work[idx + 1 :]
    return ""


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/html-preview")
class DocMaskingHtmlPreviewApi(Resource):
    """Serve an HTML file for in-browser preview with resource references
    rewritten to absolute API URLs.

    When ``task_file_id`` is supplied, the endpoint loads that task file's
    detected text entities and wraps each range in a ``data-html-uid`` span
    (using the exact same text-node traversal as the masker, so offsets are
    guaranteed correct).  ``panel=masked`` omits the highlight background
    (the on-disk replacement glyphs are shown as-is) while keeping the uid
    hook for sidebar jumps and the connecting line.

    The same endpoint serves both the original and the masked copy (the
    caller passes whichever path).
    """

    @console_ns.doc(description="Serve an HTML file with resource refs rewritten to API URLs")
    @console_ns.doc(params={
        "dataset_id": "Dataset ID",
        "path": "Local absolute path, filemanager://<file_id>/<name> identifier, or masked storage key",
        "task_file_id": "Optional: masked task file id whose entities to highlight",
        "panel": "Optional: 'original' (default) or 'masked' — controls highlight bg",
    })
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, _ = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        _check_dataset_permission(dataset_id_str, current_user)

        raw_path = request.args.get("path") or ""
        panel = request.args.get("panel") or "original"
        task_file_id = request.args.get("task_file_id")

        from lxml import html as lxml_html
        from werkzeug.exceptions import Forbidden, NotFound

        from extensions.ext_storage import storage as _storage
        from internal.html_mask.masker import highlight_html_entities, tag_html_image_entities

        from .file_manager import _find_html_resource_dir_row
        from .file_manager import _rewrite_html_refs_to_api as _rewrite_html_refs_to_fm_api

        # Three sources, resolved to ``(raw_bytes, file_name, html_row)``:
        # * ``filemanager://<id>/<name>`` — 批次页左栏（文档库），内容在 storage，
        #   同名 ``.files`` 子目录是 UserUploadFolder 行，不是磁盘目录。
        # * 脱敏副本 storage key — 右栏；产物只写 storage，不带 ``.files``，
        #   资源仍挂在原文件旁，用 ``task_file_id`` 回查原标识。
        # * 本地绝对路径 — 旧的浏览目录链路，保持磁盘实现不变。
        html_row = None
        normalized = ""
        if raw_path.startswith(LIBRARY_FILE_PREFIX):
            file_id = _parse_library_file_ref(raw_path)
            if not file_id:
                return {"error": "Invalid filemanager:// identifier"}, 400
            html_row = FileManagerService.get_file(
                tenant_id=str(current_user.current_tenant_id),
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                file_id=file_id,
            )
            if html_row is None:
                raise NotFound("File not found")
            ext = (html_row.ext or "").lower().lstrip(".")
            if ext not in ("html", "htm"):
                raise Forbidden(f"Unsupported file extension .{ext}")
            try:
                raw = _storage.load_once(html_row.storage_key)
            except Exception:
                raise NotFound("File content missing from storage")
            file_name = html_row.original_name
        elif _looks_like_storage_key(raw_path):
            if not _storage.exists(raw_path):
                raise NotFound("File not found")
            try:
                raw = _storage.load_once(raw_path)
            except Exception:
                raise NotFound("File content missing from storage")
            file_name = os.path.basename(raw_path)
            if task_file_id:
                row = db.session.scalar(
                    select(DocMaskingTaskFile).where(DocMaskingTaskFile.id == task_file_id).limit(1)
                )
                if row is not None and row.file_path.startswith(LIBRARY_FILE_PREFIX):
                    orig_id = _parse_library_file_ref(row.file_path)
                    html_row = (
                        FileManagerService.get_file(
                            tenant_id=str(current_user.current_tenant_id),
                            dataset_id=dataset_id_str,
                            owner_id=current_user.id,
                            file_id=orig_id,
                        )
                        if orig_id
                        else None
                    )
        else:
            normalized = _validate_local_file_path(raw_path, {"html", "htm"})
            file_name = os.path.basename(normalized)
            raw = pathlib.Path(normalized).read_bytes()

        parser = lxml_html.HTMLParser(encoding=None)
        tree = lxml_html.fromstring(raw, parser=parser)

        if html_row is not None:
            # 文档库来源：把 ``.files/xxx`` 引用改写到 file-manager 的
            # html-resource 接口（UUID 寻址，folder 树找 sibling ``.files``）。
            resource_dir_row = _find_html_resource_dir_row(
                tenant_id=html_row.tenant_id,
                dataset_id=dataset_id_str,
                html_file_row=html_row,
                html_text=raw,
            )
            if resource_dir_row is not None:
                _rewrite_html_refs_to_fm_api(tree, resource_dir_row.name, dataset_id_str, html_row.id)
        else:
            stem = os.path.splitext(file_name)[0]
            for suffix in (".files", "_files"):
                candidate_name = f"{stem}{suffix}"
                candidate_dir = os.path.join(os.path.dirname(normalized), candidate_name)
                if os.path.isdir(candidate_dir):
                    _rewrite_html_refs_to_api(tree, candidate_name, dataset_id_str, normalized)
                    break

        if task_file_id:
            row = db.session.scalar(
                select(DocMaskingTaskFile).where(DocMaskingTaskFile.id == task_file_id).limit(1)
            )
            if row is not None:
                text_entities = _entity_list(row.masked_text_entities)
                highlight_html_entities(tree, text_entities, panel=panel)
                image_entities = _entity_list(row.masked_image_entities)
                tag_html_image_entities(tree, image_entities, panel=panel)

        out_bytes = lxml_html.tostring(tree, encoding="utf-8", method="html")
        return send_file(
            io.BytesIO(out_bytes),
            mimetype="text/html; charset=utf-8",
            as_attachment=False,
            download_name=file_name,
        )


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/html-resource")
class DocMaskingHtmlResourceApi(Resource):
    """Serve a single resource file from an HTML file's sibling ``.files`` dir.

    Validates that the resolved path stays inside the resource directory to
    prevent path traversal.  Used by the html-preview rewritten references
    for both original and masked HTML packages.
    """

    @console_ns.doc(description="Serve a resource file from an HTML .files directory")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "path": "HTML file path", "rel": "Relative resource path"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, _ = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        _check_dataset_permission(dataset_id_str, current_user)

        raw_path = request.args.get("path") or ""
        rel = request.args.get("rel") or ""
        normalized = _validate_local_file_path(raw_path, {"html", "htm"})

        resource_dir = _html_resource_dir_for(normalized)
        if not resource_dir:
            from werkzeug.exceptions import NotFound

            raise NotFound("Resource directory not found")

        target = os.path.normpath(os.path.join(resource_dir, rel))
        resource_dir_real = os.path.realpath(resource_dir)
        target_real = os.path.realpath(target)
        if not target_real.startswith(resource_dir_real + os.sep) and target_real != resource_dir_real:
            from werkzeug.exceptions import Forbidden

            raise Forbidden("Resource path escapes the .files directory")
        if not os.path.isfile(target_real):
            from werkzeug.exceptions import NotFound

            raise NotFound("Resource not found")

        mime, _ = mimetypes.guess_type(target_real)
        return send_file(
            target_real,
            mimetype=mime or "application/octet-stream",
            as_attachment=False,
            download_name=os.path.basename(target_real),
        )
