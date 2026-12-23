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
import tempfile
from contextlib import contextmanager

from celery import shared_task
from celery.exceptions import Retry
from sqlalchemy import func, select, text

from extensions.ext_database import db
from internal.masking_common import MaskingInterruptedError
from internal.memprivacy.mode_utils import is_llm_mode
from internal.raner_local.raner_model_config import current_raner_model_key_for_mode
from libs.datetime_utils import beijing_now
from models.dataset import Dataset
from models.detection_task import DetectionTask, DetectionTaskFile, TaskFileStatus, TaskKind, TaskStatus

logger = logging.getLogger(__name__)

# 文档库文件标识：``filemanager://<file_id>/<original_name>``（与创建任务
# 接口保持一致）。这类文件在 storage 里只有 key，没有可直接交给 masker 的
# 本地路径，因此检测前先物化到临时文件、检测结束立即清理。
LIBRARY_FILE_PREFIX = "filemanager://"

_HTML_EXTS = ("html", "htm")
# 与 internal.html_mask.masker 内图片资源检测支持的扩展名保持一致（含 gif）。
_HTML_IMAGE_EXTS = frozenset({"jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff", "gif"})


def _sum_detection_usage(entries: list[dict]) -> tuple[int, int | None, float | None]:
    """Sum the per-call metadata collected while detecting one file.

    Mirrors ``tasks/doc_masking_task.py``: ``total_tokens`` is prompt +
    completion, ``completion_tokens`` and ``llm_latency`` feed the
    生成速率 column (completion / latency). The latter two stay ``None``
    when no call reported them (RaNER mode or a file that failed before
    its first LLM call), rendered as "-" like the other pipelines.
    """
    total_tokens = 0
    completion_tokens = 0
    llm_latency = 0.0
    for entry in entries:
        total_tokens += int(entry.get("total_tokens", 0) or 0)
        completion_tokens += int(entry.get("completion_tokens", 0) or 0)
        llm_latency += float(entry.get("latency", 0) or 0)
    return total_tokens, (completion_tokens or None), (llm_latency or None)


@contextmanager
def _resolve_mask_input_path(task_file: DetectionTaskFile, *, owner_id: str):
    """Yield ``(source, file_ext, file_name)`` for the masker.

    非 html 文件与 doc_masking_task 的 ``_resolve_mask_io_paths`` 完全相同：
    本地绝对路径 ``Path.read_bytes`` / 文档库 ``storage.load_once`` 读出
    bytes，内存直传，零磁盘 I/O。

    html 例外：``mask_html_file`` 只有在 ``file_path`` 是**磁盘路径**时才会
    定位同名 ``<stem>.files`` / ``<stem>_files`` 资源目录，并对目录里的图片
    跑图片检测；传 bytes 时整个资源目录步骤被跳过，html 内嵌图片会零检测。
    因此：
    * 本地路径 → 直接把原始路径交给 masker（磁盘布局天然存在）；
    * 文档库 → 把 HTML 及其资源目录里的图片物化到临时目录后传路径（见
      ``_materialize_library_html``）。
    """
    file_path = task_file.file_path
    file_name = task_file.file_name
    file_ext = os.path.splitext(file_name)[1].lower().lstrip(".")

    if not file_path.startswith(LIBRARY_FILE_PREFIX):
        if file_ext in _HTML_EXTS:
            yield str(pathlib.Path(file_path)), file_ext, file_name
            return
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

    if file_ext in _HTML_EXTS:
        with _materialize_library_html(row, raw_bytes, file_name) as html_path:
            yield html_path, file_ext, file_name
        return

    yield raw_bytes, file_ext, file_name


def _find_library_html_resource_folder(html_row):
    """Find the sibling ``<stem>.files`` / ``<stem>_files`` folder of a 文档库 HTML row.

    Mirrors ``controllers.console.raner.file_manager._find_html_resource_dir_row``
    (``.files`` wins when both exist). No ``owner_id`` filter: resources under
    the same folder may have been uploaded by collaborators, and the caller
    already holds the HTML row's UUID.
    """
    from models.user_upload import UserUploadFolder

    stem = os.path.splitext(html_row.original_name)[0]
    for suffix in (".files", "_files"):
        row = db.session.scalar(
            select(UserUploadFolder).where(
                UserUploadFolder.tenant_id == html_row.tenant_id,
                UserUploadFolder.dataset_id == html_row.dataset_id,
                UserUploadFolder.parent_id == html_row.folder_id,
                UserUploadFolder.name == f"{stem}{suffix}",
            )
        )
        if row is not None:
            return row
    return None


def _iter_library_folder_images(resource_dir_row):
    """Yield ``(rel_path, storage_key)`` for every image under a 文档库 resource folder.

    BFS down ``UserUploadFolder`` (same walk as
    ``file_manager._load_html_resource_payload``), so multi-level Chrome
    layouts such as ``.files/img/a.png`` keep their in-folder relative path —
    that path is what the HTML ``src`` refers to and what ``mask_html_file``
    resolves. Non-image assets are skipped: detection never calls ``save()``,
    so only images are actually read.
    """
    from models.user_upload import UserUploadFile, UserUploadFolder

    pending: list[tuple[str, str]] = [(resource_dir_row.id, "")]
    visited: set[str] = set()
    while pending:
        folder_id, prefix = pending.pop()
        if folder_id in visited:
            continue
        visited.add(folder_id)
        for child in db.session.scalars(
            select(UserUploadFolder).where(UserUploadFolder.parent_id == folder_id)
        ):
            pending.append((child.id, f"{prefix}{child.name}/"))
        for file_row in db.session.scalars(
            select(UserUploadFile).where(
                UserUploadFile.folder_id == folder_id,
                UserUploadFile.tenant_id == resource_dir_row.tenant_id,
                UserUploadFile.dataset_id == resource_dir_row.dataset_id,
            )
        ):
            ext = (file_row.ext or os.path.splitext(file_row.original_name)[1]).lower().lstrip(".")
            if ext in _HTML_IMAGE_EXTS:
                yield f"{prefix}{file_row.original_name}", file_row.storage_key


@contextmanager
def _materialize_library_html(html_row, raw_bytes: bytes, file_name: str):
    """Write the 文档库 HTML + its resource-folder images to a temp dir.

    The masker needs an on-disk layout to detect html-embedded images
    (``mask_html_file`` skips the resource-dir step entirely for bytes
    input). The folder keeps the real resource-folder name so relative
    ``src`` refs resolve; the temp dir is removed when the file finishes.
    """
    from extensions.ext_storage import storage

    with tempfile.TemporaryDirectory(prefix="dify_html_detect_") as tmp_dir:
        html_path = os.path.join(tmp_dir, file_name)
        pathlib.Path(html_path).write_bytes(raw_bytes)

        resource_dir_row = _find_library_html_resource_folder(html_row)
        if resource_dir_row is not None:
            for rel, storage_key in _iter_library_folder_images(resource_dir_row):
                target = os.path.join(tmp_dir, resource_dir_row.name, rel)
                try:
                    pathlib.Path(target).parent.mkdir(parents=True, exist_ok=True)
                    pathlib.Path(target).write_bytes(storage.load_once(storage_key))
                except Exception:
                    # A missing/broken resource must not fail the whole file;
                    # the masker treats an unreadable image as a detection
                    # failure only for that image.
                    logger.warning(
                        "Failed to materialize html resource %s for %s", rel, file_name,
                        exc_info=True,
                    )

        yield html_path


def _mark_task_failed_globally(task_id: str, exc: Exception) -> None:
    """Last-resort failure marker so the UI never sticks on RUNNING."""
    logger.exception("Offline detection task %s failed globally: %s", task_id, exc)
    try:
        # Derive started_at from the files started in THIS run (first file's
        # actual start, bounded by the claim-time processing_started_at) so a
        # task that failed after queueing doesn't report queue time, and a
        # re-run never inherits the previous run's start timestamp.  When the
        # task was never claimed (processing_started_at is NULL) started_at
        # is left untouched.
        failing_task = db.session.scalar(
            select(DetectionTask).where(DetectionTask.id == task_id).limit(1)
        )
        run_started_boundary = failing_task.processing_started_at if failing_task else None
        earliest_started = None
        if run_started_boundary is not None:
            earliest_started = db.session.scalar(
                select(func.min(DetectionTaskFile.started_at)).where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.started_at.isnot(None),
                    DetectionTaskFile.started_at >= run_started_boundary,
                )
            )
        fail_update: dict = {"status": TaskStatus.FAILED, "completed_at": beijing_now()}
        if earliest_started is not None:
            fail_update["started_at"] = earliest_started
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id, DetectionTask.status == TaskStatus.RUNNING)
            .values(**fail_update)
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
        .values(
            status=TaskStatus.RUNNING,
            # RaNER 模式只记 mode="1"，这里补记实际使用的槽位，任务列表与
            # 仪表盘才能区分 base / large / 简历 三个变体。
            raner_model_key=current_raner_model_key_for_mode(task.mode),
            # Claim boundary for this run: task started_at is derived only
            # from files started at/after this moment, so a re-run never
            # inherits the previous run's start time.  Written here (not only
            # in the retries==0 block) because a task queued behind the serial
            # gate claims with retries > 0.
            processing_started_at=beijing_now(),
        )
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
            .values(
                status=TaskFileStatus.PENDING,
                # A re-run starts timing from scratch: clear stale timestamps
                # left by the previous failed run.
                started_at=None,
                completed_at=None,
            )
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
            # processing_started_at marks this run's claim boundary: task
            # started_at stays NULL until the run finishes and is then derived
            # only from files started at/after this boundary (see finalise).
            "processing_started_at": beijing_now(),
            "started_at": None,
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
    if is_llm_mode(mode):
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
    # html, csv, standalone image, audio containers, video containers).
    # The masked objects they return are DISCARDED below — save() is never
    # called, so the pipeline never produces files on disk.
    # 与 doc_masking_task.py 保持一致的分发：csv 用 csv_mask，txt 用 txt_mask，
    # audio/video 直接复用 mask_audio_file / mask_video_file（同一套 FunASR
    # SenseVoiceSmall + PP-OCR 管线），返回对象的 stats["transcript_segments"]
    # 和 stats["frame_ocr_segments"] 会写入 DetectionTaskFile 新列供前端
    # 预览使用。
    from internal.audio_mask.masker import AUDIO_EXTENSIONS as AUDIO_EXTS
    from internal.audio_mask.masker import mask_audio_file
    from internal.csv_mask.masker import mask_csv_file
    from internal.docx_mask.masker import mask_docx_file
    from internal.html_mask.masker import mask_html_file
    from internal.image_mask.masker import mask_image_file
    from internal.pdf_mask.masker import mask_pdf_file
    from internal.pptx_mask.masker import mask_pptx_file
    from internal.raner_local.raner_infer import collect_detection_usage
    from internal.txt_mask.masker import mask_txt_file
    from internal.video_mask.masker import VIDEO_EXTENSIONS as VIDEO_EXTS
    from internal.video_mask.masker import mask_video_file
    from internal.xlsx_mask.masker import mask_xlsx_file

    _IMAGE_EXTS = ("jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff")

    def _masker_for(file_name: str):
        # 与 doc_masking_task.py 完全一致的扩展名解析（脱敏侧为正确标准）：
        # os.path.splitext + lower + 去点，确保 .doc/.docx 等判定零差异。
        ext = os.path.splitext(file_name)[1].lower().lstrip(".")
        if ext in VIDEO_EXTS:
            # Videos (方案A) are detected by internal.video_mask: the audio
            # track is handed to the audio_mask speech pipeline verbatim
            # (VAD + SenseVoiceSmall + shared detection), keyframes sampled
            # at 1 fps are run through PP-OCR to produce the 画面文字 report.
            # Masked copy is never saved — this is detection-only.
            return mask_video_file
        if ext in AUDIO_EXTS:
            # Audio containers are detected by internal.audio_mask: fsmn-vad
            # splits the waveform into sentence segments, SenseVoiceSmall
            # transcribes each, the joined texts run through the shared
            # detection entry. stats["transcript_segments"] rides along for
            # the preview page's transcript highlight.
            return mask_audio_file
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
                # Always stamp this run's actual start: re-runs must not keep
                # the previous run's started_at (that inflated the duration).
                started_at=beijing_now(),
            )
        )
        # Pre-seed the running stage per file type so the frontend renders the
        # correct multi-bar layout (audio 4 bars / video 7 bars) immediately
        # after a file switches, before the masker's first real stage_cb
        # fires — same convention as doc_masking_task (脱敏侧为正确标准).
        # Non-audio/video formats clear the stage → the frontend falls back
        # to the single generic progress bar.
        _file_ext = os.path.splitext(task_file.file_name)[1].lower().lstrip(".")
        from internal.audio_mask.masker import AUDIO_EXTENSIONS as _SEED_AUDIO_EXTS
        from internal.video_mask.masker import VIDEO_EXTENSIONS as _SEED_VIDEO_EXTS

        if _file_ext in _SEED_VIDEO_EXTS:
            _file_stage_seed: str | None = "v_decode"
        elif _file_ext in _SEED_AUDIO_EXTS:
            _file_stage_seed = "decode"
        else:
            _file_stage_seed = None
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(current_chunk_index=0, current_chunk_total=0, current_stage=_file_stage_seed)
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

        # Per-stage trail for this file's ``progress_history`` column — same
        # shape as the doc-masking task (脱敏侧为正确标准).  The audio/video
        # maskers report their pipeline stages through ``stage_cb``; the
        # masking-only stages (mask/v_mask/v_paint/v_remux) are FILTERED OUT:
        # the detection task discards the masked output, so those stages are
        # an implementation detail that must never surface as "脱敏" progress
        # in a detection task's UI.  Insertion order = execution order, so the
        # LAST key is the stage that was running when a failure/interruption
        # hit.  The closure binds the dict via a default arg (ruff B023): it
        # is re-assigned on every file-loop iteration.
        progress_log: dict[str, tuple[int, int]] = {}

        def build_progress_history(
            terminal: str | None, log: dict[str, tuple[int, int]] = progress_log
        ) -> list[dict[str, object]] | None:
            """Serialise ``progress_log`` for the file's terminal update.

            ``terminal=None`` → every stage completed (file detected OK).
            ``"failed"`` / ``"interrupted"`` → the last-reported stage carries
            that marker.  ``None`` when nothing was ever reported (e.g. the
            masker raised before its first progress callback).
            """
            if not log:
                return None
            entries: list[dict[str, object]] = [
                {"stage": stage, "processed": processed, "total": total, "status": "completed"}
                for stage, (processed, total) in log.items()
            ]
            if terminal is not None:
                entries[-1]["status"] = terminal
            return entries

        # Stage progress callback fed by the audio/video maskers
        # (解码 → 切段 → 转写 → 音轨文字检测 → 关键帧抽样 → 画面文字识别 →
        # 视轨文字实体检测).  Reuses the same chunk counters so the current
        # stage bar can show live done/total; masking-only stages are skipped
        # entirely (see progress_log above).  Throttling mirrors the doc-
        # masking task: first tick of each stage always commits and re-
        # baselines the throttle so the stage label flips immediately.
        last_stage_pct = -1
        last_stage_name: str | None = None

        def report_stage(
            stage: str,
            processed: int,
            total: int,
            log: dict[str, tuple[int, int]] = progress_log,
        ) -> None:
            nonlocal last_stage_pct, last_stage_name
            if stage in ("mask", "v_mask", "v_paint", "v_remux"):
                return
            first_tick_of_stage = stage != last_stage_name
            log[stage] = (processed, total)
            try:
                pct = int(processed * 100 / total) if total else 0
                if first_tick_of_stage or processed in (0, total) or pct >= last_stage_pct + 5:
                    db.session.execute(
                        DetectionTask.__table__.update()
                        .where(DetectionTask.id == task_id)
                        .values(
                            current_stage=stage,
                            current_chunk_index=processed,
                            current_chunk_total=total,
                        )
                    )
                    db.session.commit()
                    last_stage_name = stage
                    last_stage_pct = pct
            except Exception:
                db.session.rollback()
                logger.exception("Failed to persist stage progress for task %s", task_id)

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
            # never saved. 非 html 统一读 bytes 进内存（零磁盘 I/O），显式传
            # file_ext 给 masker——完全对齐 doc_masking_task 的调用参数，确保
            # 同一套 docx_mask / pptx_mask / pdf_mask 内部图片检测/实体收集
            # 路径与脱敏任务行为一致。html 例外：传磁盘路径，否则 masker
            # 会跳过 `<stem>.files` 资源目录，内嵌图片零检测（见
            # _resolve_mask_input_path）。
            # collect_detection_usage 收集每次模型调用的 tokens / latency，
            # 与脱敏任务同口径写入文件行（Tokens、速率、生成速率三列）。
            with collect_detection_usage() as detection_usage:
                with _resolve_mask_input_path(task_file, owner_id=task_owner_id or "") as (
                    source,
                    file_ext,
                    _file_name,
                ):
                    # Only the audio/video maskers accept ``stage_cb`` (they
                    # report 解码/切段/转写/音轨文字检测/关键帧抽样/画面文字识别/
                    # 视轨文字实体检测); the document maskers don't have the
                    # parameter — passing it unconditionally would TypeError.
                    from internal.audio_mask.masker import mask_audio_file as _mask_audio
                    from internal.video_mask.masker import mask_video_file as _mask_video

                    _mask_kwargs: dict[str, object] = {
                        "file_path": source,
                        "tenant_id": tenant_id,
                        "mode": mode,
                        "scope_ctx": scope_ctx,
                        "progress_cb": report_detection_progress,
                        "should_stop_cb": should_stop,
                        "file_ext": file_ext,
                    }
                    if mask_file in (_mask_audio, _mask_video):
                        # Masking-only stages are filtered inside report_stage.
                        _mask_kwargs["stage_cb"] = report_stage
                    _masked_obj, stats = mask_file(**_mask_kwargs)
            file_total_tokens, file_completion_tokens, file_llm_latency = _sum_detection_usage(
                detection_usage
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
                    # Audio/video detection carry these alongside the entity
                    # lists so the preview page can render the transcript
                    # (音轨文字) and the PP-OCR frame report (画面文字 tab).
                    # Non-audio/video maskers leave them absent → defaults to
                    # NULL / 0 via the model columns.
                    transcript_segments=stats.get("transcript_segments") or None,
                    frame_ocr_segments=stats.get("frame_ocr_segments") or None,
                    images_masked_count=stats.get("images_masked_count", 0) or 0,
                    # Every recorded stage completed (file detected OK).
                    progress_history=build_progress_history(None),
                    total_tokens=file_total_tokens,
                    completion_tokens=file_completion_tokens,
                    llm_latency=file_llm_latency,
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
            # Persist the usage consumed before the stop request (mirrors
            # doc_masking_task): the collector keeps every completed call's
            # metadata even though the masker aborted.
            interrupted_tokens, interrupted_completion, interrupted_latency = _sum_detection_usage(
                detection_usage
            )
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    status=TaskFileStatus.FAILED,
                    error_message="任务已停止",
                    total_tokens=interrupted_tokens,
                    completion_tokens=interrupted_completion,
                    llm_latency=interrupted_latency,
                    # The last-reported stage carries the interrupted marker.
                    progress_history=build_progress_history("interrupted"),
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
            # Persist the usage consumed before the failure so a failed file
            # does not look like it made no model calls at all.
            failed_tokens, failed_completion, failed_latency = _sum_detection_usage(detection_usage)
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    status=TaskFileStatus.FAILED,
                    error_message=str(e),
                    total_tokens=failed_tokens,
                    completion_tokens=failed_completion,
                    llm_latency=failed_latency,
                    # The last-reported stage is the one that failed.
                    progress_history=build_progress_history("failed"),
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

        # Re-aggregate task-level LLM usage from the file rows so the task
        # list shows Tokens / 速率 / 生成速率 while the batch is running
        # (mirrors tasks/detection_task.py's per-file aggregation).
        file_token_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0
        )
        file_completion_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0
        )
        file_llm_latency_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0.0
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                completed_files=total_updated,
                failed_files=total_failed,
                total_tokens=file_token_sum,
                live_total_tokens=file_token_sum,
                total_completion_tokens=file_completion_sum or None,
                total_llm_latency=file_llm_latency_sum or None,
                live_completion_tokens=file_completion_sum,
                live_llm_latency=file_llm_latency_sum,
            )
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
    # Task-level timing is derived from THIS run's files — first file's start
    # at/after the claim boundary (processing_started_at) and last file's
    # finish — so neither queue wait time nor a previous run's timestamps
    # inflate the task's displayed duration.
    run_started_boundary = fresh_task.processing_started_at if fresh_task else None
    earliest_started = None
    if run_started_boundary is not None:
        earliest_started = db.session.scalar(
            select(func.min(DetectionTaskFile.started_at)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.started_at.isnot(None),
                DetectionTaskFile.started_at >= run_started_boundary,
            )
        )
    latest_completed = db.session.scalar(
        select(func.max(DetectionTaskFile.completed_at)).where(
            DetectionTaskFile.task_id == task_id,
            DetectionTaskFile.completed_at.isnot(None),
        )
    )
    # Final LLM-usage totals are re-aggregated from the file rows so the
    # list/detail payload reports the same Tokens / 速率 / 生成速率 as the
    # masking pipeline (detection task serializer reads the task columns).
    final_token_sum = (
        db.session.scalar(
            select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                DetectionTaskFile.task_id == task_id
            )
        )
        or 0
    )
    final_completion_sum = (
        db.session.scalar(
            select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                DetectionTaskFile.task_id == task_id
            )
        )
        or 0
    )
    final_llm_latency_sum = (
        db.session.scalar(
            select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                DetectionTaskFile.task_id == task_id
            )
        )
        or 0.0
    )
    final_update: dict = {
        "status": final_status,
        "completed_files": final_completed,
        "failed_files": final_failed,
        "current_file_name": None,
        "current_chunk_index": 0,
        "current_chunk_total": 0,
        # Zero-file edge case (e.g. all files vanished) falls back to now.
        "completed_at": latest_completed or beijing_now(),
        "total_tokens": final_token_sum,
        "live_total_tokens": final_token_sum,
        "total_completion_tokens": final_completion_sum or None,
        "total_llm_latency": final_llm_latency_sum or None,
        "live_completion_tokens": final_completion_sum,
        "live_llm_latency": final_llm_latency_sum,
    }
    if earliest_started is not None:
        final_update["started_at"] = earliest_started
    db.session.execute(
        DetectionTask.__table__.update().where(DetectionTask.id == task_id).values(**final_update)
    )
    db.session.commit()
    logger.info(
        "Offline detection task %s finished: status=%s completed=%d failed=%d",
        task_id,
        final_status,
        final_completed,
        final_failed,
    )
