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
import os
from datetime import datetime
from uuid import UUID

from flask import Response, request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from werkzeug.exceptions import Forbidden, NotFound

from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.raner.doc_masking_tasks import LIBRARY_FILE_PREFIX
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from extensions.ext_storage import storage
from libs.login import current_account_with_tenant, login_required
from models.doc_masking_task import DocMaskingTaskFile, DocMaskingTaskFileStatus
from models.user_upload import UserUploadFile, UserUploadSession
from services.dataset_service import DatasetService
from services.file_manager_service import (
    PROCESSABLE_EXTENSION_GROUPS,
    FileManagerService,
    FolderNode,
    get_allowed_extensions,
    get_enabled_extensions,
    get_gate_status,
    get_upload_limits,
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


register_schema_model(console_ns, CreateFolderRequest)
register_schema_model(console_ns, RenameFolderRequest)
register_schema_model(console_ns, DeleteFilesRequest)
register_schema_model(console_ns, UpdateLimitsRequest)
register_schema_model(console_ns, InitUploadRequest)
register_schema_model(console_ns, FailUploadRequest)
register_schema_model(console_ns, EnsureFolderPathRequest)
register_schema_model(console_ns, MergeUploadRequest)


# ---------------------------------------------------------------------------
# Serializers
# ---------------------------------------------------------------------------


def _serialize_folder(node: FolderNode) -> dict:
    return {
        "id": node.id,
        "parent_id": node.parent_id,
        "name": node.name,
        "is_system": node.is_system,
        "file_count": node.file_count,
        "total_bytes": node.total_bytes,
        "children": [_serialize_folder(c) for c in node.children],
    }


def _serialize_file(f: UserUploadFile, masked_at: datetime | None = None) -> dict:
    return {
        "id": f.id,
        "folder_id": f.folder_id,
        "original_name": f.original_name,
        "ext": f.ext,
        "size_bytes": f.size_bytes,
        "file_hash": f.file_hash,
        "created_at": f.created_at.isoformat() if f.created_at else None,
        "updated_at": f.updated_at.isoformat() if f.updated_at else None,
        "masked": masked_at is not None,
        "masked_at": masked_at.isoformat() if masked_at else None,
    }


def _masked_at_for_files(files: list[UserUploadFile], tenant_id: str) -> dict[str, datetime]:
    """Map ``file_id -> latest masked_at`` for the given library files.

    Masked outputs are derivative artifacts tracked in
    ``doc_masking_task_files`` (storage-only, no ``user_upload_files`` row),
    so the library list annotates each source row from this lookup instead
    of listing them as uploads — keeping the upload quota
    (``sum(UserUploadFile.size_bytes)``) and the 上传清单 semantics intact.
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
        ).where(
            DocMaskingTaskFile.tenant_id == tenant_id,
            DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
            DocMaskingTaskFile.output_path.is_not(None),
            DocMaskingTaskFile.file_path.in_(list(path_to_id)),
        )
        .group_by(DocMaskingTaskFile.file_path)
    ).all()
    masked_at_by_id: dict[str, datetime] = {}
    for file_path, masked_at in rows:
        file_id = path_to_id.get(file_path)
        if file_id and masked_at:
            masked_at_by_id[file_id] = masked_at
    return masked_at_by_id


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
        files = FileManagerService.list_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            folder_id=folder_id,
            sort_by=sort_by,
            sort_dir=sort_dir,
        )
        masked_at_by_id = _masked_at_for_files(files, current_tenant_id)
        return {"files": [_serialize_file(f, masked_at_by_id.get(f.id)) for f in files]}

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
        ext = os.path.splitext(original_name)[1].lstrip(".").lower()
        if not ext:
            return {"message": "无法识别文件扩展名"}, 400

        content = upload.read()
        folder_id = request.form.get("folder_id") or None
        file_hash = request.form.get("file_hash") or hashlib.sha256(content).hexdigest()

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
            )
        except ValueError as e:
            return {"message": str(e)}, 400

        return {
            "session": _serialize_session(session_row),
            "file": _serialize_file(file_row),
        }, 201


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files/<uuid:file_id>/download")
class FileManagerFileDownloadApi(Resource):
    """Stream a file back to the client (Content-Disposition: attachment)."""

    @console_ns.doc("file_manager_download_file")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, file_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        file_row = FileManagerService.get_file(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_id=str(file_id),
        )
        if file_row is None:
            raise NotFound("File not found.")
        try:
            data = storage.load(file_row.storage_key)
        except FileNotFoundError:
            raise NotFound("File content missing from storage.")

        from urllib.parse import quote

        encoded_name = quote(file_row.original_name)
        return Response(
            data,
            mimetype=_guess_mime_type(file_row.ext),
            headers={
                "Content-Disposition": (
                    f"attachment; filename*=UTF-8''{encoded_name}"
                ),
                "Content-Length": str(len(data)),
            },
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-manager/files/<uuid:file_id>/preview")
class FileManagerFilePreviewApi(Resource):
    """Inline-preview endpoint (Content-Disposition: inline).

    Currently returns the full body — Range support can be added later
    if media scrubbing becomes a hotspot.
    """

    @console_ns.doc("file_manager_preview_file")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, file_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = _get_dataset_or_404(dataset_id, current_user)
        file_row = FileManagerService.get_file(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_id=str(file_id),
        )
        if file_row is None:
            raise NotFound("File not found.")
        try:
            data = storage.load(file_row.storage_key)
        except FileNotFoundError:
            raise NotFound("File content missing from storage.")

        return Response(
            data,
            mimetype=_guess_mime_type(file_row.ext),
            headers={
                "Content-Disposition": "inline",
                "Content-Length": str(len(data)),
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=60",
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
        deleted, storage_keys = FileManagerService.delete_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_ids=[str(file_id)],
        )
        if deleted == 0:
            raise NotFound("File not found.")
        for key in storage_keys:
            try:
                storage.delete(key)
            except Exception:
                logger.exception("failed to delete storage object %s", key)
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
        deleted, storage_keys = FileManagerService.delete_files(
            tenant_id=current_tenant_id,
            dataset_id=dataset_id_str,
            owner_id=current_user.id,
            file_ids=payload.file_ids,
        )
        for key in storage_keys:
            try:
                storage.delete(key)
            except Exception:
                logger.exception("failed to delete storage object %s", key)
        return {"result": "ok", "deleted": deleted}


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
        current_user, _ = current_account_with_tenant()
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
        current_user, _ = current_account_with_tenant()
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
                ext=payload.ext.lower(),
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
