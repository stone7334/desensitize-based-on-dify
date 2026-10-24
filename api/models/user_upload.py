"""User upload file manager models.

These tables persist the "文档上传管理" (document upload management) feature:
a per-user file tree plus resumable-chunk upload sessions.

Four tables
-----------
- ``user_upload_folders``: per-user folder tree under a dataset, scoped by
  ``(tenant_id, dataset_id, owner_id)``.  ``parent_id IS NULL`` marks the
  user's invisible root; all user-created folders hang below it.
- ``user_upload_files``: one row per uploaded file.  ``folder_id IS NULL``
  means "sits at the root".  ``storage_key`` points to the storage object.
- ``user_upload_sessions``: one row per upload attempt (small direct upload
  or chunked resumable upload).  Drives the "上传清单" list page: failed
  sessions can be resumed by re-selecting the same local file (matched via
  ``file_hash``) and calling the chunk endpoint only for missing chunks.
- ``user_upload_chunks``: per-session chunk bookkeeping, one row per
  uploaded piece.  Cleaned up after merge or cancel; the daily Celery task
  ``tasks/cleanup_upload_chunks.py`` also sweeps orphans older than 24h.

Per-user isolation
------------------
Every query filters by ``owner_id`` at the SQL level; cross-user access
returns 404 from the controller.  ``owner_id`` mirrors ``current_user.id``
at insert time and is never updated afterwards.

Field ordering: ``MappedAsDataclass`` requires non-default fields to
precede fields with defaults — see ``models/detection_task.py`` for the
same convention.
"""

from datetime import datetime

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import LongText, StringUUID


class UploadSessionStatus:
    """Lifecycle of a :class:`UserUploadSession` row.

    - ``PENDING``: created via init, no chunk received yet.
    - ``UPLOADING``: at least one chunk received, not yet merged.
    - ``PAUSED``: client paused (manual pause or network drop detected
      client-side); resumable via the chunk endpoint.
    - ``SUCCESS``: merged into :class:`UserUploadFile`.
    - ``FAILED``: terminal error (quota exceeded, hash mismatch, merge
      failure); ``error_message`` carries the reason.
    - ``CANCELED``: user aborted; temp chunks deleted.
    """

    PENDING = "pending"
    UPLOADING = "uploading"
    PAUSED = "paused"
    SUCCESS = "success"
    FAILED = "failed"
    CANCELED = "canceled"


class UserUploadFolder(TypeBase):
    """One node in a user's upload folder tree.

    The unique ``(owner_id, parent_id, name)`` invariant is enforced at
    the service layer (PostgreSQL treats NULLs as distinct under a unique
    constraint, so root-level duplicates would slip through a DB-only
    constraint).
    """

    __tablename__ = "user_upload_folders"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="user_upload_folder_pkey"),
        sa.Index("user_upload_folder_tenant_idx", "tenant_id"),
        sa.Index("user_upload_folder_dataset_idx", "dataset_id"),
        sa.Index("user_upload_folder_owner_idx", "owner_id"),
        sa.Index("user_upload_folder_parent_idx", "parent_id"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    tenant_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    dataset_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    owner_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    name: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    # Folder ``kind`` discriminators (see services/file_manager_service.py):
    # 'user' = user-created folder (default); 'system' = 01 敏感文档（用户库）
    # (upload target, allows sub-folders); 'system_quick' / 'system_masked' =
    # 02 速检文档（系统库） / 03 脱敏后文档（系统库） — pipeline-synced only,
    # no manual uploads and no sub-folders.  All three system kinds cannot
    # be deleted or renamed through the file-manager API.
    kind: Mapped[str] = mapped_column(
        sa.String(20),
        nullable=False,
        server_default=sa.text("'user'"),
        default="user",
    )

    parent_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        server_default=func.current_timestamp(),
        onupdate=func.current_timestamp(),
        init=False,
    )


class UserUploadFile(TypeBase):
    """One uploaded file under a user's folder.

    ``file_hash`` is the SHA-256 of the file content, populated when the
    client supplies it (chunked path always does).  Used by the resume
    flow to verify the re-selected local file matches the failed record.
    """

    __tablename__ = "user_upload_files"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="user_upload_file_pkey"),
        sa.Index("user_upload_file_tenant_idx", "tenant_id"),
        sa.Index("user_upload_file_dataset_idx", "dataset_id"),
        sa.Index("user_upload_file_owner_idx", "owner_id"),
        sa.Index("user_upload_file_folder_idx", "folder_id"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    tenant_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    dataset_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    owner_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    original_name: Mapped[str] = mapped_column(sa.String(500), nullable=False)
    ext: Mapped[str] = mapped_column(sa.String(20), nullable=False)
    size_bytes: Mapped[int] = mapped_column(sa.BigInteger, nullable=False)
    storage_key: Mapped[str] = mapped_column(LongText, nullable=False)

    folder_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    file_hash: Mapped[str | None] = mapped_column(sa.String(64), nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        server_default=func.current_timestamp(),
        onupdate=func.current_timestamp(),
        init=False,
    )


class UserUploadSession(TypeBase):
    """One upload attempt (direct or chunked) tracked for the 上传清单 page.

    A row is created as soon as the user picks a file — either by the
    direct-upload endpoint (small files, row goes straight to SUCCESS) or
    the chunked init endpoint.  Failed/paused rows stay visible until the
    user resumes, retries, or explicitly removes them.
    """

    __tablename__ = "user_upload_sessions"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="user_upload_session_pkey"),
        sa.Index("user_upload_session_tenant_idx", "tenant_id"),
        sa.Index("user_upload_session_dataset_idx", "dataset_id"),
        sa.Index("user_upload_session_owner_idx", "owner_id"),
        sa.Index("user_upload_session_status_idx", "status"),
        sa.Index("user_upload_session_hash_idx", "file_hash"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    tenant_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    dataset_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    owner_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    original_name: Mapped[str] = mapped_column(sa.String(500), nullable=False)
    ext: Mapped[str] = mapped_column(sa.String(20), nullable=False)
    size_bytes: Mapped[int] = mapped_column(sa.BigInteger, nullable=False)
    file_hash: Mapped[str] = mapped_column(sa.String(64), nullable=False)
    total_chunks: Mapped[int] = mapped_column(sa.Integer, nullable=False)

    folder_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    status: Mapped[str] = mapped_column(
        sa.String(20),
        nullable=False,
        server_default=sa.text("'pending'"),
        default=UploadSessionStatus.PENDING,
    )
    uploaded_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Final storage key of the merged file; populated only on SUCCESS.
    # Mirrors ``UserUploadFile.storage_key`` for the created file row.
    storage_key: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    error_message: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        server_default=func.current_timestamp(),
        onupdate=func.current_timestamp(),
        init=False,
    )


class UserUploadChunk(TypeBase):
    """One uploaded chunk of a :class:`UserUploadSession`.

    ``chunk_key`` points at the temporary storage object holding this
    piece's bytes.  Rows (and their storage objects) are deleted when the
    session merges successfully, is canceled, or is swept by the daily
    cleanup task.
    """

    __tablename__ = "user_upload_chunks"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="user_upload_chunk_pkey"),
        sa.UniqueConstraint("session_id", "chunk_index", name="uq_user_upload_chunk_session_index"),
        sa.Index("user_upload_chunk_session_idx", "session_id"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    session_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    chunk_index: Mapped[int] = mapped_column(sa.Integer, nullable=False)
    chunk_size: Mapped[int] = mapped_column(sa.Integer, nullable=False)
    chunk_key: Mapped[str] = mapped_column(LongText, nullable=False)

    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
