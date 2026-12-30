"""Snapshot builders/loaders for doc masking task parameter snapshots.

Snapshots come in two flavours distinguished by ``DocMaskingTaskParams.source``:
``custom`` (chosen in the create-task drawer) and ``global`` (base parameters,
frozen from the live system settings when the task is first dispatched).
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select

from extensions.ext_database import db
from models.doc_masking_task import DocMaskingTask, DocMaskingTaskStatus
from models.doc_masking_task_params import DocMaskingTaskParams, DocMaskingTaskParamsSource

from .schema import (
    SCHEMA_VERSION,
    apply_settings_to_raw,
    assemble_prompt_from_settings,
    compute_params_hash,
    load_global_raw_snapshot,
    normalize_settings,
    raw_to_settings,
)


def load_global_settings() -> dict[str, Any]:
    """Return the live global settings in the normalized shape."""
    return raw_to_settings(load_global_raw_snapshot())


def build_global_snapshot() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], str, str]:
    """Build a snapshot from the live global settings (used to freeze base-parameter tasks).

    Reads the raw config once so the normalized settings, raw tables and
    assembled prompt all come from the same point in time.
    """
    raw = load_global_raw_snapshot()
    return build_custom_snapshot(raw_to_settings(raw), raw)


def build_custom_snapshot(
    settings_payload: dict[str, Any],
    existing_raw: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], str, str]:
    """Build a full snapshot from submitted normalized settings.

    Returns ``(normalized_settings, raw_snapshot, params_json, prompt_snapshot, params_hash)``.
    Raises ``ValueError`` with a user-facing Chinese message on validation failure.
    """
    baseline_raw = existing_raw if isinstance(existing_raw, dict) else load_global_raw_snapshot()
    baseline_settings = raw_to_settings(baseline_raw)
    normalized = normalize_settings(settings_payload, baseline_settings)
    raw = apply_settings_to_raw(normalized, baseline_raw)
    prompt_snapshot = assemble_prompt_from_settings(normalized)
    params_hash = compute_params_hash(normalized)
    params_json = {
        "schema_version": SCHEMA_VERSION,
        "settings": normalized,
        "raw": raw,
    }
    return normalized, raw, params_json, prompt_snapshot, params_hash


def get_task_params_row(task_id: str, tenant_id: str | None = None) -> DocMaskingTaskParams | None:
    query = select(DocMaskingTaskParams).where(DocMaskingTaskParams.task_id == task_id)
    if tenant_id is not None:
        query = query.where(DocMaskingTaskParams.tenant_id == tenant_id)
    return db.session.scalar(query.limit(1))


def is_params_editable(task: DocMaskingTask, row: DocMaskingTaskParams | None) -> bool:
    """Custom params are editable only before the first execution is dispatched."""
    if row is None or row.source != DocMaskingTaskParamsSource.CUSTOM:
        return False
    if row.frozen_at is not None:
        return False
    return task.status not in (DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED)


def load_task_snapshot_for_runtime(task_id: str) -> tuple[dict[str, Any], str | None] | None:
    """Return ``(raw_snapshot, prompt_snapshot)`` for a task with a snapshot, else ``None``.

    Both custom snapshots and base-parameter snapshots (created and frozen on
    first dispatch with ``source='global'``) are honoured; the column ``source``
    only records where the snapshot came from.
    """
    row = get_task_params_row(task_id)
    if row is None:
        return None
    if row.source == DocMaskingTaskParamsSource.GLOBAL and row.frozen_at is None:
        return None
    if row.source not in (DocMaskingTaskParamsSource.CUSTOM, DocMaskingTaskParamsSource.GLOBAL):
        return None
    params = row.params if isinstance(row.params, dict) else {}
    raw = params.get("raw")
    if not isinstance(raw, dict):
        return None
    return raw, row.prompt_snapshot
