"""Console API for the 文件定级 (file grading) overview page.

Read-only endpoints that aggregate locally-detected sensitive entities
(``datasets_detection_task_files``) into per-file privacy grades
(PL4 / PL3-3 / PL3-2 / PL3-1 / PL2 / PL1) plus dataset-level summary
statistics.  Grading rules and level resolution live in
:mod:`services.file_grading_service`; this module only parses query
parameters, checks dataset permission, and serialises responses.

The snapshot endpoints (``grade-all`` / ``records`` / report + PDF
download) persist grading results to ``file_grading_records`` so reports
keep a stable ``report_no`` across re-grades.
"""

from urllib.parse import quote
from uuid import UUID

from flask import Response, request
from flask_restx import Resource
from werkzeug.exceptions import Forbidden, NotFound

from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from libs.login import current_account_with_tenant, login_required
from services.dataset_service import DatasetService
from services.file_grading_service import (
    ALL_GRADES,
    get_file_grading_summary,
    get_grading_report,
    grade_all_files,
    list_file_grading_records,
    list_graded_files,
)
from services.gbt_grading_service import GbtEnvironment, build_gbt_trace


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
    """Paginated graded file list with grade / name filters."""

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
        grade = request.args.get("grade", "").strip() or None
        if grade and grade not in ALL_GRADES:
            grade = None
        search = request.args.get("search", "").strip()

        return (
            list_graded_files(
                current_account_with_tenant()[1],
                dataset_id_str,
                page=page,
                limit=limit,
                grade=grade,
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
    """Paginated persisted grading records with keyword / grade / folder filters."""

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
        grade = request.args.get("grade", "").strip() or None
        if grade and grade not in ALL_GRADES:
            grade = None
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
                grade=grade,
                folder_id=folder_id,
                page=page,
                limit=limit,
            ),
            200,
        )


def _get_report_or_404(dataset_id: UUID, record_id: UUID) -> dict:
    dataset_id_str = str(dataset_id)
    _check_dataset_access(dataset_id_str)
    report = get_grading_report(current_account_with_tenant()[1], dataset_id_str, str(record_id))
    if report is None:
        raise NotFound("Grading record not found.")
    return report


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records/<uuid:record_id>/report")
class FileGradingReportApi(Resource):
    """Full report payload (JSON) for one grading record."""

    @console_ns.doc("get_file_grading_report")
    @console_ns.doc(description="Get the grading report of one record")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "record_id": "Grading record ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, record_id: UUID):
        return _get_report_or_404(dataset_id, record_id), 200


@console_ns.route("/datasets/<uuid:dataset_id>/file-grading/records/<uuid:record_id>/report.pdf")
class FileGradingReportPdfApi(Resource):
    """PDF download of the grading report (Content-Disposition: attachment)."""

    @console_ns.doc("download_file_grading_report_pdf")
    @console_ns.doc(description="Download the grading report of one record as PDF")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "record_id": "Grading record ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, record_id: UUID):
        report = _get_report_or_404(dataset_id, record_id)

        from services.file_grading_pdf import render_grading_report_pdf

        pdf_bytes = render_grading_report_pdf(report)
        download_name = quote(f"{report['file_name']}-定级报告.pdf")
        return Response(
            pdf_bytes,
            mimetype="application/pdf",
            headers={
                "Content-Disposition": f"attachment; filename*=UTF-8''{download_name}",
                "Content-Length": str(len(pdf_bytes)),
            },
        )


# ---------------------------------------------------------------------------
# GB/T 42460 去标识化效果评估
# ---------------------------------------------------------------------------

# 环境参数默认值（取标准附录 D.2 示例）
_DEFAULT_ENV: GbtEnvironment = {
    "sharing_type": "enclave",
    "risk_control": "high",
    "motivation_ability": "mid",
    "breach_capability": "high",
    "population_ratio": 0.00108,
    "acquaintance_count": 150,
    "acceptable_threshold": 0.05,
    "age_band": 5,
}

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
            sharing_type if sharing_type in _VALID_SHARING else _DEFAULT_ENV["sharing_type"]
        ),
        "risk_control": risk_control if risk_control in _VALID_LEVEL else _DEFAULT_ENV["risk_control"],
        "motivation_ability": (
            motivation_ability if motivation_ability in _VALID_LEVEL else _DEFAULT_ENV["motivation_ability"]
        ),
        "breach_capability": (
            breach_capability if breach_capability in _VALID_LEVEL else _DEFAULT_ENV["breach_capability"]
        ),
        "population_ratio": float(raw.get("population_ratio", _DEFAULT_ENV["population_ratio"])),
        "acquaintance_count": int(raw.get("acquaintance_count", _DEFAULT_ENV["acquaintance_count"])),
        "acceptable_threshold": float(raw.get("acceptable_threshold", _DEFAULT_ENV["acceptable_threshold"])),
        "age_band": int(raw.get("age_band", _DEFAULT_ENV["age_band"])),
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
