"""Parameter snapshot API for batch document masking tasks.

Endpoints
---------
- ``GET  /datasets/<dataset_id>/doc-masking-tasks/global-params``
  当前系统全局设置（归一化），供自定义参数抽屉初始化与“恢复为系统当前设置”。
- ``GET  /datasets/<dataset_id>/doc-masking-tasks/<task_id>/params``
  读取任务的参数快照（``source`` 区分 custom / global）；基础参数任务在首次
  执行时冻结的 global 快照同样由此返回；尚未执行的基础参数任务没有快照行，
  返回实时全局设置且 ``editable=false``。
- ``PUT  /datasets/<dataset_id>/doc-masking-tasks/<task_id>/params``
  整份保存自定义参数（同时同步任务 ``mode`` 字段并生成提示词快照）；
  ``{"source": "global"}`` 可恢复为跟随系统设置。任务开始执行后参数冻结，
  运行中/排队中拒绝修改。
"""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from flask import request
from flask_restx import Resource

from controllers.console import console_ns
from controllers.console.raner.doc_masking_tasks import (
    _check_dataset_permission,
    _get_task_or_404,
)
from controllers.console.raner.ner import get_current_pii_mode
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from internal.doc_masking_params.loader import (
    build_custom_snapshot,
    get_task_params_row,
    is_params_editable,
    load_global_settings,
)
from internal.doc_masking_params.schema import SCHEMA_VERSION, raw_to_settings
from libs.login import current_account_with_tenant, login_required
from models.doc_masking_task import DocMaskingTask, DocMaskingTaskStatus
from models.doc_masking_task_params import DocMaskingTaskParams, DocMaskingTaskParamsSource


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _serialize_task_params(task: DocMaskingTask, row: DocMaskingTaskParams | None) -> dict[str, Any]:
    if row is not None:
        params = row.params if isinstance(row.params, dict) else {}
        settings = params.get("settings")
        if not isinstance(settings, dict):
            raw = params.get("raw")
            settings = raw_to_settings(raw) if isinstance(raw, dict) else load_global_settings()
        source = (
            row.source
            if row.source in (DocMaskingTaskParamsSource.CUSTOM, DocMaskingTaskParamsSource.GLOBAL)
            else DocMaskingTaskParamsSource.CUSTOM
        )
        return {
            "task_id": task.id,
            "source": source,
            "editable": is_params_editable(task, row),
            "frozen_at": _iso(row.frozen_at),
            "mode": task.mode,
            "settings": settings,
            "prompt_snapshot": row.prompt_snapshot,
            "params_hash": row.params_hash,
            "updated_at": _iso(row.updated_at),
        }
    # 尚未开始执行的基础参数任务没有快照行：返回实时系统设置且不可编辑。
    return {
        "task_id": task.id,
        "source": DocMaskingTaskParamsSource.GLOBAL,
        "editable": False,
        "frozen_at": None,
        "mode": task.mode,
        "settings": load_global_settings(),
        "prompt_snapshot": None,
        "params_hash": None,
        "updated_at": None,
    }


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/global-params")
class DocMaskingGlobalParamsApi(Resource):
    """Current global parameters for the custom parameter drawer."""

    @console_ns.doc("get_doc_masking_global_params")
    @console_ns.doc(description="Get current global masking settings in normalized form")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID):
        current_user, _current_tenant_id = current_account_with_tenant()
        _check_dataset_permission(str(dataset_id), current_user)
        return {"settings": load_global_settings()}, 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/<uuid:task_id>/params")
class DocMaskingTaskParamsApi(Resource):
    """Read or save the custom parameter snapshot of one masking task."""

    @console_ns.doc("get_doc_masking_task_params")
    @console_ns.doc(description="Get parameter snapshot/source of a docx masking task")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        _check_dataset_permission(dataset_id_str, current_user)
        task = _get_task_or_404(str(task_id), current_tenant_id, dataset_id_str)
        row = get_task_params_row(task.id, current_tenant_id)
        return _serialize_task_params(task, row), 200

    @console_ns.doc("save_doc_masking_task_params")
    @console_ns.doc(description="Save custom parameter snapshot of a docx masking task")
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, dataset_id: UUID, task_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        _check_dataset_permission(dataset_id_str, current_user)
        task = _get_task_or_404(str(task_id), current_tenant_id, dataset_id_str)
        row = get_task_params_row(task.id, current_tenant_id)

        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            return {"error": "请求体必须为 JSON 对象"}, 400

        source = str(payload.get("source") or DocMaskingTaskParamsSource.CUSTOM).strip().lower()
        if source not in (DocMaskingTaskParamsSource.CUSTOM, DocMaskingTaskParamsSource.GLOBAL):
            return {"error": "source 必须为 custom 或 global"}, 400

        if task.status in (DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED):
            return {"error": "任务正在运行或排队中，不能修改参数"}, 400
        if row is not None and row.frozen_at is not None:
            return {"error": "任务已开始执行，参数已冻结，不能修改"}, 400

        if source == DocMaskingTaskParamsSource.GLOBAL:
            if row is not None:
                db.session.delete(row)
            # 恢复跟随系统设置：未执行过的任务同步为当前全局检测模式。
            task.mode = get_current_pii_mode()
            task.raner_model_key = None
            db.session.commit()
            return _serialize_task_params(task, None), 200

        settings_payload = payload.get("settings")
        if not isinstance(settings_payload, dict):
            return {"error": "settings 必须为对象"}, 400

        existing_raw: dict[str, Any] | None = None
        if row is not None and isinstance(row.params, dict):
            raw = row.params.get("raw")
            if isinstance(raw, dict):
                existing_raw = raw
        try:
            normalized, _raw, params_json, prompt_snapshot, params_hash = build_custom_snapshot(
                settings_payload, existing_raw
            )
        except ValueError as exc:
            return {"error": str(exc)}, 400

        if row is None:
            row = DocMaskingTaskParams(
                task_id=task.id,
                tenant_id=current_tenant_id,
                created_by=current_user.id,
                params=params_json,
                params_hash=params_hash,
                source=DocMaskingTaskParamsSource.CUSTOM,
                schema_version=SCHEMA_VERSION,
                prompt_snapshot=prompt_snapshot,
                frozen_at=None,
            )
            db.session.add(row)
        else:
            row.source = DocMaskingTaskParamsSource.CUSTOM
            row.schema_version = SCHEMA_VERSION
            row.params = params_json
            row.params_hash = params_hash
            row.prompt_snapshot = prompt_snapshot

        # 自定义参数页选择哪种检测模式/模型时，同步更新任务的 mode 字段，
        # 保证列表展示与执行口径一致。
        task.mode = normalized["text"]["pii_mode"]
        task.raner_model_key = None
        db.session.commit()
        db.session.refresh(row)
        db.session.refresh(task)
        return _serialize_task_params(task, row), 200


@console_ns.route("/datasets/<uuid:dataset_id>/doc-masking-tasks/params/preview-prompt")
class DocMaskingParamsPreviewPromptApi(Resource):
    """Preview the assembled detection prompt for candidate custom parameters.

    Uses the same validation/assembly pipeline as saving, but never persists
    anything; lets the custom parameter drawer show the prompt that will be
    frozen into ``prompt_snapshot`` on save.
    """

    @console_ns.doc("preview_doc_masking_prompt")
    @console_ns.doc(description="Assemble and preview detection prompt from candidate settings")
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID):
        current_user, current_tenant_id = current_account_with_tenant()
        dataset_id_str = str(dataset_id)
        _check_dataset_permission(dataset_id_str, current_user)
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            return {"error": "请求体必须为 JSON 对象"}, 400
        settings_payload = payload.get("settings")
        if not isinstance(settings_payload, dict):
            return {"error": "settings 必须为对象"}, 400

        existing_raw: dict[str, Any] | None = None
        task_id_raw = payload.get("task_id")
        if task_id_raw:
            try:
                task_uuid = UUID(str(task_id_raw))
            except (TypeError, ValueError):
                return {"error": "task_id 不合法"}, 400
            task = _get_task_or_404(str(task_uuid), current_tenant_id, dataset_id_str)
            row = get_task_params_row(task.id, current_tenant_id)
            if row is not None and isinstance(row.params, dict):
                raw = row.params.get("raw")
                if isinstance(raw, dict):
                    existing_raw = raw

        try:
            normalized, _raw, _params_json, prompt_snapshot, params_hash = build_custom_snapshot(
                settings_payload, existing_raw
            )
        except ValueError as exc:
            return {"error": str(exc)}, 400
        return {
            "prompt": prompt_snapshot,
            "mode": normalized["text"]["pii_mode"],
            "params_hash": params_hash,
        }, 200
