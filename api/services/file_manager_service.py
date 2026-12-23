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
import os
import re
import shutil
import time
import uuid
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from extensions.ext_database import db
from models.code_dictionary import CodeDictionary
from models.dataset import Document
from models.doc_masking_task import DocMaskingTask, DocMaskingTaskFile, DocMaskingTaskFileStatus
from models.model import UploadFile
from models.user_upload import UserUploadFile, UserUploadFolder

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# System folder constants
# ---------------------------------------------------------------------------

# Folder ``kind`` values stored on ``user_upload_folders.kind``.
FOLDER_KIND_USER = "user"             # user-created folder (default)
FOLDER_KIND_SYSTEM = "system"         # 01 敏感文档（用户库） — upload target, allows sub-folders
FOLDER_KIND_SYSTEM_QUICK = "system_quick"    # 02 速检文档（系统库） — system-synced only
FOLDER_KIND_SYSTEM_MASKED = "system_masked"  # 03 脱敏后文档（系统库） — system-synced only

# The two restricted system libraries (速检/脱敏): files are synced in by the
# pipeline, so neither manual uploads nor sub-folder creation is allowed.
# The kind=system library (01) stays a normal upload target.
RESTRICTED_SYSTEM_KINDS = frozenset({FOLDER_KIND_SYSTEM_QUICK, FOLDER_KIND_SYSTEM_MASKED})

# Seeded top-level folders created lazily per (user, dataset), keyed by kind.
SYSTEM_FOLDER_NAMES: dict[str, str] = {
    FOLDER_KIND_SYSTEM: "01 敏感文档（用户库）",
    FOLDER_KIND_SYSTEM_QUICK: "02 速检文档（系统库）",
    FOLDER_KIND_SYSTEM_MASKED: "03 脱敏后文档（系统库）",
}

# Virtual file-id prefixes used by the two system libraries.  Files shown in
# 02/03 are NOT ``user_upload_files`` rows — they are read-time projections
# of dataset documents (02) and doc-masking outputs (03).  The prefixes keep
# their ids unambiguous against real user_upload_files UUIDs so the
# download/preview routes can resolve the underlying storage object.
DATASET_DOC_ID_PREFIX = "ds-"   # 02 速检文档（系统库）→ documents + upload_files
MASKED_FILE_ID_PREFIX = "msk-"  # 03 脱敏后文档（系统库）→ doc_masking_task_files

# 文档库文件标识：``filemanager://<file_id>/<original_name>``。脱敏任务文件
# 用这个字符串路径关联源文件（没有外键级联），删除源文件时按此前缀反查。
# 与 delete_audit_service / doc_masking_tasks 中的同名常量保持一致（service
# 层不 import controller）。
LIBRARY_FILE_PREFIX = "filemanager://"

# ``source`` markers serialized on file rows.  The frontend hides the
# selection checkbox and delete action for anything other than 'user'
# (system-library content is read-only: delete it where it originates).
FILE_SOURCE_USER = "user"
FILE_SOURCE_DATASET = "dataset"
FILE_SOURCE_MASKED = "masked"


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
    "document": ["docx", "doc", "xlsx", "xls", "pdf", "pptx", "txt", "csv", "html", "htm", "xml", "js", "css"],
    "image": ["jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"],
    "audio": ["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "amr"],
    "video": ["mp4", "mov", "m4v", "mkv", "avi", "webm", "flv", "wmv", "mpg", "mpeg", "ts"],
}

PROCESSABLE_EXTENSIONS: frozenset[str] = frozenset(
    ext for exts in PROCESSABLE_EXTENSION_GROUPS.values() for ext in exts
)

# Same-name handling when a file lands in a folder that already has one with
# the same name: ``reject`` fails the upload, ``overwrite`` replaces the old
# file, ``rename`` appends `` (1)``, `` (2)`` …  Chosen by the user in the
# upload conflict dialog; ``rename`` is the safe default.
CONFLICT_POLICIES: frozenset[str] = frozenset({"reject", "overwrite", "rename"})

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
            get_sensevoice_model_path,
            get_vad_model_path,
            load_audio_detect_enabled,
        )

        audio_model = (
            load_audio_detect_enabled()
            and Path(get_sensevoice_model_path()).exists()
            and Path(get_vad_model_path()).exists()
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


def normalize_double_suffix_ext(filename: str, fallback_ext: str) -> str:
    """Return the real extension when the browser has stamped a trailing
    download marker onto the file name (``foo.js.下载`` / ``bar.js.download``).

    Only ``.js`` is normalised right now — keeps the rule tight so legitimate
    double extensions elsewhere are untouched.  Extend the ``if`` list when
    another suffix hits the same Chrome/Edge rename behaviour.

    Args:
        filename: ``original_name`` from the upload request — the full file
            name the user picked in their OS file picker.
        fallback_ext: extension derived via ``os.path.splitext`` or supplied
            by the front-end, used verbatim when the filename doesn't match a
            known double-suffix pattern.
    """
    if ".js." in filename.lower():
        return "js"
    return fallback_ext.lower()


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
    kind: str
    is_system: bool
    file_count: int
    total_bytes: int
    children: list["FolderNode"]


@dataclass(frozen=True)
class LibraryFileRow:
    """Virtual file row displayed inside a system library (02/03).

    Attribute names mirror :class:`UserUploadFile` so the controller's
    serializer handles both interchangeably; ``source`` distinguishes the
    virtual rows ('dataset' / 'masked') from real uploads ('user').  The
    bytes of these rows count into the per-user quota even though no
    ``user_upload_files`` row exists for them.
    """

    id: str
    folder_id: str | None
    original_name: str
    ext: str
    size_bytes: int
    file_hash: str | None
    created_at: datetime | None
    updated_at: datetime | None
    source: str


def _recount_masking_tasks(task_ids: set[str]) -> None:
    """Recompute the three per-task counters after masked rows were deleted.

    Mirrors ``doc_masking_tasks._recount_task_files`` (same口径: total = all
    rows, completed = MASKED, failed = FAILED).  Task rows themselves are
    kept: a task emptied by the deletion just shows 0 files in the task list.
    Caller owns the transaction/commit.
    """
    if not task_ids:
        return

    def count_by_task(status: str | None = None) -> dict[str, int]:
        stmt = (
            select(DocMaskingTaskFile.task_id, func.count(DocMaskingTaskFile.id))
            .where(DocMaskingTaskFile.task_id.in_(task_ids))
            .group_by(DocMaskingTaskFile.task_id)
        )
        if status is not None:
            stmt = stmt.where(DocMaskingTaskFile.status == status)
        return {task_id: int(cnt) for task_id, cnt in db.session.execute(stmt).all()}

    total_by_task = count_by_task()
    completed_by_task = count_by_task(DocMaskingTaskFileStatus.MASKED)
    failed_by_task = count_by_task(DocMaskingTaskFileStatus.FAILED)
    for task_id in task_ids:
        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(DocMaskingTask.id == task_id)
            .values(
                total_files=total_by_task.get(task_id, 0),
                completed_files=completed_by_task.get(task_id, 0),
                failed_files=failed_by_task.get(task_id, 0),
            )
        )


class FileManagerService:
    """Folder tree and file CRUD, scoped per user."""

    # ------------------------------------------------------------------
    # Folder operations
    # ------------------------------------------------------------------

    @staticmethod
    def _ensure_system_folder(*, tenant_id: str, dataset_id: str, owner_id: str) -> None:
        """Idempotently seed the three system top-level folders per (user, dataset).

        Called by :meth:`list_folder_tree` before building the tree so every
        logged-in user sees their own 01/02/03 libraries without a one-off
        migration that would need to scan all existing users.  Each kind is
        checked (and inserted) independently, so pre-existing ``kind=system``
        rows — including legacy rows renamed by the ops SQL script — satisfy
        the 01 check and only missing kinds get created.

        Race note: a concurrent request may insert the same kind in the mean
        time.  IntegrityError on commit is fine — the next tree read will see
        the row; we keep the insert as-is and let the SELECT above win on the
        retry path.
        """
        with Session(db.engine, expire_on_commit=False) as session:
            existing_kinds = set(
                session.scalars(
                    select(UserUploadFolder.kind).where(
                        UserUploadFolder.tenant_id == tenant_id,
                        UserUploadFolder.dataset_id == dataset_id,
                        UserUploadFolder.owner_id == owner_id,
                        UserUploadFolder.kind != FOLDER_KIND_USER,
                        UserUploadFolder.parent_id.is_(None),
                    )
                )
            )
            for kind, name in SYSTEM_FOLDER_NAMES.items():
                if kind in existing_kinds:
                    continue
                session.add(
                    UserUploadFolder(
                        tenant_id=tenant_id,
                        dataset_id=dataset_id,
                        owner_id=owner_id,
                        name=name,
                        kind=kind,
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
        children of the returned list.  The three built-in system
        libraries (``kind`` = system / system_quick / system_masked,
        names 01/02/03) are lazily created on first access so the tree
        always has the system-rooted subtrees.  ``name`` ordering puts
        the numbered 01/02/03 libraries first.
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

        # The 02/03 system libraries list read-time virtual content (dataset
        # documents / masking outputs — see list_files), so their tree
        # aggregates must count that content too, otherwise the tree would
        # show "0 files" next to a populated list.
        quick_rows = FileManagerService._list_dataset_document_files(
            tenant_id=tenant_id, dataset_id=dataset_id
        )
        masked_rows = FileManagerService._list_masked_output_files(
            tenant_id=tenant_id, dataset_id=dataset_id
        )
        virtual_stats: dict[str, tuple[int, int]] = {
            FOLDER_KIND_SYSTEM_QUICK: (
                len(quick_rows),
                sum(row.size_bytes for row in quick_rows),
            ),
            FOLDER_KIND_SYSTEM_MASKED: (
                len(masked_rows),
                sum(row.size_bytes for row in masked_rows),
            ),
        }

        nodes: dict[str, FolderNode] = {}
        children_map: dict[str | None, list[FolderNode]] = {}
        for row in folder_rows:
            file_count, total_bytes = stats_by_folder.get(row.id, (0, 0))
            virtual_count, virtual_bytes = virtual_stats.get(row.kind, (0, 0))
            file_count += virtual_count
            total_bytes += virtual_bytes
            node = FolderNode(
                id=row.id,
                parent_id=row.parent_id,
                name=row.name,
                kind=row.kind,
                is_system=row.kind != FOLDER_KIND_USER,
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
                kind=node.kind,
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
        """Create a folder; raises ``ValueError`` on duplicate sibling name
        or when the parent is a restricted system library (02/03)."""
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
            if parent.kind in RESTRICTED_SYSTEM_KINDS:
                raise ValueError("该目录为系统库，不允许创建子目录")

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

        # All three system libraries (kind != user) are rename-locked.
        if folder.kind != FOLDER_KIND_USER:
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

        # All three system libraries (kind != user) are delete-locked.
        if folder.kind != FOLDER_KIND_USER:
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
        Raises ``ValueError`` when ``parent_id`` points at a restricted
        system library (02/03) — those never receive user-created children.
        """
        if not path_parts:
            raise ValueError("path_parts 不能为空")
        # Validate every segment up-front so a later failure doesn't leave
        # partial folders behind.
        for segment in path_parts:
            _validate_folder_name(segment)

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
            if parent.kind in RESTRICTED_SYSTEM_KINDS:
                raise ValueError("该目录为系统库，不允许创建子目录")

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
    # Upload-target guard
    # ------------------------------------------------------------------

    @staticmethod
    def ensure_folder_allows_upload(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
    ) -> None:
        """Reject manual uploads into the restricted system libraries (02/03).

        ``folder_id=None`` (root) and the 01 用户库 accept uploads; the 速检 /
        脱敏 libraries are populated only by the pipeline.  Raises
        ``ValueError`` when the folder is missing or restricted so both the
        direct-upload and chunked-init paths can share the same gate.
        """
        if folder_id is None:
            return
        folder = db.session.scalar(
            select(UserUploadFolder).where(
                UserUploadFolder.id == folder_id,
                UserUploadFolder.tenant_id == tenant_id,
                UserUploadFolder.dataset_id == dataset_id,
                UserUploadFolder.owner_id == owner_id,
            )
        )
        if folder is None:
            raise ValueError("目标文件夹不存在")
        if folder.kind in RESTRICTED_SYSTEM_KINDS:
            raise ValueError("该目录为系统库，文件由系统同步，不允许手动上传")

    # ------------------------------------------------------------------
    # File operations
    # ------------------------------------------------------------------

    # Whitelist of sortable columns; everything else falls back to the
    # default (newest first) so a malformed query string can't trigger
    # arbitrary ORDER BY clauses.
    _ALLOWED_SORT_BY = frozenset({"original_name", "size_bytes", "created_at", "updated_at"})

    # ------------------------------------------------------------------
    # System-library virtual content (02 速检 / 03 脱敏)
    # ------------------------------------------------------------------

    @staticmethod
    def _list_dataset_document_files(*, tenant_id: str, dataset_id: str) -> list[LibraryFileRow]:
        """02 速检文档（系统库）content: every un-archived dataset document.

        文档速检（/documents 页）uploads live in the core ``documents`` +
        ``upload_files`` tables — a different storage system from
        ``user_upload_files``.  Rather than copying rows, the library lists
        them read-time, so uploads/deletes on 文档速检 reflect immediately
        and historical documents need no backfill.  Documents without an
        ``upload_file_id`` (imported / external sources) are skipped —
        there is no raw file to stream for them.
        """
        docs = db.session.scalars(
            select(Document).where(
                Document.tenant_id == tenant_id,
                Document.dataset_id == dataset_id,
                Document.archived == False,
            )
        ).all()
        upload_file_ids: list[str] = []
        upload_file_id_by_doc: dict[str, str] = {}
        for doc in docs:
            upload_file_id = (doc.data_source_info_dict or {}).get("upload_file_id")
            if upload_file_id:
                upload_file_ids.append(upload_file_id)
                upload_file_id_by_doc[doc.id] = upload_file_id
        if not upload_file_ids:
            return []
        size_ext_by_id: dict[str, tuple[int, str]] = {
            u.id: (int(u.size or 0), (u.extension or "").lower())
            for u in db.session.scalars(
                select(UploadFile).where(
                    UploadFile.tenant_id == tenant_id,
                    UploadFile.id.in_(upload_file_ids),
                )
            ).all()
        }
        rows: list[LibraryFileRow] = []
        for doc in docs:
            upload_file_id = upload_file_id_by_doc.get(doc.id)
            if not upload_file_id:
                continue
            size, ext = size_ext_by_id.get(upload_file_id, (0, ""))
            if not ext:
                ext = os.path.splitext(doc.name or "")[1].lstrip(".").lower()
            rows.append(LibraryFileRow(
                id=f"{DATASET_DOC_ID_PREFIX}{doc.id}",
                folder_id=None,
                original_name=doc.name,
                ext=ext,
                size_bytes=size,
                file_hash=None,
                created_at=doc.created_at,
                updated_at=None,
                source=FILE_SOURCE_DATASET,
            ))
        return rows

    @staticmethod
    def _list_masked_output_files(*, tenant_id: str, dataset_id: str) -> list[LibraryFileRow]:
        """03 脱敏后文档（系统库）content: every completed masking output.

        Masked copies are storage-only artifacts tracked in
        ``doc_masking_task_files``.  For MASKED rows the worker already
        stores the OUTPUT byte size in ``file_size`` and the storage key in
        ``output_path`` (see ``tasks/doc_masking_task.py``), so both this
        listing and the quota can use them directly.
        """
        task_files = db.session.scalars(
            select(DocMaskingTaskFile).where(
                DocMaskingTaskFile.tenant_id == tenant_id,
                DocMaskingTaskFile.dataset_id == dataset_id,
                DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
                DocMaskingTaskFile.output_path.is_not(None),
            )
        ).all()
        rows: list[LibraryFileRow] = []
        for tf in task_files:
            name = tf.output_file_name or tf.file_name
            rows.append(LibraryFileRow(
                id=f"{MASKED_FILE_ID_PREFIX}{tf.id}",
                folder_id=None,
                original_name=name,
                ext=os.path.splitext(name)[1].lstrip(".").lower(),
                size_bytes=int(tf.file_size or 0),
                file_hash=None,
                created_at=tf.masked_at or tf.created_at,
                updated_at=None,
                source=FILE_SOURCE_MASKED,
            ))
        return rows

    @staticmethod
    def _system_library_rows_for_kind(
        *, kind: str, tenant_id: str, dataset_id: str
    ) -> list[LibraryFileRow]:
        """Return the virtual content of the 02 / 03 system library (if any)."""
        if kind == FOLDER_KIND_SYSTEM_QUICK:
            return FileManagerService._list_dataset_document_files(
                tenant_id=tenant_id, dataset_id=dataset_id
            )
        if kind == FOLDER_KIND_SYSTEM_MASKED:
            return FileManagerService._list_masked_output_files(
                tenant_id=tenant_id, dataset_id=dataset_id
            )
        return []

    @staticmethod
    def list_files(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
        sort_by: str = "created_at",
        sort_dir: str = "desc",
        keyword: str | None = None,
        page: int | None = None,
        limit: int | None = None,
    ) -> tuple[list[UserUploadFile | LibraryFileRow], int]:
        """Return files directly under ``folder_id`` (NULL = root).

        ``sort_by`` must be one of :attr:`_ALLOWED_SORT_BY`; unknown values
        fall back to ``created_at``.  ``sort_dir`` is ``asc`` or ``desc``
        (default ``desc``).  ``keyword`` filters ``original_name``
        case-insensitively.

        When both ``page`` (1-based) and ``limit`` are given, only that page
        is returned and the second tuple element is the total matching count
        (SQL-level pagination for the plain user library; in-Python slicing
        for the restricted system libraries, whose virtual rows are merged
        in Python).  When omitted, every matching row is returned and the
        total equals the returned length — existing callers keep the old
        full-list behaviour.

        When ``folder_id`` points at one of the restricted system libraries
        the result additionally includes their virtual content: 02 merges
        the dataset's un-archived documents, 03 merges completed doc-masking
        outputs.  Virtual rows are merged with the (currently empty) real
        rows and sorted together in Python.
        """
        folder = None
        if folder_id is not None:
            folder = db.session.scalar(
                select(UserUploadFolder).where(
                    UserUploadFolder.id == folder_id,
                    UserUploadFolder.tenant_id == tenant_id,
                    UserUploadFolder.dataset_id == dataset_id,
                    UserUploadFolder.owner_id == owner_id,
                )
            )

        conditions = [
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.owner_id == owner_id,
        ]
        if folder_id is None:
            conditions.append(UserUploadFile.folder_id.is_(None))
        else:
            conditions.append(UserUploadFile.folder_id == folder_id)
        kw = (keyword or "").strip()
        if kw:
            conditions.append(UserUploadFile.original_name.ilike(f"%{kw}%"))

        column_name = sort_by if sort_by in FileManagerService._ALLOWED_SORT_BY else "created_at"
        column = getattr(UserUploadFile, column_name)
        order_by = column.asc() if sort_dir == "asc" else column.desc()

        virtual_files: list[LibraryFileRow] = []
        if folder is not None and folder.kind in RESTRICTED_SYSTEM_KINDS:
            virtual_files = FileManagerService._system_library_rows_for_kind(
                kind=folder.kind, tenant_id=tenant_id, dataset_id=dataset_id
            )
            if kw:
                lowered = kw.lower()
                virtual_files = [
                    row for row in virtual_files
                    if lowered in (row.original_name or "").lower()
                ]

        if not virtual_files:
            total = int(db.session.scalar(
                select(func.count()).select_from(UserUploadFile).where(*conditions)
            ) or 0)
            query = select(UserUploadFile).where(*conditions).order_by(order_by)
            if page is not None and limit is not None:
                query = query.offset((page - 1) * limit).limit(limit)
            return list(db.session.scalars(query).all()), total

        real_files = list(db.session.scalars(
            select(UserUploadFile).where(*conditions).order_by(order_by)
        ).all())
        reverse = sort_dir != "asc"

        def _sort_key(row: UserUploadFile | LibraryFileRow):
            if column_name == "original_name":
                return (row.original_name or "").lower()
            if column_name == "size_bytes":
                return int(row.size_bytes or 0)
            value = row.updated_at if column_name == "updated_at" else row.created_at
            # None-safe: rows missing the timestamp sort first on asc.
            return (value is not None, value or datetime.min)

        merged = sorted([*real_files, *virtual_files], key=_sort_key, reverse=reverse)
        total = len(merged)
        if page is not None and limit is not None:
            merged = merged[(page - 1) * limit: page * limit]
        return merged, total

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
    ) -> tuple[int, list[str], list[str]]:
        """Delete the given files owned by the user and their masked versions.

        脱敏副本（``datasets_doc_masking_task_files``）通过
        ``filemanager://<file_id>/<name>`` 字符串路径关联源文件、没有外键级联，
        所以这里按前缀把源文件的全部脱敏版本行一并删掉（前缀匹配也覆盖改名
        前的历史版本），并重算受影响任务的计数列。行删掉后产物本体还在
        storage（或历史本地磁盘路径）里，由调用方在 commit 之后清理。

        Returns ``(deleted_count, deleted_storage_keys, masked_output_paths)``
        so the caller can remove the corresponding storage objects/artifacts
        after the DB commit.  Files not owned by the user are silently skipped
        — the response count reflects only rows actually deleted.
        """
        if not file_ids:
            return 0, [], []
        rows = db.session.scalars(
            select(UserUploadFile).where(
                UserUploadFile.id.in_(file_ids),
                UserUploadFile.tenant_id == tenant_id,
                UserUploadFile.dataset_id == dataset_id,
                UserUploadFile.owner_id == owner_id,
            )
        ).all()
        storage_keys = [row.storage_key for row in rows]
        masked_output_paths: list[str] = []
        if rows:
            masked_rows = db.session.scalars(
                select(DocMaskingTaskFile).where(
                    DocMaskingTaskFile.tenant_id == tenant_id,
                    DocMaskingTaskFile.dataset_id == dataset_id,
                    or_(
                        *[
                            DocMaskingTaskFile.file_path.like(f"{LIBRARY_FILE_PREFIX}{row.id}/%")
                            for row in rows
                        ]
                    ),
                )
            ).all()
            masked_output_paths = [r.output_path for r in masked_rows if r.output_path]
            affected_task_ids = {r.task_id for r in masked_rows}
            for masked_row in masked_rows:
                db.session.delete(masked_row)
            _recount_masking_tasks(affected_task_ids)
        for row in rows:
            db.session.delete(row)
        db.session.commit()
        return len(rows), storage_keys, masked_output_paths

    # ------------------------------------------------------------------
    # Same-name conflicts (same folder, same owner)
    # ------------------------------------------------------------------

    @staticmethod
    def find_name_conflicts(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
        names: list[str],
    ) -> list[str]:
        """Return the distinct names among ``names`` already present in the folder."""
        if not names:
            return []
        stmt = select(UserUploadFile.original_name).where(
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.owner_id == owner_id,
            UserUploadFile.original_name.in_(list(set(names))),
        )
        if folder_id is None:
            stmt = stmt.where(UserUploadFile.folder_id.is_(None))
        else:
            stmt = stmt.where(UserUploadFile.folder_id == folder_id)
        existing = set(db.session.scalars(stmt).all())
        return list(dict.fromkeys(name for name in names if name in existing))

    @staticmethod
    def resolve_name_conflict(
        *,
        tenant_id: str,
        dataset_id: str,
        owner_id: str,
        folder_id: str | None,
        name: str,
        policy: str,
    ) -> tuple[str, list[str]]:
        """Apply ``policy`` to a same-name collision right before inserting.

        Returns ``(final_name, stale_storage_keys)``.  For ``overwrite`` the
        existing rows are deleted in the caller's transaction and their storage
        objects must be removed by the caller *after* the commit — a failed
        insert then leaves the old file intact instead of losing both.
        """
        if policy not in CONFLICT_POLICIES:
            raise ValueError(f"未知的同名文件处理策略：{policy}")

        base = (
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.owner_id == owner_id,
        )
        folder = (
            UserUploadFile.folder_id.is_(None) if folder_id is None else UserUploadFile.folder_id == folder_id
        )

        all_names = set(db.session.scalars(select(UserUploadFile.original_name).where(*base, folder)).all())
        if name not in all_names:
            return name, []
        if policy == "reject":
            raise ValueError(f"同名文件已存在：{name}")

        if policy == "overwrite":
            rows = db.session.scalars(
                select(UserUploadFile).where(*base, folder, UserUploadFile.original_name == name)
            ).all()
            for row in rows:
                db.session.delete(row)
            return name, [row.storage_key for row in rows]

        stem, suffix = os.path.splitext(name)
        index = 1
        while f"{stem} ({index}){suffix}" in all_names:
            index += 1
        return f"{stem} ({index}){suffix}", []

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

        # 02/03 系统库内容（数据集文档 / 脱敏输出）同样占用存储，计入用户
        # 配额——它们没有 user_upload_files 行，这里按读取时投影的字节补算。
        system_rows = (
            FileManagerService._list_dataset_document_files(
                tenant_id=tenant_id, dataset_id=dataset_id
            )
            + FileManagerService._list_masked_output_files(
                tenant_id=tenant_id, dataset_id=dataset_id
            )
        )
        used_bytes += sum(row.size_bytes for row in system_rows)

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
