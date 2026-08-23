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
from uuid import UUID

from flask import request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from libs.login import current_account_with_tenant, login_required
from models.detection_task import (
    DetectionTask,
    DetectionTaskFile,
    TaskFileStatus,
    TaskStatus,
)
from services.dataset_service import DatasetService

from .ner import (
    LOCAL_FILE_ALLOWED_EXTENSIONS,
    _validate_local_path,
    get_current_pii_mode,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Request / Response Schemas (Pydantic)
# ---------------------------------------------------------------------------


class CreateDetectionTaskRequest(BaseModel):
    name: str = Field(..., description="Task name", max_length=255)
    description: str | None = Field(default=None, description="Task description")
    file_paths: list[str] = Field(..., description="Absolute local file paths to detect")
    mode: str | None = Field(default=None, description="Detection mode override (1/2/3)")


class UpdateTaskStatusRequest(BaseModel):
    status: str = Field(..., description="New status")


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
        "uploaded_at": f.uploaded_at.isoformat() if f.uploaded_at else None,
        "detected_at": f.detected_at.isoformat() if f.detected_at else None,
        "created_at": f.created_at.isoformat() if f.created_at else None,
        "updated_at": f.updated_at.isoformat() if f.updated_at else None,
    }


def _serialize_task(task: DetectionTask, include_files: bool = False) -> dict:
    """Convert a DetectionTask row to a JSON-serialisable dict."""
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
            "current_chunk_index": task.current_chunk_index,
            "current_chunk_total": task.current_chunk_total,
            "current_file_indexing_status": task.current_file_indexing_status,
            "current_file_completed_segments": task.current_file_completed_segments,
            "current_file_total_segments": task.current_file_total_segments,
            "created_by": task.created_by,
            "created_at": task.created_at.isoformat() if task.created_at else None,
            "updated_at": task.updated_at.isoformat() if task.updated_at else None,
        }
    except Exception:
        logger.exception("[_serialize_task] Error serializing task %s", task.id)
        # Return a minimal dict on failure
        return {"id": getattr(task, 'id', 'unknown'), "error": "Serialization failed"}

    if include_files:
        try:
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


def _validate_local_file_paths(paths: list[str]) -> list[tuple[str, str]]:
    """Validate and normalise a list of local file paths.

    Returns a list of ``(normalized_path, extension)`` tuples.
    Raises ``Forbidden`` / ``NotFound`` on invalid paths.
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
        if ext not in LOCAL_FILE_ALLOWED_EXTENSIONS:
            from werkzeug.exceptions import Forbidden

            raise Forbidden(f"Unsupported file extension .{ext} for file: {raw}")
        parent_dir = os.path.dirname(norm) or norm
        _validate_local_path(parent_dir)
        if norm not in seen:
            seen.add(norm)
            validated.append((norm, ext))
    return validated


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
        """Return all detection tasks scoped to the current dataset."""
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

        tasks = db.session.scalars(
            select(DetectionTask)
            .where(
                DetectionTask.tenant_id == current_tenant_id,
                DetectionTask.dataset_id == dataset_id_str,
            )
            .order_by(DetectionTask.created_at.desc())
        ).all()

        return {
            "tasks": [_serialize_task(t) for t in tasks],
            "total": len(tasks),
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

        validated = _validate_local_file_paths(args.file_paths)
        mode = args.mode or get_current_pii_mode()

        task = DetectionTask(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            name=args.name,
            description=args.description,
            status=TaskStatus.PENDING,
            mode=mode,
            total_files=len(validated),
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
                status=TaskFileStatus.PENDING,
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

        return _serialize_task(task, include_files=True), 200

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

        db.session.execute(
            delete(DetectionTaskFile).where(DetectionTaskFile.task_id == task_id_str)
        )
        db.session.delete(task)
        try:
            db.session.commit()
        except Exception:
            logger.exception("Failed to delete detection task")
            db.session.rollback()
            raise

        return {"success": True}, 200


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

        if task.status == TaskStatus.RUNNING:
            return {"error": "Task is already running."}, 400

        from models.detection_task import DetectionTaskFile, TaskFileStatus

        # Reset all file statuses to pending to ensure clean start
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.task_id == task_id_str)
            .values(status=TaskFileStatus.PENDING)
        )

        task.status = TaskStatus.RUNNING
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id_str)
            .values(
                status=TaskStatus.RUNNING,
                current_file_index=0,
                current_chunk_index=0,
                current_file_name=None,
                current_file_indexing_status=None,
                current_file_completed_segments=0,
                current_file_total_segments=0,
            )
        )
        db.session.commit()

        from tasks.detection_task import run_detection_task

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
