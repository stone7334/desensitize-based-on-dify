"""文档上传管理 (file manager) controller.

REST endpoints backing the ``/datasets/{id}/fileManager`` page:

- Folder tree CRUD (``/file-manager/tree``, ``/file-manager/folders[/<id>]``)
- File list / upload / download / preview / delete
- Per-user quota + the five runtime limits stored in
  ``code_dictionary.code_type='uploadcfg'``
- Resumable chunked-upload session endpoints
  (``/file-manager/uploads/...``) consumed by the front-end queue.

Per-user isolation
------------------
Every handler resolves ``(tenant_id, owner_id)`` from
:func:`current_account_with_tenant` and passes them to the service layer,
which filters at the SQL level.  Cross-user access always surfaces as
404 — never 403 — so the existence of another user's rows is not leaked.

Size / quota enforcement
------------------------
Both the direct-upload endpoint and the chunked ``init``/``merge``
endpoints enforce the three per-category size limits plus the single
``USER_QUOTA`` cap.  The frontend mirrors these checks to fail fast,
but the backend is authoritative.
"""

import hashlib
import logging
import mimetypes
import os
import pathlib
import posixpath
import re
import tempfile
from datetime import datetime
from typing import Literal
from urllib.parse import quote, unquote
from uuid import UUID

from flask import Response, request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from werkzeug.exceptions import Forbidden, NotFound

from controllers.common.errors import DocConversionFailedError
from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.raner.doc_masking_tasks import (
    LIBRARY_FILE_PREFIX,
    _convert_tiff_to_png_bytes,
    _delete_masked_artifact,
)
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from extensions.ext_storage import storage
from libs.login import current_account_with_tenant, login_required
from models.dataset import Document
from models.doc_masking_task import DocMaskingTaskFile, DocMaskingTaskFileStatus
from models.model import UploadFile
from models.user_upload import UserUploadFile, UserUploadFolder, UserUploadSession
from services.custom_role_service import CustomRoleService
from services.dataset_service import DatasetService
from services.delete_audit_service import DeleteAuditService
from services.file_manager_service import (
    CONFLICT_POLICIES,
    DATASET_DOC_ID_PREFIX,
    MASKED_FILE_ID_PREFIX,
    PROCESSABLE_EXTENSION_GROUPS,
    FileManagerService,
    FolderNode,
    LibraryFileRow,
    get_allowed_extensions,
    get_enabled_extensions,
    get_gate_status,
    get_upload_limits,
    normalize_double_suffix_ext,
    update_allowed_extensions,
    update_upload_limits,
)
from services.upload_session_service import UploadSessionService

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Request schemas (Pydantic)
# ---------------------------------------------------------------------------


class CreateFolderRequest(BaseModel):
    name: str = Field(..., description="Folder name", max_length=255)
    parent_id: str | None = Field(default=None, description="Parent folder UUID; null = root")


class RenameFolderRequest(BaseModel):
    name: str = Field(..., description="New folder name", max_length=255)


class DeleteFilesRequest(BaseModel):
    file_ids: list[str] = Field(..., description="File UUIDs to delete")


class UpdateLimitsRequest(BaseModel):
    DOC_SIZE: int | None = Field(default=None, ge=1, description="Document size cap (MB)")
    VIDEO_SIZE: int | None = Field(default=None, ge=1, description="Video size cap (MB)")
    AUDIO_SIZE: int | None = Field(default=None, ge=1, description="Audio size cap (MB)")
    USER_QUOTA: int | None = Field(default=None, ge=1, description="Per-user total quota (MB)")
    CHUNK_THRESHOLD: int | None = Field(default=None, ge=1, description="Chunking threshold (MB)")


class UpdateAllowedExtensionsRequest(BaseModel):
    allowed: list[str] = Field(..., description="Enabled processable extensions (no dot)")


class InitUploadRequest(BaseModel):
    original_name: str = Field(..., description="Original file name", max_length=500)
    ext: str = Field(..., description="Lower-cased file extension (no dot)", max_length=20)
    size_bytes: int = Field(..., ge=0, description="Total file size in bytes")
    file_hash: str = Field(..., description="SHA-256 hex of the file content", min_length=64, max_length=64)
    total_chunks: int = Field(..., ge=1, description="Number of chunks the client will send")
    folder_id: str | None = Field(default=None, description="Target folder UUID; null = root")


class FailUploadRequest(BaseModel):
    """Client-reported failure for an in-flight upload session."""

    error_message: str = Field(default="上传失败", description="Human-readable failure reason", max_length=500)


class EnsureFolderPathRequest(BaseModel):
    """Ensure a nested path of folders exists under ``parent_id``.

    Used by the directory-upload flow to mirror the local sub-folder tree
    server-side.  ``path_parts`` are the ordered folder names from parent to
    deepest.  Existing folders are reused; missing ones are created.
    """

    parent_id: str | None = Field(default=None, description="Starting folder UUID; null = root")
    path_parts: list[str] = Field(..., description="Ordered folder names to walk-or-create", min_length=1)


class MergeUploadRequest(BaseModel):
    session_id: str = Field(..., description="Upload session UUID")
    conflict_policy: Literal["reject", "overwrite", "rename"] = Field(
        default="rename",
        description="Same-name handling at merge time: reject / overwrite / rename",
    )


class NameConflictItem(BaseModel):
    folder_id: str | None = Field(default=None, description="Target folder UUID; null = root")
    name: str = Field(..., description="File name", min_length=1, max_length=500)


class CheckNameConflictsRequest(BaseModel):
    """Ask whether these file names already exist in their target folders."""

    items: list[NameConflictItem] = Field(..., description="Files about to be uploaded")


register_schema_model(console_ns, CreateFolderRequest)
register_schema_model(console_ns, RenameFolderRequest)
register_schema_model(console_ns, DeleteFilesRequest)
register_schema_model(console_ns, UpdateLimitsRequest)
register_schema_model(console_ns, InitUploadRequest)
register_schema_model(console_ns, FailUploadRequest)
register_schema_model(console_ns, EnsureFolderPathRequest)
register_schema_model(console_ns, MergeUploadRequest)
register_schema_model(console_ns, CheckNameConflictsRequest)


# ---------------------------------------------------------------------------
# Serializers
# ---------------------------------------------------------------------------


def _serialize_folder(node: FolderNode) -> dict:
    return {
        "id": node.id,
        "parent_id": node.parent_id,
        "name": node.name,
        "kind": node.kind,
        "is_system": node.is_system,
        "file_count": node.file_count,
        "total_bytes": node.total_bytes,
        "children": [_serialize_folder(c) for c in node.children],
    }


def _serialize_file(
    f: UserUploadFile | LibraryFileRow,
    masked_at: datetime | None = None,
    masked_version_count: int | None = None,
) -> dict:
    if masked_version_count is None:
        masked_version_count = 1 if masked_at is not None else 0
    return {
        "id": f.id,
        "folder_id": f.folder_id,
        "original_name": f.original_name,
        "ext": f.ext,
        "size_bytes": f.size_bytes,
        "file_hash": f.file_hash,
        "created_at": f.created_at.isoformat() if f.created_at else None,
        "updated_at": f.updated_at.isoformat() if f.updated_at else None,
        # 'user' = real upload; 'dataset'/'masked' = 02/03 system-library
        # virtual rows (read-only in the UI: no checkbox, no delete).
        "source": getattr(f, "source", "user") or "user",
        "masked": masked_at is not None,
        "masked_at": masked_at.isoformat() if masked_at else None,
        # 脱敏版本数（doc_masking_task_files 中 MASKED 行数），供列表直接显示
        # 「x 个版本」角标，避免前端再批量拉取 mappings。
        "masked_version_count": masked_version_count,
    }


def _delete_storage_objects(storage_keys: list[str]) -> dict[str, bool]:
    """Best-effort storage cleanup; returns ``{key: success}`` for audit."""
    results: dict[str, bool] = {}
    for key in storage_keys:
        try:
            storage.delete(key)
            results[key] = True
        except Exception:
            results[key] = False
            logger.exception("failed to delete storage object %s", key)
    return results


def _delete_masked_artifacts(output_paths: list[str]) -> dict[str, bool]:
    """Best-effort cleanup of cascaded masked artifacts; ``{path: success}``.

    Artifacts are storage keys (文档库模式) or legacy local disk paths; both
    shapes are handled by ``_delete_masked_artifact``.  Failures only log and
    never roll back the committed DB deletion.
    """
    results: dict[str, bool] = {}
    for path in output_paths:
        results[path] = _delete_masked_artifact(path)
    return results


def _record_delete_audit(
    current_user,
    current_tenant_id: str,
    dataset_id: str,
    *,
    snapshots: list[dict],
    storage_results: dict[str, bool],
    operation_type: str,
) -> None:
    """Write delete-audit rows; never affects the deletion response."""
    forwarded_for = request.headers.get("X-Forwarded-For", "")
    operator_ip = forwarded_for.split(",")[0].strip() if forwarded_for else request.remote_addr
    DeleteAuditService.record_file_deletions(
        tenant_id=current_tenant_id,
        dataset_id=dataset_id,
        operator_id=current_user.id,
        operator_name=current_user.name,
        snapshots=snapshots,
        storage_results=storage_results,
        operation_type=operation_type,
        operator_ip=operator_ip,
        user_agent=(request.headers.get("User-Agent") or "")[:512] or None,
        menu_code=request.headers.get("X-Menu-Code"),
        page_route=request.headers.get("X-Page-Route"),
        api_method=request.method,
        api_path=request.path,
        request_id=request.headers.get("X-Request-Id"),
    )


def _masked_summary_for_files(
    files: list[UserUploadFile | LibraryFileRow], tenant_id: str
) -> dict[str, tuple[datetime, int]]:
    """Map ``file_id -> (latest masked_at, masked version count)``.

    Masked outputs are derivative artifacts tracked in
    ``doc_masking_task_files`` (storage-only, no ``user_upload_files`` row),
    so the library list annotates each source row from this lookup instead
    of listing them as uploads — keeping the upload quota
    (``sum(UserUploadFile.size_bytes)``) and the 上传清单 semantics intact.
    The version count feeds the list's「x 个版本」badge directly so the
    frontend no longer needs a second batch mappings request per page.
    """
    if not files:
        return {}
    path_to_id = {
        f"{LIBRARY_FILE_PREFIX}{f.id}/{f.original_name}": f.id for f in files
    }
    rows = db.session.execute(
        select(
            DocMaskingTaskFile.file_path,
            func.max(DocMaskingTaskFile.masked_at).label("masked_at"),
            func.count(DocMaskingTaskFile.id).label("version_count"),
        ).where(
            DocMaskingTaskFile.tenant_id == tenant_id,
            DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
            DocMaskingTaskFile.output_path.is_not(None),
            DocMaskingTaskFile.file_path.in_(list(path_to_id)),
        )
        .group_by(DocMaskingTaskFile.file_path)
    ).all()
    summary_by_id: dict[str, tuple[datetime, int]] = {}
    for file_path, masked_at, version_count in rows:
        file_id = path_to_id.get(file_path)
        if file_id and masked_at:
            summary_by_id[file_id] = (masked_at, int(version_count or 0))
    return summary_by_id


def _serialize_session(s: UserUploadSession, uploaded_chunk_indexes: list[int] | None = None) -> dict:
    return {
        "id": s.id,
        "folder_id": s.folder_id,
        "original_name": s.original_name,
        "ext": s.ext,
        "size_bytes": s.size_bytes,
        "file_hash": s.file_hash,
        "total_chunks": s.total_chunks,
        "uploaded_count": s.uploaded_count,
        "status": s.status,
        "error_message": s.error_message,
        "storage_key": s.storage_key,
        "created_at": s.created_at.isoformat() if s.created_at else None,
        "updated_at": s.updated_at.isoformat() if s.updated_at else None,
        "uploaded_chunk_indexes": uploaded_chunk_indexes,
    }


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _get_dataset_or_404(dataset_id: UUID, current_user) -> str:
    """Validate the dataset exists and the user can see it; return id as str."""
    dataset_id_str = str(dataset_id)
    dataset = DatasetService.get_dataset(dataset_id_str)
    if not dataset:
        raise NotFound("Dataset not found.")
    try:
        DatasetService.check_dataset_permission(dataset, current_user)
    except Exception as e:
        raise Forbidden(str(e))
    return dataset_id_str


def _guess_mime_type(ext: str) -> str:
    """Best-effort Content-Type for preview/download responses."""
    lowered = ext.lower()
    if lowered in ("jpg", "jpeg"):
        return "image/jpeg"
    if lowered == "png":
        return "image/png"
    if lowered == "gif":
        return "image/gif"
    if lowered == "webp":
        return "image/webp"
    if lowered == "svg":
        return "image/svg+xml"
    if lowered == "pdf":
        return "application/pdf"
    if lowered in ("txt", "csv", "md", "markdown"):
        return "text/plain; charset=utf-8"
    if lowered in ("html", "htm"):
        return "text/html; charset=utf-8"
    if lowered == "mp4":
        return "video/mp4"
    if lowered == "webm":
        return "video/webm"
    if lowered == "mov":
        return "video/quicktime"
    if lowered == "mp3":
        return "audio/mpeg"
    if lowered == "wav":
        return "audio/wav"
    if lowered == "m4a":
        return "audio/mp4"
    if lowered == "docx":
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if lowered == "xlsx":
        return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    if lowered == "pptx":
        return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    return "application/octet-stream"


def _guess_resource_mime(rel_name: str, ext: str) -> str:
    """Content-Type for ``html-resource`` responses (saved-webpage assets).

    Stylesheets / scripts / fonts must be served with their real MIME type:
    Chrome refuses to apply a stylesheet whose type is not ``text/css`` and
    blocks scripts that aren't a JavaScript type, which leaves a saved page
    completely unstyled (images then render at natural size and overlap).
    ``_guess_mime_type`` only covers media + documents, so it maps .css/.js
    to ``application/octet-stream`` — hence this dedicated table runs first.
    """
    lowered = (ext or "").lower().lstrip(".")
    explicit = {
        "css": "text/css; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "mjs": "text/javascript; charset=utf-8",
        "json": "application/json",
        "map": "application/json",
        "xml": "application/xml",
        "htm": "text/html; charset=utf-8",
        "html": "text/html; charset=utf-8",
        "woff": "font/woff",
        "woff2": "font/woff2",
        "ttf": "font/ttf",
        "otf": "font/otf",
        "eot": "application/vnd.ms-fontobject",
        "ico": "image/x-icon",
        "bmp": "image/bmp",
        "wasm": "application/wasm",
    }
    if lowered in explicit:
        return explicit[lowered]
    guessed, _ = mimetypes.guess_type(rel_name)
    if guessed:
        return f"{guessed}; charset=utf-8" if guessed.startswith("text/") else guessed
    return _guess_mime_type(ext)


def _uuid_part_or_none(raw: str) -> str | None:
    """Validate a ``ds-``/``msk-`` id payload as a UUID; return it normalized."""
    try:
        return str(UUID(raw))
    except (ValueError, AttributeError, TypeError):
        return None


def _load_library_file_payload(
    *,
    tenant_id: str,
    dataset_id: str,
    owner_id: str,
    file_id: str,
) -> tuple[bytes, str, str]:
    """Resolve a real or virtual library file to ``(bytes, name, ext)``.

    Plain UUID → ``user_upload_files`` row (owner-scoped).  ``ds-<uuid>`` →
    the dataset document's underlying upload file; ``msk-<uuid>`` → a
    doc-masking output object (both tenant+dataset scoped — dataset
    permission was already checked by ``_get_dataset_or_404``).  Raises
    NotFound when the row or its storage object is missing.
    """
    if file_id.startswith(DATASET_DOC_ID_PREFIX):
        doc_id = _uuid_part_or_none(file_id[len(DATASET_DOC_ID_PREFIX):])
        doc = (
            db.session.scalar(
                select(Document).where(
                    Document.id == doc_id,
                    Document.tenant_id == tenant_id,
                    Document.dataset_id == dataset_id,
                )
            )
            if doc_id
            else None
        )
        if doc is None:
            raise NotFound("File not found.")
        upload_file_id = (doc.data_source_info_dict or {}).get("upload_file_id")
        upload_file = (
            db.session.scalar(
                select(UploadFile).where(
                    UploadFile.id == upload_file_id,
                    UploadFile.tenant_id == tenant_id,
                )
            )
            if upload_file_id
            else None
        )
        if upload_file is None:
            raise NotFound("File content missing from storage.")
        ext = (upload_file.extension or "").lower() or os.path.splitext(doc.name or "")[1].lstrip(".").lower()
        try:
            return storage.load(upload_file.key), doc.name, ext
        except FileNotFoundError:
            raise NotFound("File content missing from storage.")

    if file_id.startswith(MASKED_FILE_ID_PREFIX):
        task_file_id = _uuid_part_or_none(file_id[len(MASKED_FILE_ID_PREFIX):])
        task_file = (
            db.session.scalar(
                select(DocMaskingTaskFile).where(
                    DocMaskingTaskFile.id == task_file_id,
                    DocMaskingTaskFile.tenant_id == tenant_id,
                    DocMaskingTaskFile.dataset_id == dataset_id,
                    DocMaskingTaskFile.output_path.is_not(None),
                )
            )
            if task_file_id
            else None
        )
        if task_file is None:
            raise NotFound("File not found.")
        name = task_file.output_file_name or task_file.file_name
        ext = os.path.splitext(name)[1].lstrip(".").lower()
        try:
            return storage.load(task_file.output_path), name, ext
        except FileNotFoundError:
            raise NotFound("File content missing from storage.")

    file_row = FileManagerService.get_file(
        tenant_id=tenant_id,
        dataset_id=dataset_id,
        owner_id=owner_id,
        file_id=file_id,
    )
    if file_row is None:
        raise NotFound("File not found.")
    try:
        return storage.load(file_row.storage_key), file_row.original_name, file_row.ext
    except FileNotFoundError:
        raise NotFound("File content missing from storage.")


# ---------------------------------------------------------------------------
# HTML preview + .files resource helpers
# ---------------------------------------------------------------------------
#
# 预览文件管理器里的 HTML 时，浏览器拿到的是 blob URL，HTML 内部引用的
# `.files/logo.png` 既不是根相对也不是绝对 URL，浏览器会以 blob URL 为
# base 拼接成死链。这里把 HTML 里所有以 `<stem>.files` / `<stem>_files` 开
# 头的 src/href/srcset 引用改写成绝对的 file-manager API URL，新接口
# FileManagerHtmlResourceApi 再按「HTML 所在 folder → 同级 .files 子 folder
# → 按 basename(rel) 找 UploadFile」的链路返回资源 bytes。
#
# 这些 helper 与 doc_masking_tasks.py 里的同名实现完全对称（脱敏链路依赖
# 磁盘路径 os.path.join + realpath traversal 防护；file-manager 链路依赖
# UploadFolder 目录树 + basename 匹配），但资源查找范式不同，所以这里独立
# 维护一份，避免脱敏链路磁盘依赖被 file-manager import 进来。未来脱敏也
# 会切到 file-manager 体系，届时两条路径合并到一个内部模块。


def _is_html_resource_ref(value: str, resource_dir_name: str) -> bool:
    """Return True when ``value`` starts with the resource-dir name.

    ``value`` is the raw ``src`` / ``href`` / ``srcset`` token; we strip
    any leading ``./`` / ``.\\`` and check the first path segment. Case-
    insensitive because browsers don't care about resource-dir casing.
    """
    if not value:
        return False
    norm = unquote(value).lstrip("./\\")
    for sep in ("/", "\\"):
        idx = norm.find(sep)
        if idx != -1:
            head = norm[:idx]
            break
    else:
        head = norm
    return head.lower() == resource_dir_name.lower()


def _html_rel_path(value: str, resource_dir_name: str) -> str:
    """Strip the leading `<resource_dir_name>/` prefix; return the rest.

    Windows backslash and POSIX slash are both accepted; a trailing / is
    trimmed.  Returns "" when ``value`` is exactly the resource-dir name
    itself (no file path after it) — callers treat this as invalid.
    """
    norm = unquote(value)
    work = norm
    while work[:2] in ("./", ".\\"):
        work = work[2:]
    # Drop the ``resource_dir_name/`` head.  Either separator may follow
    # (HTMLs on Windows often use ``\\`` inside ``.files`` URLs).
    for sep in ("/", "\\"):
        head = f"{resource_dir_name}{sep}"
        if work.lower().startswith(head.lower()):
            work = work[len(head):]
            break
    # Strip any remaining leading separators (edge case).
    return work.lstrip("./\\")


def _rewrite_html_refs_to_api(
    tree, old_dir_name: str, dataset_id: str, html_file_id: str
) -> None:
    """Rewrite every resource-dir reference to an absolute file-manager API URL.

    Mirrors ``doc_masking_tasks._rewrite_html_refs_to_api`` but targets the
    file-manager html-resource endpoint (UUID-based, no disk path).
    """
    base = request.host_url.rstrip("/")
    resource_route = (
        f"{base}/console/api/datasets/{dataset_id}/file-manager/html-resource"
    )
    ref_attrs = ("src", "href", "data-src", "data-original", "poster")
    for element in tree.iter():
        for attr in ref_attrs:
            val = element.get(attr)
            if val and _is_html_resource_ref(val, old_dir_name):
                rel = _html_rel_path(val, old_dir_name)
                if not rel:
                    continue
                element.set(
                    attr,
                    f"{resource_route}?file_id={html_file_id}&rel={quote(rel)}"
                    f"&dir={quote(old_dir_name)}",
                )
        srcset = element.get("srcset")
        if srcset:
            new_parts = []
            for part in srcset.split(","):
                tokens = part.strip().split()
                if not tokens:
                    new_parts.append(part)
                    continue
                if _is_html_resource_ref(tokens[0], old_dir_name):
                    rel = _html_rel_path(tokens[0], old_dir_name)
                    if rel:
                        tokens[0] = (
                            f"{resource_route}?file_id={html_file_id}&rel={quote(rel)}"
                            f"&dir={quote(old_dir_name)}"
                        )
                new_parts.append(" ".join(tokens))
            element.set("srcset", ", ".join(new_parts))
        # Inline CSS: ``style="background:url(.files/bg.png)"`` and ``<style>``
        # blocks resolve against the document, which is a blob URL + API base,
        # so their images/backgrounds break exactly like external sheets do.
        # Both are anchored at the resource-dir root (css_rel="").
        style_attr = element.get("style")
        if style_attr and "url(" in style_attr.lower():
            element.set(
                "style",
                _rewrite_css_refs_text(style_attr, "", dataset_id, html_file_id, old_dir_name),
            )
        if isinstance(element.tag, str) and element.tag.lower() == "style" and element.text:
            if "url(" in element.text.lower():
                element.text = _rewrite_css_refs_text(
                    element.text, "", dataset_id, html_file_id, old_dir_name
                )


_CSS_URL_RE = re.compile(r"""url\(\s*(?P<q>['"]?)(?P<ref>[^'")]*?)(?P=q)\s*\)""", re.IGNORECASE)
_CSS_IMPORT_RE = re.compile(r"""@import\s+(?P<q>['"])(?P<ref>[^'"]+)(?P=q)""", re.IGNORECASE)


def _rewrite_css_refs_text(
    text: str,
    css_rel: str,
    dataset_id: str,
    file_id: str,
    resource_dir_name: str | None = None,
) -> str:
    """Rewrite relative ``url(...)`` / ``@import`` refs inside CSS source.

    ``css_rel`` is the stylesheet's own path relative to the ``.files``
    folder root ("" for inline ``<style>`` / ``style="..."`` blocks, which
    are anchored at the folder root).  When ``resource_dir_name`` is set the
    refs first get the ``<stem>.files/`` prefix stripped, so inline CSS that
    writes ``url(.files/bg.png)`` maps back into the same folder instead of
    being treated as document-relative.
    """
    base = request.host_url.rstrip("/")
    resource_route = f"{base}/console/api/datasets/{dataset_id}/file-manager/html-resource"

    def _to_api_url(ref: str) -> str | None:
        probe = ref.strip().replace("\\", "/")
        if not probe or probe.startswith(("data:", "http://", "https://", "//", "/", "#", "mailto:")):
            return None
        if resource_dir_name and _is_html_resource_ref(probe, resource_dir_name):
            resolved = _html_rel_path(probe, resource_dir_name)
        else:
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(css_rel), unquote(probe)))
        if not resolved or resolved.startswith(".."):
            return None
        url = f"{resource_route}?file_id={file_id}&rel={quote(resolved)}"
        if resource_dir_name:
            # Carry the real folder name: saved webpages name it after the
            # page title, which may differ from the HTML file stem, so the
            # resource endpoint cannot always re-derive it from the filename.
            url += f"&dir={quote(resource_dir_name)}"
        return url

    def _url_sub(match: re.Match[str]) -> str:
        rewritten = _to_api_url(match.group("ref"))
        return match.group(0) if rewritten is None else f'url("{rewritten}")'

    def _import_sub(match: re.Match[str]) -> str:
        rewritten = _to_api_url(match.group("ref"))
        return match.group(0) if rewritten is None else f'@import url("{rewritten}")'

    text = _CSS_IMPORT_RE.sub(_import_sub, text)
    return _CSS_URL_RE.sub(_url_sub, text)


def _rewrite_css_resource_refs(
    raw: bytes,
    css_rel: str,
    dataset_id: str,
    file_id: str,
    resource_dir_name: str | None = None,
) -> bytes:
    """Bytes wrapper around :func:`_rewrite_css_refs_text` for served stylesheets."""
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    return _rewrite_css_refs_text(
        text, css_rel, dataset_id, file_id, resource_dir_name
    ).encode("utf-8")


_RESOURCE_DIR_TOKEN_RE = re.compile(rb"(?:\.files|_files)[\\/]", re.IGNORECASE)
_RESOURCE_DIR_STOP_BYTES = frozenset(b"\"'<>=,;() \t\r\n")


def _resource_dir_names_in_html(raw: bytes | str | None) -> list[str]:
    """Extract resource-dir names actually referenced by an HTML document.

    Browsers' "save complete webpage" names the sibling folder after the
    page title (e.g. ``国家金融监督管理总局_files``), which frequently does
    not match the uploaded file stem (``国家金融监督管理总局-处罚.html``).
    Scanning the real references lets the caller find that folder anyway.

    The scan walks backwards from each ``.files/`` / ``_files/`` token to
    the nearest path/attribute delimiter, so it works for ``src``/``href``
    and inline ``url(...)`` alike. Names containing spaces are truncated at
    the space — rare, and the unique-sibling fallback still covers them.
    """
    if not raw:
        return []
    if isinstance(raw, str):
        raw = raw.encode("utf-8", "ignore")
    names: list[str] = []
    seen: set[str] = set()
    for match in _RESOURCE_DIR_TOKEN_RE.finditer(raw):
        start = match.start()
        pos = start
        while pos > 0 and raw[pos - 1] not in _RESOURCE_DIR_STOP_BYTES:
            pos -= 1
        head = raw[pos:start]
        if not head:
            continue
        token = f"{head.decode('utf-8', 'ignore')}{match.group(0)[:-1].decode('utf-8', 'ignore')}"
        name = token.lstrip("./\\").strip()
        key = name.lower()
        if not name or key in seen:
            continue
        seen.add(key)
        names.append(name)
        if len(names) >= 8:
            break
    return names


def _find_html_resource_dir_row(
    *,
    tenant_id: str,
    dataset_id: str,
    html_file_row: UserUploadFile,
    owner_id: str | None = None,
    html_text: bytes | str | None = None,
    dir_name: str | None = None,
) -> UserUploadFolder | None:
    """Find the sibling ``<stem>.files`` / ``<stem>_files`` folder of an HTML row.

    Looks for a folder named ``{stem}.files`` or ``{stem}_files`` directly
    under the HTML row's parent folder. ``.files`` wins when both exist
    (same preference as the browser "Save complete webpage" convention and
    the doc-masking preview helper). Returns None when no such folder is
    present — the caller treats that as "no resources, serve HTML as-is".

    When the stem does not match (saved webpages name the folder after the
    page title, not the upload name), three fallbacks run:

    1. ``dir_name`` — the resource URL carried the folder name resolved
       during HTML rewriting, so the asset request re-uses it directly.
    2. ``html_text`` — the document's own references name the real folder.
    3. A single sibling ``*.files`` / ``*_files`` folder — unambiguous, so
       it must belong to this HTML.

    Tenant + dataset scoping is inherited from the HTML row.  ``owner_id``
    is optional: set it when walking a user-scoped folder tree from the
    logged-in preview endpoint; omit it for the UUID-gated
    ``html-resource`` endpoint where owner filtering would exclude
    collaborators on the same resource tree.
    """
    stem = os.path.splitext(html_file_row.original_name)[0]
    for suffix in (".files", "_files"):
        folder_name = f"{stem}{suffix}"
        stmt = select(UserUploadFolder).where(
            UserUploadFolder.tenant_id == tenant_id,
            UserUploadFolder.dataset_id == dataset_id,
            UserUploadFolder.parent_id == html_file_row.folder_id,
            UserUploadFolder.name == folder_name,
        )
        if owner_id is not None:
            stmt = stmt.where(UserUploadFolder.owner_id == owner_id)
        row = db.session.scalar(stmt)
        if row is not None:
            return row

    sibling_stmt = select(UserUploadFolder).where(
        UserUploadFolder.tenant_id == tenant_id,
        UserUploadFolder.dataset_id == dataset_id,
        UserUploadFolder.parent_id == html_file_row.folder_id,
    )
    if owner_id is not None:
        sibling_stmt = sibling_stmt.where(UserUploadFolder.owner_id == owner_id)

    if dir_name:
        stmt = sibling_stmt.where(UserUploadFolder.name == dir_name)
        row = db.session.scalar(stmt)
        if row is not None:
            return row
        lowered = dir_name.lower()
        for candidate in db.session.scalars(sibling_stmt).all():
            if candidate.name.lower() == lowered:
                return candidate

    for name in _resource_dir_names_in_html(html_text):
        stmt = sibling_stmt.where(UserUploadFolder.name == name)
        row = db.session.scalar(stmt)
        if row is not None:
            return row
        # Case-insensitive retry: saved pages flip case on Windows/Unix.
        for candidate in db.session.scalars(sibling_stmt).all():
            if candidate.name.lower() == name.lower():
                return candidate

    candidates = [
        row
        for row in db.session.scalars(sibling_stmt).all()
        if row.name.lower().endswith((".files", "_files"))
    ]
    if len(candidates) == 1:
        return candidates[0]
    return None


def _load_html_resource_payload(
    *,
    tenant_id: str,
    dataset_id: str,
    html_file_row: UserUploadFile,
    rel: str,
    owner_id: str | None = None,
    dir_name: str | None = None,
) -> tuple[bytes, str]:
    """Resolve a file-manager HTML resource request to ``(bytes, ext)``.

    ``html_file_row`` must already be loaded (caller verifies UUID +
    dataset match).  ``owner_id`` scoping is optional — omit when the
    resource endpoint is UUID-gated (no login) so collaborators on the
    same folder tree aren't locked out.

    The lookup path, in order:
      1. (Caller already loaded the HTML row — scoping is its UUID.)
      2. Find its sibling ``<stem>.files`` / ``<stem>_files`` folder.
      3. Walk the folder **recursively** (HTMLs downloaded by Chrome put
         images directly in ``.files/``, but multi-level subdirs are also
         valid — e.g. ``.files/img/avatar.png``). Only the direct-folder
         and immediate-child lookups hit the SQL indexes, so anything
         deeper falls back to an in-memory filter of the folder's rows.
      4. Match a file whose ``original_name`` equals the basename of
         ``rel``.  Ambiguity (two rows under the same folder share the
         same basename with different parent paths) is resolved by
         preferring the one whose full in-folder relative path matches
         ``rel`` exactly, then falling back to the first match.
    """
    # Strip traversal tokens defensively before we touch any folder.
    cleaned = rel.replace("\\", "/")
    if ".." in cleaned.split("/") or os.path.isabs(cleaned):
        raise NotFound("Resource path invalid")
    basename = os.path.basename(cleaned)
    if not basename:
        raise NotFound("Resource path invalid")

    resource_dir_row = _find_html_resource_dir_row(
        tenant_id=tenant_id,
        dataset_id=dataset_id,
        html_file_row=html_file_row,
        owner_id=owner_id,
        dir_name=dir_name,
    )
    if resource_dir_row is None:
        raise NotFound("HTML resource directory not found")

    # Gather every UserUploadFile reachable from the resource folder (BFS
    # down the tree).  ``UserUploadFolder.parent_id`` has an index, and
    # the number of rows under a single ``.files/`` folder is always small
    # (<= a few hundred even for a complex saved webpage), so a one-level
    # query per depth is fine — we bail out when a level has no children.
    folder_ids: list[str] = [resource_dir_row.id]
    visited_folders: set[str] = set()
    while folder_ids:
        level = list(folder_ids)
        folder_ids.clear()
        for fid in level:
            if fid in visited_folders:
                continue
            visited_folders.add(fid)
            for child in db.session.scalars(
                select(UserUploadFolder).where(
                    UserUploadFolder.parent_id == fid,
                )
            ):
                folder_ids.append(child.id)

    # Candidate rows: direct descendants of any visited folder.  We scope
    # to tenant + dataset only — owner filtering here would exclude
    # collaborators' files that were uploaded under different owner_ids
    # into the same ``.files/`` folder.  The only real access gate is the
    # html_file_row UUID held by the caller (they already had a preview
    # blob served to them).
    stmt = select(UserUploadFile).where(
        UserUploadFile.tenant_id == tenant_id,
        UserUploadFile.dataset_id == dataset_id,
        UserUploadFile.folder_id.in_(visited_folders),
        UserUploadFile.original_name == basename,
    )
    if owner_id is not None:
        stmt = stmt.where(UserUploadFile.owner_id == owner_id)
    candidates: list[UserUploadFile] = list(db.session.scalars(stmt))
    if not candidates:
        raise NotFound("Resource not found")

    # Prefer the candidate whose in-folder relative path matches ``rel``
    # exactly.  If we have only one folder, this degenerates to the single
    # direct descendant — which is what 99% of user uploads look like.
    for cand in candidates:
        cand_parts: list[str] = []
        cur_fid = cand.folder_id
        while cur_fid and cur_fid not in ("", None, resource_dir_row.id):
            f = db.session.get(UserUploadFolder, cur_fid)
            if f is None:
                break
            cand_parts.insert(0, f.name)
            cur_fid = f.parent_id
        in_folder_rel = "/".join(cand_parts + [cand.original_name])
        if in_folder_rel == cleaned:
            return storage.load(cand.storage_key), cand.ext

    # Ambiguity fallback: first match.  The folder_id is ordered by
    # insertion (uuidv7), so "first" is deterministic — the user can see
    # which file won by looking at what the browser loads.
    pick = candidates[0]
    return storage.load(pick.storage_key), pick.ext


# ---------------------------------------------------------------------------
# Folder endpoints
# ---------------------------------------------------------------------------


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/tree")
class FileManagerTreeApi(Resource):
    """Return the user's full folder tree (with per-folder aggregates)."""

    @console_ns.doc("file_manager_tree")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        tree = FileManagerService.list_folder_tree(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
        )
        return {"tree": [_serialize_folder(n) for n in tree]}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/summary")
class FileManagerSummaryApi(Resource):
    """Return user-level aggregates (file + folder counts)."""

    @console_ns.doc("file_manager_summary")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        return FileManagerService.get_summary(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/folders")
class FileManagerFolderListApi(Resource):
    """Create a folder."""

    @console_ns.doc("file_manager_create_folder")
    @console_ns.expect(CreateFolderRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = CreateFolderRequest.model_validate(request.get_json(force=True) or {})
        try:
            folder = FileManagerService.create_folder(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                parent_id=payload.parent_id,
                name=payload.name,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {
            "id": folder.id,
            "parent_id": folder.parent_id,
            "name": folder.name,
        }, 201


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/folders/<uuid:folder_id>")
class FileManagerFolderApi(Resource):
    """Rename / delete a folder."""

    @console_ns.doc("file_manager_rename_folder")
    @console_ns.expect(RenameFolderRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def patch(self, dataset_id: UUID, folder_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = RenameFolderRequest.model_validate(request.get_json(force=True) or {})
        try:
            folder = FileManagerService.rename_folder(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                folder_id=str(folder_id),
                new_name=payload.name,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {"id": folder.id, "name": folder.name, "parent_id": folder.parent_id}

    @console_ns.doc("file_manager_delete_folder")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, folder_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        try:
            FileManagerService.delete_folder(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                folder_id=str(folder_id),
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {"result": "ok"}, 204


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/folders:ensurePath")
class FileManagerFoldersEnsurePathApi(Resource):
    """Walk-or-create a nested path of folders under a starting parent.

    Used by the directory-upload flow to mirror the local sub-folder tree
    server-side.  Accepts ``parent_id`` (optional) and ``path_parts`` — an
    ordered list of folder names from the starting parent down to the
    deepest desired folder.  Returns the deepest folder's id/name so the
    caller can immediately use it for subsequent file uploads.
    """

    @console_ns.doc("file_manager_ensure_folder_path")
    @console_ns.expect(EnsureFolderPathRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = EnsureFolderPathRequest.model_validate(request.get_json(force=True) or {})
        try:
            folder = FileManagerService.ensure_folder_path(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                parent_id=payload.parent_id,
                path_parts=payload.path_parts,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {
            "id": folder.id,
            "parent_id": folder.parent_id,
            "name": folder.name,
        }


# ---------------------------------------------------------------------------
# File endpoints
# ---------------------------------------------------------------------------


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files")
class FileManagerFileListApi(Resource):
    """List files in a folder / direct-upload a small file."""

    @console_ns.doc("file_manager_list_files")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        folder_id = request.args.get("folder_id") or None
        sort_by = request.args.get("sort_by") or "created_at"
        sort_dir = request.args.get("sort_dir") or "desc"
        keyword = request.args.get("keyword") or None

        # 服务端分页：仅当调用方显式传 page/limit 时启用，未传时保持旧的
        # 全量返回行为（文档管理页、离线检测页等既有调用方不受影响）。
        page: int | None = None
        limit: int | None = None
        if request.args.get("page") is not None or request.args.get("limit") is not None:
            try:
                page = max(int(request.args.get("page") or 1), 1)
                limit = min(max(int(request.args.get("limit") or 50), 1), 200)
            except ValueError:
                return {"message": "Invalid page/limit."}, 400

        files, total = FileManagerService.list_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            folder_id=folder_id,
            sort_by=sort_by,
            sort_dir=sort_dir,
            keyword=keyword,
            page=page,
            limit=limit,
        )
        masked_summary = _masked_summary_for_files(files, current_tenant_id)
        serialized = []
        for f in files:
            summary = masked_summary.get(f.id)
            serialized.append(_serialize_file(
                f,
                summary[0] if summary else None,
                summary[1] if summary else 0,
            ))
        response: dict = {"files": serialized}
        if page is not None and limit is not None:
            response.update({"total": total, "page": page, "limit": limit})
        return response

    @console_ns.doc("file_manager_direct_upload")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        """Direct small-file upload (multipart/form-data).

        Form fields:
        - ``file``: the binary payload (required)
        - ``folder_id``: optional target folder UUID
        - ``file_hash``: optional SHA-256; computed server-side if absent
        """
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)

        if "file" not in request.files:
            return {"message": "缺少 file 字段"}, 400
        upload = request.files["file"]
        original_name = upload.filename or "unnamed"
        # Strip any client-supplied path segments (Windows ``\\`` vs POSIX ``/``).
        original_name = os.path.basename(original_name.replace("\\", "/"))
        ext = normalize_double_suffix_ext(
            original_name, os.path.splitext(original_name)[1].lstrip(".")
        )
        if not ext:
            return {"message": "无法识别文件扩展名"}, 400

        content = upload.read()
        folder_id = request.form.get("folder_id") or None
        file_hash = request.form.get("file_hash") or hashlib.sha256(content).hexdigest()
        conflict_policy = request.form.get("conflict_policy") or "rename"
        if conflict_policy not in CONFLICT_POLICIES:
            return {"message": f"未知的同名文件处理策略：{conflict_policy}"}, 400

        try:
            session_row, file_row = UploadSessionService.save_direct_upload(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                folder_id=folder_id,
                original_name=original_name,
                ext=ext,
                content=content,
                file_hash=file_hash,
                conflict_policy=conflict_policy,
            )
        except ValueError as e:
            return {"message": str(e)}, 400

        return {
            "session": _serialize_session(session_row),
            "file": _serialize_file(file_row),
        }, 201


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files/<file_id>/download")
class FileManagerFileDownloadApi(Resource):
    """Stream a file back to the client (Content-Disposition: attachment).

    ``file_id`` accepts a real user_upload_files UUID plus the virtual
    system-library ids: ``ds-<document uuid>`` (02 速检文档) and
    ``msk-<task-file uuid>`` (03 脱敏后文档) — see
    :func:`_load_library_file_payload`.
    """

    @console_ns.doc("file_manager_download_file")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, file_id: str):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        data, original_name, ext = _load_library_file_payload(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_id=file_id,
        )

        from urllib.parse import quote

        encoded_name = quote(original_name)
        return Response(
            data,
            mimetype=_guess_mime_type(ext),
            headers={
                "Content-Disposition": (
                    f"attachment; filename*=UTF-8''{encoded_name}"
                ),
                "Content-Length": str(len(data)),
            },
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files/<file_id>/preview")
class FileManagerFilePreviewApi(Resource):
    """Inline-preview endpoint (Content-Disposition: inline).

    Currently returns the full body — Range support can be added later
    if media scrubbing becomes a hotspot.  ``file_id`` accepts real and
    virtual system-library ids (see :func:`_load_library_file_payload`).

    HTML files additionally have their ``.files/`` resource references
    rewritten to absolute URLs pointing at the sibling
    ``FileManagerHtmlResourceApi`` endpoint (same tenant/dataset scoping).
    Non-HTML files with the virtual ``ds-`` / ``msk-`` prefix keep the
    raw bytes untouched — the prefix forms point at system-library rows
    that don't live in the user's folder tree so they have no sibling
    ``.files/`` folder to scan.
    """

    @console_ns.doc("file_manager_preview_file")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, file_id: str):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        data, original_name, ext = _load_library_file_payload(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_id=file_id,
        )

        # Legacy .doc：和 doc-masking local-file-download 的 .doc 分支一致，
        # 用 LibreOffice 即时转成 .docx 字节再返回，前端复用 docx-preview 渲染。
        # 转换仅用于预览，存储里的原文件不改动。
        if ext == "doc":
            from core.rag.extractor.doc_converter import DocConversionError, convert_doc_to_docx

            try:
                with tempfile.TemporaryDirectory(prefix="dify_preview_doc_") as tmp_dir:
                    input_path = os.path.join(tmp_dir, "input.doc")
                    pathlib.Path(input_path).write_bytes(data)
                    docx_path = convert_doc_to_docx(input_path, output_dir=tmp_dir)
                    data = pathlib.Path(docx_path).read_bytes()
            except DocConversionError as doc_conversion_error:
                raise DocConversionFailedError(str(doc_conversion_error))
            ext = "docx"

        # .tif/.tiff：Chrome/Edge/Firefox 的 <img> 不支持 TIFF，复用 doc-masking
        # 预览的同一转换即时转成 PNG 字节返回（仅预览，存储原文件不变）。
        if ext in ("tif", "tiff"):
            try:
                with tempfile.TemporaryDirectory(prefix="dify_preview_tif_") as tmp_dir:
                    input_path = os.path.join(tmp_dir, f"input.{ext}")
                    pathlib.Path(input_path).write_bytes(data)
                    data = _convert_tiff_to_png_bytes(input_path)
            except Exception as tiff_error:
                raise DocConversionFailedError(str(tiff_error)) from tiff_error
            ext = "png"

        # HTML bytes: detect sibling .files folder and rewrite refs.
        if ext in ("html", "htm"):
            # Only real UserUploadFile rows (plain UUID, no ds-/msk- prefix)
            # have a folder_id we can walk.  Virtual prefix ids are system-
            # library rows — they'd return None here and we just skip the
            # rewrite, which is fine because those rows never have siblings.
            html_row = FileManagerService.get_file(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                file_id=file_id,
            )
            if html_row is not None:
                resource_dir_row = _find_html_resource_dir_row(
                    tenant_id=current_tenant_id,
                    dataset_id=dataset_id_str,
                    owner_id=current_user.id,
                    html_file_row=html_row,
                    html_text=data,
                )
                if resource_dir_row is not None:
                    from lxml import html as lxml_html

                    parser = lxml_html.HTMLParser(encoding=None)
                    tree = lxml_html.fromstring(data, parser=parser)
                    resource_dir_name = resource_dir_row.name
                    _rewrite_html_refs_to_api(
                        tree, resource_dir_name, dataset_id_str, html_row.id
                    )
                    # ``encoding=None`` 让 lxml 按原始 meta 声明解码，但
                    # 重写输出强制 utf-8，和 doc-masking html-preview 保持
                    # 一致——浏览器端已经通过 <base> + Blob(type=text/html;charset=utf-8)
                    # 兜底，不会出现编码错配。
                    data = lxml_html.tostring(tree, encoding="utf-8", method="html")

        # txt / csv / md: 复用 doc-masking local-file-download 的编码探测
        # 路径（UTF-8 / BOM / GB18030 / GBK / GB2312 自动识别），统一转成
        # UTF-8 返回，避免前端 Response.text() 默认按 UTF-8 解码时出现
        # "锟斤拷"双重乱码。storage 里存的是原始上传字节，不做任何改动。
        if ext in ("txt", "csv", "md", "markdown"):
            from internal.txt_mask.text_encoding import read_text_file
            text, _codec = read_text_file(data)
            data = text.encode("utf-8")

        return Response(
            data,
            mimetype=_guess_mime_type(ext),
            headers={
                "Content-Disposition": "inline",
                "Content-Length": str(len(data)),
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=60",
            },
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/html-resource")
class FileManagerHtmlResourceApi(Resource):
    """Serve a single resource file from an HTML file's sibling ``.files`` dir.

    Used only by the HTML preview endpoint — rewritten src/href/srcset tokens
    point here so the iframe <img> / <link> subresource requests resolve
    correctly.

    No login required.  Access control is two-fold:

    * ``dataset_id`` is in the URL path (client already knows it from the
      preview address bar).
    * ``file_id`` in the query is the HTML file's UUID — 128-bit random
      (uuidv7), unguessable.  Any caller who has a preview blob that
      references ``html-resource?file_id=<uuid>`` must have had that
      blob served to them already by the preview endpoint, so the
      resource endpoint is effectively gated by the same session.

    Tenant/dataset scope is still enforced (resolved from the HTML row
    itself), and ``rel`` is traversal-checked at the basename level before
    any DB walk.  ``.files`` folder discovery and folder-tree BFS match the
    logged-in :func:`_load_html_resource_payload` path exactly.

    Cross-origin background
    -----------------------
    ``@login_required`` cannot be used here.  In dev (web:3000 ↔ api:5001
    different ports on localhost) the browser treats HTML-image requests
    from a blob iframe as cross-origin subresource loads; Flask-Security's
    default ``SameSite=Lax`` session cookie is not sent with those requests,
    so auth-required ``html-resource`` handlers always return 401 even for
    logged-in users.  Production deployments that front everything with a
    single reverse-proxy origin don't hit this — but dropping auth is safe
    in both because the UUID gate is the real boundary.  The doc-masking
    sibling ``/doc-masking-tasks/html-resource`` endpoint has the same
    SameSite issue and can be unified to this no-auth path when masking is
    migrated onto the UploadFolder model (see ``_html_resource_dir_for`` for
    the migration note).
    """

    @console_ns.doc("file_manager_html_resource")
    @console_ns.doc(params={
        "dataset_id": "Dataset ID",
        "file_id": "HTML file UUID (must be a real UserUploadFile row)",
        "rel": "Resource path inside the sibling .files/ folder, e.g. logo.png or img/avatar.png",
    })
    @setup_required
    def get(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        file_id = request.args.get("file_id") or ""
        rel = request.args.get("rel") or ""
        # Folder name resolved while rewriting the HTML. Saved webpages name
        # the resource dir after the page title, so it can't always be derived
        # from the HTML file name; the preview threads it through explicitly.
        dir_name = request.args.get("dir") or ""
        if not file_id or not rel:
            return {"message": "file_id and rel are required"}, 400

        # Look up the HTML row — owner-scoped is not needed here; the UUID
        # alone is the access gate.  We only verify it belongs to this dataset
        # (prevents using a file_id from a different dataset).
        html_row = db.session.get(UserUploadFile, file_id)
        if html_row is None:
            raise NotFound("HTML file not found")
        if html_row.dataset_id != dataset_id_str:
            raise NotFound("HTML file not found in this dataset")

        data, ext = _load_html_resource_payload(
            tenant_id=html_row.tenant_id,
            dataset_id=dataset_id_str,
            html_file_row=html_row,
            rel=rel,
            dir_name=dir_name or None,
            # owner_id intentionally omitted — no-login endpoint so any
            # collaborator on this tenant/dataset who holds the file_id
            # UUID can fetch siblings too; the UUID itself is the gate.
        )
        if (ext or "").lower().lstrip(".") == "css":
            # Stylesheets are fetched through the API, so their relative
            # url(...) refs must be re-anchored to the .files folder too.
            data = _rewrite_css_resource_refs(
                data, rel, dataset_id_str, file_id, dir_name or None
            )
        return Response(
            data,
            mimetype=_guess_resource_mime(rel, ext),
            headers={
                "Content-Disposition": "inline",
                "Content-Length": str(len(data)),
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=300",
            },
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files/<uuid:file_id>")
class FileManagerFileApi(Resource):
    """Delete one file."""

    @console_ns.doc("file_manager_delete_file")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, file_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        snapshots = DeleteAuditService.snapshot_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_ids=[str(file_id)],
        )
        deleted, storage_keys, masked_output_paths = FileManagerService.delete_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_ids=[str(file_id)],
        )
        if deleted == 0:
            raise NotFound("File not found.")
        storage_results = _delete_storage_objects(storage_keys)
        _delete_masked_artifacts(masked_output_paths)
        _record_delete_audit(
            current_user,
            current_tenant_id,
            dataset_id_str,
            snapshots=snapshots,
            storage_results=storage_results,
            operation_type="single",
        )
        return {"result": "ok", "deleted": deleted}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files:batchDelete")
class FileManagerFileBatchDeleteApi(Resource):
    """Batch delete files (body: ``{file_ids: [...]}``)."""

    @console_ns.doc("file_manager_batch_delete_files")
    @console_ns.expect(DeleteFilesRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = DeleteFilesRequest.model_validate(request.get_json(force=True) or {})
        snapshots = DeleteAuditService.snapshot_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_ids=payload.file_ids,
        )
        deleted, storage_keys, masked_output_paths = FileManagerService.delete_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_ids=payload.file_ids,
        )
        storage_results = _delete_storage_objects(storage_keys)
        _delete_masked_artifacts(masked_output_paths)
        _record_delete_audit(
            current_user,
            current_tenant_id,
            dataset_id_str,
            snapshots=snapshots,
            storage_results=storage_results,
            operation_type="batch",
        )
        return {"result": "ok", "deleted": deleted}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files:checkConflicts")
class FileManagerNameConflictsApi(Resource):
    """Check which upload names already exist in their target folders.

    The front-end asks this BEFORE creating sessions so it can prompt the
    user once for the whole batch (覆盖 / 保留两份 / 全部跳过).
    """

    @console_ns.doc("file_manager_check_name_conflicts")
    @console_ns.expect(CheckNameConflictsRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = CheckNameConflictsRequest.model_validate(request.get_json(force=True) or {})

        by_folder: dict[str | None, list[str]] = {}
        for item in payload.items:
            by_folder.setdefault(item.folder_id, []).append(item.name)

        conflicts: list[dict] = []
        for folder_id, names in by_folder.items():
            taken = FileManagerService.find_name_conflicts(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                folder_id=folder_id,
                names=names,
            )
            conflicts.extend({"folder_id": folder_id, "name": name} for name in taken)
        return {"conflicts": conflicts}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/delete-audits")
class FileManagerDeleteAuditListApi(Resource):
    """Paginated delete-audit log query for the 数据审计 page."""

    @console_ns.doc("file_manager_list_delete_audits")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        args = request.args
        try:
            page = int(args.get("page", 1))
            limit = int(args.get("limit", 10))
        except (TypeError, ValueError):
            raise Forbidden("Invalid page/limit.")
        return DeleteAuditService.list_audit_logs(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            page=page,
            limit=limit,
            keyword=(args.get("keyword") or "").strip() or None,
            result=(args.get("result") or "").strip() or None,
            sort=args.get("sort") or "-deleted_at",
        )


# ---------------------------------------------------------------------------
# Quota & runtime limits
# ---------------------------------------------------------------------------


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/quota")
class FileManagerQuotaApi(Resource):
    """Return ``{used_bytes, total_bytes, remaining_bytes}`` for the user."""

    @console_ns.doc("file_manager_quota")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        return FileManagerService.get_quota_usage(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/limits")
class FileManagerLimitsApi(Resource):
    """Read / update the five uploadcfg rows."""

    @console_ns.doc("file_manager_get_limits")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, _ = current_account_with_tenant()
        _get_dataset_or_404(dataset_id, current_user)
        return get_upload_limits(force_refresh=False)

    @console_ns.doc("file_manager_update_limits")
    @console_ns.expect(UpdateLimitsRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        if not CustomRoleService.can_account_use_button(current_tenant_id, current_user.id, "storage.save"):
            raise Forbidden("当前角色无权限")
        _get_dataset_or_404(dataset_id, current_user)
        payload = UpdateLimitsRequest.model_validate(request.get_json(force=True) or {})
        updates = {k: v for k, v in payload.model_dump().items() if v is not None}
        if not updates:
            return {"message": "未提供任何需要更新的字段"}, 400
        return update_upload_limits(updates)


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/allowed-extensions")
class FileManagerAllowedExtensionsApi(Resource):
    """Read / update the processable-extension allow-list (uploadcfg/ALLOWED_EXTS)."""

    @console_ns.doc("file_manager_get_allowed_extensions")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, _ = current_account_with_tenant()
        _get_dataset_or_404(dataset_id, current_user)
        return {
            "groups": PROCESSABLE_EXTENSION_GROUPS,
            "allowed": sorted(get_enabled_extensions()),
            "effective": sorted(get_allowed_extensions()),
            "gates": get_gate_status(),
        }

    @console_ns.doc("file_manager_update_allowed_extensions")
    @console_ns.expect(UpdateAllowedExtensionsRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        if not CustomRoleService.can_account_use_button(current_tenant_id, current_user.id, "storage.save"):
            raise Forbidden("当前角色无权限")
        _get_dataset_or_404(dataset_id, current_user)
        payload = UpdateAllowedExtensionsRequest.model_validate(request.get_json(force=True) or {})
        allowed = update_allowed_extensions(payload.allowed)
        return {
            "groups": PROCESSABLE_EXTENSION_GROUPS,
            "allowed": sorted(allowed),
            "effective": sorted(get_allowed_extensions()),
            "gates": get_gate_status(),
        }


# ---------------------------------------------------------------------------
# Resumable chunked-upload endpoints
# ---------------------------------------------------------------------------


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/init")
class FileManagerUploadInitApi(Resource):
    """Initialise (or resume) a chunked-upload session."""

    @console_ns.doc("file_manager_upload_init")
    @console_ns.expect(InitUploadRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = InitUploadRequest.model_validate(request.get_json(force=True) or {})
        try:
            result = UploadSessionService.init_session(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                folder_id=payload.folder_id,
                original_name=payload.original_name,
                ext=normalize_double_suffix_ext(payload.original_name, payload.ext),
                size_bytes=payload.size_bytes,
                file_hash=payload.file_hash,
                total_chunks=payload.total_chunks,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {
            "session_id": result["session"].id,
            "uploaded_chunk_indexes": result["uploaded_chunk_indexes"],
            "resumed": result["resumed"],
            "session": _serialize_session(result["session"], result["uploaded_chunk_indexes"]),
        }, 201


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/chunk")
class FileManagerUploadChunkApi(Resource):
    """Receive a single chunk (multipart/form-data).

    Form fields:
    - ``session_id``: target session UUID
    - ``chunk_index``: zero-based index
    - ``file``: this chunk's binary payload
    """

    @console_ns.doc("file_manager_upload_chunk")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)

        session_id = request.form.get("session_id")
        chunk_index_raw = request.form.get("chunk_index")
        if not session_id or chunk_index_raw is None:
            return {"message": "缺少 session_id 或 chunk_index"}, 400
        try:
            chunk_index = int(chunk_index_raw)
        except ValueError:
            return {"message": "chunk_index 必须是整数"}, 400
        if "file" not in request.files:
            return {"message": "缺少 file 字段"}, 400
        content = request.files["file"].read()

        try:
            result = UploadSessionService.upload_chunk(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=session_id,
                chunk_index=chunk_index,
                content=content,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return result, 201


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/merge")
class FileManagerUploadMergeApi(Resource):
    """Merge every received chunk into the final storage object."""

    @console_ns.doc("file_manager_upload_merge")
    @console_ns.expect(MergeUploadRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = MergeUploadRequest.model_validate(request.get_json(force=True) or {})
        try:
            file_row = UploadSessionService.merge_chunks(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=payload.session_id,
                conflict_policy=payload.conflict_policy,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {"file": _serialize_file(file_row)}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads")
class FileManagerUploadListApi(Resource):
    """List the user's upload sessions (上传清单 page)."""

    @console_ns.doc("file_manager_upload_list")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        status = request.args.get("status") or None
        name = request.args.get("name") or None
        try:
            page = max(int(request.args.get("page", 1)), 1)
        except (TypeError, ValueError):
            page = 1
        try:
            limit_raw = int(request.args.get("limit", 20))
            limit = min(max(limit_raw, 1), 200)
        except (TypeError, ValueError):
            limit = 20
        items, total = UploadSessionService.list_sessions(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            status=status,
            name_keyword=name,
            page=page,
            limit=limit,
        )
        return {
            "sessions": [_serialize_session(s) for s in items],
            "total": total,
            "page": page,
            "limit": limit,
        }


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/<uuid:session_id>")
class FileManagerUploadSessionApi(Resource):
    """Get status / cancel / hard-delete one upload session."""

    @console_ns.doc("file_manager_upload_status")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, session_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        try:
            result = UploadSessionService.get_session_status(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=str(session_id),
            )
        except ValueError as e:
            raise NotFound(str(e))
        return _serialize_session(result["session"], result["uploaded_chunk_indexes"])

    @console_ns.doc("file_manager_upload_delete_record")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, dataset_id: UUID, session_id: UUID):
        """Hard-delete a terminal session record from the 上传清单."""
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        try:
            UploadSessionService.delete_session_record(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=str(session_id),
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {"result": "ok"}, 204


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/<uuid:session_id>/cancel")
class FileManagerUploadCancelApi(Resource):
    """Cancel an in-flight upload; temp chunks are deleted."""

    @console_ns.doc("file_manager_upload_cancel")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, session_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        try:
            session_row = UploadSessionService.cancel_session(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=str(session_id),
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {"session": _serialize_session(session_row)}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/<uuid:session_id>/pause")
class FileManagerUploadPauseApi(Resource):
    """Mark an in-flight upload as PAUSED."""

    @console_ns.doc("file_manager_upload_pause")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, session_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        try:
            session_row = UploadSessionService.pause_session(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=str(session_id),
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {"session": _serialize_session(session_row)}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/<uuid:session_id>/fail")
class FileManagerUploadFailApi(Resource):
    """Report a client-side upload failure; the session is marked FAILED."""

    @console_ns.doc("file_manager_upload_fail")
    @console_ns.expect(FailUploadRequest)
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, session_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        payload = FailUploadRequest.model_validate(request.get_json(force=True) or {})
        try:
            session_row = UploadSessionService.fail_session(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=str(session_id),
                error_message=payload.error_message,
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        if session_row is None:
            return {"message": "上传会话不存在"}, 404
        return {"session": _serialize_session(session_row)}


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/uploads/<uuid:session_id>/resume")
class FileManagerUploadResumeApi(Resource):
    """Resume a PAUSED / FAILED session — returns the missing-chunk list."""

    @console_ns.doc("file_manager_upload_resume")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, session_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        try:
            result = UploadSessionService.resume_session(
                tenant_id=current_tenant_id,
                dataset_id=dataset_id_str,
                owner_id=current_user.id,
                session_id=str(session_id),
            )
        except ValueError as e:
            return {"message": str(e)}, 400
        return {
            "session": _serialize_session(result["session"], result["uploaded_chunk_indexes"]),
            "uploaded_chunk_indexes": result["uploaded_chunk_indexes"],
        }
