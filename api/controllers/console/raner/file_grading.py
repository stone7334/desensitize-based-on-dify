"""Console API for the 文件定级 (file grading) pages.

Endpoints aggregate locally-detected sensitive entities
(``datasets_detection_task_files``) into per-file GB/T 42460-2023 grades
(1级 highest risk … 4级 no identifier) plus dataset-level summary
statistics.  Grading rules live in :mod:`services.gbt_grading_service`
and :mod:`services.file_grading_service`; this module only parses query
parameters, checks dataset permission, and serialises responses.

The snapshot endpoints (``grade-all`` / ``records``) persist grading
results to ``file_grading_records`` (``gb_level`` column) so the GB/T
trace page keeps a stable ``report_no`` across re-grades.  The legacy PL
report endpoints (JSON + PDF) are commented out below — the single-file
report is now carried by the GB/T trace page.
"""

from uuid import UUID

from flask import request
from flask_restx import Resource
from werkzeug.exceptions import Forbidden, NotFound

from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from libs.login import current_account_with_tenant, login_required
from services.dataset_service import DatasetService
from services.file_grading_service import (
    GB_LEVELS,
    MAX_REGRADE_RECORDS,
    get_file_grading_record,
    get_file_grading_summary,
    grade_all_files,
    grade_files,
    list_file_grading_records,
    list_graded_files,
    regrade_records,
)
from services.gbt_grading_service import DEFAULT_GBT_ENV, GbtEnvironment, build_gbt_trace


def _check_dataset_access(dataset_id: str) -> None:
    """Raise NotFound / Forbidden unless the caller may view the dataset."""
    current_user, _ = current_account_with_tenant()
    dataset = DatasetService.get_dataset(dataset_id)
    if not dataset:
        raise NotFound("Dataset not found.")
    try:
        DatasetService.check_dataset_permission(dataset, current_user)
    except Exception as e:
        raise Forbidden(str(e))


def _parse_gb_level(raw: str) -> int | None:
    """Parse the ``gb_level`` query param; invalid / missing → ``None``."""
    try:
        value = int(raw.strip())
    except (TypeError, ValueError):
        return None
    return value if value in GB_LEVELS else None


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/summary")
class FileGradingSummaryApi(Resource):
    """Dataset-wide grading summary for the overview stat cards and charts."""

    @console_ns.doc("get_file_grading_summary")
    @console_ns.doc(description="Aggregate per-file privacy grades for a dataset")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)
        return get_file_grading_summary(current_account_with_tenant()[1], dataset_id_str), 200


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/files")
class FileGradingFilesApi(Resource):
    """Paginated graded file list with GB/T level / name filters."""

    @console_ns.doc("list_graded_files")
    @console_ns.doc(description="List graded files for a dataset")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)

        page = max(request.args.get("page", default=1, type=int) or 1, 1)
        limit = min(max(request.args.get("limit", default=50, type=int) or 50, 1), 100)
        gb_level = _parse_gb_level(request.args.get("gb_level", ""))
        search = request.args.get("search", "").strip()

        return (
            list_graded_files(
                current_account_with_tenant()[1],
                dataset_id_str,
                page=page,
                limit=limit,
                gb_level=gb_level,
                search=search,
            ),
            200,
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/grade-all")
class FileGradingGradeAllApi(Resource):
    """Grade every detected file and persist the snapshot rows."""

    @console_ns.doc("grade_all_files")
    @console_ns.doc(description="Grade all detected files of a dataset and persist the results")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)
        result = grade_all_files(current_account_with_tenant()[1], dataset_id_str)
        return {"result": "success", "graded": result["graded"], "total": result["total"]}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records")
class FileGradingRecordsApi(Resource):
    """Paginated persisted grading records with keyword / GB/T level / folder filters."""

    @console_ns.doc("list_file_grading_records")
    @console_ns.doc(description="List persisted grading records for a dataset")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)

        page = max(request.args.get("page", default=1, type=int) or 1, 1)
        limit = min(max(request.args.get("limit", default=20, type=int) or 20, 1), 100)
        gb_level = _parse_gb_level(request.args.get("gb_level", ""))
        keyword = request.args.get("keyword", "").strip() or None
        # 文档库目录过滤：非法 / 缺失的 folder_id 按未传处理，保持旧行为。
        folder_id_raw = request.args.get("folder_id", "").strip() or None
        folder_id: str | None = None
        if folder_id_raw:
            try:
                folder_id = str(UUID(folder_id_raw))
            except ValueError:
                folder_id = None

        return (
            list_file_grading_records(
                current_account_with_tenant()[1],
                dataset_id_str,
                keyword=keyword,
                gb_level=gb_level,
                folder_id=folder_id,
                page=page,
                limit=limit,
            ),
            200,
        )


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records/grade")
class FileGradingRecordsGradeApi(Resource):
    """Re-grade selected records with the 报告实时口径."""

    @console_ns.doc("regrade_records")
    @console_ns.doc(description="Re-grade selected records using the masking/detection real-time source")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)

        body = request.get_json(silent=True) or {}
        record_ids = body.get("record_ids", [])
        if not isinstance(record_ids, list):
            return {"result": "error", "message": "record_ids must be a list"}, 400
        file_ids = body.get("file_ids", [])
        if not isinstance(file_ids, list):
            return {"result": "error", "message": "file_ids must be a list"}, 400

        ids = [str(x) for x in record_ids if isinstance(x, (str, UUID))]
        upload_ids = [str(x) for x in file_ids if isinstance(x, (str, UUID))]
        if len(ids) == 0 and len(upload_ids) == 0:
            return {"result": "error", "message": "record_ids and file_ids are empty"}, 400
        if len(ids) > MAX_REGRADE_RECORDS:
            return (
                {
                    "result": "error",
                    "message": f"record_ids exceeds limit {MAX_REGRADE_RECORDS}",
                },
                400,
            )
        if len(upload_ids) > MAX_REGRADE_RECORDS:
            return (
                {
                    "result": "error",
                    "message": f"file_ids exceeds limit {MAX_REGRADE_RECORDS}",
                },
                400,
            )

        tenant_id = current_account_with_tenant()[1]
        graded = 0
        total = 0
        if ids:
            result = regrade_records(tenant_id, dataset_id_str, ids)
            graded += result["graded"]
            total += result["total"]
        if upload_ids:
            result = grade_files(tenant_id, dataset_id_str, upload_ids)
            graded += result["graded"]
            total += result["total"]
        return {"result": "success", "graded": graded, "total": total}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records/<uuid:record_id>")
class FileGradingRecordDetailApi(Resource):
    """Single persisted grading record (header info for the GB/T trace page)."""

    @console_ns.doc("get_file_grading_record")
    @console_ns.doc(description="Get one persisted grading record")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "record_id": "Grading record ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, record_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)
        record = get_file_grading_record(current_account_with_tenant()[1], dataset_id_str, str(record_id))
        if record is None:
            raise NotFound("Grading record not found.")
        return record, 200


# --- PL 单文件报告（已下线，仅保留注释备查；由 GB/T trace 页替代） ---
# def _get_report_or_404(dataset_id: UUID, record_id: UUID) -> dict:
#     dataset_id_str = str(dataset_id)
#     _check_dataset_access(dataset_id_str)
#     report = get_grading_report(current_account_with_tenant()[1], dataset_id_str, str(record_id))
#     if report is None:
#         raise NotFound("Grading record not found.")
#     return report
#
#
# @console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records/<uuid:record_id>/report")
# class FileGradingReportApi(Resource):
#     """Full report payload (JSON) for one grading record."""
#
#     @console_ns.doc("get_file_grading_report")
#     @console_ns.doc(description="Get the grading report of one record")
#     @console_ns.doc(params={"dataset_id": "Dataset ID", "record_id": "Grading record ID"})
#     @setup_required
#     @login_required
#     @account_initialization_required
#     def get(self, dataset_id: UUID, record_id: UUID):
#         return _get_report_or_404(dataset_id, record_id), 200
#
#
# @console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records/<uuid:record_id>/report.pdf")
# class FileGradingReportPdfApi(Resource):
#     """PDF download of the grading report (Content-Disposition: attachment)."""
#
#     @console_ns.doc("download_file_grading_report_pdf")
#     @console_ns.doc(description="Download the grading report of one record as PDF")
#     @console_ns.doc(params={"dataset_id": "Dataset ID", "record_id": "Grading record ID"})
#     @setup_required
#     @login_required
#     @account_initialization_required
#     def get(self, dataset_id: UUID, record_id: UUID):
#         report = _get_report_or_404(dataset_id, record_id)
#
#         from services.file_grading_pdf import render_grading_report_pdf
#
#         pdf_bytes = render_grading_report_pdf(report)
#         download_name = quote(f"{report['file_name']}-定级报告.pdf")
#         return Response(
#             pdf_bytes,
#             mimetype="application/pdf",
#             headers={
#                 "Content-Disposition": f"attachment; filename*=UTF-8''{download_name}",
#                 "Content-Length": str(len(pdf_bytes)),
#             },
#         )


# ---------------------------------------------------------------------------
# GB/T 42460 去标识化效果评估
# ---------------------------------------------------------------------------

_VALID_SHARING = {"public", "controlled", "enclave"}
_VALID_LEVEL = {"high", "mid", "low"}


def _normalize_environment(raw: dict | None) -> GbtEnvironment:
    """将前端传入的环境参数归一化，缺失项回退到标准默认值。"""
    raw = raw or {}
    sharing_type = raw.get("sharing_type")
    risk_control = raw.get("risk_control")
    motivation_ability = raw.get("motivation_ability")
    breach_capability = raw.get("breach_capability")
    env: GbtEnvironment = {
        "sharing_type": (
            sharing_type if sharing_type in _VALID_SHARING else DEFAULT_GBT_ENV["sharing_type"]
        ),
        "risk_control": risk_control if risk_control in _VALID_LEVEL else DEFAULT_GBT_ENV["risk_control"],
        "motivation_ability": (
            motivation_ability if motivation_ability in _VALID_LEVEL else DEFAULT_GBT_ENV["motivation_ability"]
        ),
        "breach_capability": (
            breach_capability if breach_capability in _VALID_LEVEL else DEFAULT_GBT_ENV["breach_capability"]
        ),
        "population_ratio": float(raw.get("population_ratio", DEFAULT_GBT_ENV["population_ratio"])),
        "acquaintance_count": int(raw.get("acquaintance_count", DEFAULT_GBT_ENV["acquaintance_count"])),
        "acceptable_threshold": float(raw.get("acceptable_threshold", DEFAULT_GBT_ENV["acceptable_threshold"])),
        "age_band": int(raw.get("age_band", DEFAULT_GBT_ENV["age_band"])),
    }
    return env


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/gbt-trace")
class FileGradingGbtTraceApi(Resource):
    """GB/T 42460-2023 去标识化效果评估完整 trace（实时计算，不持久化）。"""

    @console_ns.doc("get_gbt_trace")
    @console_ns.doc(description="Compute GB/T 42460 de-identification grading trace for one file")
    @console_ns.doc(params={"dataset_id": "Dataset ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        dataset_id_str = str(dataset_id)
        _check_dataset_access(dataset_id_str)

        payload = request.get_json(silent=True) or {}
        record_id = str(payload.get("record_id") or "").strip()
        if not record_id:
            raise NotFound("record_id is required.")

        environment = _normalize_environment(payload.get("environment"))

        _, tenant_id = current_account_with_tenant()
        trace = build_gbt_trace(tenant_id, dataset_id_str, record_id, environment)
        if trace is None:
            raise NotFound("Grading record not found.")
        return trace, 200
