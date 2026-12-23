"""Delete audit service.

Records one :class:`DeleteAuditLog` row per deleted file after the
business deletion succeeds.  The audit write uses its own commit and is
fully wrapped: an audit failure is logged but never breaks the deletion
response, and the audit row survives any later rollback.

Typical usage from a controller::

    snapshots = DeleteAuditService.snapshot_files(...)
    deleted, storage_keys, masked_output_paths = FileManagerService.delete_files(...)
    storage_results = {key: True/False after storage.delete(key)}
    # masked_output_paths 是随源文件级联删除的脱敏产物，commit 后一并清理
    DeleteAuditService.record_file_deletions(
        ..., snapshots=snapshots, storage_results=storage_results, ...)
"""

import logging
from typing import Any

from sqlalchemy import func, select

from extensions.ext_database import db
from libs.uuid_utils import uuidv7
from models.delete_audit import DeleteAuditLog, DeleteAuditResult
from models.detection_task import DetectionTaskFile
from models.doc_masking_task import DocMaskingTaskFile
from models.user_upload import UserUploadFile, UserUploadFolder, UserUploadSession

logger = logging.getLogger(__name__)

# 文档库文件标识：``filemanager://<file_id>/<original_name>``。
# Same constant as controllers/console/raner/doc_masking_tasks.py and
# detection_tasks.py — duplicated here to keep the service layer free of
# controller imports.
LIBRARY_FILE_PREFIX = "filemanager://"


class DeleteAuditService:
    """Snapshot deleted files and write audit rows."""

    DEFAULT_MENU_CODE = "sensitive.document_management"
    DEFAULT_MENU_NAME = "文档管理"
    FILE_MANAGER_DELETE_METHOD = "services.file_manager_service.FileManagerService.delete_files"

    # ------------------------------------------------------------------
    # Pre-delete snapshot
    # ------------------------------------------------------------------

    @staticmethod
    def snapshot_files(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        file_ids: list[str],
    ) -> list[dict[str, Any]]:
        """Capture the to-be-deleted file rows before deletion.

        Must be called BEFORE ``FileManagerService.delete_files`` — after
        deletion the rows (and their folder context) are gone.  Only rows
        matching the same ownership filter are returned, i.e. exactly the
        set ``delete_files`` will remove.
        """
        if not file_ids:
            return []
        rows = db.session.scalars(
            select(UserUploadFile).where(
                UserUploadFile.id.in_(file_ids),
                UserUploadFile.tenant_id == tenant_id,
                UserUploadFile.dataset_id == dataset_id,
                UserUploadFile.owner_id == owner_id,
            )
        ).all()
        if not rows:
            return []

        folders = db.session.scalars(
            select(UserUploadFolder).where(
                UserUploadFolder.tenant_id == tenant_id,
                UserUploadFolder.dataset_id == dataset_id,
                UserUploadFolder.owner_id == owner_id,
            )
        ).all()
        folder_by_id = {f.id: f for f in folders}

        def folder_path(folder_id: str | None) -> str:
            parts: list[str] = []
            current = folder_by_id.get(folder_id) if folder_id else None
            depth = 0
            while current is not None and depth < 32:
                parts.append(current.name)
                current = folder_by_id.get(current.parent_id)
                depth += 1
            return "/" + "/".join(reversed(parts)) if parts else "/"

        return [
            {
                "file_id": row.id,
                "file_name": row.original_name,
                "file_ext": row.ext,
                "file_size_bytes": row.size_bytes,
                "file_hash": row.file_hash,
                "folder_id": row.folder_id,
                "folder_path": folder_path(row.folder_id),
                "storage_key": row.storage_key,
            }
            for row in rows
        ]

    # ------------------------------------------------------------------
    # Related leftover (masked rows cascade; the rest stay — count what remains)
    # ------------------------------------------------------------------

    @staticmethod
    def count_related_leftover(*, tenant_id: str, dataset_id: str, snapshot: dict[str, Any]) -> dict[str, int]:
        """Count rows in related tables still referencing the deleted file.

        Task-file tables reference library files via the
        ``filemanager://<file_id>/<name>`` prefix; upload sessions share
        the same ``storage_key``.  Masked rows are already deleted by
        ``delete_files``, so they only show up here if a cascade failed;
        detection task files still never cascade.  Only non-zero counts are
        returned.
        """
        leftover: dict[str, int] = {}
        file_id = snapshot.get("file_id")
        storage_key = snapshot.get("storage_key")
        if file_id:
            prefix = f"{LIBRARY_FILE_PREFIX}{file_id}/%"
            masking_count = db.session.scalar(
                select(func.count())
                .select_from(DocMaskingTaskFile)
                .where(
                    DocMaskingTaskFile.tenant_id == tenant_id,
                    DocMaskingTaskFile.dataset_id == dataset_id,
                    DocMaskingTaskFile.file_path.like(prefix),
                )
            )
            if masking_count:
                leftover["datasets_doc_masking_task_files"] = int(masking_count)
            detection_count = db.session.scalar(
                select(func.count())
                .select_from(DetectionTaskFile)
                .where(
                    DetectionTaskFile.tenant_id == tenant_id,
                    DetectionTaskFile.dataset_id == dataset_id,
                    DetectionTaskFile.file_path.like(prefix),
                )
            )
            if detection_count:
                leftover["datasets_detection_task_files"] = int(detection_count)
        if storage_key:
            session_count = db.session.scalar(
                select(func.count())
                .select_from(UserUploadSession)
                .where(
                    UserUploadSession.tenant_id == tenant_id,
                    UserUploadSession.dataset_id == dataset_id,
                    UserUploadSession.storage_key == storage_key,
                )
            )
            if session_count:
                leftover["user_upload_sessions"] = int(session_count)
        return leftover

    # ------------------------------------------------------------------
    # Query (数据审计 page)
    # ------------------------------------------------------------------

    @staticmethod
    def serialize(log: DeleteAuditLog) -> dict[str, Any]:
        return {
            "id": log.id,
            "batch_id": log.batch_id,
            "tenant_id": log.tenant_id,
            "dataset_id": log.dataset_id,
            "operator_id": log.operator_id,
            "operator_name": log.operator_name,
            "operator_ip": log.operator_ip,
            "user_agent": log.user_agent,
            "menu_code": log.menu_code,
            "menu_name": log.menu_name,
            "page_route": log.page_route,
            "system_method": log.system_method,
            "delete_mode": log.delete_mode,
            "operation_type": log.operation_type,
            "api_method": log.api_method,
            "api_path": log.api_path,
            "table_name": log.table_name,
            "file_id": log.file_id,
            "file_name": log.file_name,
            "file_ext": log.file_ext,
            "file_size_bytes": log.file_size_bytes,
            "file_hash": log.file_hash,
            "folder_id": log.folder_id,
            "folder_path": log.folder_path,
            "storage_key": log.storage_key,
            "deleted_rows": log.deleted_rows,
            "storage_deleted": log.storage_deleted,
            "affected_tables": log.affected_tables,
            "related_leftover": log.related_leftover,
            "result": log.result,
            "error_message": log.error_message,
            "request_id": log.request_id,
            "reason": log.reason,
            "deleted_at": log.deleted_at.isoformat() if log.deleted_at else None,
        }

    @staticmethod
    def list_audit_logs(
        *,
        tenant_id: str,
        dataset_id: str,
        page: int = 1,
        limit: int = 10,
        keyword: str | None = None,
        result: str | None = None,
        sort: str = "-deleted_at",
    ) -> dict[str, Any]:
        """Paginated audit query for the 数据审计 page.

        ``keyword`` matches file name or operator name; ``sort`` is
        ``deleted_at`` (asc) or ``-deleted_at`` (desc, default).
        """
        query = select(DeleteAuditLog).where(
            DeleteAuditLog.tenant_id == tenant_id,
            DeleteAuditLog.dataset_id == dataset_id,
        )
        if keyword:
            like = f"%{keyword}%"
            query = query.where(
                DeleteAuditLog.file_name.like(like) | DeleteAuditLog.operator_name.like(like)
            )
        if result:
            query = query.where(DeleteAuditLog.result == result)

        total = db.session.scalar(select(func.count()).select_from(query.subquery())) or 0

        order_column = DeleteAuditLog.deleted_at
        if sort.lstrip("-") != "deleted_at":
            sort = "-deleted_at"
        query = query.order_by(order_column.asc() if not sort.startswith("-") else order_column.desc())

        page = max(page, 1)
        limit = min(max(limit, 1), 100)
        rows = db.session.scalars(query.offset((page - 1) * limit).limit(limit)).all()
        return {
            "data": [DeleteAuditService.serialize(row) for row in rows],
            "total": int(total),
            "page": page,
            "limit": limit,
        }

    # ------------------------------------------------------------------
    # Audit write
    # ------------------------------------------------------------------

    @staticmethod
    def record_file_deletions(
        *,
        tenant_id: str,
        dataset_id: str,
        operator_id: str,
        operator_name: str,
        snapshots: list[dict[str, Any]],
        storage_results: dict[str, bool],
        operation_type: str,
        operator_ip: str | None = None,
        user_agent: str | None = None,
        menu_code: str | None = None,
        page_route: str | None = None,
        api_method: str | None = None,
        api_path: str | None = None,
        request_id: str | None = None,
        reason: str | None = None,
        system_method: str | None = None,
        batch_id: str | None = None,
        table_name: str | None = None,
        menu_name: str | None = None,
    ) -> None:
        """Write one audit row per deleted file.

        ``table_name`` / ``menu_name`` default to the 文档管理 conventions
        (``user_upload_files`` / 文档管理).  Pass them explicitly for other
        sources — e.g. 脱敏副本 rows deleted from
        ``datasets_doc_masking_task_files``.

        Never raises: any failure is logged and swallowed so the deletion
        response is unaffected.
        """
        if not snapshots:
            return
        # 审计行的来源表 / 菜单名随调用方走：文档管理传默认值以外的场景
        # （脱敏副本）显式给出，避免审计页把它们显示成文档管理的删除。
        audit_table_name = table_name or "user_upload_files"
        try:
            batch_id = batch_id or str(uuidv7())
            for snapshot in snapshots:
                storage_key = snapshot.get("storage_key")
                storage_ok = bool(storage_results.get(storage_key)) if storage_key else False
                log = DeleteAuditLog(
                    tenant_id=tenant_id,
                    dataset_id=dataset_id,
                    operator_id=operator_id,
                    operator_name=operator_name,
                    menu_code=menu_code or DeleteAuditService.DEFAULT_MENU_CODE,
                    menu_name=menu_name or DeleteAuditService.DEFAULT_MENU_NAME,
                    system_method=system_method or DeleteAuditService.FILE_MANAGER_DELETE_METHOD,
                    table_name=audit_table_name,
                    file_name=snapshot["file_name"],
                    batch_id=batch_id,
                    operator_ip=operator_ip,
                    user_agent=user_agent,
                    page_route=page_route,
                    delete_mode="hard",
                    operation_type=operation_type,
                    api_method=api_method,
                    api_path=api_path,
                    file_id=snapshot.get("file_id"),
                    file_ext=snapshot.get("file_ext"),
                    file_size_bytes=snapshot.get("file_size_bytes"),
                    file_hash=snapshot.get("file_hash"),
                    folder_id=snapshot.get("folder_id"),
                    folder_path=snapshot.get("folder_path"),
                    storage_key=storage_key,
                    deleted_rows=1,
                    storage_deleted=1 if storage_ok else 0,
                    affected_tables=[
                        {"table": audit_table_name, "rows": 1},
                        {"table": "storage", "objects": 1 if storage_ok else 0},
                    ],
                    related_leftover=DeleteAuditService.count_related_leftover(
                        tenant_id=tenant_id, dataset_id=dataset_id, snapshot=snapshot
                    ),
                    result=DeleteAuditResult.SUCCESS if storage_ok else DeleteAuditResult.PARTIAL,
                    error_message=None if storage_ok else "storage object deletion failed",
                    request_id=request_id,
                    reason=reason,
                )
                db.session.add(log)
            db.session.commit()
        except Exception:
            db.session.rollback()
            logger.exception("failed to write delete audit log (batch already applied)")
