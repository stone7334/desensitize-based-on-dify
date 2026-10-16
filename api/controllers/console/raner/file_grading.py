"""Console API for the 文件定级 (file grading) overview page.

Read-only endpoints that aggregate locally-detected sensitive entities
(``datasets_detection_task_files``) into per-file privacy grades
(PL4 / PL3-3 / PL3-2 / PL3-1 / PL2 / PL1) plus dataset-level summary
statistics.  Grading rules and level resolution live in
:mod:`services.file_grading_service`; this module only parses query
parameters, checks dataset permission, and serialises responses.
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
    ALL_GRADES,
    get_file_grading_summary,
    list_graded_files,
)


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
