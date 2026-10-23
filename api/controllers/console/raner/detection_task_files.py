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

# 文档库文件标识（与 detection_tasks.py 一致）：这类 "路径" 不是本地磁盘
# 文件，跳过本地白名单/存在性校验，直接按字符串匹配任务行。
LIBRARY_FILE_PREFIX = "filemanager://"


def _normalize_task_file_path(path: str) -> str:
    if path.startswith(LIBRARY_FILE_PREFIX):
        return path
    return os.path.normcase(os.path.normpath(path))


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

        if path.startswith(LIBRARY_FILE_PREFIX):
            # 文档库标识没有本地路径可校验；归属/存在性由文件预览接口保证。
            normalized = path.strip()
        else:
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

        # Aggregate per path: total detection_count + latest started/completed.
        # GROUP BY gives us both the count (for the "已检测 X 次" link text)
        # and the latest detection window in one hit — no Python-side dedupe
        # needed.
        from sqlalchemy import func as sa_func

        rows = db.session.execute(
            select(
                DetectionTaskFile.file_path,
                sa_func.count(DetectionTaskFile.id).label("detection_count"),
                sa_func.max(DetectionTaskFile.started_at).label("latest_started"),
                sa_func.max(DetectionTaskFile.completed_at).label("latest_completed"),
            )
            .join(DetectionTask, DetectionTask.id == DetectionTaskFile.task_id)
            .where(*conditions)
            .group_by(DetectionTaskFile.file_path)
        ).all()

        # Task rows store realpath casing (``D:\...``) while the browse API
        # emits ``os.path.normcase`` paths (``d:\...``); normalise here so the
        # page's Set-membership check hits (normcase is identity off Windows).
        # Document-library identifiers are not filesystem paths — keep them
        # verbatim so they match what the page generates.
        items: list[dict] = []
        for file_path, detection_count, latest_started, latest_completed in rows:
            path = _normalize_task_file_path(file_path)
            items.append({
                "path": path,
                "detection_count": int(detection_count or 0),
                "started_at": latest_started.isoformat() if latest_started else None,
                "completed_at": latest_completed.isoformat() if latest_completed else None,
            })

        return {
            "paths": [item["path"] for item in items],
            "items": items,
        }, 200


@console_ns.route("/datasets/<uuid:dataset_id>/detection-tasks/file-history")
class DetectionTaskFileHistoryApi(Resource):
    """Return every historical detection result for a single file path.

    Query param:
    - path: normalised absolute local file path (``d:\\...``), URL-encoded.

    Returns one row per matching ``DetectionTaskFile`` ordered by most
    recent completion first.  Only kind=3 (OFFLINE_BATCH — 敏感检测) rows
    are included; kind=1/2 do not persist entity detail and hold no value
    for this page.
    """

    @console_ns.doc("get_detection_task_file_history")
    @console_ns.doc(description="List historical detection records for a specific file path")
    @console_ns.doc(params={
        "dataset_id": "Dataset ID",
        "path": "Absolute local file path (URL-encoded)",
    })
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)

        _check_dataset_permission(dataset_id_str, current_user)

        raw_path = request.args.get("path", "")
        if not raw_path:
            return {"error": "path is required"}, 400

        # Normalise caller-supplied path to match how the browse page emits
        # (os.path.normcase → lowercase drive on Windows) — we already
        # normalise task-file paths on write, but accept both spellings here.
        norm_path = os.path.normcase(raw_path)

        conditions = [
            DetectionTask.tenant_id == current_tenant_id,
            DetectionTask.kind == TaskKind.OFFLINE_BATCH,
            DetectionTaskFile.tenant_id == current_tenant_id,
            DetectionTaskFile.file_path.in_([raw_path, norm_path]),
        ]
        if not _can_view_across_datasets(current_user, current_tenant_id):
            conditions.append(DetectionTaskFile.dataset_id == dataset_id_str)

        rows = db.session.execute(
            select(DetectionTaskFile, DetectionTask)
            .join(DetectionTask, DetectionTask.id == DetectionTaskFile.task_id)
            .where(*conditions)
            .order_by(
                DetectionTaskFile.completed_at.is_(None),
                DetectionTaskFile.completed_at.desc(),
                DetectionTaskFile.created_at.desc(),
            )
        ).all()

        items: list[dict] = []
        for dtf, dt in rows:
            # Text/image entity lists stored on the file row (kind=3 only).
            # Legacy rows may hold NULL when the pre-column version ran;
            # normalise to empty list for frontend convenience.
            text_ents = dtf.sensitive_text_entities or []
            image_ents = dtf.sensitive_image_entities or []

            items.append({
                "task_id": dt.id,
                "task_name": dt.name,
                "task_status": dt.status,
                "kind": dt.kind,
                "file_status": dtf.status,
                "error_message": dtf.error_message,
                "file_size": dtf.file_size,
                "char_count": dtf.char_count,
                "started_at": dtf.started_at.isoformat() if dtf.started_at else None,
                "completed_at": dtf.completed_at.isoformat() if dtf.completed_at else None,
                "total_tokens": dtf.total_tokens,
                "completion_tokens": dtf.completion_tokens,
                "llm_latency": dtf.llm_latency,
                "text_entities_count": len(text_ents),
                "image_entities_count": len(image_ents),
                "text_entities": text_ents,
                "image_entities": image_ents,
                "created_at": dtf.created_at.isoformat() if dtf.created_at else None,
            })

        return {
            "path": raw_path,
            "total": len(items),
            "items": items,
        }, 200
