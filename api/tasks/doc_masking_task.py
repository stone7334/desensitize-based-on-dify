"""Batch docx masking Celery task (批量文档脱敏).

Executes a :class:`~models.doc_masking_task.DocMaskingTask`: for every
task file the worker masks the local docx into a timestamped copy next
to the original (text → equal-length full/half-width star mask, embedded
images → burned with the configured mask mode) and updates progress in both
``datasets_doc_masking_tasks`` and ``datasets_doc_masking_task_files``.

Structure mirrors ``tasks/detection_task.py`` (safety net, interrupt
check between files, resume-friendly per-file states) but the pipeline
itself is masking-specific: there is no upload/index stage.

Interrupt model
--------------
The task loop polls ``task.status == INTERRUPTED`` at every file boundary
(before starting the next file).  Inside each file, the masker polls a
``should_stop_cb`` closure (a SELECT on the task row) before every model
call and every image OCR — when it returns True the masker raises
:class:`MaskingInterruptedError`.  The task catches that, marks the current
file as ``INTERRUPTED`` (not MASKED, not FAILED), commits, and returns.
The stop button API simply flips ``task.status`` to ``INTERRUPTED`` — no
signal delivery needed, and because the masker raises before its
``save()`` call, no partial masked file leaks onto disk.
"""

import logging
import os
import shutil
import tempfile
from typing import TypedDict

from celery import shared_task
from celery.exceptions import Retry
from celery.signals import worker_init
from sqlalchemy import func, select

from core.rag.extractor.doc_converter import convert_docx_to_doc, convert_xlsx_to_xls
from extensions.ext_database import db
from internal.masking_common import MaskingInterruptedError
from libs.datetime_utils import beijing_now
from models.dataset import Dataset
from models.doc_masking_task import (
    DocMaskingTask,
    DocMaskingTaskFile,
    DocMaskingTaskFileStatus,
    DocMaskingTaskStatus,
)

logger = logging.getLogger(__name__)


class _ProgressHistoryEntry(TypedDict):
    """One stage of a file's ``progress_history`` trail (see the model)."""

    stage: str
    processed: int
    total: int
    status: str  # "completed" | "failed" | "interrupted"


def _mark_task_failed_globally(task_id: str, exc: Exception) -> None:
    """Last-resort failure marker so the UI never sticks on RUNNING/QUEUED."""
    logger.exception("Doc masking task %s failed globally: %s", task_id, exc)
    try:
        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(
                DocMaskingTask.id == task_id,
                DocMaskingTask.status.in_([DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED]),
            )
            .values(status=DocMaskingTaskStatus.FAILED, completed_at=beijing_now())
        )
        db.session.execute(
            DocMaskingTaskFile.__table__.update()
            .where(
                DocMaskingTaskFile.task_id == task_id,
                DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKING,
            )
            .values(status=DocMaskingTaskFileStatus.FAILED, error_message=str(exc))
        )
        db.session.commit()
    except Exception:
        logger.exception("Failed to mark doc masking task %s as failed", task_id)
        db.session.rollback()


@shared_task(queue="dataset", bind=True, max_retries=None)
def run_doc_masking_task(self, task_id: str):
    """Execute a docx masking task asynchronously with a global safety net."""
    try:
        _run_doc_masking_task_impl(self, task_id)
    except Retry:
        raise
    except Exception as e:
        _mark_task_failed_globally(task_id, e)


def _run_doc_masking_task_impl(self, task_id: str):
    logger.info("Doc masking task tick: %s", task_id)

    task = db.session.scalar(select(DocMaskingTask).where(DocMaskingTask.id == task_id).limit(1))
    if not task:
        logger.error("Doc masking task not found: %s", task_id)
        return

    if task.status == DocMaskingTaskStatus.INTERRUPTED:
        logger.info("Doc masking task %s interrupted, stopping", task_id)
        return

    if self.request.retries == 0:
        # Reset in-flight / previously-failed / interrupted files back to
        # PENDING so a restart retries everything that has not succeeded
        # yet; MASKED rows are never re-processed.  Their progress_history
        # is cleared alongside — a re-run writes a fresh trail when the
        # file reaches its next terminal state.
        db.session.execute(
            DocMaskingTaskFile.__table__.update()
            .where(
                DocMaskingTaskFile.task_id == task_id,
                DocMaskingTaskFile.status.in_([
                    DocMaskingTaskFileStatus.MASKING,
                    DocMaskingTaskFileStatus.FAILED,
                    DocMaskingTaskFileStatus.INTERRUPTED,
                ]),
            )
            .values(status=DocMaskingTaskFileStatus.PENDING, progress_history=None)
        )

        completed_count = (
            db.session.scalar(
                select(func.count(DocMaskingTaskFile.id)).where(
                    DocMaskingTaskFile.task_id == task_id,
                    DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
                )
            )
            or 0
        )
        failed_count = (
            db.session.scalar(
                select(func.count(DocMaskingTaskFile.id)).where(
                    DocMaskingTaskFile.task_id == task_id,
                    DocMaskingTaskFile.status == DocMaskingTaskFileStatus.FAILED,
                )
            )
            or 0
        )

        task_update = {
            "status": DocMaskingTaskStatus.RUNNING,
            "current_file_index": 0,
            "current_file_name": None,
            "current_paragraph_index": 0,
            "current_paragraph_total": 0,
            # Do NOT reset current_stage here — the controller run endpoint may
            # have pre-seeded it (e.g. "decode" for audio, "v_decode" for video)
            # so the frontend can render all 5 / 9 stage bars immediately on
            # the first poll. The real stage_cb in the masker will overwrite
            # it as soon as the pipeline actually starts running.
            "completed_files": completed_count,
            "failed_files": failed_count,
            "processing_started_at": beijing_now(),
        }
        db.session.execute(DocMaskingTask.__table__.update().where(DocMaskingTask.id == task_id).values(**task_update))
        db.session.commit()

    files = db.session.scalars(
        select(DocMaskingTaskFile)
        .where(DocMaskingTaskFile.task_id == task_id)
        .order_by(DocMaskingTaskFile.created_at.asc(), DocMaskingTaskFile.id.asc())
    ).all()

    dataset = db.session.scalar(select(Dataset).where(Dataset.id == task.dataset_id).limit(1))
    if not dataset:
        logger.error("Dataset not found for doc masking task: %s", task_id)
        task.status = DocMaskingTaskStatus.FAILED
        db.session.commit()
        return

    tenant_id = task.tenant_id
    mode = task.mode

    from models.account import Account

    account = db.session.get(Account, task.created_by)
    if not account:
        logger.error("Account not found: %s", task.created_by)
        task.status = DocMaskingTaskStatus.FAILED
        db.session.commit()
        return
    account.set_tenant_id(tenant_id)

    # Detection-engine availability + taxonomy snapshot, loaded once per
    # worker invocation (same底层函数 as the detection pipeline uses).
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
            logger.exception("Detection taxonomy unavailable for doc masking task %s", task_id)
            task.status = DocMaskingTaskStatus.FAILED
            db.session.commit()
            return
        try:
            _ensure_model_available(tenant_id=tenant_id, mode=mode)
        except ValueError:
            logger.exception("Detection model not available for doc masking task %s", task_id)
            task.status = DocMaskingTaskStatus.FAILED
            db.session.commit()
            return
    else:
        from internal.raner_local.raner_infer import _ensure_raner_available

        try:
            _ensure_raner_available()
        except (ValueError, RuntimeError):
            logger.exception("RaNER pipeline not available for doc masking task %s", task_id)
            task.status = DocMaskingTaskStatus.FAILED
            db.session.commit()
            return

    total_updated = task.completed_files or 0
    total_failed = task.failed_files or 0

    # Per-format maskers: docx and xlsx are dispatched by file extension so
    # each pipeline stays independent (xlsx_mask never touches docx_mask
    # code and vice versa).
    from internal.audio_mask.masker import AUDIO_EXTENSIONS as AUDIO_EXTS
    from internal.audio_mask.masker import build_masked_output_path as build_audio_path
    from internal.audio_mask.masker import mask_audio_file
    from internal.docx_mask.masker import build_masked_output_path as build_docx_path
    from internal.docx_mask.masker import mask_docx_file
    from internal.html_mask.masker import build_masked_output_path as build_html_path
    from internal.html_mask.masker import mask_html_file
    from internal.image_mask.masker import build_masked_output_path as build_image_path
    from internal.image_mask.masker import mask_image_file
    from internal.pdf_mask.masker import build_masked_output_path as build_pdf_path
    from internal.pdf_mask.masker import mask_pdf_file
    from internal.pptx_mask.masker import build_masked_output_path as build_pptx_path
    from internal.pptx_mask.masker import mask_pptx_file
    from internal.txt_mask.masker import build_masked_output_path as build_txt_path
    from internal.txt_mask.masker import mask_txt_file
    from internal.video_mask.masker import VIDEO_EXTENSIONS as VIDEO_EXTS
    from internal.video_mask.masker import mask_video_file
    from internal.xlsx_mask.masker import build_masked_output_path as build_xlsx_path
    from internal.xlsx_mask.masker import mask_xlsx_file

    def _masker_for(file_name: str):
        ext = os.path.splitext(file_name)[1].lower().lstrip(".")
        if ext in VIDEO_EXTS:
            # Videos (方案A) are masked by internal.video_mask: the audio track
            # is handed to the audio_mask speech pipeline verbatim (VAD +
            # SenseVoiceSmall + shared detection + sensitive-span silencing),
            # keyframes sampled at 1 fps are de-duplicated and run through
            # PP-OCR to produce the 画面文字 review report, and the silenced
            # track is muxed back with ``-c:v copy`` so the picture is never
            # re-encoded or redacted in this phase. Reuses the 音频检测模型
            # toggle and the same masked-copy naming rule (build_audio_path).
            return build_audio_path, mask_video_file
        if ext in AUDIO_EXTS:
            # Audio containers are masked by internal.audio_mask: fsmn-vad
            # splits the waveform into sentence segments, SenseVoiceSmall
            # transcribes each segment, the joined texts run through the
            # shared detection entry, and the sensitive time ranges are
            # silenced (samples zeroed) in the masked copy. The transcript
            # segments ride along in stats["transcript_segments"] and are
            # persisted on the file row below. Gated by the 音频检测模型
            # settings toggle — the masker raises ValueError (file FAILED)
            # when the switch is off or a model dir is missing.
            return build_audio_path, mask_audio_file
        if ext in ("xlsx", "xls"):
            # Legacy .xls is converted to .xlsx inside mask_xlsx_file
            # (core.rag.extractor.doc_converter, LibreOffice headless); the
            # masked workbook is converted back to .xls at the save site
            # below so the output keeps the .xls extension.
            return build_xlsx_path, mask_xlsx_file
        if ext == "pdf":
            # Image-based/scanned PDFs only (text-layer PDFs fail inside the
            # masker with a clear business error); output keeps the .pdf
            # extension and is saved directly at the save site below.
            return build_pdf_path, mask_pdf_file
        if ext == "pptx":
            # PPTX is masked in place by internal.pptx_mask (python-pptx /
            # lxml OOXML edits) — no format conversion anywhere, so the
            # output keeps the .pptx extension and the full presentation
            # structure; it is saved directly at the save site below.
            return build_pptx_path, mask_pptx_file
        if ext in ("jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"):
            # Standalone images are masked by internal.image_mask.masker:
            # detection runs on the whole image (OCR or Qwen2-VL) and the
            # sensitive regions are burned into a pixel copy. The output
            # keeps the original extension (JPEG quality 95, PNG/BMP/WebP
            # re-encoded, TIFF compression preserved).
            return build_image_path, mask_image_file
        if ext in ("html", "htm"):
            # HTML files are masked by internal.html_mask: visible text
            # nodes are detected and equal-length-rewritten (like TXT),
            # the sibling <stem>.files resource directory is synced
            # (images burned, other assets copied) and all src/href/
            # srcset references are rewritten to the new resource dir so
            # the output package is self-contained.
            return build_html_path, mask_html_file
        if ext == "txt":
            # Plain-text files: each line is treated like a docx paragraph;
            # the masker keeps the source encoding on write-back (falling
            # back to UTF-8 when replacement chars cannot be encoded) and
            # saves directly at the save site below.
            return build_txt_path, mask_txt_file
        # .docx and legacy .doc both route here; .doc is converted to .docx
        # inside mask_docx_file (core.rag.extractor.doc_converter, LibreOffice
        # headless) before python-docx opens it, and converted back to .doc
        # at the save site below.
        return build_docx_path, mask_docx_file

    while True:
        # Check for interruption
        fresh_task = db.session.scalar(select(DocMaskingTask).where(DocMaskingTask.id == task_id).limit(1))
        if fresh_task and fresh_task.status == DocMaskingTaskStatus.INTERRUPTED:
            logger.info("Doc masking task %s interrupted", task_id)
            return

        task_file = db.session.scalar(
            select(DocMaskingTaskFile)
            .where(
                DocMaskingTaskFile.task_id == task_id,
                DocMaskingTaskFile.status.in_([DocMaskingTaskFileStatus.PENDING, DocMaskingTaskFileStatus.MASKING]),
            )
            .order_by(DocMaskingTaskFile.created_at.asc(), DocMaskingTaskFile.id.asc())
            .limit(1)
        )
        if not task_file:
            break

        file_idx = next((i for i, f in enumerate(files) if f.id == task_file.id), 0)
        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(DocMaskingTask.id == task_id)
            .values(
                current_file_index=file_idx,
                current_file_name=task_file.file_name,
            )
        )
        db.session.execute(
            DocMaskingTaskFile.__table__.update()
            .where(DocMaskingTaskFile.id == task_file.id)
            .values(
                status=DocMaskingTaskFileStatus.MASKING,
                error_message=None,
                started_at=task_file.started_at or beijing_now(),
            )
        )
        # Pre-seed the first stage per file type so the frontend renders the
        # correct 5 / 9 / 1-bar layout immediately after a file switches,
        # before the masker's first real stage_cb fires.

        _file_ext = os.path.splitext(task_file.file_name)[1].lower().lstrip(".")
        _file_stage_seed = None
        if _file_ext in AUDIO_EXTS:
            _file_stage_seed = "decode"
        elif _file_ext in VIDEO_EXTS:
            _file_stage_seed = "v_decode"

        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(DocMaskingTask.id == task_id)
            .values(
                current_paragraph_index=0,
                current_paragraph_total=0,
                current_stage=_file_stage_seed,
            )
        )
        db.session.commit()

        # Paragraph progress callback fed by the masker. Persistence is
        # throttled (first tick, then every >=5 percentage points, plus the
        # final tick) to avoid a commit per paragraph, and any persistence
        # error is swallowed: progress reporting must never fail masking.
        last_paragraph_pct = -1

        # Per-stage trail for this file's ``progress_history`` column. Both
        # callbacks below record their last (processed, total) per stage —
        # stage_cb under its real stage name, the generic paragraph callback
        # under the ``paragraph`` pseudo-stage. Insertion order = execution
        # order, so the LAST key is the stage that was running when a
        # failure/interruption hit. The closures bind it via a default arg
        # (ruff B023): it is re-assigned on every file-loop iteration.
        progress_log: dict[str, tuple[int, int]] = {}

        def build_progress_history(
            terminal: str | None, log: dict[str, tuple[int, int]] = progress_log
        ) -> list[_ProgressHistoryEntry] | None:
            """Serialise ``progress_log`` for the file's terminal update.

            ``terminal=None`` → every stage completed (file masked OK, or
            ``mask_file`` returned but a later save/DB step failed — no
            stage is at fault then). ``"failed"`` / ``"interrupted"`` → the
            last-reported stage carries that marker. ``None`` when nothing
            was ever reported (e.g. the masker raised before its first
            progress callback).
            """
            if not log:
                return None
            entries: list[_ProgressHistoryEntry] = [
                {"stage": stage, "processed": processed, "total": total, "status": "completed"}
                for stage, (processed, total) in log.items()
            ]
            if terminal is not None:
                entries[-1]["status"] = terminal
            return entries

        def report_paragraph_progress(
            processed: int, total: int, log: dict[str, tuple[int, int]] = progress_log
        ) -> None:
            nonlocal last_paragraph_pct
            log["paragraph"] = (processed, total)
            try:
                db.session.execute(
                    DocMaskingTask.__table__.update()
                    .where(DocMaskingTask.id == task_id)
                    .values(
                        current_paragraph_index=processed,
                        current_paragraph_total=total,
                    )
                )
                pct = int(processed * 100 / total) if total else 0
                if processed in (0, total) or pct >= last_paragraph_pct + 5:
                    db.session.commit()
                    last_paragraph_pct = pct
            except Exception:
                db.session.rollback()
                logger.exception("Failed to persist paragraph progress for task %s", task_id)

        # Stage progress callback fed only by the audio masker
        # (解码 → VAD切段 → 逐段转写 → 文字检测 → 音频脱敏). It reuses the
        # same paragraph counters but also records the running stage so the
        # second progress bar can show a stage-specific label. Stage
        # boundaries (processed 0 / total) always commit so the label flips
        # immediately; the per-batch ASR / detection ticks are throttled the
        # same way as report_paragraph_progress above.
        #
        # ``last_stage_pct`` must be reset when the stage changes: the throttle
        # is shared across stages, and a previous stage ending at 100% would
        # otherwise swallow every intermediate tick of the next one (only its
        # final ``processed == total`` tick would commit, making the UI jump
        # from 0 to the full counter in one poll). The first tick of each stage
        # therefore always commits and re-baselines the throttle.
        last_stage_pct = -1
        last_stage_name: str | None = None

        def report_stage(
            stage: str, processed: int, total: int, log: dict[str, tuple[int, int]] = progress_log
        ) -> None:
            nonlocal last_stage_pct, last_stage_name
            first_tick_of_stage = stage != last_stage_name
            log[stage] = (processed, total)
            try:
                pct = int(processed * 100 / total) if total else 0
                if first_tick_of_stage or processed in (0, total) or pct >= last_stage_pct + 5:
                    db.session.execute(
                        DocMaskingTask.__table__.update()
                        .where(DocMaskingTask.id == task_id)
                        .values(
                            current_stage=stage,
                            current_paragraph_index=processed,
                            current_paragraph_total=total,
                        )
                    )
                    db.session.commit()
                    last_stage_name = stage
                    last_stage_pct = pct
            except Exception:
                db.session.rollback()
                logger.exception("Failed to persist stage progress for task %s", task_id)

        # Interrupt check callback — polls the task row for INTERRUPTED
        # status.  The masker calls this before every model call and every
        # image OCR; when it returns True the masker raises
        # MaskingInterruptedError.  Polling is cheap (one SELECT) and avoids
        # any cross-process signalling complexity.
        def should_stop() -> bool:
            try:
                t = db.session.scalar(
                    select(DocMaskingTask.status).where(DocMaskingTask.id == task_id).limit(1)
                )
                return t == DocMaskingTaskStatus.INTERRUPTED
            except Exception:
                db.session.rollback()
                return False

        output_path = None
        # Tracks whether mask_file() returned. On failure, a False value
        # means the last reported stage is the one that failed; a True value
        # means every stage finished and the save/DB step after the masker
        # is at fault, so no stage gets the "failed" marker.
        mask_returned = False
        try:
            build_path, mask_file = _masker_for(task_file.file_name)
            output_path = build_path(task_file.file_path)
            # mask_file no longer writes to disk — it returns (masked_obj, stats_dict).
            # We save AFTER the mask succeeds, inside the same try block as
            # the DB update below, so a DB write failure cannot leave a
            # partially-successful mask as an orphaned file on disk.
            # Audio containers additionally report their internal pipeline
            # stage via stage_cb so bar 2 shows the running stage; every other
            # masker keeps the generic paragraph callback.
            file_ext = os.path.splitext(task_file.file_name)[1].lower().lstrip(".")
            common_kwargs = {
                "file_path": task_file.file_path,
                "tenant_id": tenant_id,
                "mode": mode,
                "scope_ctx": scope_ctx,
                "should_stop_cb": should_stop,
            }
            if file_ext in AUDIO_EXTS:
                masked_obj, stats = mask_file(
                    progress_cb=None,
                    stage_cb=report_stage,
                    **common_kwargs,
                )
            elif file_ext in VIDEO_EXTS:
                # Video reports nine stages (v_decode / v_vad / v_asr /
                # v_adetect / v_mask / v_frame / v_ocr / v_detect / v_mux)
                # through the same stage_cb the audio masker uses, so the UI
                # can render nine per-stage progress bars.
                masked_obj, stats = mask_file(
                    progress_cb=None,
                    stage_cb=report_stage,
                    **common_kwargs,
                )
            else:
                masked_obj, stats = mask_file(
                    progress_cb=report_paragraph_progress,
                    **common_kwargs,
                )
            mask_returned = True
            # masked_obj is OOXML in memory (python-docx Document for Word,
            # openpyxl Workbook for Excel).  For legacy .doc/.xls sources the
            # on-disk artefact must keep the original binary format, so we
            # save the OOXML object to a temp dir and convert it back
            # (.docx→.doc / .xlsx→.xls) before placing it at output_path.
            # Modern .docx/.xlsx sources are saved directly.
            source_path_lower = task_file.file_path.lower()
            if source_path_lower.endswith(".doc"):
                with tempfile.TemporaryDirectory(prefix="dify_mask_doc_out_") as tmp_dir:
                    tmp_docx = os.path.join(tmp_dir, "masked.docx")
                    masked_obj.save(tmp_docx)
                    convert_docx_to_doc(tmp_docx, output_dir=tmp_dir)
                    shutil.move(os.path.join(tmp_dir, "masked.doc"), output_path)
            elif source_path_lower.endswith(".xls"):
                with tempfile.TemporaryDirectory(prefix="dify_mask_xls_out_") as tmp_dir:
                    tmp_xlsx = os.path.join(tmp_dir, "masked.xlsx")
                    masked_obj.save(tmp_xlsx)
                    convert_xlsx_to_xls(tmp_xlsx, output_dir=tmp_dir)
                    shutil.move(os.path.join(tmp_dir, "masked.xls"), output_path)
            else:
                masked_obj.save(output_path)

            output_name = output_path.rsplit("\\", 1)[-1].rsplit("/", 1)[-1]
            db.session.execute(
                DocMaskingTaskFile.__table__.update()
                .where(DocMaskingTaskFile.id == task_file.id)
                .values(
                    status=DocMaskingTaskFileStatus.MASKED,
                    output_path=output_path,
                    output_file_name=output_name,
                    text_entities_count=stats["text_entities_count"],
                    image_entities_count=stats["image_entities_count"],
                    images_masked_count=stats["images_masked_count"],
                    # Detected-entity detail for the future type sidebar.
                    # Empty lists are stored as NULL (same convention as the
                    # detection pipeline's ``sensitive_entities*`` columns).
                    masked_text_entities=stats["text_entities"] or None,
                    masked_image_entities=stats["image_entities"] or None,
                    # Audio masking only: VAD sentence segments for the
                    # playback-highlight preview (NULL for other formats).
                    transcript_segments=stats.get("transcript_segments") or None,
                    # Video masking only: complete OCR text of every stable
                    # picture (NULL for other formats / when 画面检测 is off).
                    frame_ocr_segments=stats.get("frame_ocr_segments") or None,
                    progress_history=build_progress_history(None),
                    error_message=None,
                    masked_at=beijing_now(),
                    completed_at=beijing_now(),
                )
            )
            total_updated += 1
        except MaskingInterruptedError:
            # Masker was asked to stop mid-file.  No partial masked object
            # is returned (MaskingInterruptedError is raised BEFORE
            # mask_file() returns), so nothing was saved to disk.  Mark the
            # current file as INTERRUPTED, set the task status accordingly,
            # and bail out of the while loop.
            logger.info("Doc masking task %s interrupted mid-file %s", task_id, task_file.file_name)
            db.session.execute(
                DocMaskingTaskFile.__table__.update()
                .where(DocMaskingTaskFile.id == task_file.id)
                .values(
                    status=DocMaskingTaskFileStatus.INTERRUPTED,
                    error_message="Task interrupted by user",
                    progress_history=build_progress_history("interrupted"),
                    completed_at=beijing_now(),
                )
            )
            db.session.execute(
                DocMaskingTask.__table__.update()
                .where(DocMaskingTask.id == task_id)
                .values(
                    status=DocMaskingTaskStatus.INTERRUPTED,
                    completed_files=total_updated,
                    failed_files=total_failed,
                    completed_at=beijing_now(),
                )
            )
            db.session.commit()
            return
        except Exception as e:
            # Any terminal detection failure (model unavailable, timeout,
            # save/DB error): persist the message on the file row, fail the
            # whole task and stop.  Remaining files stay PENDING and are
            # picked up when the task is re-run; we never skip a failed file
            # to produce a zero-entity "fake success" masked copy.
            logger.exception("Failed to mask file: %s", task_file.file_name)
            # Clean up any orphan masked copy written if save() succeeded
            # but the subsequent DB update raised (the save → DB update
            # split makes that window possible).
            try:
                if output_path and os.path.exists(output_path):
                    os.remove(output_path)
                    logger.warning(
                        "Removed orphan masked file %s after failure", output_path
                    )
            except OSError:
                logger.exception(
                    "Failed to clean up orphan masked file %s", output_path
                )
            db.session.execute(
                DocMaskingTaskFile.__table__.update()
                .where(DocMaskingTaskFile.id == task_file.id)
                .values(
                    status=DocMaskingTaskFileStatus.FAILED,
                    error_message=str(e),
                    progress_history=build_progress_history(None if mask_returned else "failed"),
                    completed_at=beijing_now(),
                )
            )
            db.session.execute(
                DocMaskingTask.__table__.update()
                .where(DocMaskingTask.id == task_id)
                .values(
                    status=DocMaskingTaskStatus.FAILED,
                    completed_files=total_updated,
                    failed_files=total_failed + 1,
                    completed_at=beijing_now(),
                )
            )
            db.session.commit()
            return

        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(DocMaskingTask.id == task_id)
            .values(completed_files=total_updated, failed_files=total_failed)
        )
        db.session.commit()

    # All files processed — finalise the task.
    final_completed = (
        db.session.scalar(
            select(func.count(DocMaskingTaskFile.id)).where(
                DocMaskingTaskFile.task_id == task_id,
                DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
            )
        )
        or 0
    )
    final_failed = (
        db.session.scalar(
            select(func.count(DocMaskingTaskFile.id)).where(
                DocMaskingTaskFile.task_id == task_id,
                DocMaskingTaskFile.status == DocMaskingTaskFileStatus.FAILED,
            )
        )
        or 0
    )

    fresh_task = db.session.scalar(select(DocMaskingTask).where(DocMaskingTask.id == task_id).limit(1))
    if fresh_task and fresh_task.status == DocMaskingTaskStatus.INTERRUPTED:
        logger.info("Doc masking task %s interrupted during finalisation", task_id)
        return

    # Any failed file makes the task FAILED: a green "completed with
    # failures" badge previously hid unmasked content behind a fake success
    # (each failed row carries its message in ``error_message``).
    final_status = (
        DocMaskingTaskStatus.COMPLETED
        if final_failed == 0
        else DocMaskingTaskStatus.FAILED
    )
    db.session.execute(
        DocMaskingTask.__table__.update()
        .where(DocMaskingTask.id == task_id)
        .values(
            status=final_status,
            completed_files=final_completed,
            failed_files=final_failed,
            current_file_name=None,
            current_paragraph_index=0,
            current_paragraph_total=0,
            completed_at=beijing_now(),
        )
    )
    db.session.commit()
    logger.info(
        "Doc masking task %s finished: status=%s completed=%d failed=%d",
        task_id,
        final_status,
        final_completed,
        final_failed,
    )


@worker_init.connect
def _recover_stale_running_doc_masking_tasks(sender=None, **kwargs):
    """Re-enqueue masking tasks left RUNNING by a killed/restarted worker.

    Mirrors the recovery in ``tasks/detection_task.py``: the RUNNING flag is
    written when the worker picks the task up (early ack), so a worker exit
    mid-task leaves a stale RUNNING row that is never scheduled again and
    shows a false 脱敏中 in the UI. ``worker_init`` fires before the consumer
    starts, so anything still RUNNING here is guaranteed stale.

    Re-dispatch (oldest first) and reset to QUEUED (the worker flips it to
    RUNNING on claim; PENDING is reserved for never-started tasks). The
    re-run path resets MASKING/FAILED/INTERRUPTED files to PENDING and keeps
    MASKED ones, so resumed tasks continue where they left off.
    """
    from app import app  # local import: resolve the Flask app at signal time

    with app.app_context():
        stale_tasks = db.session.scalars(
            select(DocMaskingTask)
            .where(DocMaskingTask.status == DocMaskingTaskStatus.RUNNING)
            .order_by(DocMaskingTask.created_at.asc(), DocMaskingTask.id.asc())
        ).all()
        if not stale_tasks:
            return
        for task in stale_tasks:
            try:
                run_doc_masking_task.delay(task.id)
                db.session.execute(
                    DocMaskingTask.__table__.update()
                    .where(
                        DocMaskingTask.id == task.id,
                        DocMaskingTask.status == DocMaskingTaskStatus.RUNNING,
                    )
                    .values(status=DocMaskingTaskStatus.QUEUED)
                )
                db.session.commit()
            except Exception:
                db.session.rollback()
                logger.exception("Startup recovery failed for doc masking task %s", task.id)
        logger.warning(
            "Startup recovery: re-enqueued %d doc masking task(s) left RUNNING by a previous worker: %s",
            len(stale_tasks),
            ", ".join(t.id for t in stale_tasks),
        )
