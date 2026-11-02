"""文档禁传检测（批量任务）Celery task — offline batch sensitive detection.

Executes a :class:`~models.detection_task.DetectionTask` with
``kind == TaskKind.OFFLINE_BATCH``: for every task file the worker runs the
doc-masking detection pipelines (``internal.docx_mask`` etc., shared with
批量文档本地脱敏) directly against the local file — **no upload/index stage,
no documents created, no masked copies written to disk**.  Only the detected
entities (``stats["text_entities"]`` / ``stats["image_entities"]``) are
persisted on the file rows (``sensitive_text_entities`` /
``sensitive_image_entities``) so the preview window can render highlights +
entity sidebar.

Structure mirrors ``tasks/doc_masking_task.py`` (safety net, interrupt
check between files, resume-friendly per-file states) with two
differences:

- The masked object returned by the masker is discarded — ``save()`` is
  never called, so the pipeline is detection-only by construction.
- The per-file terminal status is ``DETECTED`` (from ``TaskFileStatus``);
  there is no per-file INTERRUPTED state, so an interrupt marks the
  in-flight file ``FAILED`` (error_message=任务已停止) and the task
  ``INTERRUPTED``.

Serial model
------------
文档禁传检测 has its **own** serial gate, independent of the upload/index
detection pipeline: a Postgres transaction-scoped advisory lock keyed
``offline-detection-task-serial:{tenant_id}`` with the RUNNING check
restricted to ``kind == OFFLINE_BATCH`` rows.  Corollary (enforced on the
upload side in ``tasks/detection_task.py``): offline RUNNING tasks do not
block kind 1/2 tasks from claiming ``detection-task-serial:{tenant_id}``,
so the two pipelines queue independently.

Interrupt model
---------------
The task loop polls ``task.status == INTERRUPTED`` at every file boundary
(before starting the next file).  Inside each file, the masker polls a
``should_stop_cb`` closure (a SELECT on the task row) before every model
call and every image OCR — when it returns True the masker raises
:class:`MaskingInterruptedError`.  The stop button API simply flips
``task.status`` to ``INTERRUPTED`` — no signal delivery needed, and
because the masker raises before returning, nothing is ever written to
disk.
"""

import logging
import os
import pathlib
from contextlib import contextmanager

from celery import shared_task
from celery.exceptions import Retry
from sqlalchemy import func, select, text

from extensions.ext_database import db
from internal.masking_common import MaskingInterruptedError
from libs.datetime_utils import beijing_now
from models.dataset import Dataset
from models.detection_task import DetectionTask, DetectionTaskFile, TaskFileStatus, TaskKind, TaskStatus

logger = logging.getLogger(__name__)

# 文档库文件标识：``filemanager://<file_id>/<original_name>``（与创建任务
# 接口保持一致）。这类文件在 storage 里只有 key，没有可直接交给 masker 的
# 本地路径，因此检测前先物化到临时文件、检测结束立即清理。
LIBRARY_FILE_PREFIX = "filemanager://"


@contextmanager
def _resolve_mask_input_path(task_file: DetectionTaskFile, *, owner_id: str):
    """Yield ``(_raw_bytes, file_ext, file_name)`` — 与 doc_masking_task
    的 ``_resolve_mask_io_paths`` 完全相同的内存加载模式，零磁盘 I/O。

    本地绝对路径用 ``Path.read_bytes`` 加载；文档库标识按 ``storage_key``
    用 ``storage.load_once`` 加载。bytes + 显式 file_ext 传给 masker，
    避免靠 masker 内部 ``os.path.splitext`` 推断扩展名在边界情况
    （无扩展名、扩展名大小写）下产生差异，同时与脱敏任务的调用路径
    完全对齐，确保同一套检测引擎参数一致。
    """
    file_path = task_file.file_path
    file_name = task_file.file_name
    file_ext = os.path.splitext(file_name)[1].lower().lstrip(".")

    if not file_path.startswith(LIBRARY_FILE_PREFIX):
        yield pathlib.Path(file_path).read_bytes(), file_ext, file_name
        return

    file_id = file_path[len(LIBRARY_FILE_PREFIX):].split("/", 1)[0].strip()
    from extensions.ext_storage import storage
    from services.file_manager_service import FileManagerService

    row = FileManagerService.get_file(
        tenant_id=task_file.tenant_id,
        dataset_id=task_file.dataset_id,
        owner_id=owner_id,
        file_id=file_id,
    )
    if row is None:
        raise FileNotFoundError(f"文档库文件不存在或无权访问：{file_name}")

    try:
        raw_bytes = storage.load_once(row.storage_key)
    except Exception as exc:
        raise FileNotFoundError(
            f"Failed to read storage object {row.storage_key}: {exc}"
        ) from exc

    yield raw_bytes, file_ext, file_name


def _mark_task_failed_globally(task_id: str, exc: Exception) -> None:
    """Last-resort failure marker so the UI never sticks on RUNNING."""
    logger.exception("Offline detection task %s failed globally: %s", task_id, exc)
    try:
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id, DetectionTask.status == TaskStatus.RUNNING)
            .values(status=TaskStatus.FAILED, completed_at=beijing_now())
        )
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status == TaskFileStatus.DETECTING,
            )
            .values(status=TaskFileStatus.FAILED, error_message=str(exc), completed_at=beijing_now())
        )
        db.session.commit()
    except Exception:
        logger.exception("Failed to mark offline detection task %s as failed", task_id)
        db.session.rollback()


def _try_claim_serial_execution(task_id: str) -> bool:
    """Single-flight claim gating the PENDING → RUNNING transition.

    Mirrors ``tasks/detection_task.py`` but with an **independent** advisory
    lock key (``offline-detection-task-serial:{tenant_id}``) and a RUNNING
    count restricted to ``kind == OFFLINE_BATCH``: 文档禁传检测 tasks queue
    among themselves and never against the upload/index detection pipeline
    (whose own gate excludes kind=3 rows — see ``_try_claim_serial_execution``
    in ``tasks/detection_task.py``).

    Returns True when the caller may proceed (claim succeeded or the task is
    no longer PENDING); False when another offline task of the same tenant
    is still executing (caller backs off with ``self.retry(countdown=3)``).
    """
    task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if not task or task.status != TaskStatus.PENDING:
        return True

    db.session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"offline-detection-task-serial:{task.tenant_id}"},
    )
    running_count = db.session.scalar(
        select(func.count(DetectionTask.id)).where(
            DetectionTask.tenant_id == task.tenant_id,
            DetectionTask.kind == TaskKind.OFFLINE_BATCH,
            DetectionTask.status == TaskStatus.RUNNING,
        )
    )
    if running_count:
        # Rollback ends the transaction and releases the advisory lock
        # before the caller backs off with self.retry(countdown=3).
        db.session.rollback()
        return False

    db.session.execute(
        DetectionTask.__table__.update()
        .where(DetectionTask.id == task_id, DetectionTask.status == TaskStatus.PENDING)
        .values(status=TaskStatus.RUNNING)
    )
    # Commit both the claim and the advisory lock release atomically.
    db.session.commit()
    return True


@shared_task(queue="dataset", bind=True, max_retries=None)
def run_offline_detection_task(self, task_id: str):
    """Execute an offline batch detection task asynchronously with a global safety net."""
    try:
        _run_offline_detection_task_impl(self, task_id)
    except Retry:
        raise
    except Exception as e:
        _mark_task_failed_globally(task_id, e)


def _run_offline_detection_task_impl(self, task_id: str):
    logger.info("Offline detection task tick: %s (retry=%s)", task_id, self.request.retries)

    task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if not task:
        logger.error("Offline detection task not found: %s", task_id)
        return

    if task.kind != TaskKind.OFFLINE_BATCH:
        logger.error("Task %s is not an offline batch task (kind=%s)", task_id, task.kind)
        return

    if task.status == TaskStatus.INTERRUPTED:
        logger.info("Offline detection task %s interrupted, stopping", task_id)
        return

    # Serial gate: while another offline task of this tenant is executing,
    # back off and re-check later without touching any file rows.
    if task.status == TaskStatus.PENDING:
        if not _try_claim_serial_execution(task_id):
            logger.info("Offline detection task %s queued: another offline task is executing (serial)", task_id)
            raise self.retry(countdown=3)
        # Re-read after the claim: a stop request may have landed while the
        # task waited in queue (status no longer RUNNING) — never resurrect
        # a task the user just stopped.
        task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
        if not task or task.status != TaskStatus.RUNNING:
            logger.info("Offline detection task %s no longer RUNNING after claim, stopping", task_id)
            return

    if self.request.retries == 0:
        # Reset in-flight / previously-failed files back to PENDING so a
        # restart retries everything that has not succeeded yet; DETECTED
        # rows are never re-processed (file-level resume, no double cost).
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status.in_([
                    TaskFileStatus.NOT_STARTED,
                    TaskFileStatus.PENDING,
                    TaskFileStatus.DETECTING,
                    TaskFileStatus.FAILED,
                ]),
            )
            .values(status=TaskFileStatus.PENDING)
        )

        completed_count = (
            db.session.scalar(
                select(func.count(DetectionTaskFile.id)).where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.status == TaskFileStatus.DETECTED,
                )
            )
            or 0
        )
        failed_count = (
            db.session.scalar(
                select(func.count(DetectionTaskFile.id)).where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.status == TaskFileStatus.FAILED,
                )
            )
            or 0
        )

        task_update = {
            "status": TaskStatus.RUNNING,
            "current_file_index": 0,
            "current_file_name": None,
            "current_chunk_index": 0,
            "current_chunk_total": 0,
            "current_file_indexing_status": None,
            "current_file_completed_segments": 0,
            "current_file_total_segments": 0,
            "completed_files": completed_count,
            "failed_files": failed_count,
            "processing_started_at": beijing_now(),
        }
        db.session.execute(DetectionTask.__table__.update().where(DetectionTask.id == task_id).values(**task_update))
        db.session.commit()

    files = db.session.scalars(
        select(DetectionTaskFile)
        .where(DetectionTaskFile.task_id == task_id)
        .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
    ).all()

    dataset = db.session.scalar(select(Dataset).where(Dataset.id == task.dataset_id).limit(1))
    if not dataset:
        logger.error("Dataset not found for offline detection task: %s", task_id)
        task.status = TaskStatus.FAILED
        db.session.commit()
        return

    tenant_id = task.tenant_id
    mode = task.mode

    from models.account import Account

    account = db.session.get(Account, task.created_by)
    if not account:
        logger.error("Account not found: %s", task.created_by)
        task.status = TaskStatus.FAILED
        db.session.commit()
        return
    account.set_tenant_id(tenant_id)
    task_owner_id = task.created_by

    # Detection-engine availability + taxonomy snapshot, loaded once per
    # worker invocation (same底层函数 as the doc-masking pipeline uses).
    scope_ctx = None
    if mode in {"2", "3"}:
        from internal.memprivacy.memprivacy_infer import (
            ScopeContextError,
            _ensure_model_available,
            load_memprivacy_scope_context,
        )

        try:
            scope_ctx = load_memprivacy_scope_context()
        except ScopeContextError:
            logger.exception("Detection taxonomy unavailable for offline detection task %s", task_id)
            task.status = TaskStatus.FAILED
            db.session.commit()
            return
        try:
            _ensure_model_available(tenant_id=tenant_id, mode=mode)
        except ValueError:
            logger.exception("Detection model unavailable for offline detection task %s", task_id)
            task.status = TaskStatus.FAILED
            db.session.commit()
            return
    else:
        from internal.raner_local.raner_infer import _ensure_raner_available

        try:
            _ensure_raner_available()
        except (ValueError, RuntimeError):
            logger.exception("RaNER pipeline not available for offline detection task %s", task_id)
            task.status = TaskStatus.FAILED
            db.session.commit()
            return

    total_updated = task.completed_files or 0
    total_failed = task.failed_files or 0

    # Per-format maskers dispatched by file extension — the SAME public
    # maskers 批量文档本地脱敏 uses (doc/docx, xls/xlsx, pdf, pptx, txt,
    # html, csv, standalone image).  The masked objects they return are
    # DISCARDED below — save() is never called, so the pipeline never
    # produces files on disk.
    # 与 doc_masking_task.py 保持一致的分发：csv 用 csv_mask，txt 用 txt_mask，
    # 两种都走逐行/逐单元格检测 + 逐实体偏移。
    from internal.csv_mask.masker import mask_csv_file
    from internal.docx_mask.masker import mask_docx_file
    from internal.html_mask.masker import mask_html_file
    from internal.image_mask.masker import mask_image_file
    from internal.pdf_mask.masker import mask_pdf_file
    from internal.pptx_mask.masker import mask_pptx_file
    from internal.txt_mask.masker import mask_txt_file
    from internal.xlsx_mask.masker import mask_xlsx_file

    _IMAGE_EXTS = ("jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff")

    def _masker_for(file_name: str):
        # 与 doc_masking_task.py 完全一致的扩展名解析（脱敏侧为正确标准）：
        # os.path.splitext + lower + 去点，确保 .doc/.docx 等判定零差异。
        ext = os.path.splitext(file_name)[1].lower().lstrip(".")
        if ext == "csv":
            return mask_csv_file
        if ext in ("xlsx", "xls"):
            return mask_xlsx_file
        if ext == "pdf":
            # Image-based/scanned PDFs only (text-layer PDFs fail inside the
            # masker with a clear business error → file FAILED).
            return mask_pdf_file
        if ext == "pptx":
            # PPTX: python-pptx + lxml OOXML in-place edit；图片检测逻辑完整
            # （每张 slide 的 picture shape / blip / 幻灯片母版图片都走
            # 同一套 Qwen2-VL / PP-OCR 引擎）。
            return mask_pptx_file
        if ext in ("jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"):
            # 独立图片文件：整图检测 + 原始图上 bbox 标注，返回实体详情。
            return mask_image_file
        if ext == "txt":
            return mask_txt_file
        if ext in ("html", "htm"):
            # HTML detection reuses internal.html_mask: visible text nodes are
            # detected with paragraph_index = node index (same contract as the
            # masking pipeline); the masked output object is discarded.
            return mask_html_file
        # .docx and legacy .doc both route here; .doc is converted to .docx
        # inside mask_docx_file before python-docx opens it.
        return mask_docx_file

    while True:
        # Check for interruption
        fresh_task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
        if fresh_task and fresh_task.status == TaskStatus.INTERRUPTED:
            logger.info("Offline detection task %s interrupted", task_id)
            return

        task_file = db.session.scalar(
            select(DetectionTaskFile)
            .where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status.in_([TaskFileStatus.PENDING, TaskFileStatus.DETECTING]),
            )
            .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
            .limit(1)
        )
        if not task_file:
            break

        file_idx = next((i for i, f in enumerate(files) if f.id == task_file.id), 0)
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                current_file_index=file_idx,
                current_file_name=task_file.file_name,
            )
        )
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.id == task_file.id)
            .values(
                status=TaskFileStatus.DETECTING,
                error_message=None,
                started_at=task_file.started_at or beijing_now(),
            )
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(current_chunk_index=0, current_chunk_total=0)
        )
        db.session.commit()

        # Progress callback fed by the masker (one unit = one detection
        # batch / model call, like the doc-masking paragraph progress).
        # Persistence is throttled (first tick, then every >=5 percentage
        # points, plus the final tick) to avoid a commit per batch, and any
        # persistence error is swallowed: progress reporting must never
        # fail detection.
        last_progress_pct = -1

        def report_detection_progress(processed: int, total: int) -> None:
            nonlocal last_progress_pct
            try:
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(
                        current_chunk_index=processed,
                        current_chunk_total=total,
                    )
                )
                pct = int(processed * 100 / total) if total else 0
                if processed in (0, total) or pct >= last_progress_pct + 5:
                    db.session.commit()
                    last_progress_pct = pct
            except Exception:
                db.session.rollback()
                logger.exception("Failed to persist detection progress for task %s", task_id)

        # Interrupt check callback — polls the task row for INTERRUPTED
        # status.  The masker calls this before every model call; when it
        # returns True the masker raises MaskingInterruptedError.
        def should_stop() -> bool:
            try:
                t = db.session.scalar(select(DetectionTask.status).where(DetectionTask.id == task_id).limit(1))
                return t == TaskStatus.INTERRUPTED
            except Exception:
                db.session.rollback()
                return False

        try:
            mask_file = _masker_for(task_file.file_name)
            # Detection-only: the returned masked object is discarded and
            # never saved. 统一读 bytes 进内存（零磁盘 I/O），显式传 file_ext
            # 给 masker——完全对齐 doc_masking_task 的调用参数，确保同一套
            # docx_mask / pptx_mask / pdf_mask 内部图片检测/实体收集路径与
            # 脱敏任务行为一致。
            with _resolve_mask_input_path(task_file, owner_id=task_owner_id or "") as (
                _raw_bytes,
                file_ext,
                _file_name,
            ):
                _masked_obj, stats = mask_file(
                    file_path=_raw_bytes,
                    tenant_id=tenant_id,
                    mode=mode,
                    scope_ctx=scope_ctx,
                    progress_cb=report_detection_progress,
                    should_stop_cb=should_stop,
                    file_ext=file_ext,
                )
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    status=TaskFileStatus.DETECTED,
                    # Detected-entity detail for the preview window (type
                    # sidebar + in-page highlights).  Empty lists are stored
                    # as NULL (same convention as the doc-masking
                    # ``masked_text_entities*`` columns).
                    sensitive_text_entities=stats["text_entities"] or None,
                    sensitive_image_entities=stats["image_entities"] or None,
                    error_message=None,
                    detected_at=beijing_now(),
                    completed_at=beijing_now(),
                )
            )
            total_updated += 1
        except MaskingInterruptedError:
            # Masker was asked to stop mid-file.  No partial object is
            # returned (MaskingInterruptedError is raised BEFORE mask_file()
            # returns), so nothing was written to disk.  The per-file enum
            # has no INTERRUPTED state — mark the in-flight file FAILED
            # (its message explains the stop) and set the task INTERRUPTED,
            # then bail out of the while loop.
            logger.info("Offline detection task %s interrupted mid-file %s", task_id, task_file.file_name)
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    status=TaskFileStatus.FAILED,
                    error_message="任务已停止",
                    completed_at=beijing_now(),
                )
            )
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    status=TaskStatus.INTERRUPTED,
                    completed_files=total_updated,
                    failed_files=total_failed + 1,
                    completed_at=beijing_now(),
                )
            )
            db.session.commit()
            return
        except Exception as e:
            # Any terminal detection failure (model unavailable, timeout,
            # DB error): persist the message on the file row, fail the
            # whole task and stop.  Remaining files stay PENDING and are
            # picked up when the task is re-run; we never skip a failed
            # file to produce a zero-entity "fake success".
            logger.exception("Failed to detect file: %s", task_file.file_name)
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    status=TaskFileStatus.FAILED,
                    error_message=str(e),
                    completed_at=beijing_now(),
                )
            )
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    status=TaskStatus.FAILED,
                    completed_files=total_updated,
                    failed_files=total_failed + 1,
                    completed_at=beijing_now(),
                )
            )
            db.session.commit()
            return

        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(completed_files=total_updated, failed_files=total_failed)
        )
        db.session.commit()

    # All files processed — finalise the task.
    final_completed = (
        db.session.scalar(
            select(func.count(DetectionTaskFile.id)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status == TaskFileStatus.DETECTED,
            )
        )
        or 0
    )
    final_failed = (
        db.session.scalar(
            select(func.count(DetectionTaskFile.id)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status == TaskFileStatus.FAILED,
            )
        )
        or 0
    )

    fresh_task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if fresh_task and fresh_task.status == TaskStatus.INTERRUPTED:
        logger.info("Offline detection task %s interrupted during finalisation", task_id)
        return

    # Any failed file makes the task FAILED (each failed row carries its
    # message in ``error_message``), mirroring the doc-masking semantics.
    final_status = TaskStatus.COMPLETED if final_failed == 0 else TaskStatus.FAILED
    db.session.execute(
        DetectionTask.__table__.update()
        .where(DetectionTask.id == task_id)
        .values(
            status=final_status,
            completed_files=final_completed,
            failed_files=final_failed,
            current_file_name=None,
            current_chunk_index=0,
            current_chunk_total=0,
            completed_at=beijing_now(),
        )
    )
    db.session.commit()
    logger.info(
        "Offline detection task %s finished: status=%s completed=%d failed=%d",
        task_id,
        final_status,
        final_completed,
        final_failed,
    )
