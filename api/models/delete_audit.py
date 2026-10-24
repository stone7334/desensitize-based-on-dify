"""Delete audit log model.

One row per deleted object (currently: 文档管理 file deletions).  Written
after the business deletion succeeds, in its own commit, so an audit
failure never rolls back the deletion — and a deletion rollback never
erases the audit trail.

The row stores a *snapshot* of the deleted file (name, size, hash, folder
path, storage key) because the source row in ``user_upload_files`` is gone
afterwards.  ``related_leftover`` records how many rows in related tables
(detection / doc-masking task files, upload sessions) still reference the
deleted file — the deletion intentionally does NOT cascade, so this count
is the pointer for any future cleanup.

No foreign keys, no cascades: business rows may be deleted freely, audit
rows stay.  The table should be granted INSERT/SELECT only.
"""

from datetime import datetime
from typing import Any

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import AdjustedJSON, LongText, StringUUID


class DeleteAuditResult:
    """Outcome of the audited deletion."""

    SUCCESS = "success"  # DB row + storage object both deleted
    PARTIAL = "partial"  # DB row deleted, storage object deletion failed
    FAILED = "failed"    # nothing deleted (kept for future use)
    REJECTED = "rejected"  # permission / validation refusal (future use)


class DeleteAuditLog(TypeBase):
    """One audited deletion of a single file.

    Batch deletions produce one row per file sharing the same
    ``batch_id`` — easier to search by file name than a single row with a
    JSON array.
    """

    __tablename__ = "delete_audit_logs"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="delete_audit_log_pkey"),
        sa.Index("delete_audit_log_tenant_time_idx", "tenant_id", "deleted_at"),
        sa.Index("delete_audit_log_operator_time_idx", "operator_id", "deleted_at"),
        sa.Index("delete_audit_log_file_idx", "file_id"),
        sa.Index("delete_audit_log_batch_idx", "batch_id"),
        sa.Index("delete_audit_log_menu_time_idx", "menu_code", "deleted_at"),
    )

    # --- Non-default fields first (MappedAsDataclass convention) ---
    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    tenant_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    dataset_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    # Who performed the deletion (snapshot of the account name — the
    # account may be renamed or removed later).
    operator_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    operator_name: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    # Which menu the deletion was triggered from.
    menu_code: Mapped[str] = mapped_column(sa.String(64), nullable=False)
    menu_name: Mapped[str] = mapped_column(sa.String(128), nullable=False)
    # Fully-qualified service method that performed the deletion, e.g.
    # ``services.file_manager_service.FileManagerService.delete_files``.
    system_method: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    # Primary table the row was deleted from (``user_upload_files``).
    table_name: Mapped[str] = mapped_column(sa.String(128), nullable=False)
    # Snapshot of the deleted file.
    file_name: Mapped[str] = mapped_column(sa.String(500), nullable=False)

    # --- Default-initialised fields follow ---
    # Groups rows produced by one batch-delete request.
    batch_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    operator_ip: Mapped[str | None] = mapped_column(sa.String(64), nullable=True, default=None)
    user_agent: Mapped[str | None] = mapped_column(sa.String(512), nullable=True, default=None)
    page_route: Mapped[str | None] = mapped_column(sa.String(255), nullable=True, default=None)
    delete_mode: Mapped[str] = mapped_column(
        sa.String(16), nullable=False, server_default=sa.text("'hard'"), default="hard"
    )
    # single / batch
    operation_type: Mapped[str] = mapped_column(
        sa.String(16), nullable=False, server_default=sa.text("'single'"), default="single"
    )
    api_method: Mapped[str | None] = mapped_column(sa.String(8), nullable=True, default=None)
    api_path: Mapped[str | None] = mapped_column(sa.String(255), nullable=True, default=None)

    file_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    file_ext: Mapped[str | None] = mapped_column(sa.String(20), nullable=True, default=None)
    file_size_bytes: Mapped[int | None] = mapped_column(sa.BigInteger, nullable=True, default=None)
    file_hash: Mapped[str | None] = mapped_column(sa.String(64), nullable=True, default=None)
    folder_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    # Snapshot of the folder path (e.g. "/敏感文档库/test") — the folder
    # tree may change or be deleted after the file is gone.
    folder_path: Mapped[str | None] = mapped_column(sa.String(1000), nullable=True, default=None)
    storage_key: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)

    # Rows deleted from ``table_name`` (0/1 for a single-file row).
    deleted_rows: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Storage objects actually deleted for this file (0/1).
    storage_deleted: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Per-table delete breakdown, e.g.
    # ``[{"table": "user_upload_files", "rows": 1}, {"table": "storage", "objects": 1}]``.
    affected_tables: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    # Related rows left behind on purpose (no cascade), e.g.
    # ``{"datasets_doc_masking_task_files": 2, "datasets_detection_task_files": 1}``.
    related_leftover: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)

    result: Mapped[str] = mapped_column(
        sa.String(16), nullable=False, server_default=sa.text("'success'"), default=DeleteAuditResult.SUCCESS
    )
    error_message: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    request_id: Mapped[str | None] = mapped_column(sa.String(64), nullable=True, default=None)
    reason: Mapped[str | None] = mapped_column(sa.String(500), nullable=True, default=None)

    deleted_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
