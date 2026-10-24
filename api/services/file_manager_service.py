"""Folder / file service for the 文档上传管理 feature.

Responsibilities
----------------
- Folder tree CRUD under ``(tenant_id, dataset_id, owner_id)``.
- File listing / rename / delete / storage-key resolution.
- Per-user quota accounting (``sum(size_bytes)`` over
  :class:`UserUploadFile`) checked against the ``uploadcfg/USER_QUOTA``
  code_dictionary row.
- Runtime limits lookup (5 ``uploadcfg`` rows) with a 60s in-process
  cache so hot paths don't hit the DB for every upload attempt.

Per-user isolation
------------------
Every public method takes ``owner_id`` and filters at the SQL level;
callers never see another user's rows.  The controller converts missing
rows to 404.

Storage layout
--------------
Final files live under::

    user_uploads/{tenant_id}/{owner_id}/{file_uuid}.{ext}

Chunks-in-flight live under::

    user_uploads_chunks/{session_id}/{chunk_index:06d}

Both are deleted by the owning service — folders/files by
:meth:`FileManagerService.delete_*`, session chunks by
:meth:`UploadSessionService.cleanup_session` (see
``services/upload_session_service.py``).
"""

import logging
import re
import shutil
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from extensions.ext_database import db
from models.code_dictionary import CodeDictionary
from models.user_upload import UserUploadFile, UserUploadFolder

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# System folder constants
# ---------------------------------------------------------------------------

# Folder ``kind`` values stored on ``user_upload_folders.kind``.
FOLDER_KIND_USER = "user"       # user-created folder (default)
FOLDER_KIND_SYSTEM = "system"   # built-in top-level folder, non-deletable

# Name of the seeded top-level folder created lazily per (user, dataset).
SYSTEM_FOLDER_NAME = "敏感文档库"


# ---------------------------------------------------------------------------
# Limits (uploadcfg code_dictionary rows)
# ---------------------------------------------------------------------------

# Fallback values match the migration seed — used only when the row is
# missing (e.g. tests that skip migrations).  The Settings tab is the
# source of truth for runtime changes.
_DEFAULT_LIMITS: dict[str, int] = {
    "DOC_SIZE": 10,
    "VIDEO_SIZE": 100,
    "AUDIO_SIZE": 50,
    "USER_QUOTA": 5120,
    "CHUNK_THRESHOLD": 16,
}

_cache_ttl_seconds = 60.0
_limits_cache: dict[str, Any] = {"expires_at": 0.0, "values": dict(_DEFAULT_LIMITS)}


# ---------------------------------------------------------------------------
# Processable file types (uploadcfg/ALLOWED_EXTS row)
# ---------------------------------------------------------------------------

# Master list of extensions the detection pipeline can actually process.
# Grouped for the Settings tab UI; the flat set is what upload enforcement
# checks against.  Kept in sync with DOC_MASKING_ALLOWED_EXTENSIONS.
PROCESSABLE_EXTENSION_GROUPS: dict[str, list[str]] = {
    "document": ["docx", "doc", "xlsx", "xls", "pdf", "pptx", "txt", "csv", "html", "htm"],
    "image": ["jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"],
    "audio": ["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "amr"],
    "video": ["mp4", "mov", "m4v", "mkv", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts"],
}

PROCESSABLE_EXTENSIONS: frozenset[str] = frozenset(
    ext for exts in PROCESSABLE_EXTENSION_GROUPS.values() for ext in exts
)

_allowed_exts_cache: dict[str, Any] = {"expires_at": 0.0, "values": set(PROCESSABLE_EXTENSIONS)}

# Extensions whose detection needs extra runtime capabilities on top of the
# checkbox row.  Audio+video go through the SenseVoice ASR pipeline (gated by
# the ``audiodetect`` master toggle + local model dirs, decoded via ffmpeg);
# legacy .doc/.xls need LibreOffice headless conversion.  The upload gate
# mirrors the exact checks the maskers perform at detection time, so a file
# accepted for upload can never later fail with "capability missing".
_AUDIO_VIDEO_EXTS: frozenset[str] = frozenset(
    PROCESSABLE_EXTENSION_GROUPS["audio"] + PROCESSABLE_EXTENSION_GROUPS["video"]
)
_LIBREOFFICE_EXTS: frozenset[str] = frozenset({"doc", "xls"})

_gate_cache: dict[str, Any] = {"expires_at": 0.0, "values": None}


def get_enabled_extensions(*, force_refresh: bool = False) -> set[str]:
    """Return the admin-checked subset from ``uploadcfg/ALLOWED_EXTS``.

    This is **intent only** — it does not account for runtime capability.
    Use :func:`get_allowed_extensions` for the upload gate.  Cached
    in-process for 60s; a missing/malformed row falls back to "all
    processable types enabled".
    """
    now = time.monotonic()
    if not force_refresh and now < _allowed_exts_cache["expires_at"]:
        return set(_allowed_exts_cache["values"])

    values: set[str] = set(PROCESSABLE_EXTENSIONS)
    row = db.session.scalar(
        select(CodeDictionary).where(
            CodeDictionary.code_type == "uploadcfg",
            CodeDictionary.code_level1 == "ALLOWED_EXTS",
            CodeDictionary.code_level2.is_(None),
            CodeDictionary.enabled == True,
        )
    )
    if row is not None and row.code_name:
        parsed = {e.strip().lower() for e in str(row.code_name).split(",") if e.strip()}
        # Drop anything that isn't a known processable type so a hand-edited
        # row can never widen the allow-list beyond what the pipeline handles.
        values = parsed & PROCESSABLE_EXTENSIONS

    _allowed_exts_cache["values"] = values
    _allowed_exts_cache["expires_at"] = now + _cache_ttl_seconds
    return set(values)


def get_gate_status(*, force_refresh: bool = False) -> dict[str, bool]:
    """Probe the runtime capabilities that gate specific extension groups.

    Returns ``{"ffmpeg", "libreoffice", "audio_model"}``.  Probes are cached
    for 60s.  The audio/video model check reuses the masker's own toggle
    loader and model paths, so the gate can never disagree with what the
    detection worker would later do.
    """
    now = time.monotonic()
    if not force_refresh and _gate_cache["values"] is not None and now < _gate_cache["expires_at"]:
        return dict(_gate_cache["values"])

    # ffmpeg — decodes audio, extracts video tracks.
    ffmpeg = shutil.which("ffmpeg") is not None

    # LibreOffice — converts legacy .doc/.xls (soffice resolved exactly like
    # doc_converter._resolve_soffice_path does).
    libreoffice = False
    try:
        from configs import dify_config

        libreoffice = shutil.which(dify_config.DOC_CONVERT_SOFFICE_PATH) is not None
    except Exception:
        logger.warning("gate probe: failed to resolve DOC_CONVERT_SOFFICE_PATH", exc_info=True)

    # SenseVoiceSmall + fsmn-vad local model dirs, behind the audiodetect toggle.
    audio_model = False
    try:
        from internal.audio_mask.masker import (
            SENSEVOICE_MODEL_PATH,
            VAD_MODEL_PATH,
            load_audio_detect_enabled,
        )

        audio_model = (
            load_audio_detect_enabled()
            and Path(SENSEVOICE_MODEL_PATH).exists()
            and Path(VAD_MODEL_PATH).exists()
        )
    except Exception:
        logger.warning("gate probe: failed to evaluate audio detection readiness", exc_info=True)

    values = {"ffmpeg": ffmpeg, "libreoffice": libreoffice, "audio_model": audio_model}
    _gate_cache["values"] = values
    _gate_cache["expires_at"] = now + _cache_ttl_seconds
    return dict(values)


def _ext_gated(ext: str, gates: dict[str, bool]) -> bool:
    """True when ``ext`` passes its runtime-capability gate."""
    ext = ext.lower()
    if ext in _AUDIO_VIDEO_EXTS:
        return gates["audio_model"] and gates["ffmpeg"]
    if ext in _LIBREOFFICE_EXTS:
        return gates["libreoffice"]
    return True


def get_allowed_extensions(*, force_refresh: bool = False) -> set[str]:
    """Return the **effective** uploadable subset of processable extensions.

    Effective = admin-checked row (:func:`get_enabled_extensions`) ∩ runtime
    capability (:func:`get_gate_status`).  Both layers are cached for 60s.
    """
    enabled = get_enabled_extensions(force_refresh=force_refresh)
    gates = get_gate_status(force_refresh=force_refresh)
    return {e for e in enabled if _ext_gated(e, gates)}


def update_allowed_extensions(exts: list[str]) -> set[str]:
    """Persist the admin-checked subset; returns the fresh intent set.

    Unknown extensions are silently dropped — the allow-list can never
    exceed :data:`PROCESSABLE_EXTENSIONS`.  Note the return value is the
    stored **intent**; the upload gate additionally intersects with runtime
    capability (see :func:`get_allowed_extensions`).
    """
    cleaned = sorted({e.strip().lower() for e in exts if e.strip()} & PROCESSABLE_EXTENSIONS)
    row = db.session.scalar(
        select(CodeDictionary).where(
            CodeDictionary.code_type == "uploadcfg",
            CodeDictionary.code_level1 == "ALLOWED_EXTS",
            CodeDictionary.code_level2.is_(None),
        )
    )
    if row is not None:
        row.code_name = ",".join(cleaned)
        db.session.add(row)
        db.session.commit()
    get_enabled_extensions(force_refresh=True)
    get_gate_status(force_refresh=True)
    return get_enabled_extensions()


def enforce_extension_allowed(ext: str) -> None:
    """Raise ``ValueError`` when ``ext`` may not be uploaded right now."""
    ext = ext.lower()
    if ext not in get_enabled_extensions():
        raise ValueError(f"文件类型 .{ext} 未在「可处理文件类型」中勾选，已拒绝上传")
    gates = get_gate_status()
    if not _ext_gated(ext, gates):
        if ext in _AUDIO_VIDEO_EXTS:
            reason = "需开启「音频检测模型」开关、部署 SenseVoiceSmall 模型并安装 ffmpeg"
        else:
            reason = "需安装 LibreOffice（或配置 DOC_CONVERT_SOFFICE_PATH）以转换旧格式"
        raise ValueError(f"文件类型 .{ext} 的检测依赖未就绪（{reason}），已拒绝上传")


def get_upload_limits(*, force_refresh: bool = False) -> dict[str, int]:
    """Return the five upload limits keyed by ``code_level1``.

    Reads ``code_type='uploadcfg'`` rows from ``code_dictionary`` and
    caches them in-process for 60s.  Malformed ``code_name`` values fall
    back to the default for that key and log a warning.
    """
    now = time.monotonic()
    if not force_refresh and now < _limits_cache["expires_at"]:
        return dict(_limits_cache["values"])

    values = dict(_DEFAULT_LIMITS)
    rows = db.session.scalars(
        select(CodeDictionary).where(
            CodeDictionary.code_type == "uploadcfg",
            CodeDictionary.enabled == True,
        )
    ).all()
    for row in rows:
        if row.code_level1 not in values:
            continue
        try:
            values[row.code_level1] = int(str(row.code_name).strip())
        except (TypeError, ValueError):
            logger.warning(
                "uploadcfg row %s has non-integer code_name %r; using default %d",
                row.code_level1,
                row.code_name,
                values[row.code_level1],
            )

    _limits_cache["values"] = values
    _limits_cache["expires_at"] = now + _cache_ttl_seconds
    return dict(values)


def update_upload_limits(updates: dict[str, int]) -> dict[str, int]:
    """Persist new values for the five uploadcfg rows.

    ``updates`` keys must be a subset of ``_DEFAULT_LIMITS``.  Unknown
    keys are silently ignored; missing keys keep their current value.
    Invalidates the in-process cache so subsequent reads see the new
    values immediately.
    """
    for key, value in updates.items():
        if key not in _DEFAULT_LIMITS:
            continue
        row = db.session.scalar(
            select(CodeDictionary).where(
                CodeDictionary.code_type == "uploadcfg",
                CodeDictionary.code_level1 == key,
                CodeDictionary.code_level2.is_(None),
            )
        )
        if row is None:
            continue
        row.code_name = str(int(value))
        db.session.add(row)
    db.session.commit()
    return get_upload_limits(force_refresh=True)


# ---------------------------------------------------------------------------
# Folder / file service
# ---------------------------------------------------------------------------


# Chars that would break the storage key path or the UI tree.  ``/`` and
# ``\\`` are obvious; we also strip control chars and leading dots so a
# folder named ``..`` can't traverse the storage prefix.
_INVALID_NAME_CHARS = re.compile(r"[/\\\x00-\x1f]")
_RESERVED_NAMES = {".", ".."}


def _validate_folder_name(name: str) -> str:
    """Return the trimmed name or raise ``ValueError``."""
    cleaned = name.strip()
    if not cleaned:
        raise ValueError("文件夹名称不能为空")
    if cleaned in _RESERVED_NAMES:
        raise ValueError("文件夹名称不能为 . 或 ..")
    if _INVALID_NAME_CHARS.search(cleaned):
        raise ValueError("文件夹名称不能包含 / \\ 或控制字符")
    if len(cleaned) > 255:
        raise ValueError("文件夹名称过长（最多 255 字符）")
    return cleaned


@dataclass(frozen=True)
class FolderNode:
    """One node in the folder tree returned to the frontend."""

    id: str
    parent_id: str | None
    name: str
    is_system: bool
    file_count: int
    total_bytes: int
    children: list["FolderNode"]


class FileManagerService:
    """Folder tree and file CRUD, scoped per user."""

    # ------------------------------------------------------------------
    # Folder operations
    # ------------------------------------------------------------------

    @staticmethod
    def _ensure_system_folder(*, tenant_id: str, dataset_id: str, owner_id: str) -> None:
        """Idempotently seed one system top-level folder per (user, dataset).

        Called by :meth:`list_folder_tree` before building the tree so every
        logged-in user sees their own 敏感文档库 without a one-off migration
        that would need to scan all existing users.
        """
        with Session(db.engine, expire_on_commit=False) as session:
            existing = session.scalar(
                select(UserUploadFolder).where(
                    UserUploadFolder.tenant_id == tenant_id,
                    UserUploadFolder.dataset_id == dataset_id,
                    UserUploadFolder.owner_id == owner_id,
                    UserUploadFolder.kind == FOLDER_KIND_SYSTEM,
                    UserUploadFolder.parent_id.is_(None),
                )
            )
            if existing is not None:
                return
            # Race: another concurrent request may have inserted in the mean
            # time.  PostIntegrityError is fine — the next tree read will see
            # it.  We keep the insert as-is and let the SELECT above win on
            # the retry path.
            session.add(
                UserUploadFolder(
                    tenant_id=tenant_id,
                    dataset_id=dataset_id,
                    owner_id=owner_id,
                    name=SYSTEM_FOLDER_NAME,
                    kind=FOLDER_KIND_SYSTEM,
                    parent_id=None,
                )
            )
            try:
                session.commit()
            except Exception:
                session.rollback()

    @staticmethod
    def list_folder_tree(*, tenant_id: str, dataset_id: str, owner_id: str) -> list[FolderNode]:
        """Return the user's full folder tree as nested :class:`FolderNode`.

        Each node carries a recursive ``file_count`` and ``total_bytes``
        so the UI can show per-folder usage without a second query.  The
        root-level folders (``parent_id IS NULL``) are the top-level
        children of the returned list.  The built-in 敏感文档库 folder
        (``kind=system``) is lazily created on first access so the tree
        always has at least one system-rooted subtree.
        """
        FileManagerService._ensure_system_folder(
            tenant_id=tenant_id, dataset_id=dataset_id, owner_id=owner_id
        )

        with Session(db.engine, expire_on_commit=False) as session:
            folder_rows = session.scalars(
                select(UserUploadFolder)
                .where(
                    UserUploadFolder.tenant_id == tenant_id,
                    UserUploadFolder.dataset_id == dataset_id,
                    UserUploadFolder.owner_id == owner_id,
                )
                .order_by(UserUploadFolder.name.asc())
            ).all()

            # Aggregate per-folder file stats in one GROUP BY query.
            stats_rows = session.execute(
                select(
                    UserUploadFile.folder_id,
                    func.count(UserUploadFile.id).label("cnt"),
                    func.coalesce(func.sum(UserUploadFile.size_bytes), 0).label("bytes"),
                )
                .where(
                    UserUploadFile.tenant_id == tenant_id,
                    UserUploadFile.dataset_id == dataset_id,
                    UserUploadFile.owner_id == owner_id,
                )
                .group_by(UserUploadFile.folder_id)
            ).all()
            stats_by_folder: dict[str | None, tuple[int, int]] = {
                row.folder_id: (int(row.cnt), int(row.bytes)) for row in stats_rows
            }

        nodes: dict[str, FolderNode] = {}
        children_map: dict[str | None, list[FolderNode]] = {}
        for row in folder_rows:
            file_count, total_bytes = stats_by_folder.get(row.id, (0, 0))
            node = FolderNode(
                id=row.id,
                parent_id=row.parent_id,
                name=row.name,
                is_system=row.kind == FOLDER_KIND_SYSTEM,
                file_count=file_count,
                total_bytes=total_bytes,
                children=[],
            )
            nodes[row.id] = node
            children_map.setdefault(row.parent_id, []).append(node)

        def build(node: FolderNode) -> FolderNode:
            kids = [build(child) for child in children_map.get(node.id, [])]
            return FolderNode(
                id=node.id,
                parent_id=node.parent_id,
                name=node.name,
                is_system=node.is_system,
                file_count=node.file_count,
                total_bytes=node.total_bytes,
                children=kids,
            )

        return [build(root) for root in children_map.get(None, [])]

    @staticmethod
    def get_summary(
        *, tenant_id: str, dataset_id: str, owner_id: str
    ) -> dict[str, int]:
        """Return ``file_count`` and ``folder_count`` for the current user.

        Aggregates across *all* folders the user owns under the given
        dataset (not just the currently-selected one).
        """
        with Session(db.engine, expire_on_commit=False) as session:
            folder_count = session.scalar(
                select(func.count(UserUploadFolder.id)).where(
                    UserUploadFolder.tenant_id == tenant_id,
                    UserUploadFolder.dataset_id == dataset_id,
                    UserUploadFolder.owner_id == owner_id,
                )
            ) or 0
            file_count = session.scalar(
                select(func.count(UserUploadFile.id)).where(
                    UserUploadFile.tenant_id == tenant_id,
                    UserUploadFile.dataset_id == dataset_id,
                    UserUploadFile.owner_id == owner_id,
                )
            ) or 0
        return {"file_count": int(file_count), "folder_count": int(folder_count)}

    @staticmethod
    def create_folder(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        parent_id: str | None,
        name: str,
    ) -> UserUploadFolder:
        """Create a folder; raises ``ValueError`` on duplicate sibling name."""
        cleaned = _validate_folder_name(name)

        if parent_id is not None:
            parent = db.session.scalar(
                select(UserUploadFolder).where(
                    UserUploadFolder.id == parent_id,
                    UserUploadFolder.tenant_id == tenant_id,
                    UserUploadFolder.dataset_id == dataset_id,
                    UserUploadFolder.owner_id == owner_id,
                )
            )
            if parent is None:
                raise ValueError("父文件夹不存在")

        # PostgreSQL treats NULLs as distinct under UNIQUE, so the
        # duplicate-sibling check must happen in application code.
        sibling_query = select(UserUploadFolder).where(
            UserUploadFolder.tenant_id == tenant_id,
            UserUploadFolder.dataset_id == dataset_id,
            UserUploadFolder.owner_id == owner_id,
            UserUploadFolder.name == cleaned,
        )
        if parent_id is None:
            sibling_query = sibling_query.where(UserUploadFolder.parent_id.is_(None))
        else:
            sibling_query = sibling_query.where(UserUploadFolder.parent_id == parent_id)
        if db.session.scalar(sibling_query) is not None:
            raise ValueError(f"同名文件夹已存在：{cleaned}")

        folder = UserUploadFolder(
            tenant_id=tenant_id,
            dataset_id=dataset_id,
            owner_id=owner_id,
            name=cleaned,
            parent_id=parent_id,
        )
        db.session.add(folder)
        db.session.commit()
        return folder

    @staticmethod
    def rename_folder(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str,
        new_name: str,
    ) -> UserUploadFolder:
        """Rename a folder; raises ``ValueError`` if not found or duplicate."""
        cleaned = _validate_folder_name(new_name)

        folder = db.session.scalar(
            select(UserUploadFolder).where(
                UserUploadFolder.id == folder_id,
                UserUploadFolder.tenant_id == tenant_id,
                UserUploadFolder.dataset_id == dataset_id,
                UserUploadFolder.owner_id == owner_id,
            )
        )
        if folder is None:
            raise ValueError("文件夹不存在")

        if folder.kind == FOLDER_KIND_SYSTEM:
            raise ValueError("系统内置目录不可重命名")

        sibling_query = select(UserUploadFolder).where(
            UserUploadFolder.tenant_id == tenant_id,
            UserUploadFolder.dataset_id == dataset_id,
            UserUploadFolder.owner_id == owner_id,
            UserUploadFolder.name == cleaned,
            UserUploadFolder.id != folder_id,
        )
        if folder.parent_id is None:
            sibling_query = sibling_query.where(UserUploadFolder.parent_id.is_(None))
        else:
            sibling_query = sibling_query.where(UserUploadFolder.parent_id == folder.parent_id)
        if db.session.scalar(sibling_query) is not None:
            raise ValueError(f"同名文件夹已存在：{cleaned}")

        folder.name = cleaned
        db.session.add(folder)
        db.session.commit()
        return folder

    @staticmethod
    def delete_folder(*, tenant_id: str, dataset_id: str, owner_id: str, folder_id: str) -> None:
        """Delete an empty folder; raises ``ValueError`` if not empty or missing."""
        folder = db.session.scalar(
            select(UserUploadFolder).where(
                UserUploadFolder.id == folder_id,
                UserUploadFolder.tenant_id == tenant_id,
                UserUploadFolder.dataset_id == dataset_id,
                UserUploadFolder.owner_id == owner_id,
            )
        )
        if folder is None:
            raise ValueError("文件夹不存在")

        if folder.kind == FOLDER_KIND_SYSTEM:
            raise ValueError("系统内置目录不可删除")

        child_count = db.session.scalar(
            select(func.count(UserUploadFolder.id)).where(UserUploadFolder.parent_id == folder_id)
        )
        if child_count and child_count > 0:
            raise ValueError("请先删除子文件夹")

        file_count = db.session.scalar(
            select(func.count(UserUploadFile.id)).where(UserUploadFile.folder_id == folder_id)
        )
        if file_count and file_count > 0:
            raise ValueError("文件夹不为空，无法删除")

        db.session.delete(folder)
        db.session.commit()

    @staticmethod
    def ensure_folder_path(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        parent_id: str | None,
        path_parts: list[str],
    ) -> UserUploadFolder:
        """Walk-or-create ``path_parts`` under ``parent_id`` and return the deepest folder.

        Used by the directory-upload flow to mirror the local sub-folder tree
        server-side.  Segments that already exist are reused; missing ones are
        created.  All segments must pass :func:`_validate_folder_name`.
        """
        if not path_parts:
            raise ValueError("path_parts 不能为空")
        # Validate every segment up-front so a later failure doesn't leave
        # partial folders behind.
        for segment in path_parts:
            _validate_folder_name(segment)

        current_parent = parent_id
        with Session(db.engine, expire_on_commit=False) as session:
            for segment in path_parts:
                parent_clause = (
                    UserUploadFolder.parent_id.is_(current_parent)
                    if current_parent is None
                    else UserUploadFolder.parent_id == current_parent
                )
                existing = session.scalar(
                    select(UserUploadFolder).where(
                        UserUploadFolder.tenant_id == tenant_id,
                        UserUploadFolder.dataset_id == dataset_id,
                        UserUploadFolder.owner_id == owner_id,
                        parent_clause,
                        UserUploadFolder.name == segment,
                    )
                )
                if existing is not None:
                    current_parent = existing.id
                    continue
                new_folder = UserUploadFolder(
                    tenant_id=tenant_id,
                    dataset_id=dataset_id,
                    owner_id=owner_id,
                    name=segment,
                    parent_id=current_parent,
                )
                session.add(new_folder)
                try:
                    session.commit()
                except Exception:
                    # Another concurrent request may have created the same
                    # sibling between our SELECT and INSERT.  Re-read once; if
                    # it exists, we accept it; otherwise re-raise.
                    session.rollback()
                    existing = session.scalar(
                        select(UserUploadFolder).where(
                            UserUploadFolder.tenant_id == tenant_id,
                            UserUploadFolder.dataset_id == dataset_id,
                            UserUploadFolder.owner_id == owner_id,
                            parent_clause,
                            UserUploadFolder.name == segment,
                        )
                    )
                    if existing is None:
                        raise
                    current_parent = existing.id
                    continue
                current_parent = new_folder.id

            deepest = session.scalar(
                select(UserUploadFolder).where(UserUploadFolder.id == current_parent)
            )
            if deepest is None:
                # Shouldn't happen — we just created or resolved it above.
                raise ValueError(f"路径不存在：{'/'.join(path_parts)}")
            return deepest

    # ------------------------------------------------------------------
    # File operations
    # ------------------------------------------------------------------

    # Whitelist of sortable columns; everything else falls back to the
    # default (newest first) so a malformed query string can't trigger
    # arbitrary ORDER BY clauses.
    _ALLOWED_SORT_BY = frozenset({"original_name", "size_bytes", "created_at", "updated_at"})

    @staticmethod
    def list_files(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
        sort_by: str = "created_at",
        sort_dir: str = "desc",
    ) -> list[UserUploadFile]:
        """Return files directly under ``folder_id`` (NULL = root).

        ``sort_by`` must be one of :attr:`_ALLOWED_SORT_BY`; unknown values
        fall back to ``created_at``.  ``sort_dir`` is ``asc`` or ``desc``
        (default ``desc``).
        """
        query = select(UserUploadFile).where(
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.owner_id == owner_id,
        )
        if folder_id is None:
            query = query.where(UserUploadFile.folder_id.is_(None))
        else:
            query = query.where(UserUploadFile.folder_id == folder_id)

        column_name = sort_by if sort_by in FileManagerService._ALLOWED_SORT_BY else "created_at"
        column = getattr(UserUploadFile, column_name)
        if sort_dir == "asc":
            query = query.order_by(column.asc())
        else:
            query = query.order_by(column.desc())
        return list(db.session.scalars(query).all())

    @staticmethod
    def get_file(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        file_id: str,
    ) -> UserUploadFile | None:
        """Return one file row owned by the user, or ``None``."""
        return db.session.scalar(
            select(UserUploadFile).where(
                UserUploadFile.id == file_id,
                UserUploadFile.tenant_id == tenant_id,
                UserUploadFile.dataset_id == dataset_id,
                UserUploadFile.owner_id == owner_id,
            )
        )

    @staticmethod
    def delete_files(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        file_ids: list[str],
    ) -> tuple[int, list[str]]:
        """Delete the given files owned by the user.

        Returns ``(deleted_count, deleted_storage_keys)`` so the caller can
        remove the corresponding storage objects after the DB commit.
        Files not owned by the user are silently skipped — the response
        count reflects only rows actually deleted.
        """
        if not file_ids:
            return 0, []
        rows = db.session.scalars(
            select(UserUploadFile).where(
                UserUploadFile.id.in_(file_ids),
                UserUploadFile.tenant_id == tenant_id,
                UserUploadFile.dataset_id == dataset_id,
                UserUploadFile.owner_id == owner_id,
            )
        ).all()
        storage_keys = [row.storage_key for row in rows]
        for row in rows:
            db.session.delete(row)
        db.session.commit()
        return len(rows), storage_keys

    # ------------------------------------------------------------------
    # Quota
    # ------------------------------------------------------------------

    @staticmethod
    def get_quota_usage(*, tenant_id: str, dataset_id: str, owner_id: str) -> dict[str, int]:
        """Return ``{used_bytes, total_bytes, remaining_bytes}`` for the user."""
        used = db.session.scalar(
            select(func.coalesce(func.sum(UserUploadFile.size_bytes), 0)).where(
                UserUploadFile.tenant_id == tenant_id,
                UserUploadFile.dataset_id == dataset_id,
                UserUploadFile.owner_id == owner_id,
            )
        ) or 0
        used_bytes = int(used)

        limits = get_upload_limits()
        total_bytes = limits["USER_QUOTA"] * 1024 * 1024
        return {
            "used_bytes": used_bytes,
            "total_bytes": total_bytes,
            "remaining_bytes": max(0, total_bytes - used_bytes),
        }

    @staticmethod
    def ensure_quota(*, tenant_id: str, dataset_id: str, owner_id: str, incoming_bytes: int) -> None:
        """Raise ``ValueError`` if the incoming file would exceed the quota."""
        usage = FileManagerService.get_quota_usage(
            tenant_id=tenant_id, dataset_id=dataset_id, owner_id=owner_id
        )
        if incoming_bytes > usage["remaining_bytes"]:
            raise ValueError(
                f"超出单用户总配额：已用 {usage['used_bytes']} 字节，"
                f"上限 {usage['total_bytes']} 字节，本次上传 {incoming_bytes} 字节"
            )

    # ------------------------------------------------------------------
    # Storage-key helpers
    # ------------------------------------------------------------------

    @staticmethod
    def make_file_storage_key(*, tenant_id: str, owner_id: str, ext: str) -> str:
        """Return the final storage key for a new file.

        Format: ``user_uploads/{tenant_id}/{owner_id}/{uuid}.{ext}``.
        The ``owner_id`` segment (not the human-readable username) keeps
        keys stable across renames and avoids any character-set issues.
        """
        return f"user_uploads/{tenant_id}/{owner_id}/{uuid.uuid4()}.{ext}"

    @staticmethod
    def make_chunk_storage_key(*, session_id: str, chunk_index: int) -> str:
        """Return the temporary storage key for one chunk of a session."""
        return f"user_uploads_chunks/{session_id}/{chunk_index:06d}"
