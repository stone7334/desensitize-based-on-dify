from urllib.parse import quote
from uuid import UUID

from flask import Response, request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import select
from werkzeug.exceptions import NotFound

import services
from controllers.common.errors import UnsupportedFileTypeError
from controllers.common.file_response import enforce_download_for_html
from controllers.common.schema import register_schema_models
from controllers.files import files_ns
from extensions.ext_database import db
from graphon.file import helpers as file_helpers
from internal.image_mask.burn_in import load_cached_masked_image
from models.model import UploadFile
from services.account_service import TenantService
from services.file_service import FileService


class FileSignatureQuery(BaseModel):
    timestamp: str = Field(..., description="Unix timestamp used in the signature")
    nonce: str = Field(..., description="Random string for signature")
    sign: str = Field(..., description="HMAC signature")


class FilePreviewQuery(FileSignatureQuery):
    as_attachment: bool = Field(default=False, description="Whether to download as attachment")


register_schema_models(files_ns, FileSignatureQuery, FilePreviewQuery)


@files_ns.route("/<uuid:file_id>/image-preview")
class ImagePreviewApi(Resource):
    """Deprecated endpoint for retrieving image previews."""

    @files_ns.doc("get_image_preview")
    @files_ns.doc(description="Retrieve a signed image preview for a file")
    @files_ns.doc(
        params={
            "file_id": "ID of the file to preview",
            "timestamp": "Unix timestamp used in the signature",
            "nonce": "Random string used in the signature",
            "sign": "HMAC signature verifying the request",
        }
    )
    @files_ns.doc(
        responses={
            200: "Image preview returned successfully",
            400: "Missing or invalid signature parameters",
            415: "Unsupported file type",
        }
    )
    def get(self, file_id: UUID):
        file_id_str = str(file_id)

        args = FileSignatureQuery.model_validate(request.args.to_dict(flat=True))
        timestamp = args.timestamp
        nonce = args.nonce
        sign = args.sign

        try:
            generator, mimetype = FileService(db.engine).get_image_preview(
                file_id=file_id_str,
                timestamp=timestamp,
                nonce=nonce,
                sign=sign,
            )
        except services.errors.file.UnsupportedFileTypeError:
            raise UnsupportedFileTypeError()

        return Response(generator, mimetype=mimetype)


@files_ns.route("/<uuid:file_id>/file-preview")
class FilePreviewApi(Resource):
    @files_ns.doc("get_file_preview")
    @files_ns.doc(description="Download a file preview or attachment using signed parameters")
    @files_ns.doc(
        params={
            "file_id": "ID of the file to preview",
            "timestamp": "Unix timestamp used in the signature",
            "nonce": "Random string used in the signature",
            "sign": "HMAC signature verifying the request",
            "as_attachment": "Whether to download the file as an attachment",
        }
    )
    @files_ns.doc(
        responses={
            200: "File stream returned successfully",
            400: "Missing or invalid signature parameters",
            404: "File not found",
            415: "Unsupported file type",
        }
    )
    def get(self, file_id: UUID):
        file_id_str = str(file_id)

        args = FilePreviewQuery.model_validate(request.args.to_dict(flat=True))

        try:
            generator, upload_file = FileService(db.engine).get_file_generator_by_file_id(
                file_id=file_id_str,
                timestamp=args.timestamp,
                nonce=args.nonce,
                sign=args.sign,
            )
        except services.errors.file.UnsupportedFileTypeError:
            raise UnsupportedFileTypeError()

        response = Response(
            generator,
            mimetype=upload_file.mime_type,
            direct_passthrough=True,
            headers={},
        )
        # add Accept-Ranges header for audio/video files
        if upload_file.mime_type in [
            "audio/mpeg",
            "audio/wav",
            "audio/mp4",
            "audio/ogg",
            "audio/flac",
            "audio/aac",
            "video/mp4",
            "video/webm",
            "video/quicktime",
            "audio/x-m4a",
        ]:
            response.headers["Accept-Ranges"] = "bytes"
        if upload_file.size > 0:
            response.headers["Content-Length"] = str(upload_file.size)
        if args.as_attachment:
            encoded_filename = quote(upload_file.name)
            response.headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{encoded_filename}"
        response.headers["Content-Type"] = "application/octet-stream"

        enforce_download_for_html(
            response,
            mime_type=upload_file.mime_type,
            filename=upload_file.name,
            extension=upload_file.extension,
        )

        return response


@files_ns.route("/<uuid:file_id>/masked-image")
class MaskedImageApi(Resource):
    """Burned masked copy of a detected image — signed public access.

    This lives under the ``files`` blueprint (not the console blueprint) on
    purpose: the markdown ``<img>`` tag that renders detected images requests
    ``/files/<id>/file-preview?...&sign=...`` directly in the browser, which
    sends NO Authorization header.  A console-login endpoint would therefore
    401 and the image would break.  We instead reuse the exact same signed-URL
    mechanism as ``file-preview`` (``verify_tool_file_signature`` / HMAC, the
    ``file-preview|`` signed payload is path-independent) so the signature on
    the existing preview URL authorizes this endpoint too.

    Returns the already-burned PNG from storage (cache reads only — burning
    happens in the detection paths, never here), or 404 when no masked copy
    is available — the frontend treats 404 as an error state (placeholder
    with retry button), and does NOT fall back to the original image.
    """

    @files_ns.doc("get_masked_image")
    @files_ns.doc(
        description="Retrieve the burned (mask-painted) copy of a detected image. "
        "Reuses the file-preview signed parameters.",
    )
    def get(self, file_id: UUID):
        file_id_str = str(file_id)
        args = FileSignatureQuery.model_validate(request.args.to_dict(flat=True))

        # Same signature guard as file-preview (HMAC + access timeout).
        result = file_helpers.verify_file_signature(
            upload_file_id=file_id_str,
            timestamp=args.timestamp,
            nonce=args.nonce,
            sign=args.sign,
        )
        if not result:
            raise NotFound("File not found or signature is invalid")

        upload_file = db.session.scalar(select(UploadFile).where(UploadFile.id == file_id_str).limit(1))
        if not upload_file:
            raise NotFound("File not found or signature is invalid")

        png = load_cached_masked_image(file_id_str, str(upload_file.tenant_id or ""))
        if not png:
            raise NotFound("masked image not found")

        return Response(png, mimetype="image/png", headers={"Cache-Control": "no-store"})


@files_ns.route("/workspaces/<uuid:workspace_id>/webapp-logo")
class WorkspaceWebappLogoApi(Resource):
    @files_ns.doc("get_workspace_webapp_logo")
    @files_ns.doc(description="Fetch the custom webapp logo for a workspace")
    @files_ns.doc(
        params={
            "workspace_id": "Workspace identifier",
        }
    )
    @files_ns.doc(
        responses={
            200: "Logo returned successfully",
            404: "Webapp logo not configured",
            415: "Unsupported file type",
        }
    )
    def get(self, workspace_id: UUID):
        workspace_id_str = str(workspace_id)

        custom_config = TenantService.get_custom_config(workspace_id_str)
        webapp_logo_file_id = custom_config.get("replace_webapp_logo") if custom_config is not None else None

        if not webapp_logo_file_id:
            raise NotFound("webapp logo is not found")

        try:
            generator, mimetype = FileService(db.engine).get_public_image_preview(
                webapp_logo_file_id,
            )
        except services.errors.file.UnsupportedFileTypeError:
            raise UnsupportedFileTypeError()

        return Response(generator, mimetype=mimetype)
