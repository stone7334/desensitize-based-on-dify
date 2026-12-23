"""Detection task CRUD controller.

Provides REST endpoints for managing batch sensitive-information
detection tasks: create, list, detail (with per-file status),
delete, and trigger async execution.

Execution is delegated to a Celery task (``tasks/detection_task.py``)
which iterates files, uploads + indexes each document, runs
sensitive detection, and updates progress columns in both
``datasets_detection_tasks`` and ``datasets_detection_task_files``.
"""

import logging
import os
from datetime import datetime
from uuid import UUID

from flask import request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select

from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from internal.memprivacy.memprivacy_infer import ScopeContextError
from internal.memprivacy.mode_utils import is_llm_mode
from libs.datetime_utils import beijing_now
from libs.login import current_account_with_tenant, login_required
from models.dataset import (
    ChildChunk,
    Dataset,
    DatasetMetadataBinding,
    Document,
    DocumentSegment,
)
from models.detection_task import (
    DetectionTask,
    DetectionTaskFile,
    TaskFileStatus,
    TaskKind,
    TaskStatus,
)
from models.model import UploadFile
from services.dataset_service import DatasetService, DocumentService
from services.file_manager_service import FileManagerService
from tasks.detection_task import _clean_up_single_document

from .ner import (
    LOCAL_FILE_ALLOWED_EXTENSIONS,
    LOCAL_FILE_DETECTION_EXTRA_EXTENSIONS,
    _validate_local_path,
    get_current_pii_mode,
)

logger = logging.getLogger(__name__)

# 文档库文件标识：``filemanager://<file_id>/<original_name>``。
# 批量检测任务不再依赖本地绝对路径，而是存这个稳定标识；worker 检测前
# 通过 FileManagerService + storage.download 物化成临时文件。
LIBRARY_FILE_PREFIX = "filemanager://"


def _parse_library_file_ref(raw: str) -> str | None:
    """从文档库标识中取出 file_id；非标识返回 None。"""
    if not raw.startswith(LIBRARY_FILE_PREFIX):
        return None
    file_id = raw[len(LIBRARY_FILE_PREFIX):].split("/", 1)[0].strip()
    return file_id or None


# ---------------------------------------------------------------------------
# Request / Response Schemas (Pydantic)
# ---------------------------------------------------------------------------


class CreateDetectionTaskRequest(BaseModel):
    name: str = Field(..., description="Task name", max_length=255)
    description: str | None = Field(default=None, description="Task description")
    file_paths: list[str] = Field(..., description="Absolute local file paths to detect")
    mode: str | None = Field(default=None, description="Detection mode override (1/2/3)")
    kind: int = Field(
        default=TaskKind.BATCH,
        description=(
            "Task kind: 2 = local-file batch (upload/index/detect), "
            "3 = 文档禁传检测（批量任务, offline detection-only)"
        ),
    )


class UpdateTaskStatusRequest(BaseModel):
    status: str = Field(..., description="New status")


class DocumentDetectionTaskRequest(BaseModel):
    segment_ids: list[str] | None = Field(
        default=None,
        description="Restrict the sweep to these segment ids (single-chunk re-detection); omit for the whole document",
    )


register_schema_model(console_ns, DocumentDetectionTaskRequest)
register_schema_model(console_ns, CreateDetectionTaskRequest)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _serialize_task_file(f: DetectionTaskFile) -> dict:
    """Convert a DetectionTaskFile row to a JSON-serialisable dict."""
    return {
        "id": f.id,
        "task_id": f.task_id,
        "file_path": f.file_path,
        "file_name": f.file_name,
        "file_size": f.file_size,
        "char_count": f.char_count,
        "status": f.status,
        "document_id": f.document_id,
        "error_message": f.error_message,
        # Audio/video detection only: per-stage progress trail for the
        # read-only history modal (same shape as the doc-masking column).
        "progress_history": getattr(f, "progress_history", None),
        "uploaded_at": f.uploaded_at.isoformat() if f.uploaded_at else None,
        "detected_at": f.detected_at.isoformat() if f.detected_at else None,
        "total_tokens": f.total_tokens,
        "completion_tokens": f.completion_tokens,
        "llm_latency": f.llm_latency,
        # Per-file generation rate (tok/s) = output tokens / sum of per-call
        # latency. Conservative lower bound on true eval_rate (latency includes
        # prefill + network, not just decode). None when either input is NULL
        # or zero (historical / RaNER-regex / non-LLM files).
        "generation_rate": (
            round(f.completion_tokens / f.llm_latency, 2) if f.completion_tokens and f.llm_latency else None
        ),
        "started_at": f.started_at.isoformat() if f.started_at else None,
        "completed_at": f.completed_at.isoformat() if f.completed_at else None,
        "created_at": f.created_at.isoformat() if f.created_at else None,
        "updated_at": f.updated_at.isoformat() if f.updated_at else None,
    }


def _serialize_task(task: DetectionTask, include_files: bool = False, files: list | None = None) -> dict:
    """Convert a DetectionTask row to a JSON-serialisable dict."""
    try:
        result = {
            "id": task.id,
            "dataset_id": task.dataset_id,
            "name": task.name,
            "description": task.description,
            "status": task.status,
            "mode": task.mode,
            # RaNER（mode="1"）下实际使用的模型槽位 key；前端据此区分
            # base / large / 简历 三个变体，NULL 时回退为通用文案。
            "raner_model_key": getattr(task, "raner_model_key", None),
            "kind": getattr(task, "kind", TaskKind.BATCH),
            "total_files": task.total_files,
            "completed_files": task.completed_files,
            "failed_files": task.failed_files,
            "current_file_index": task.current_file_index,
            "current_file_name": task.current_file_name,
            "current_chunk_index": task.current_chunk_index,
            "current_chunk_total": task.current_chunk_total,
            # Audio/video detection only: running masker stage (audio:
            # decode/vad/asr/detect; video: v_* equivalents). Drives the
            # staged multi-bar progress in the detail panel; NULL for other
            # formats → frontend falls back to the single generic bar.
            "current_stage": getattr(task, "current_stage", None),
            "current_file_indexing_status": task.current_file_indexing_status,
            "current_file_completed_segments": task.current_file_completed_segments,
            "current_file_total_segments": task.current_file_total_segments,
            "total_tokens": task.total_tokens,
            "total_completion_tokens": getattr(task, "total_completion_tokens", None),
            "total_llm_latency": getattr(task, "total_llm_latency", None),
            "started_at": task.started_at.isoformat() if task.started_at else None,
            "completed_at": task.completed_at.isoformat() if task.completed_at else None,
            "processing_started_at": (
                task.processing_started_at.isoformat() if getattr(task, "processing_started_at", None) else None
            ),
            "last_snapshot_at": (
                task.last_snapshot_at.isoformat() if getattr(task, "last_snapshot_at", None) else None
            ),
            "live_total_tokens": getattr(task, "live_total_tokens", 0) or 0,
            "live_completion_tokens": getattr(task, "live_completion_tokens", 0) or 0,
            "live_llm_latency": getattr(task, "live_llm_latency", 0.0) or 0.0,
            # Whether an archived prompt template exists for this task. Only
            # the boolean is embedded in list/detail payloads — the full text
            # is fetched on demand from the .../prompt sub-resource so task
            # lists stay light.
            "has_prompt": bool(getattr(task, "prompt_snapshot", None)),
            "created_by": task.created_by,
            "created_at": task.created_at.isoformat() if task.created_at else None,
            "updated_at": task.updated_at.isoformat() if task.updated_at else None,
        }
    except Exception:
        logger.exception("[_serialize_task] Error serializing task %s", task.id)
        # Return a minimal dict on failure
        return {"id": getattr(task, "id", "unknown"), "error": "Serialization failed"}

    if include_files:
        try:
            if files is None:
                files = db.session.scalars(
                    select(DetectionTaskFile)
                    .where(DetectionTaskFile.task_id == task.id)
                    .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
                ).all()
            result["files"] = [_serialize_task_file(f) for f in files]
        except Exception:
            logger.exception("[_serialize_task] Failed to load files for task %s", task.id)
            result["files"] = []

    return result


def _validate_local_file_paths(paths: list[str], extra_extensions: set[str] | None = None) -> list[tuple[str, str]]:
    """Validate and normalise a list of local file paths.

    Returns a list of ``(normalized_path, extension)`` tuples.
    Raises ``Forbidden`` / ``NotFound`` on invalid paths.

    ``extra_extensions`` widens the allowed-extension set for callers whose
    pipeline supports more formats than the default (e.g. kind=3 offline
    detection accepts pptx via internal.pptx_mask; kind=2 keeps the base
    set because its knowledge-base extractors cannot parse pptx without a
    configured unstructured API).
    """
    allowed_extensions = LOCAL_FILE_ALLOWED_EXTENSIONS | (extra_extensions or set())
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
        if ext not in allowed_extensions:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(f"Unsupported file extension .{ext} for file: {raw}")
        parent_dir = os.path.dirname(norm) or norm
        _validate_local_path(parent_dir)
        if norm not in seen:
            seen.add(norm)
            validated.append((norm, ext))
    return validated


def _clean_up_task_documents(task_id: str, dataset_id: str, doc_form: str):
    """Clean all documents and related data for a detection task.

    For every DetectionTaskFile belonging to the task, find its document_id
    and delegate full cleanup to _clean_up_single_document.  This removes
    vector-index nodes, child chunks, metadata bindings, document segments,
    upload files, physical storage files, and finally the Document row.
    """
    task_files = db.session.scalars(select(DetectionTaskFile).where(DetectionTaskFile.task_id == task_id)).all()

    cleaned_docs = 0
    for tf in task_files:
        if tf.document_id:
            doc = db.session.scalar(select(Document).where(Document.id == tf.document_id).limit(1))
            if doc:
                try:
                    _clean_up_single_document(doc, dataset_id, doc_form)
                    cleaned_docs += 1
                except Exception:
                    logger.exception("Failed to clean document %s for task %s", doc.id, task_id)

    logger.info("Cleaned %d documents with all child data for task %s", cleaned_docs, task_id)


# ---------------------------------------------------------------------------
# API Endpoints
# ---------------------------------------------------------------------------


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks")
class DetectionTaskListApi(Resource):
    """List and create detection tasks for a dataset."""

    @console_ns.doc("list_detection_tasks")
    @console_ns.doc(description="List all detection tasks for a dataset")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        """Return all detection tasks scoped to the current dataset.

        Optional query parameters for filtering:
        - name: partial match on task name (case-insensitive)
        - date_from: ISO date string, only tasks created at or after this datetime
        - date_to: ISO date string, only tasks created at or before this datetime
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        query = select(DetectionTask).where(
            DetectionTask.tenant_id == current_tenant_id,
            DetectionTask.dataset_id == dataset_id_str,
        )

        # Task-kind filter (1 = single-document detection, 2 = local-file
        # batch, 3 = 文档禁传检测/批量任务).  Returned regardless of the
        # active filter so the sidebar category tree can show badges for
        # all roots.
        kind_filter = request.args.get("kind", type=int)
        if kind_filter in (TaskKind.DOCUMENT, TaskKind.BATCH, TaskKind.OFFLINE_BATCH):
            query = query.where(DetectionTask.kind == kind_filter)

        # Per-kind totals (and running counts) returned regardless of the
        # active filter so the sidebar category tree can show badges +
        # spinning indicators on both roots.
        kind_status_rows = db.session.execute(
            select(DetectionTask.kind, DetectionTask.status, func.count(DetectionTask.id))
            .where(
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
            .group_by(DetectionTask.kind, DetectionTask.status)
        ).all()
        counts = {str(TaskKind.DOCUMENT): 0, str(TaskKind.BATCH): 0, str(TaskKind.OFFLINE_BATCH): 0}
        running_counts = {str(TaskKind.DOCUMENT): 0, str(TaskKind.BATCH): 0, str(TaskKind.OFFLINE_BATCH): 0}
        for kind_value, status_value, count_value in kind_status_rows:
            key = str(kind_value)
            counts[key] = counts.get(key, 0) + int(count_value)
            if status_value == TaskStatus.RUNNING:
                running_counts[key] = running_counts.get(key, 0) + int(count_value)

        name_filter = request.args.get("name", "").strip()
        if name_filter:
            query = query.where(DetectionTask.name.ilike(f"%{name_filter}%"))

        date_from = request.args.get("date_from", "").strip()
        if date_from:
            try:
                dt_from = datetime.fromisoformat(date_from)
                query = query.where(DetectionTask.created_at >= dt_from)
            except ValueError:
                pass

        date_to = request.args.get("date_to", "").strip()
        if date_to:
            try:
                dt_to = datetime.fromisoformat(date_to)
                query = query.where(DetectionTask.created_at <= dt_to)
            except ValueError:
                pass

        # Pagination
        page = max(int(request.args.get("page", 1)), 1)
        limit = min(int(request.args.get("limit", 20)), 100)

        total_count = db.session.scalar(select(func.count()).select_from(query.subquery())) or 0

        tasks = db.session.scalars(
            query.order_by(DetectionTask.created_at.desc()).offset((page - 1) * limit).limit(limit)
        ).all()

        return {
            "tasks": [_serialize_task(t) for t in tasks],
            "total": total_count,
            "page": page,
            "limit": limit,
            "counts": counts,
            "running": running_counts,
        }, 200

    @console_ns.doc("create_detection_task")
    @console_ns.doc(description="Create a new detection task with local files")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @console_ns.expect(console_ns.models[CreateDetectionTaskRequest.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        """Create a detection task and its file entries.

        The task is created in ``pending`` status.  Call ``POST
        /datasets/{id}/detection-tasks/{task_id}/run`` to start
        asynchronous execution via Celery.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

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

        args = CreateDetectionTaskRequest.model_validate(request.get_json(silent=True) or {})

        if not args.file_paths:
            return {"error": "file_paths is required"}, 400

        # Only the two local-file kinds are creatable here; kind=1
        # (single-document re-detection) is managed by its dedicated
        # document-detail endpoints.
        if args.kind not in (TaskKind.BATCH, TaskKind.OFFLINE_BATCH):
            return {"error": "Invalid task kind."}, 400

        # 文档库标识与本地绝对路径可混用；标识仅用于 kind=3（文档禁传
        # 检测）——kind=2 的流水线仍走本地文件上传/建文档。
        library_refs: list[str] = []
        local_paths: list[str] = []
        for raw in args.file_paths:
            if _parse_library_file_ref(raw):
                if args.kind != TaskKind.OFFLINE_BATCH:
                    return {"error": "Library file references are only supported for offline batch tasks."}, 400
                library_refs.append(raw)
            else:
                local_paths.append(raw)

        # kind=3（文档禁传检测）走 internal.pptx_mask 直接检测 pptx，本地
        # 路径与文档库文件都放行 pptx；kind=2 的解析仍依赖知识库 extractor
        # （无 pptx 能力），保持基础扩展名集合。
        offline_extra = LOCAL_FILE_DETECTION_EXTRA_EXTENSIONS if args.kind == TaskKind.OFFLINE_BATCH else None
        validated = _validate_local_file_paths(local_paths, extra_extensions=offline_extra)
        allowed_library_extensions = LOCAL_FILE_ALLOWED_EXTENSIONS | (offline_extra or set())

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
            if ext not in allowed_library_extensions:
                from werkzeug.exceptions import Forbidden

                raise Forbidden(f"Unsupported file extension .{ext} for file: {row.original_name}")
            seen_library_ids.add(file_id)
            resolved_library.append((
                f"{LIBRARY_FILE_PREFIX}{row.id}/{row.original_name}",
                row.original_name,
                row.size_bytes,
            ))

        mode = args.mode or get_current_pii_mode()

        task = DetectionTask(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            name=args.name,
            description=args.description,
            # 新建批量任务默认"未开始"：仅落库不派发，点击开始检测后
            # 才置 PENDING 进入串行领取门（此时"排队中"才是真排队）。
            status=TaskStatus.NOT_STARTED,
            mode=mode,
            # 2 = 文档上传检测（批量任务，upload→index→detect），3 =
            # 文档禁传检测（批量任务，本地直接检测、不建文档）。
            kind=args.kind,
            total_files=len(validated) + len(resolved_library),
            completed_files=0,
            failed_files=0,
            current_file_index=0,
            current_file_name=None,
            current_chunk_index=0,
            current_chunk_total=0,
            created_by=current_user.id,
        )
        db.session.add(task)
        db.session.flush()

        for abs_path, ext in validated:
            file_name = os.path.basename(abs_path)
            try:
                file_size = os.path.getsize(abs_path)
            except OSError:
                file_size = None
            task_file = DetectionTaskFile(
                task_id=task.id,
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                file_path=abs_path,
                file_name=file_name,
                file_size=file_size,
                char_count=None,
                # 与任务的 NOT_STARTED 对应：开始检测时的重置逻辑
                # 会把文件归位为 PENDING 后才派发执行。
                status=TaskFileStatus.NOT_STARTED,
                document_id=None,
                error_message=None,
            )
            db.session.add(task_file)

        # 文档库文件行：file_path 存稳定标识，worker 检测时再解析下载。
        for library_path, library_name, library_size in resolved_library:
            task_file = DetectionTaskFile(
                task_id=task.id,
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                file_path=library_path,
                file_name=library_name,
                file_size=library_size,
                char_count=None,
                status=TaskFileStatus.NOT_STARTED,
                document_id=None,
                error_message=None,
            )
            db.session.add(task_file)

        try:
            db.session.commit()
        except Exception:
            logger.exception("Failed to create detection task")
            db.session.rollback()
            raise

        # Refresh after commit to ensure all server-generated fields are loaded
        db.session.refresh(task)

        return _serialize_task(task), 201


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/<uuid:task_id>")
class DetectionTaskDetailApi(Resource):
    """Get, update, or delete a single detection task."""

    @console_ns.doc("get_detection_task")
    @console_ns.doc(description="Get task detail with per-file status")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        """Return a single task with its file list and progress."""
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        # Pagination for files
        page = max(int(request.args.get("page", 1) or 1), 1)
        limit = request.args.get("limit")
        try:
            limit = int(limit) if limit is not None else None
        except (TypeError, ValueError):
            limit = None
        if limit is not None:
            limit = max(min(limit, 200), 1)

        files_stmt = (
            select(DetectionTaskFile)
            .where(DetectionTaskFile.task_id == task_id_str)
            .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
        )
        if limit is not None:
            total_files = (
                db.session.scalar(
                    select(func.count()).select_from(DetectionTaskFile).where(DetectionTaskFile.task_id == task_id_str)
                )
                or 0
            )
            files_page = db.session.scalars(files_stmt.offset((page - 1) * limit).limit(limit)).all()
            data = _serialize_task(task, include_files=True, files=files_page)
            data["file_pagination"] = {
                "total": total_files,
                "page": page,
                "limit": limit,
            }
        else:
            files_all = db.session.scalars(files_stmt).all()
            data = _serialize_task(task, include_files=True, files=files_all)
            data["file_pagination"] = {
                "total": len(files_all),
                "page": 1,
                "limit": max(len(files_all), 1),
            }
        return data, 200

    @console_ns.doc("delete_detection_task")
    @console_ns.doc(description="Delete a detection task and its files")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, task_id: UUID):
        """Delete a task and all its file entries.

        If the task is currently running, the request is rejected
        with a 400 error.  Call the stop endpoint first to interrupt
        a running task before deleting.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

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

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        if task.status == TaskStatus.RUNNING:
            return {"error": "Cannot delete a running task. Stop the task first."}, 400

        # Step 1: Clean all documents and their child data (segments, vector
        # index, etc.).  This ONLY applies to batch tasks (kind=BATCH), whose
        # files were uploaded+indexed by the detection pipeline.  Single-
        # document tasks (kind=DOCUMENT) link to a pre-existing dataset
        # document — deleting the task must never delete that document.
        if getattr(task, "kind", TaskKind.BATCH) == TaskKind.BATCH:
            doc_form = dataset.doc_form or "paragraph"
            _clean_up_task_documents(task_id_str, dataset_id_str, doc_form)

        # Step 2: Delete task file records and the task itself
        db.session.execute(delete(DetectionTaskFile).where(DetectionTaskFile.task_id == task_id_str))
        db.session.delete(task)
        try:
            db.session.commit()
        except Exception:
            logger.exception("Failed to delete detection task")
            db.session.rollback()
            raise

        return {"success": True}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/<uuid:task_id>/prompt")
class DetectionTaskPromptApi(Resource):
    """Read the archived prompt template of a single detection task.

    Every MemPrivacy task (text detection modes 2/3) archives the assembled
    prompt template once when it starts — static sections + PL manuals +
    builtin type tags + this task's detection-scope block — with its runtime
    placeholders intact and without any dialogue content. RaNER tasks (mode
    1) and historical tasks have no archive (404).
    """

    @console_ns.doc("get_detection_task_prompt")
    @console_ns.doc(description="Get the archived prompt template of a detection task")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        """Return ``{prompt_snapshot, mode}`` for review in a new window."""
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        snapshot = getattr(task, "prompt_snapshot", None)
        if not snapshot:
            return {"error": "No archived prompt for this task"}, 404
        return {"prompt_snapshot": snapshot, "mode": task.mode}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/batch-delete")
class DetectionTaskBatchDeleteApi(Resource):
    """Delete multiple detection tasks and all their child data."""

    @console_ns.doc("batch_delete_detection_tasks")
    @console_ns.doc(description="Delete multiple detection tasks with all related data")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        """Delete multiple tasks and all their child data.

        Expects JSON body: {"task_ids": ["id1", "id2", ...]}
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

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

        body = request.get_json(silent=True)
        if not body:
            return {"error": "Missing request body"}, 400

        task_ids = body.get("task_ids", [])
        if not task_ids or not isinstance(task_ids, list):
            return {"error": "task_ids must be a non-empty list"}, 400

        # Verify all tasks exist and none are running
        tasks = db.session.scalars(
            select(DetectionTask).where(
                DetectionTask.id.in_(task_ids),
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        ).all()

        if not tasks:
            return {"error": "No matching tasks found"}, 404

        running_tasks = [t for t in tasks if t.status == TaskStatus.RUNNING]
        if running_tasks:
            running_ids = [t.id for t in running_tasks]
            return {"error": f"Cannot delete running tasks: {running_ids}. Stop them first."}, 400

        doc_form = dataset.doc_form or "paragraph"
        deleted_count = 0
        for task in tasks:
            try:
                # Only batch tasks (kind=BATCH) own the uploaded/indexed
                # documents; single-document tasks (kind=DOCUMENT) link to
                # pre-existing dataset documents that must survive task
                # deletion.
                if getattr(task, "kind", TaskKind.BATCH) == TaskKind.BATCH:
                    _clean_up_task_documents(task.id, dataset_id_str, doc_form)
                db.session.execute(delete(DetectionTaskFile).where(DetectionTaskFile.task_id == task.id))
                db.session.delete(task)
                deleted_count += 1
            except Exception:
                logger.exception("Failed to delete task %s", task.id)
                db.session.rollback()
                continue

        try:
            db.session.commit()
        except Exception:
            logger.exception("Failed to commit batch delete")
            db.session.rollback()
            raise

        return {"success": True, "deleted_count": deleted_count}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/<uuid:task_id>/run")
class DetectionTaskRunApi(Resource):
    """Trigger asynchronous execution of a detection task."""

    @console_ns.doc("run_detection_task")
    @console_ns.doc(description="Start async execution of a detection task via Celery")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, task_id: UUID):
        """Submit a detection task for async execution.

        The task status is set to ``running`` and a Celery task is
        dispatched.  The frontend can poll ``GET .../progress`` to
        receive real-time updates.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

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

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        # Single-document tasks (kind=DOCUMENT) are dispatched directly by
        # their dedicated start endpoint — they have no upload/index
        # pipeline and cannot be driven by the batch run flow.
        if getattr(task, "kind", TaskKind.BATCH) == TaskKind.DOCUMENT:
            return {"error": "Document detection tasks are started via their dedicated endpoint."}, 400

        if task.status == TaskStatus.RUNNING:
            return {"error": "Task is already running."}, 400

        from sqlalchemy import func

        from models.detection_task import DetectionTaskFile, TaskFileStatus

        # Reset in-flight / previously-failed files back to PENDING so a
        # restart retries everything that has not succeeded yet, while
        # DETECTED (already done) rows are preserved so stopping/resuming
        # skips finished files.
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(
                DetectionTaskFile.task_id == task_id_str,
                DetectionTaskFile.status.in_(
                    [
                        TaskFileStatus.NOT_STARTED,
                        TaskFileStatus.UPLOADING,
                        TaskFileStatus.INDEXING,
                        TaskFileStatus.DETECTING,
                        TaskFileStatus.FAILED,
                    ]
                ),
            )
            .values(
                status=TaskFileStatus.PENDING,
                # A re-run starts timing from scratch: clear stale timestamps
                # left by the previous failed run.
                started_at=None,
                completed_at=None,
            )
        )

        # Re-aggregate task-level counters from existing files so UI totals
        # (completed_files, total_tokens) remain consistent across stop/resume
        # cycles.  started_at is deliberately NOT carried over: it is cleared
        # above and re-stamped from this run's files by the worker.
        completed_count = (
            db.session.scalar(
                select(func.count(DetectionTaskFile.id)).where(
                    DetectionTaskFile.task_id == task_id_str,
                    DetectionTaskFile.status == TaskFileStatus.DETECTED,
                )
            )
            or 0
        )
        failed_count = (
            db.session.scalar(
                select(func.count(DetectionTaskFile.id)).where(
                    DetectionTaskFile.task_id == task_id_str,
                    DetectionTaskFile.status == TaskFileStatus.FAILED,
                )
            )
            or 0
        )
        token_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id_str,
                )
            )
            or 0
        )
        token_completion_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id_str,
                )
            )
            or 0
        )
        token_llm_latency_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                    DetectionTaskFile.task_id == task_id_str,
                )
            )
            or 0.0
        )
        # Restart goes through the serial execution gate: the task is
        # re-queued as PENDING and the worker claims it (PENDING → RUNNING)
        # only when no other detection task of this tenant is executing, so
        # a restart can never run in parallel with the current task.
        task_update = {
            "status": TaskStatus.PENDING,
            "current_file_index": 0,
            "current_chunk_index": 0,
            "current_chunk_total": 0,
            "current_stage": None,
            "current_file_name": None,
            "current_file_indexing_status": None,
            "current_file_completed_segments": 0,
            "current_file_total_segments": 0,
            "completed_files": completed_count,
            "failed_files": failed_count,
            "total_tokens": token_sum,
            "live_total_tokens": token_sum,
            "total_completion_tokens": token_completion_sum or None,
            "total_llm_latency": token_llm_latency_sum or None,
            "live_completion_tokens": token_completion_sum,
            "live_llm_latency": token_llm_latency_sum,
            "last_snapshot_at": None,
            # Wipe completed_at only when resuming a previously fully-
            # finished task; otherwise leave it null because it will be
            # re-derived at the end of the worker.
            "completed_at": None,
            # A re-run never inherits the previous run's start time:
            # started_at is re-stamped from this run's files by the worker.
            "started_at": None,
        }
        if getattr(task, "kind", TaskKind.BATCH) == TaskKind.OFFLINE_BATCH:
            # Offline tasks derive timing from processing_started_at (see
            # tasks/offline_detection_task.py); clear the stale claim boundary
            # so a re-run that crashes before claim cannot pick old files.
            task_update["processing_started_at"] = None

        task.status = TaskStatus.PENDING
        db.session.execute(
            DetectionTask.__table__.update().where(DetectionTask.id == task_id_str).values(**task_update)
        )
        db.session.commit()

        from tasks.detection_task import run_detection_task

        # kind=3 (文档禁传检测/批量任务) runs on its own pipeline with an
        # independent serial gate — dispatch it to the dedicated Celery
        # task; the reset above (files → PENDING, counters re-aggregated)
        # is shared and applies to both kinds.
        if getattr(task, "kind", TaskKind.BATCH) == TaskKind.OFFLINE_BATCH:
            from tasks.offline_detection_task import run_offline_detection_task

            run_offline_detection_task.delay(task_id_str)
        else:
            run_detection_task.delay(task_id_str)

        return _serialize_task(task), 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/<uuid:task_id>/progress")
class DetectionTaskProgressApi(Resource):
    """Poll real-time progress of a detection task."""

    @console_ns.doc("get_detection_task_progress")
    @console_ns.doc(description="Get current progress of a running detection task")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        """Return task progress including current file and chunk info.

        Also includes per-file status list so the frontend can
        render a progress bar and per-file status indicators.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        files = db.session.scalars(
            select(DetectionTaskFile)
            .where(DetectionTaskFile.task_id == task_id_str)
            .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
        ).all()

        return {
            "task": _serialize_task(task),
            "files": [_serialize_task_file(f) for f in files],
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/<uuid:task_id>/stop")
class DetectionTaskStopApi(Resource):
    """Mark a running task as interrupted (best-effort stop)."""

    @console_ns.doc("stop_detection_task")
    @console_ns.doc(description="Mark a running task as interrupted")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, task_id: UUID):
        """Request a running task to stop.

        This is a best-effort operation: the Celery task checks for
        an interrupt flag between files.  If the task is between
        chunks within a file, it will finish the current chunk
        before stopping.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)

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

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        if task.status != TaskStatus.RUNNING:
            return {"error": "Task is not running."}, 400

        task.status = TaskStatus.INTERRUPTED
        db.session.commit()

        return _serialize_task(task), 200


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/detection-task")
class DocumentDetectionTaskApi(Resource):
    """Start / query the single-document sensitive-detection task.

    kind=DOCUMENT tasks re-detect an already-indexed document from the
    document detail page ("检测并保存").  Unlike batch tasks there is no
    upload/index stage — a single placeholder :class:`DetectionTaskFile`
    row (``file_path=""``) links the task to the existing document.

    Execution runs in Celery (``run_document_detection_task``) with
    per-chunk progress persisted to the task row, so the document page
    polls the regular progress endpoint and can resume the indicator
    after a refresh or closing the browser.
    """

    @console_ns.doc("get_document_detection_task")
    @console_ns.doc(description="Get the latest single-document detection task for a document")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, document_id: UUID):
        """Return the latest kind=DOCUMENT task linked to this document.

        Returns ``{"task": null}`` (200) when the document has never been
        detected this way, so the frontend can distinguish "nothing to
        resume" from a missing resource.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        document_id_str = str(document_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            from werkzeug.exceptions import NotFound

            raise NotFound("Document not found.")

        task = db.session.scalar(
            select(DetectionTask)
            .join(DetectionTaskFile, DetectionTaskFile.task_id == DetectionTask.id)
            .where(
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
                DetectionTask.kind == TaskKind.DOCUMENT,
                DetectionTaskFile.document_id == document_id_str,
            )
            .order_by(DetectionTask.created_at.desc(), DetectionTask.id.desc())
            .limit(1)
        )

        if not task:
            return {"task": None}, 200

        files = db.session.scalars(
            select(DetectionTaskFile)
            .where(DetectionTaskFile.task_id == task.id)
            .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
        ).all()
        return {"task": _serialize_task(task, include_files=True, files=files)}, 200

    @console_ns.doc("start_document_detection_task")
    @console_ns.doc(description="Start (or return the in-flight) single-document detection task")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, document_id: UUID):
        """Create and dispatch a kind=DOCUMENT detection task.

        Pass an optional JSON body ``{"segment_ids": ["..."]}`` to restrict
        the sweep to specific segments (single-chunk re-detection from the
        segment card); omit it to detect the whole document.

        Idempotent: if a pending/running kind=DOCUMENT task already exists
        for this document, it is returned as-is instead of creating a
        duplicate.  Model availability is pre-checked here so configuration
        problems surface as an immediate 400 instead of a silently failing
        background task; the Celery worker re-checks before running.
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        document_id_str = str(document_id)

        # Optional single-chunk mode: {"segment_ids": ["..."]} restricts the
        # detection sweep to those segments.  A missing body or omitted field
        # means "whole document"; invalid payload types fail with 422.
        args = DocumentDetectionTaskRequest.model_validate(request.get_json(silent=True) or {})
        segment_ids = ([sid.strip() for sid in args.segment_ids if sid.strip()] if args.segment_ids else None) or None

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

        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            from werkzeug.exceptions import NotFound

            raise NotFound("Document not found.")

        # Idempotency: a task already in flight for this document?
        existing = db.session.scalar(
            select(DetectionTask)
            .join(DetectionTaskFile, DetectionTaskFile.task_id == DetectionTask.id)
            .where(
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
                DetectionTask.kind == TaskKind.DOCUMENT,
                DetectionTaskFile.document_id == document_id_str,
                DetectionTask.status.in_([TaskStatus.PENDING, TaskStatus.RUNNING]),
            )
            .order_by(DetectionTask.created_at.desc(), DetectionTask.id.desc())
            .limit(1)
        )
        if existing:
            files = db.session.scalars(
                select(DetectionTaskFile)
                .where(DetectionTaskFile.task_id == existing.id)
                .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
            ).all()
            return {"task": _serialize_task(existing, include_files=True, files=files)}, 200

        mode = get_current_pii_mode()

        # Pre-check model availability (and taxonomy for MemPrivacy) BEFORE
        # creating any rows so misconfiguration surfaces as a proper JSON
        # error, mirroring the streaming detection endpoint.
        try:
            if is_llm_mode(mode):
                from internal.memprivacy.memprivacy_infer import (
                    _ensure_model_available,
                    load_memprivacy_scope_context,
                )

                _ensure_model_available(tenant_id=current_tenant_id, mode=mode)
                # Loaded once here purely to validate the taxonomy; the
                # worker loads its own snapshot for the actual run.
                load_memprivacy_scope_context()
            else:
                from internal.raner_local.raner_infer import _ensure_raner_available

                _ensure_raner_available()
        except ValueError as e:
            from controllers.console.error import ModelNotConfiguredError

            raise ModelNotConfiguredError(str(e))
        except ScopeContextError as e:
            from werkzeug.exceptions import InternalServerError

            logger.exception("Detection taxonomy unavailable before document detection task")
            raise InternalServerError(str(e))

        doc_name = document.name or document_id_str
        task = DetectionTask(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            name=f"{doc_name} {beijing_now().strftime('%Y/%m/%d %H:%M:%S')}",
            status=TaskStatus.PENDING,
            mode=mode,
            kind=TaskKind.DOCUMENT,
            total_files=1,
            completed_files=0,
            failed_files=0,
            current_file_index=0,
            current_file_name=doc_name,
            current_chunk_index=0,
            current_chunk_total=0,
            created_by=current_user.id,
        )
        db.session.add(task)
        db.session.flush()

        task_file = DetectionTaskFile(
            task_id=task.id,
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            file_path="",  # placeholder — kind=DOCUMENT links an existing document
            file_name=doc_name,
            file_size=None,
            char_count=None,
            status=TaskFileStatus.PENDING,
            document_id=document_id_str,
            error_message=None,
        )
        db.session.add(task_file)

        try:
            db.session.commit()
        except Exception:
            logger.exception("Failed to create document detection task")
            db.session.rollback()
            raise

        db.session.refresh(task)

        from tasks.detection_task import run_document_detection_task

        run_document_detection_task.delay(task.id, segment_ids=segment_ids)

        return {"task": _serialize_task(task, include_files=True, files=[task_file])}, 201


# ---------------------------------------------------------------------------
# Data Relation Viewer — aggregated read-only APIs.
#
# These endpoints do NOT touch any business logic, existing route, or
# write path.  They only run SELECT statements scoped to the current
# tenant + dataset so the frontend can render a cross-table view of how
# local files flow through upload → document → segment → child-chunk.
# ---------------------------------------------------------------------------


def _count_rows(stmt) -> int:
    """Run a SELECT COUNT(*) / scalar count statement safely (returns 0 on error)."""
    try:
        result = db.session.scalar(stmt)
    except Exception:
        logger.exception("[_count_rows] Failed to count rows")
        return 0
    if result is None:
        return 0
    try:
        return int(result)
    except (TypeError, ValueError):
        return 0


def _serialize_dataset(ds: Dataset) -> dict:
    """Lightweight Dataset serialiser used by the relation viewer."""
    return {
        "id": ds.id,
        "tenant_id": ds.tenant_id,
        "name": getattr(ds, "name", None),
        "indexing_technique": getattr(ds, "indexing_technique", None),
        "embedding_model": getattr(ds, "embedding_model", None),
        "embedding_model_provider": getattr(ds, "embedding_model_provider", None),
        "collection_binding_id": getattr(ds, "collection_binding_id", None),
        "chunk_structure": getattr(ds, "chunk_structure", None),
        "doc_form": getattr(ds, "doc_form", None),
        "doc_language": getattr(ds, "doc_language", None),
        "created_at": ds.created_at.isoformat() if getattr(ds, "created_at", None) else None,
    }


def _serialize_document(doc: Document) -> dict:
    """Full-ish Document serialiser for the relation viewer (no deep queries)."""
    data_source_info_parsed: dict | None = None
    if doc.data_source_info:
        try:
            import json as _json

            if isinstance(doc.data_source_info, str):
                data_source_info_parsed = _json.loads(doc.data_source_info)
            else:
                data_source_info_parsed = doc.data_source_info
        except Exception:
            data_source_info_parsed = None

    return {
        "id": doc.id,
        "tenant_id": doc.tenant_id,
        "dataset_id": doc.dataset_id,
        "position": getattr(doc, "position", None),
        "data_source_type": getattr(doc, "data_source_type", None),
        "data_source_info": data_source_info_parsed,
        "dataset_process_rule_id": getattr(doc, "dataset_process_rule_id", None),
        "batch": doc.batch,
        "name": doc.name,
        "created_from": getattr(doc, "created_from", None),
        "created_by": doc.created_by,
        "processing_started_at": doc.processing_started_at.isoformat() if doc.processing_started_at else None,
        "file_id": getattr(doc, "file_id", None),
        "word_count": doc.word_count,
        "parsing_completed_at": doc.parsing_completed_at.isoformat() if doc.parsing_completed_at else None,
        "cleaning_completed_at": doc.cleaning_completed_at.isoformat() if doc.cleaning_completed_at else None,
        "splitting_completed_at": doc.splitting_completed_at.isoformat() if doc.splitting_completed_at else None,
        "tokens": doc.tokens,
        "indexing_latency": doc.indexing_latency,
        "completed_at": doc.completed_at.isoformat() if doc.completed_at else None,
        "indexing_status": getattr(doc, "indexing_status", None),
        "enabled": doc.enabled,
        "archived": doc.archived,
        "doc_type": getattr(doc, "doc_type", None),
        "doc_metadata": getattr(doc, "doc_metadata", None),
        "doc_form": getattr(doc, "doc_form", None),
        "doc_language": getattr(doc, "doc_language", None),
        "need_summary": doc.need_summary,
        "error": getattr(doc, "error", None),
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
        "updated_at": doc.updated_at.isoformat() if doc.updated_at else None,
    }


def _serialize_upload_file(uf: UploadFile) -> dict:
    return {
        "id": uf.id,
        "tenant_id": uf.tenant_id,
        "storage_type": getattr(uf, "storage_type", None),
        "key": uf.key,
        "name": uf.name,
        "size": uf.size,
        "extension": uf.extension,
        "mime_type": uf.mime_type,
        "created_by": uf.created_by,
        "created_by_role": getattr(uf, "created_by_role", None),
        "used": uf.used,
        "used_by": uf.used_by,
        "used_at": uf.used_at.isoformat() if uf.used_at else None,
        "hash": uf.hash,
        "source_url": uf.source_url,
        "created_at": uf.created_at.isoformat() if uf.created_at else None,
    }


def _serialize_segment(seg: DocumentSegment, include_content: bool = True) -> dict:
    def _entity_count(value) -> int:
        if not value:
            return 0
        if isinstance(value, list):
            return len(value)
        if isinstance(value, dict):
            return 1
        return 0

    if include_content:
        _seg_content = seg.content
    elif len(seg.content) > 120:
        _seg_content = seg.content[:120] + "…"
    else:
        _seg_content = seg.content

    return {
        "id": seg.id,
        "tenant_id": seg.tenant_id,
        "dataset_id": seg.dataset_id,
        "document_id": seg.document_id,
        "position": seg.position,
        "content": _seg_content,
        "word_count": seg.word_count,
        "tokens": seg.tokens,
        "index_node_id": seg.index_node_id,
        "index_node_hash": seg.index_node_hash,
        "enabled": seg.enabled,
        "keywords": getattr(seg, "keywords", None),
        "sensitive_entities": seg.sensitive_entities,
        "sensitive_entities_count": _entity_count(seg.sensitive_entities),
        "sensitive_entities_memprivacy": seg.sensitive_entities_memprivacy,
        "sensitive_entities_memprivacy_count": _entity_count(seg.sensitive_entities_memprivacy),
        "sensitive_entities_memprivacy_17b": seg.sensitive_entities_memprivacy_17b,
        "sensitive_entities_memprivacy_17b_count": _entity_count(seg.sensitive_entities_memprivacy_17b),
        "sensitive_entities_openai": seg.sensitive_entities_openai,
        "sensitive_entities_openai_count": _entity_count(seg.sensitive_entities_openai),
        "sensitive_entities_ollama": seg.sensitive_entities_ollama,
        "sensitive_entities_ollama_count": _entity_count(seg.sensitive_entities_ollama),
        "status": getattr(seg, "status", None),
        "created_by": seg.created_by,
        "indexing_at": seg.indexing_at.isoformat() if seg.indexing_at else None,
        "completed_at": seg.completed_at.isoformat() if seg.completed_at else None,
        "error": seg.error,
        "hit_count": seg.hit_count,
        "created_at": seg.created_at.isoformat() if seg.created_at else None,
        "updated_at": seg.updated_at.isoformat() if seg.updated_at else None,
    }


def _serialize_child_chunk(chunk: ChildChunk) -> dict:
    return {
        "id": chunk.id,
        "tenant_id": chunk.tenant_id,
        "dataset_id": chunk.dataset_id,
        "document_id": chunk.document_id,
        "segment_id": chunk.segment_id,
        "position": chunk.position,
        "content": chunk.content[:120] + "…" if len(chunk.content) > 120 else chunk.content,
        "word_count": chunk.word_count,
        "index_node_id": chunk.index_node_id,
        "index_node_hash": chunk.index_node_hash,
        "type": getattr(chunk, "type", None),
        "created_by": chunk.created_by,
        "indexing_at": chunk.indexing_at.isoformat() if chunk.indexing_at else None,
        "completed_at": chunk.completed_at.isoformat() if chunk.completed_at else None,
        "error": chunk.error,
        "created_at": chunk.created_at.isoformat() if chunk.created_at else None,
        "updated_at": chunk.updated_at.isoformat() if chunk.updated_at else None,
    }


def _serialize_metadata_binding(b: DatasetMetadataBinding) -> dict:
    return {
        "id": b.id,
        "tenant_id": b.tenant_id,
        "dataset_id": b.dataset_id,
        "metadata_id": b.metadata_id,
        "document_id": b.document_id,
        "created_by": b.created_by,
        "created_at": b.created_at.isoformat() if b.created_at else None,
    }


@console_ns.route("/datasets/<uuid:dataset_id>/data-relation/overview")
class DataRelationOverviewApi(Resource):
    """Overview payload for the Data Relation Viewer page.

    Returns:
    - the Dataset configuration
    - 7 core table row counts
    - all DetectionTasks for this dataset (with lightweight file counts)
    """

    @console_ns.doc("data_relation_overview")
    @console_ns.doc(description="Aggregated overview for the Data Relation Viewer")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        counts = {
            "detection_tasks": _count_rows(
                select(func.count(DetectionTask.id)).where(
                    DetectionTask.tenant_id == current_tenant_id,
                    DetectionTask.dataset_id == dataset_id_str,
                    # The data-relation viewer models the local-file
                    # upload → index → detect flow; single-document
                    # detection tasks (kind=DOCUMENT) create no uploads or
                    # documents and are excluded.
                    DetectionTask.kind == TaskKind.BATCH,
                )
            ),
            "detection_task_files": _count_rows(
                select(func.count(DetectionTaskFile.id))
                .join(DetectionTask, DetectionTaskFile.task_id == DetectionTask.id)
                .where(
                    DetectionTaskFile.tenant_id == current_tenant_id,
                    DetectionTaskFile.dataset_id == dataset_id_str,
                    DetectionTask.kind == TaskKind.BATCH,
                )
            ),
            "documents": _count_rows(
                select(func.count(Document.id)).where(
                    Document.tenant_id == current_tenant_id,
                    Document.dataset_id == dataset_id_str,
                )
            ),
            "document_segments": _count_rows(
                select(func.count(DocumentSegment.id)).where(
                    DocumentSegment.tenant_id == current_tenant_id,
                    DocumentSegment.dataset_id == dataset_id_str,
                )
            ),
            "upload_files": _count_rows(
                select(func.count(UploadFile.id)).where(UploadFile.tenant_id == current_tenant_id)
            ),
            "child_chunks": _count_rows(
                select(func.count(ChildChunk.id)).where(
                    ChildChunk.tenant_id == current_tenant_id,
                    ChildChunk.dataset_id == dataset_id_str,
                )
            ),
            "dataset_metadata_bindings": _count_rows(
                select(func.count(DatasetMetadataBinding.id)).where(
                    DatasetMetadataBinding.tenant_id == current_tenant_id,
                    DatasetMetadataBinding.dataset_id == dataset_id_str,
                )
            ),
        }

        tasks = db.session.scalars(
            select(DetectionTask)
            .where(
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
                DetectionTask.kind == TaskKind.BATCH,
            )
            .order_by(DetectionTask.created_at.desc())
        ).all()

        task_summaries: list[dict] = []
        for t in tasks:
            file_counts = {
                "total": _count_rows(select(func.count(DetectionTaskFile.id)).where(DetectionTaskFile.task_id == t.id)),
                "detected": _count_rows(
                    select(func.count(DetectionTaskFile.id)).where(
                        DetectionTaskFile.task_id == t.id,
                        DetectionTaskFile.status == TaskFileStatus.DETECTED,
                    )
                ),
                "failed": _count_rows(
                    select(func.count(DetectionTaskFile.id)).where(
                        DetectionTaskFile.task_id == t.id,
                        DetectionTaskFile.status == TaskFileStatus.FAILED,
                    )
                ),
                "pending": _count_rows(
                    select(func.count(DetectionTaskFile.id)).where(
                        DetectionTaskFile.task_id == t.id,
                        # 未开始的文件归入待处理桶，保证各分桶之和等于总数
                        DetectionTaskFile.status.in_([TaskFileStatus.PENDING, TaskFileStatus.NOT_STARTED]),
                    )
                ),
            }
            task_summaries.append({**_serialize_task(t), "file_counts": file_counts})

        return {
            "dataset": _serialize_dataset(dataset),
            "counts": counts,
            "tasks": task_summaries,
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/data-relation/task/<uuid:task_id>")
class DataRelationTaskDetailApi(Resource):
    """Aggregated task detail used by the Data Relation Viewer.

    For each DetectionTaskFile within the task, this endpoint returns:
    - the task file row itself
    - the corresponding Document (if document_id is populated)
    - the UploadFile (via data_source_info.upload_file_id, best effort)
    - TOP 3 DocumentSegments (with sensitive_entities counts) + total count
    - ChildChunk count
    - DatasetMetadataBinding count

    Also supports ?file_id=... to focus on a single task file row.
    """

    @console_ns.doc("data_relation_task_detail")
    @console_ns.doc(description="Aggregated task detail for the Data Relation Viewer")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "task_id": "Task ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        task_id_str = str(task_id)
        file_id_filter = request.args.get("file_id", type=str, default=None)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        task = db.session.scalar(
            select(DetectionTask).where(
                DetectionTask.id == task_id_str,
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
        )
        if not task:
            from werkzeug.exceptions import NotFound

            raise NotFound("Task not found.")

        file_stmt = select(DetectionTaskFile).where(
            DetectionTaskFile.task_id == task_id_str,
            DetectionTaskFile.tenant_id == current_tenant_id,
            DetectionTaskFile.dataset_id == dataset_id_str,
        )
        if file_id_filter:
            file_stmt = file_stmt.where(DetectionTaskFile.id == file_id_filter)
        file_stmt = file_stmt.order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
        task_files = db.session.scalars(file_stmt).all()

        # Collect document_ids / upload_file_ids for batch load
        document_ids: set[str] = set()
        for tf in task_files:
            if tf.document_id:
                document_ids.add(tf.document_id)

        documents: dict[str, Document] = {}
        upload_files: dict[str, UploadFile] = {}
        segments_preview: dict[str, list[dict]] = {}
        segments_counts: dict[str, int] = {}
        child_chunk_counts: dict[str, int] = {}
        metadata_counts: dict[str, int] = {}

        if document_ids:
            docs = db.session.scalars(
                select(Document).where(
                    Document.id.in_(list(document_ids)),
                    Document.tenant_id == current_tenant_id,
                    Document.dataset_id == dataset_id_str,
                )
            ).all()
            documents = {d.id: d for d in docs}

            # Collect upload_file_ids from Document.data_source_info
            upload_ids: set[str] = set()
            for d in docs:
                info = d.data_source_info
                if not info:
                    continue
                try:
                    if isinstance(info, str):
                        import json as _json

                        info = _json.loads(info)
                    if isinstance(info, dict) and info.get("upload_file_id"):
                        upload_ids.add(str(info["upload_file_id"]))
                        info["_upload_file_id_ref"] = str(info["upload_file_id"])
                except Exception:
                    logger.exception(
                        "[data-relation-task-detail] Failed to parse data_source_info, doc_id=%s",
                        d.id,
                    )

            if upload_ids:
                ufs = db.session.scalars(
                    select(UploadFile).where(
                        UploadFile.id.in_(list(upload_ids)),
                        UploadFile.tenant_id == current_tenant_id,
                    )
                ).all()
                upload_files = {u.id: u for u in ufs}

            for d in docs:
                segments_preview[d.id] = [
                    _serialize_segment(s, include_content=False)
                    for s in db.session.scalars(
                        select(DocumentSegment)
                        .where(
                            DocumentSegment.document_id == d.id,
                            DocumentSegment.tenant_id == current_tenant_id,
                            DocumentSegment.dataset_id == dataset_id_str,
                        )
                        .order_by(DocumentSegment.position.asc())
                        .limit(3)
                    ).all()
                ]
                segments_counts[d.id] = _count_rows(
                    select(func.count(DocumentSegment.id)).where(
                        DocumentSegment.document_id == d.id,
                        DocumentSegment.tenant_id == current_tenant_id,
                        DocumentSegment.dataset_id == dataset_id_str,
                    )
                )
                child_chunk_counts[d.id] = _count_rows(
                    select(func.count(ChildChunk.id)).where(
                        ChildChunk.document_id == d.id,
                        ChildChunk.tenant_id == current_tenant_id,
                        ChildChunk.dataset_id == dataset_id_str,
                    )
                )
                metadata_counts[d.id] = _count_rows(
                    select(func.count(DatasetMetadataBinding.id)).where(
                        DatasetMetadataBinding.document_id == d.id,
                        DatasetMetadataBinding.tenant_id == current_tenant_id,
                        DatasetMetadataBinding.dataset_id == dataset_id_str,
                    )
                )

        files_chain: list[dict] = []
        for tf in task_files:
            doc = documents.get(tf.document_id) if tf.document_id else None
            upload: UploadFile | None = None
            if doc:
                info = doc.data_source_info
                try:
                    if isinstance(info, str):
                        import json as _json

                        info = _json.loads(info)
                    if isinstance(info, dict) and info.get("upload_file_id"):
                        upload = upload_files.get(str(info["upload_file_id"]))
                except Exception:
                    upload = None

            files_chain.append(
                {
                    "task_file": _serialize_task_file(tf),
                    "document": _serialize_document(doc) if doc else None,
                    "upload_file": _serialize_upload_file(upload) if upload else None,
                    "segments_preview": segments_preview.get(doc.id, []) if doc else [],
                    "segments_count": segments_counts.get(doc.id, 0) if doc else 0,
                    "child_chunks_count": child_chunk_counts.get(doc.id, 0) if doc else 0,
                    "metadata_bindings_count": metadata_counts.get(doc.id, 0) if doc else 0,
                }
            )

        return {
            "task": _serialize_task(task),
            "dataset": _serialize_dataset(dataset),
            "files_chain": files_chain,
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/data-relation/document/<uuid:document_id>/segments")
class DataRelationDocumentSegmentsApi(Resource):
    """Full segment list for a single document (used by Segments tab)."""

    @console_ns.doc("data_relation_document_segments")
    @console_ns.doc(description="Paginated segment list with sensitive entities")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, document_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        document_id_str = str(document_id)
        keyword = request.args.get("keyword", type=str, default=None)
        only_sensitive = request.args.get("only_sensitive", type=str, default="0") == "1"
        limit = min(max(request.args.get("limit", type=int, default=100), 1), 200)
        offset = max(request.args.get("offset", type=int, default=0), 0)

        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            from werkzeug.exceptions import NotFound

            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except Exception as e:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(str(e))

        # Ensure document belongs to this dataset/tenant
        doc = db.session.scalar(
            select(Document).where(
                Document.id == document_id_str,
                Document.tenant_id == current_tenant_id,
                Document.dataset_id == dataset_id_str,
            )
        )
        if not doc:
            from werkzeug.exceptions import NotFound

            raise NotFound("Document not found.")

        stmt = select(DocumentSegment).where(
            DocumentSegment.document_id == document_id_str,
            DocumentSegment.tenant_id == current_tenant_id,
            DocumentSegment.dataset_id == dataset_id_str,
        )
        if keyword:
            stmt = stmt.where(DocumentSegment.content.like(f"%{keyword}%"))
        if only_sensitive:
            stmt = stmt.where(
                (DocumentSegment.sensitive_entities.is_not(None))
                | (DocumentSegment.sensitive_entities_memprivacy.is_not(None))
                | (DocumentSegment.sensitive_entities_memprivacy_17b.is_not(None))
                | (DocumentSegment.sensitive_entities_openai.is_not(None))
                | (DocumentSegment.sensitive_entities_ollama.is_not(None))
            )
        count_stmt = select(func.count()).select_from(stmt.subquery())
        total = _count_rows(count_stmt)

        stmt = stmt.order_by(DocumentSegment.position.asc()).limit(limit).offset(offset)
        segs = db.session.scalars(stmt).all()

        return {
            "document": _serialize_document(doc),
            "segments": [_serialize_segment(s, include_content=True) for s in segs],
            "total": total,
            "limit": limit,
            "offset": offset,
        }, 200
