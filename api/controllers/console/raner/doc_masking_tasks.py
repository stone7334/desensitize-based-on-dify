"""Batch docx masking task CRUD controller (批量文档脱敏).

REST endpoints for managing docx masking tasks: create, list, detail,
delete, run (async via Celery), progress polling and best-effort stop.

Mirrors the structure of ``detection_tasks.py`` but is a standalone
masking pipeline: files are NOT uploaded/indexed — the Celery worker
writes a masked copy next to each original docx on local disk.
"""

import logging
import os
from typing import Any
from uuid import UUID

from flask import request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select

from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from libs.login import current_account_with_tenant, login_required
from models.dataset import Dataset
from models.doc_masking_task import (
    DocMaskingTask,
    DocMaskingTaskFile,
    DocMaskingTaskFileStatus,
    DocMaskingTaskStatus,
)
from services.dataset_service import DatasetService

from .ner import (
    _validate_local_path,
    get_current_pii_mode,
)

logger = logging.getLogger(__name__)

# Masking currently supports Word documents only.
DOC_MASKING_ALLOWED_EXTENSIONS: set[str] = {"docx"}


# ---------------------------------------------------------------------------
# Request / Response Schemas (Pydantic)
# ---------------------------------------------------------------------------


class CreateDocMaskingTaskRequest(BaseModel):
    name: str = Field(..., description="Task name", max_length=255)
    description: str | None = Field(default=None, description="Task description")
    file_paths: list[str] = Field(..., description="Absolute local docx file paths to mask")


register_schema_model(console_ns, CreateDocMaskingTaskRequest)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _serialize_task_file(f: DocMaskingTaskFile) -> dict:
    """Convert a DocMaskingTaskFile row to a JSON-serialisable dict."""
    return {
        "id": f.id,
        "task_id": f.task_id,
        "file_path": f.file_path,
        "file_name": f.file_name,
        "file_size": f.file_size,
        "status": f.status,
        "output_path": f.output_path,
        "output_file_name": f.output_file_name,
        "text_entities_count": f.text_entities_count,
        "image_entities_count": f.image_entities_count,
        "images_masked_count": f.images_masked_count,
        "error_message": f.error_message,
        "masked_at": f.masked_at.isoformat() if f.masked_at else None,
        "started_at": f.started_at.isoformat() if f.started_at else None,
        "completed_at": f.completed_at.isoformat() if f.completed_at else None,
        "created_at": f.created_at.isoformat() if f.created_at else None,
        "updated_at": f.updated_at.isoformat() if f.updated_at else None,
    }


def _serialize_task(task: DocMaskingTask, include_files: bool = False, files: list | None = None) -> dict:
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
            "total_files": task.total_files,
            "completed_files": task.completed_files,
            "failed_files": task.failed_files,
            "current_file_index": task.current_file_index,
            "current_file_name": task.current_file_name,
            "started_at": task.started_at.isoformat() if task.started_at else None,
            "completed_at": task.completed_at.isoformat() if task.completed_at else None,
            "processing_started_at": (
                task.processing_started_at.isoformat() if task.processing_started_at else None
            ),
            "created_by": task.created_by,
            "created_at": task.created_at.isoformat() if task.created_at else None,
            "updated_at": task.updated_at.isoformat() if task.updated_at else None,
        }
    except Exception:
        logger.exception("[_serialize_task] Error serializing doc masking task %s", task.id)
        return {"id": getattr(task, "id", "unknown"), "error": "Serialization failed"}

    if include_files:
        try:
            if files is None:
                rows = (
                    db.session.scalars(
                        select(DocMaskingTaskFile)
                        .where(DocMaskingTaskFile.task_id == task.id)
                        .order_by(DocMaskingTaskFile.created_at.asc(), DocMaskingTaskFile.id.asc())
                    )
                    .all()
                )
                result["files"] = [_serialize_task_file(f) for f in rows]
            else:
                result["files"] = [_serialize_task_file(f) for f in files]
        except Exception:
            logger.exception("[_serialize_task] Failed to load files for doc masking task %s", task.id)
            result["files"] = []

    return result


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

        base_query = select(DocMaskingTask).where(
            DocMaskingTask.tenant_id == current_tenant_id,
            DocMaskingTask.dataset_id == dataset_id_str,
        )
        total_count = db.session.scalar(select(func.count()).select_from(base_query.subquery())) or 0

        tasks = db.session.scalars(
            base_query.order_by(DocMaskingTask.created_at.desc()).offset((page - 1) * limit).limit(limit)
        ).all()

        return {
            "tasks": [_serialize_task(t) for t in tasks],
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

        validated = _validate_docx_file_paths(args.file_paths)

        task = DocMaskingTask(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            name=args.name,
            description=args.description,
            status=DocMaskingTaskStatus.PENDING,
            mode=get_current_pii_mode(),
            total_files=len(validated),
            created_by=current_user.id,
        )
        db.session.add(task)
        db.session.flush()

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

        if task.status == DocMaskingTaskStatus.RUNNING:
            return {"error": "Task is running, stop it first."}, 400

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

        deletable = [t for t in tasks if t.status != DocMaskingTaskStatus.RUNNING]
        for task in deletable:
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

        if task.status == DocMaskingTaskStatus.RUNNING:
            return {"error": "Task is already running."}, 400

        # Reset in-flight / previously-failed files back to PENDING so a
        # restart retries everything that has not succeeded yet, while
        # MASKED rows are preserved (already done).
        db.session.execute(
            DocMaskingTaskFile.__table__.update()
            .where(
                DocMaskingTaskFile.task_id == task_id_str,
                DocMaskingTaskFile.status.in_(
                    [DocMaskingTaskFileStatus.MASKING, DocMaskingTaskFileStatus.FAILED]
                ),
            )
            .values(status=DocMaskingTaskFileStatus.PENDING)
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

        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(DocMaskingTask.id == task_id_str)
            .values(
                status=DocMaskingTaskStatus.RUNNING,
                current_file_index=0,
                current_file_name=None,
                completed_files=completed_count,
                failed_files=failed_count,
                completed_at=None,
            )
        )
        db.session.commit()

        from tasks.doc_masking_task import run_doc_masking_task

        run_doc_masking_task.delay(task_id_str)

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
            "task": _serialize_task(task),
            "files": [_serialize_task_file(f) for f in files],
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

        if task.status != DocMaskingTaskStatus.RUNNING:
            return {"error": "Task is not running."}, 400

        task.status = DocMaskingTaskStatus.INTERRUPTED
        db.session.commit()

        return _serialize_task(task), 200
