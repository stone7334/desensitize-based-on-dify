"""Celery entry for doc masking tasks with a frozen parameter snapshot.

Both custom-parameter and base-parameter tasks are dispatched here once their
snapshot is frozen (base tasks get a ``source='global'`` snapshot on first
dispatch): this thin wrapper loads the task's frozen snapshot, enters
:func:`internal.doc_masking_params.override.custom_params_override` (which
redirects config reads to an in-memory shadow database plus the stored prompt
snapshot) and delegates to the existing worker implementation unchanged.
Tasks without a usable snapshot fall back to the plain base-parameter path.
"""

from __future__ import annotations

import logging

from celery import shared_task
from celery.exceptions import Retry

logger = logging.getLogger(__name__)


@shared_task(queue="dataset", bind=True, max_retries=None)
def run_doc_masking_custom_task(self, task_id: str):
    from tasks.doc_masking_task import _mark_task_failed_globally, _run_doc_masking_task_impl

    try:
        from internal.doc_masking_params.loader import load_task_snapshot_for_runtime
        from internal.doc_masking_params.override import custom_params_override

        snapshot = load_task_snapshot_for_runtime(task_id)
        if snapshot is None:
            # No custom snapshot row (e.g. reverted to base while queued):
            # fall back to the existing base-parameter execution path.
            _run_doc_masking_task_impl(self, task_id)
            return
        raw_snapshot, prompt_snapshot = snapshot
        with custom_params_override(raw_snapshot, prompt_snapshot):
            _run_doc_masking_task_impl(self, task_id)
    except Retry:
        raise
    except Exception as e:
        _mark_task_failed_globally(task_id, e)
