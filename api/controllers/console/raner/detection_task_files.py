"""REST endpoints for 文档禁传检测（批量任务） per-file results.

Serves the detection-only pipeline (``DetectionTask.kind == OFFLINE_BATCH``,
executed by ``tasks/offline_detection_task.py``): the preview window resolves
the latest DETECTED task-file row for an original path (``by-file``), loads
its detected entities (``entities``) to render highlights + the type
sidebar, and the file list highlights already-detected rows via
``detected-paths``.  No masked files exist for this pipeline — the entities
stored on the file rows are the only output.

Scoping convention mirrors ``doc_masking_tasks.py``: rows are filtered to
the URL dataset by default; members whose custom role checked the
``cross_dataset_view`` pseudo-menu may resolve rows recorded under ANY
dataset of the same tenant (the same folder is browsable from several
datasets).
"""

import logging
import os
from uuid import UUID

from flask import request
from flask_restx import Resource
from sqlalchemy import func, select

from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from libs.login import current_account_with_tenant, login_required
from models.detection_task import DetectionTask, DetectionTaskFile, TaskFileStatus, TaskKind

from .doc_masking_tasks import (
    _can_view_across_datasets,
    _check_dataset_permission,
    _entity_list,
    _validate_local_file_path,
)
from .ner import LOCAL_FILE_ALLOWED_EXTENSIONS

logger = logging.getLogger(__name__)


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/by-file")
class DetectionTaskFileByPathApi(Resource):
    """Find the latest offline-batch detection result for a local file path.

    Used by the 文档禁传检测 preview window: returns the newest DETECTED
    ``datasets_detection_task_files`` row (kind=3 only) whose ``file_path``
    matches the original. Matching is case-insensitive because the browse
    API returns Windows drive letters lower-cased (``d:\\...``) via
    ``os.path.normcase`` while task rows store the realpath casing
    (``D:\\...``); the Windows filesystem itself is case-insensitive.
    Returns ``task_file: null`` when the file has not been detected yet.
    """

    @console_ns.doc("get_detection_task_file_by_path")
    @console_ns.doc(description="Find the latest offline detection result for an original file path")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "path": "Absolute original file path"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        path = request.args.get("path") or ""
        if not path:
            return {"error": "path is required"}, 400

        # Validates whitelist / traversal and confirms the original exists
        # (the preview window needs to stream the file afterwards anyway).
        normalized = _validate_local_file_path(path, LOCAL_FILE_ALLOWED_EXTENSIONS)

        conditions = [
            DetectionTask.tenant_id == current_tenant_id,
            DetectionTask.kind == TaskKind.OFFLINE_BATCH,
            DetectionTaskFile.tenant_id == current_tenant_id,
            # Case-insensitive path match (Windows drive-letter casing)
            func.lower(DetectionTaskFile.file_path) == normalized.lower(),
            DetectionTaskFile.status == TaskFileStatus.DETECTED,
        ]
        # Dataset-scoped by default; the cross_dataset_view pseudo-menu lifts
        # the scoping to the whole tenant (same convention as doc-masking).
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DetectionTaskFile.dataset_id == dataset_id_str)

        row = db.session.execute(
            select(DetectionTaskFile)
            .join(DetectionTask, DetectionTask.id == DetectionTaskFile.task_id)
            .where(*conditions)
            .order_by(DetectionTaskFile.detected_at.desc().nullslast(), DetectionTaskFile.id.desc())
            .limit(1)
        ).scalar_one_or_none()

        if not row:
            return {"task_file": None}, 200

        return {
            "task_file": {
                "id": row.id,
                "task_id": row.task_id,
                "dataset_id": row.dataset_id,
                "file_path": row.file_path,
                "file_name": row.file_name,
                "status": row.status,
                "detected_at": row.detected_at.isoformat() if row.detected_at else None,
                "completed_at": row.completed_at.isoformat() if row.completed_at else None,
            }
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-task-files/<uuid:file_id>/entities")
class DetectionTaskFileEntitiesApi(Resource):
    """Return the detected-entity detail stored for one offline task file.

    Feeds the 文档禁传检测 preview window (type sidebar + in-page
    highlights). Text entities carry the docx ``location`` (paragraph /
    table-row-column) exactly like the doc-masking detail columns; image
    entities carry the image part ordinal and a 0-1000 ``image_bbox``. Rows
    detected before the columns existed (or kind 1/2 rows) return empty
    lists.
    """

    @console_ns.doc("get_detection_task_file_entities")
    @console_ns.doc(description="Get detected sensitive-entity detail for an offline detection task file")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "file_id": "Detection task file ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, file_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        conditions = [
            DetectionTaskFile.id == str(file_id),
            DetectionTaskFile.tenant_id == current_tenant_id,
        ]
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DetectionTaskFile.dataset_id == dataset_id_str)

        row = db.session.scalar(select(DetectionTaskFile).where(*conditions))
        if not row:
            return {"error": "Task file not found"}, 404

        text_entities = _entity_list(row.sensitive_text_entities)
        image_entities = _entity_list(row.sensitive_image_entities)
        return {
            "file_id": row.id,
            "task_id": row.task_id,
            "file_name": row.file_name,
            "status": row.status,
            "text_entities": text_entities,
            "image_entities": image_entities,
            "text_entities_count": len(text_entities),
            "image_entities_count": len(image_entities),
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/detected-paths")
class DetectionTaskDetectedPathsApi(Resource):
    """List every local file path with an offline-batch detection result.

    Data source for the 文档禁传检测 page's green "已检测" file rows: all
    distinct ``file_path`` values across kind=3 tasks whose file rows reached
    ``detected``. The page intersects this set with the currently browsed
    folder to decide which rows to highlight.
    """

    @console_ns.doc("get_detection_task_detected_paths")
    @console_ns.doc(description="List distinct file paths detected by offline batch tasks")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        conditions = [
            DetectionTask.tenant_id == current_tenant_id,
            DetectionTask.kind == TaskKind.OFFLINE_BATCH,
            DetectionTaskFile.tenant_id == current_tenant_id,
            DetectionTaskFile.status == TaskFileStatus.DETECTED,
        ]
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DetectionTaskFile.dataset_id == dataset_id_str)

        rows = db.session.execute(
            select(DetectionTaskFile.file_path)
            .join(DetectionTask, DetectionTask.id == DetectionTaskFile.task_id)
            .where(*conditions)
            .distinct()
        ).all()

        # Task rows store realpath casing (``D:\...``) while the browse API
        # emits ``os.path.normcase`` paths (``d:\...``); normalise here so the
        # page's Set-membership check hits (normcase is identity off Windows).
        return {"paths": [os.path.normcase(os.path.normpath(r[0])) for r in rows]}, 200
