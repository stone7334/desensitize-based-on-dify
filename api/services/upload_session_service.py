"""Resumable-chunk upload session service for the 文档上传管理 feature.

Lifecycle
---------
1. :meth:`UploadSessionService.init_session` — create (or reuse) a
   :class:`UserUploadSession` row keyed on ``file_hash``.  Returns the
   session id plus the list of chunk indexes already on the server so
   the client can skip them (true resumable upload).
2. :meth:`UploadSessionService.upload_chunk` — receive one chunk, write
   it to temporary storage, insert a :class:`UserUploadChunk` row, and
   bump ``uploaded_count``.
3. :meth:`UploadSessionService.merge_chunks` — concatenate every chunk
   in index order, write the final object to ``user_uploads/...``, create
   the :class:`UserUploadFile` row, then delete temp chunks + rows and
   flip the session to ``SUCCESS``.

Small files skip this module entirely — the controller writes them
straight through :meth:`UploadSessionService.save_direct_upload` which
produces both a SUCCESS session row (for the 上传清单 list page) and the
final :class:`UserUploadFile`.

Quota & size limits
-------------------
Both paths call :func:`enforce_size_limit` and
:meth:`FileManagerService.ensure_quota` *before* any byte is written so
an over-limit upload is rejected up-front.  The merge path re-checks
quota at merge time as a defence against concurrent uploads racing the
limit.

Temp-chunk cleanup
------------------
Chunks under ``user_uploads_chunks/{session_id}/`` are deleted on
success / cancel.  :meth:`cleanup_orphan_sessions` sweeps sessions that
have been sitting in a non-terminal state for more than 24 h — wired to
a daily Celery beat in ``tasks/cleanup_upload_chunks.py``.
"""

import logging
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError

from constants import AUDIO_EXTENSIONS, VIDEO_EXTENSIONS
from extensions.ext_database import db
from extensions.ext_storage import storage
from models.user_upload import (
    UploadSessionStatus,
    UserUploadChunk,
    UserUploadFile,
    UserUploadSession,
)

from .file_manager_service import FileManagerService, enforce_extension_allowed, get_upload_limits

logger = logging.getLogger(__name__)


# Sessions stuck in a non-terminal state longer than this are swept by
# the cleanup task.  24 h matches the front-end expectation that an
# interrupted upload can be resumed "tomorrow" but not forever.
_ORPHAN_AGE = timedelta(hours=24)


def get_size_limit_mb_for_ext(ext: str) -> tuple[int, str]:
    """Return ``(limit_mb, category_label)`` for a file extension.

    Categories follow the three uploadcfg rows the user manages in the
    存储管理参数 tab: VIDEO_SIZE / AUDIO_SIZE / DOC_SIZE.  Anything that
    is not a known video/audio extension falls under DOC_SIZE — that
    bucket already covers documents, images, archives, etc.
    """
    limits = get_upload_limits()
    lowered = ext.lower()
    # Constants are stored as both lower- and upper-case variants.
    if lowered in {e.lower() for e in VIDEO_EXTENSIONS}:
        return limits["VIDEO_SIZE"], "视频"
    if lowered in {e.lower() for e in AUDIO_EXTENSIONS}:
        return limits["AUDIO_SIZE"], "音频"
    return limits["DOC_SIZE"], "文档"


def enforce_size_limit(*, ext: str, size_bytes: int) -> None:
    """Raise ``ValueError`` if the file exceeds its category limit."""
    limit_mb, label = get_size_limit_mb_for_ext(ext)
    limit_bytes = limit_mb * 1024 * 1024
    if size_bytes > limit_bytes:
        raise ValueError(
            f"{label}大小超出上限：{size_bytes / 1024 / 1024:.2f} MB > {limit_mb} MB"
        )


def _get_session_owned(
    *, session_id: str, tenant_id: str, dataset_id: str, owner_id: str
) -> UserUploadSession | None:
    """Return the session row owned by the user, or ``None`` (404 at controller)."""
    return db.session.scalar(
        select(UserUploadSession).where(
            UserUploadSession.id == session_id,
            UserUploadSession.tenant_id == tenant_id,
            UserUploadSession.dataset_id == dataset_id,
            UserUploadSession.owner_id == owner_id,
        )
    )


def _list_uploaded_chunk_indexes(*, session_id: str) -> list[int]:
    """Return the sorted list of chunk indexes already on the server."""
    rows = db.session.scalars(
        select(UserUploadChunk.chunk_index)
        .where(UserUploadChunk.session_id == session_id)
        .order_by(UserUploadChunk.chunk_index.asc())
    ).all()
    return [int(r) for r in rows]


def _delete_storage_objects(keys: list[str]) -> None:
    """Best-effort delete of final-file objects (overwritten by a new upload)."""
    for key in keys:
        try:
            storage.delete(key)
        except Exception:
            logger.exception("cleanup: failed to delete stale object %s", key)


def _delete_chunk_storage_objects(*, session_id: str) -> None:
    """Best-effort delete of every temp chunk object for the session.

    Failures are logged and swallowed — the daily cleanup task will
    retry.  DB rows are removed by the caller in the same transaction as
    the session state change so a crash never leaves "row without
    object" or vice versa for long.
    """
    prefix = f"user_uploads_chunks/{session_id}/"
    try:
        keys = storage.scan(prefix, files=True, directories=False)
    except Exception:
        logger.exception("cleanup: failed to scan chunk prefix %s", prefix)
        return
    for key in keys:
        try:
            storage.delete(key)
        except Exception:
            logger.exception("cleanup: failed to delete chunk %s", key)


class UploadSessionService:
    """Resumable chunked upload + direct small-file upload."""

    # ------------------------------------------------------------------
    # Direct (small-file) upload — one shot, no chunks
    # ------------------------------------------------------------------

    @staticmethod
    def save_direct_upload(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
        original_name: str,
        ext: str,
        content: bytes,
        file_hash: str,
        conflict_policy: str = "rename",
    ) -> tuple[UserUploadSession, UserUploadFile]:
        """Persist a small file in one go.

        Creates both the :class:`UserUploadFile` row and a SUCCESS
        :class:`UserUploadSession` row (so the 上传清单 shows the file
        alongside chunked uploads).
        """
        size_bytes = len(content)
        enforce_extension_allowed(ext)
        enforce_size_limit(ext=ext, size_bytes=size_bytes)
        FileManagerService.ensure_folder_allows_upload(
            tenant_id=tenant_id, dataset_id=dataset_id, owner_id=owner_id, folder_id=folder_id
        )
        FileManagerService.ensure_quota(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            incoming_bytes=size_bytes,
        )
        original_name, stale_keys = FileManagerService.resolve_name_conflict(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            folder_id=folder_id,
            name=original_name,
            policy=conflict_policy,
        )

        storage_key = FileManagerService.make_file_storage_key(
            tenant_id=tenant_id, owner_id=owner_id, ext=ext
        )
        storage.save(storage_key, content)

        file_row = UserUploadFile(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            original_name=original_name,
            ext=ext,
            size_bytes=size_bytes,
            storage_key=storage_key,
            folder_id=folder_id,
            file_hash=file_hash,
        )
        db.session.add(file_row)

        session_row = UserUploadSession(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            original_name=original_name,
            ext=ext,
            size_bytes=size_bytes,
            file_hash=file_hash,
            total_chunks=1,
            folder_id=folder_id,
            status=UploadSessionStatus.SUCCESS,
            uploaded_count=1,
            storage_key=storage_key,
        )
        db.session.add(session_row)
        db.session.commit()
        db.session.refresh(file_row)
        db.session.refresh(session_row)
        _delete_storage_objects(stale_keys)
        return session_row, file_row

    # ------------------------------------------------------------------
    # Chunked upload — init / chunk / merge
    # ------------------------------------------------------------------

    @staticmethod
    def init_session(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
        original_name: str,
        ext: str,
        size_bytes: int,
        file_hash: str,
        total_chunks: int,
    ) -> dict[str, Any]:
        """Create or reuse an upload session keyed on ``file_hash``.

        Idempotent: if the same user already has a non-terminal session
        for this ``(file_hash, size_bytes, total_chunks)`` triple, return
        it together with the list of chunk indexes already uploaded.
        This is the entry point the front-end calls *every* time before
        starting (or resuming) a chunked upload.
        """
        if total_chunks <= 0:
            raise ValueError("total_chunks 必须大于 0")
        try:
            enforce_extension_allowed(ext)
            enforce_size_limit(ext=ext, size_bytes=size_bytes)
            FileManagerService.ensure_folder_allows_upload(
                tenant_id=tenant_id, dataset_id=dataset_id, owner_id=owner_id, folder_id=folder_id
            )
            FileManagerService.ensure_quota(
                tenant_id=tenant_id,
                dataset_id=dataset_id,
                owner_id=owner_id,
                incoming_bytes=size_bytes,
            )
        except ValueError as exc:
            # Record the rejected attempt as a FAILED session so the
            # 上传历史 page still shows it (with the reason) instead of the
            # upload silently disappearing from history.
            session_row = UserUploadSession(
                tenant_id=tenant_id,
                dataset_id=dataset_id,
                owner_id=owner_id,
                original_name=original_name,
                ext=ext,
                size_bytes=size_bytes,
                file_hash=file_hash,
                total_chunks=total_chunks,
                folder_id=folder_id,
                status=UploadSessionStatus.FAILED,
                uploaded_count=0,
                error_message=str(exc),
            )
            db.session.add(session_row)
            db.session.commit()
            db.session.refresh(session_row)
            return {
                "session": session_row,
                "uploaded_chunk_indexes": [],
                "resumed": False,
            }

        # Look for an in-flight session for the exact same file.  Terminal
        # states (success / failed / canceled) are ignored — a fresh
        # session is created so the user can re-upload after a failure.
        existing = db.session.scalar(
            select(UserUploadSession)
            .where(
                UserUploadSession.tenant_id == tenant_id,
                UserUploadSession.dataset_id == dataset_id,
                UserUploadSession.owner_id == owner_id,
                UserUploadSession.file_hash == file_hash,
                UserUploadSession.size_bytes == size_bytes,
                UserUploadSession.total_chunks == total_chunks,
                UserUploadSession.status.in_(
                    [
                        UploadSessionStatus.PENDING,
                        UploadSessionStatus.UPLOADING,
                        UploadSessionStatus.PAUSED,
                    ]
                ),
            )
            .order_by(UserUploadSession.created_at.desc())
            .limit(1)
        )
        if existing is not None:
            return {
                "session": existing,
                "uploaded_chunk_indexes": _list_uploaded_chunk_indexes(session_id=existing.id),
                "resumed": True,
            }

        session_row = UserUploadSession(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            original_name=original_name,
            ext=ext,
            size_bytes=size_bytes,
            file_hash=file_hash,
            total_chunks=total_chunks,
            folder_id=folder_id,
            status=UploadSessionStatus.PENDING,
            uploaded_count=0,
        )
        db.session.add(session_row)
        try:
            db.session.commit()
        except IntegrityError:
            # Concurrent init for the same hash — re-read and return the
            # existing row.  The hash index is not unique so this is
            # best-effort; the next init call will simply find the row.
            db.session.rollback()
            return UploadSessionService.init_session(
                tenant_id=tenant_id,
                dataset_id=dataset_id,
                owner_id=owner_id,
                folder_id=folder_id,
                original_name=original_name,
                ext=ext,
                size_bytes=size_bytes,
                file_hash=file_hash,
                total_chunks=total_chunks,
            )
        db.session.refresh(session_row)
        return {
            "session": session_row,
            "uploaded_chunk_indexes": [],
            "resumed": False,
        }

    @staticmethod
    def upload_chunk(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        session_id: str,
        chunk_index: int,
        content: bytes,
    ) -> dict[str, Any]:
        """Persist one chunk and update the session's progress counter.

        Re-uploading the same ``chunk_index`` is treated as a no-op
        success — the client may retry a chunk after a network error
        without knowing whether the server received it.
        """
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        if session_row.status in (
            UploadSessionStatus.SUCCESS,
            UploadSessionStatus.FAILED,
            UploadSessionStatus.CANCELED,
        ):
            raise ValueError(f"上传会话已终止（status={session_row.status}），无法继续上传分片")
        if not (0 <= chunk_index < session_row.total_chunks):
            raise ValueError(
                f"分片序号越界：{chunk_index}（共 {session_row.total_chunks} 片）"
            )

        chunk_key = FileManagerService.make_chunk_storage_key(
            session_id=session_id, chunk_index=chunk_index
        )

        # Skip if the chunk row already exists — storage.write is
        # idempotent for the same key but the DB row is not.
        existing_chunk = db.session.scalar(
            select(UserUploadChunk).where(
                UserUploadChunk.session_id == session_id,
                UserUploadChunk.chunk_index == chunk_index,
            )
        )
        if existing_chunk is not None:
            return {
                "session_id": session_id,
                "chunk_index": chunk_index,
                "uploaded_count": session_row.uploaded_count,
                "total_chunks": session_row.total_chunks,
                "duplicate": True,
            }

        storage.save(chunk_key, content)

        chunk_row = UserUploadChunk(
            session_id=session_id,
            chunk_index=chunk_index,
            chunk_size=len(content),
            chunk_key=chunk_key,
        )
        db.session.add(chunk_row)
        # Move PENDING → UPLOADING on the first chunk.  PAUSED is left
        # alone — the resume endpoint flips it back to UPLOADING.
        if session_row.status == UploadSessionStatus.PENDING:
            session_row.status = UploadSessionStatus.UPLOADING
        session_row.uploaded_count = (session_row.uploaded_count or 0) + 1
        db.session.add(session_row)
        db.session.commit()
        return {
            "session_id": session_id,
            "chunk_index": chunk_index,
            "uploaded_count": session_row.uploaded_count,
            "total_chunks": session_row.total_chunks,
            "duplicate": False,
        }

    @staticmethod
    def merge_chunks(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        session_id: str,
        conflict_policy: str = "rename",
    ) -> UserUploadFile:
        """Concatenate all chunks into the final storage object.

        Validates that every expected chunk is present, streams them in
        index order into a single bytes buffer, writes the final object,
        creates the :class:`UserUploadFile` row, deletes the chunk rows
        and their storage objects, and flips the session to SUCCESS.
        """
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        if session_row.status == UploadSessionStatus.SUCCESS:
            # Idempotent — return the file row created on the first call.
            file_row = db.session.scalar(
                select(UserUploadFile).where(
                    UserUploadFile.storage_key == session_row.storage_key,
                    UserUploadFile.owner_id == owner_id,
                )
            )
            if file_row is not None:
                return file_row
            raise ValueError("会话已合并但文件记录缺失")
        if session_row.status in (UploadSessionStatus.FAILED, UploadSessionStatus.CANCELED):
            raise ValueError(f"上传会话已终止（status={session_row.status}），无法合并")

        chunks = db.session.scalars(
            select(UserUploadChunk)
            .where(UserUploadChunk.session_id == session_id)
            .order_by(UserUploadChunk.chunk_index.asc())
        ).all()
        if len(chunks) != session_row.total_chunks:
            missing = sorted(
                set(range(session_row.total_chunks)) - {c.chunk_index for c in chunks}
            )
            raise ValueError(f"分片不完整，缺少：{missing[:10]}{'...' if len(missing) > 10 else ''}")

        # Re-check quota at merge time — the user may have uploaded other
        # files since init.
        FileManagerService.ensure_quota(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            incoming_bytes=session_row.size_bytes,
        )

        final_key = FileManagerService.make_file_storage_key(
            tenant_id=tenant_id, owner_id=owner_id, ext=session_row.ext
        )

        # Stream-concatenate chunk storage objects into the final object.
        # Chunk sizes are bounded by the front-end (typically 4–16 MB) so
        # assembling the full buffer in memory is acceptable for the
        # configured DOC_SIZE / VIDEO_SIZE / AUDIO_SIZE limits.
        parts: list[bytes] = []
        for chunk in chunks:
            parts.append(storage.load(chunk.chunk_key))
        merged = b"".join(parts)
        if len(merged) != session_row.size_bytes:
            # Size mismatch — the client lied about total size.  Fail
            # loudly so the user re-uploads.
            session_row.status = UploadSessionStatus.FAILED
            session_row.error_message = (
                f"合并后大小 {len(merged)} 与声明大小 {session_row.size_bytes} 不一致"
            )
            db.session.add(session_row)
            db.session.commit()
            raise ValueError(session_row.error_message)
        storage.save(final_key, merged)

        final_name, stale_keys = FileManagerService.resolve_name_conflict(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            folder_id=session_row.folder_id,
            name=session_row.original_name,
            policy=conflict_policy,
        )

        file_row = UserUploadFile(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            original_name=final_name,
            ext=session_row.ext,
            size_bytes=session_row.size_bytes,
            storage_key=final_key,
            folder_id=session_row.folder_id,
            file_hash=session_row.file_hash,
        )
        db.session.add(file_row)

        # Delete chunk rows + flip session in the same transaction.
        db.session.execute(
            delete(UserUploadChunk).where(UserUploadChunk.session_id == session_id)
        )
        session_row.status = UploadSessionStatus.SUCCESS
        session_row.storage_key = final_key
        session_row.original_name = final_name
        session_row.uploaded_count = session_row.total_chunks
        db.session.add(session_row)
        db.session.commit()

        # Best-effort temp storage cleanup *after* the commit.
        _delete_chunk_storage_objects(session_id=session_id)
        _delete_storage_objects(stale_keys)

        db.session.refresh(file_row)
        return file_row

    # ------------------------------------------------------------------
    # Pause / resume / cancel / status
    # ------------------------------------------------------------------

    @staticmethod
    def pause_session(
        *, tenant_id: str, dataset_id: str, owner_id: str, session_id: str
    ) -> UserUploadSession:
        """Mark an in-flight session as PAUSED (chunks kept for resume)."""
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        if session_row.status not in (
            UploadSessionStatus.PENDING,
            UploadSessionStatus.UPLOADING,
        ):
            raise ValueError(f"当前状态 {session_row.status} 不允许暂停")
        session_row.status = UploadSessionStatus.PAUSED
        db.session.add(session_row)
        db.session.commit()
        db.session.refresh(session_row)
        return session_row

    @staticmethod
    def resume_session(
        *, tenant_id: str, dataset_id: str, owner_id: str, session_id: str
    ) -> dict[str, Any]:
        """Resume a PAUSED / FAILED session — returns missing-chunk list."""
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        if session_row.status == UploadSessionStatus.SUCCESS:
            raise ValueError("会话已上传完成，无需续传")
        if session_row.status == UploadSessionStatus.CANCELED:
            raise ValueError("会话已取消，请重新上传")
        if session_row.status in (UploadSessionStatus.PAUSED, UploadSessionStatus.FAILED):
            session_row.status = UploadSessionStatus.UPLOADING
            session_row.error_message = None
            db.session.add(session_row)
            db.session.commit()
            db.session.refresh(session_row)
        return {
            "session": session_row,
            "uploaded_chunk_indexes": _list_uploaded_chunk_indexes(session_id=session_id),
        }

    @staticmethod
    def cancel_session(
        *, tenant_id: str, dataset_id: str, owner_id: str, session_id: str
    ) -> UserUploadSession:
        """Cancel an upload — temp chunks are deleted, session row kept."""
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        if session_row.status == UploadSessionStatus.SUCCESS:
            raise ValueError("会话已完成，不能取消（请删除文件）")
        session_row.status = UploadSessionStatus.CANCELED
        db.session.add(session_row)
        db.session.execute(
            delete(UserUploadChunk).where(UserUploadChunk.session_id == session_id)
        )
        db.session.commit()
        _delete_chunk_storage_objects(session_id=session_id)
        db.session.refresh(session_row)
        return session_row

    @staticmethod
    def fail_session(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        session_id: str,
        error_message: str,
    ) -> UserUploadSession | None:
        """Mark a non-terminal session as FAILED (client-reported error).

        Called by the front-end when the chunk loop or merge fails locally
        so the 上传历史 page reflects the failure instead of the session
        lingering as 排队中/上传中 forever.  Idempotent: terminal sessions
        are returned untouched; unknown sessions return ``None``.
        """
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            return None
        if session_row.status in (
            UploadSessionStatus.SUCCESS,
            UploadSessionStatus.FAILED,
            UploadSessionStatus.CANCELED,
        ):
            return session_row
        session_row.status = UploadSessionStatus.FAILED
        session_row.error_message = (error_message or "上传失败")[:500]
        db.session.add(session_row)
        db.session.commit()
        db.session.refresh(session_row)
        return session_row

    @staticmethod
    def delete_session_record(
        *, tenant_id: str, dataset_id: str, owner_id: str, session_id: str
    ) -> None:
        """Hard-delete a session row from the 上传清单 (terminal states only)."""
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        if session_row.status not in (
            UploadSessionStatus.SUCCESS,
            UploadSessionStatus.FAILED,
            UploadSessionStatus.CANCELED,
        ):
            raise ValueError("请先取消或等待上传完成，再清除记录")
        db.session.delete(session_row)
        db.session.commit()

    @staticmethod
    def get_session_status(
        *, tenant_id: str, dataset_id: str, owner_id: str, session_id: str
    ) -> dict[str, Any]:
        """Return the session plus the list of uploaded chunk indexes."""
        session_row = _get_session_owned(
            session_id=session_id,
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
        )
        if session_row is None:
            raise ValueError("上传会话不存在")
        return {
            "session": session_row,
            "uploaded_chunk_indexes": _list_uploaded_chunk_indexes(session_id=session_id),
        }

    @staticmethod
    def list_sessions(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        status: str | None = None,
        name_keyword: str | None = None,
        page: int = 1,
        limit: int = 20,
    ) -> tuple[list[UserUploadSession], int]:
        """Return the 上传清单 rows for a user, newest first.

        Returns ``(items, total)`` where ``total`` is the full count after
        applying filters (ignoring pagination).
        """
        # Total count — plain query to avoid subquery edge cases across
        # SQLAlchemy versions (func.count over a chained select(...).where(...)
        # is unambiguous and cheaper than wrapping it in a subquery).
        count_query = select(func.count(UserUploadSession.id)).where(
            UserUploadSession.tenant_id == tenant_id,
            UserUploadSession.dataset_id == dataset_id,
            UserUploadSession.owner_id == owner_id,
        )
        if status:
            count_query = count_query.where(UserUploadSession.status == status)
        if name_keyword:
            count_query = count_query.where(UserUploadSession.original_name.ilike(f"%{name_keyword}%"))
        total = db.session.scalar(count_query) or 0

        # Data query — filtered + ordered + sliced
        query = select(UserUploadSession).where(
            UserUploadSession.tenant_id == tenant_id,
            UserUploadSession.dataset_id == dataset_id,
            UserUploadSession.owner_id == owner_id,
        )
        if status:
            query = query.where(UserUploadSession.status == status)
        if name_keyword:
            query = query.where(UserUploadSession.original_name.ilike(f"%{name_keyword}%"))

        query = query.order_by(UserUploadSession.created_at.desc())
        offset = max((page - 1), 0) * limit
        query = query.limit(limit).offset(offset)
        items = list(db.session.scalars(query).all())
        return items, total

    # ------------------------------------------------------------------
    # Orphan cleanup (driven by Celery beat)
    # ------------------------------------------------------------------

    @staticmethod
    def cleanup_orphan_sessions(*, older_than: datetime | None = None) -> dict[str, int]:
        """Sweep sessions stuck in a non-terminal state for > 24 h.

        For each orphan: delete its chunk rows + storage objects and mark
        the session FAILED with a ``error_message='cleanup: orphaned'``.
        Returns counters for observability.
        """
        cutoff = (older_than or datetime.utcnow()) - _ORPHAN_AGE
        orphans = db.session.scalars(
            select(UserUploadSession).where(
                UserUploadSession.status.in_(
                    [
                        UploadSessionStatus.PENDING,
                        UploadSessionStatus.UPLOADING,
                        UploadSessionStatus.PAUSED,
                    ]
                ),
                UserUploadSession.updated_at < cutoff,
            )
        ).all()

        swept_sessions = 0
        swept_chunks = 0
        for orphan in orphans:
            try:
                chunk_count = db.session.scalar(
                    select(func.count(UserUploadChunk.id)).where(
                        UserUploadChunk.session_id == orphan.id
                    )
                ) or 0
                db.session.execute(
                    delete(UserUploadChunk).where(UserUploadChunk.session_id == orphan.id)
                )
                orphan.status = UploadSessionStatus.FAILED
                orphan.error_message = "cleanup: 超过 24 小时未完成，已自动清理"
                db.session.add(orphan)
                db.session.commit()
                _delete_chunk_storage_objects(session_id=orphan.id)
                swept_sessions += 1
                swept_chunks += int(chunk_count)
            except Exception:
                db.session.rollback()
                logger.exception("cleanup: failed to sweep orphan session %s", orphan.id)

        return {"sessions": swept_sessions, "chunks": swept_chunks}
