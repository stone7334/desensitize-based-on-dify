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
import pathlib
import shutil
import tempfile
from contextlib import contextmanager
from datetime import datetime
from typing import NotRequired, TypedDict

from celery import shared_task
from celery.exceptions import Retry
from celery.signals import worker_init
from sqlalchemy import func, select

from core.rag.extractor.doc_converter import convert_docx_to_doc, convert_xlsx_to_xls
from extensions.ext_database import db
from extensions.ext_storage import storage
from internal.masking_common import MaskingInterruptedError, ProgressUnitDetail
from internal.memprivacy.mode_utils import is_llm_mode
from internal.raner_local.raner_model_config import current_raner_model_key_for_mode
from internal.txt_mask.text_encoding import encode_text
from libs.datetime_utils import beijing_now
from models.dataset import Dataset
from models.doc_masking_task import (
    DocMaskingTask,
    DocMaskingTaskFile,
    DocMaskingTaskFileStatus,
    DocMaskingTaskStatus,
)
from services.file_manager_service import FileManagerService

logger = logging.getLogger(__name__)

# 与 controller 侧保持一致的文档库文件标识前缀。
LIBRARY_FILE_PREFIX = "filemanager://"

# 脱敏文件写入 storage 的 key 模板；tenant/task/file 维度分组，
# 方便后续按任务清理过期产物。
MASKED_STORAGE_KEY_TEMPLATE = "masked_outputs/{tenant_id}/{task_id}/{file_id}/{timestamp}_{name}"


def _parse_library_file_ref(raw: str) -> str | None:
    if not raw.startswith(LIBRARY_FILE_PREFIX):
        return None
    file_id = raw[len(LIBRARY_FILE_PREFIX):].split("/", 1)[0].strip()
    return file_id or None


def _build_masked_storage_key(
    tenant_id: str,
    task_id: str,
    file_id: str,
    output_name: str,
) -> str:
    """Generate a stable, tenant-scoped storage key for a masked copy."""
    ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S_%f")
    return MASKED_STORAGE_KEY_TEMPLATE.format(
        tenant_id=tenant_id,
        task_id=task_id,
        file_id=file_id,
        timestamp=ts,
        name=output_name,
    )


@contextmanager
def _resolve_mask_io_paths(
    task_file: DocMaskingTaskFile,
    owner_id: str,
):
    """Yield ``(_raw_bytes, file_ext, file_name, file_id_or_None)``.

    All inputs are read **in-memory** via ``storage.load_once``
    (document-library rows) or ``Path.read_bytes`` (local absolute paths).
    The caller decides whether a given masker needs a disk path for
    its downstream tools (``libreoffice``, ``ffmpeg``) — if it does,
    the caller writes ``_raw_bytes`` into a temp file itself; otherwise
    the bytes are passed straight to the masker.

    Output handling is similarly the caller's responsibility:
    ``file_id`` (fourth element) distinguishes document-library mode
    (output must be uploaded back to storage) from local mode
    (output stays on disk next to the source).
    """
    file_path = task_file.file_path
    file_name = task_file.file_name
    file_ext = os.path.splitext(file_name)[1].lower().lstrip(".")

    file_id = _parse_library_file_ref(file_path)
    if not file_id:
        # 本地路径 — 读 bytes 进内存；file_id=None 告知 caller 走本地输出。
        _raw_bytes = pathlib.Path(file_path).read_bytes()
        yield _raw_bytes, file_ext, file_name, None
        return

    tenant_id = task_file.tenant_id
    dataset_id = task_file.dataset_id
    row = FileManagerService.get_file(
        tenant_id=tenant_id,
        dataset_id=dataset_id,
        owner_id=owner_id,
        file_id=file_id,
    )
    if row is None:
        raise FileNotFoundError(f"File manager row not found for {file_path}")

    try:
        _raw_bytes = storage.load_once(row.storage_key)
    except Exception as exc:
        raise FileNotFoundError(
            f"Failed to read storage object {row.storage_key}: {exc}"
        ) from exc

    yield _raw_bytes, file_ext, file_name, file_id
    # 没有临时目录需要清理——零磁盘 I/O。


def _masked_obj_to_bytes(masked_obj, source_name_lower: str) -> bytes:
    """Best-effort: convert a masker's output object into raw bytes.

    Returns ``bytes`` on success; raises ``NotImplementedError`` when the
    object **must** be written through its ``.save(str)`` API (e.g.
    AudioMaskedOutput/VideoMaskedOutput which need ffmpeg to produce the
    final artifact, or HtmlMaskedOutput which writes a sibling resource
    directory).  The caller catches this and falls back to a disk save.
    """
    import io as _io

    # OOXML — all three (docx/xlsx/pptx) accept BytesIO
    for _attr in ("save",):
        pass  # every masker has .save(); we dispatch by duck-typing below

    # 1) python-docx Document / openpyxl Workbook / python-pptx Presentation
    #    All three expose .save(path_or_stream).
    # 2) PdfMaskedOutput  → self._pdf.save(BytesIO)
    # 3) ImageMaskedOutput → self._bytes directly就是bytes
    # 4) TxtMaskedOutput → encode_text(self._text, self._codec)
    # 5) audio / video / html Output → save 只接 str，抛 NotImplementedError
    #    由调用方捕获后走磁盘 fallback。
    try:
        # 优先 duck-typing：有 ._bytes 就是 ImageMaskedOutput
        if hasattr(masked_obj, "_bytes") and isinstance(masked_obj._bytes, bytes):
            return masked_obj._bytes
        # 有 ._pdf 就是 PdfMaskedOutput
        if hasattr(masked_obj, "_pdf") and hasattr(masked_obj._pdf, "save"):
            buf = _io.BytesIO()
            masked_obj._pdf.save(buf)
            return buf.getvalue()
        # 有 ._text + ._codec 就是 TxtMaskedOutput
        if hasattr(masked_obj, "_text") and hasattr(masked_obj, "_codec"):
            return encode_text(masked_obj._text, masked_obj._codec)
        # ---- 提前跳过三种「save 只接 str」的 Output -----------------------
        # AudioMaskedOutput / VideoMaskedOutput 都持有 ``_tmp_dir`` 和
        # ``_source_ext``；HtmlMaskedOutput 持有 ``_original_resource_dir_name``。
        # 这三者的 save 签名是 ``save(output_path: str)``，在内存里调
        # ``save(BytesIO())`` 必然失败（ffmpeg 只认磁盘路径，HtmlMaskedOutput
        # 还要在旁边建 ``<stem>.files`` 子目录）。早跳过免得先弄出一次
        # TypeError 再捕获再 raise NotImplementedError，并且避免 save
        # 内部若提前置 ``_saved=True`` 把自己"用过了"导致 fallback 也崩。
        if hasattr(masked_obj, "_tmp_dir") and hasattr(masked_obj, "_source_ext"):
            raise NotImplementedError(f"{type(masked_obj).__name__} needs disk save")
        if hasattr(masked_obj, "_original_resource_dir_name"):
            raise NotImplementedError(f"{type(masked_obj).__name__} needs disk save")
        # ---- OOXML / python-docx / openpyxl / python-pptx 都接 BytesIO ----
        buf = _io.BytesIO()
        masked_obj.save(buf)
        return buf.getvalue()
    except Exception as exc:
        # 可能是真正的 bytes 不支持（audio/video/html 的 Output.save
        # 只接 str），也可能是文件本身损坏导致 save(BytesIO) 崩。
        # 无论哪种情况都留 warning 方便排查，再走磁盘 fallback。
        logger.warning(
            "_masked_obj_to_bytes fell back to disk for %s: %s: %s",
            type(masked_obj).__name__,
            type(exc).__name__,
            exc,
        )
        raise NotImplementedError(
            f"{type(masked_obj).__name__} does not support bytes-level save"
        ) from exc

    raise NotImplementedError(f"Unknown masked output type: {type(masked_obj).__name__}")


def _upload_output_to_storage(masked_obj, source_name_lower: str, storage_key: str, file_ext: str) -> int:
    """Persist a masked object as a storage object and return its byte size.

    Prefers ``storage.save(key, bytes)`` (zero disk I/O).  Falls back to
    a disk round-trip when the masker's output object only exposes a
    ``save(str)`` method (audio/video/html + legacy .doc/.xls sources).
    """
    # ---- 优先 bytes 上传 ---------------------------------------------------
    try:
        raw = _masked_obj_to_bytes(masked_obj, source_name_lower)
        storage.save(storage_key, raw)
        return len(raw)
    except NotImplementedError:
        pass

    # ---- 兜底：磁盘 save → storage.save(path) -----------------------------
    # 只有三种情况会走到这里：
    #   a) source 是 .doc — masker 返回 python-docx Document，必须先
    #      save 成 .docx → convert_docx_to_doc → storage.save(.doc path)
    #   b) source 是 .xls — 同理 Workbook → .xlsx → convert_xlsx_to_xls
    #   c) audio / video / html — Output.save 只接路径
    with tempfile.TemporaryDirectory(prefix="dify_mask_upload_") as tmp_dir:
        tmp_path = os.path.join(tmp_dir, f"masked.{file_ext or 'tmp'}")

        if source_name_lower.endswith(".doc"):
            # a) docx (from masker) → convert_docx_to_doc → .doc
            tmp_docx = os.path.join(tmp_dir, "masked.docx")
            masked_obj.save(tmp_docx)
            convert_docx_to_doc(tmp_docx, output_dir=tmp_dir)
            shutil.move(os.path.join(tmp_dir, "masked.doc"), tmp_path)
        elif source_name_lower.endswith(".xls"):
            # b) xlsx (from masker) → convert_xlsx_to_xls → .xls
            tmp_xlsx = os.path.join(tmp_dir, "masked.xlsx")
            masked_obj.save(tmp_xlsx)
            convert_xlsx_to_xls(tmp_xlsx, output_dir=tmp_dir)
            shutil.move(os.path.join(tmp_dir, "masked.xls"), tmp_path)
        else:
            # c) audio / video / html 的 Output.save(str)
            masked_obj.save(tmp_path)

        storage.save(storage_key, pathlib.Path(tmp_path).read_bytes())
        return os.path.getsize(tmp_path)


def _save_masked_obj_to_disk(masked_obj, source_name_lower: str, output_path: str) -> None:
    """Persist a masked object as a local disk file (legacy/local-path mode).

    Same fallbacks as ``_upload_output_to_storage`` for the three cases
    that need a disk round-trip, but the final destination is
    ``output_path`` instead of a storage key.
    """
    if source_name_lower.endswith(".doc"):
        with tempfile.TemporaryDirectory(prefix="dify_mask_doc_out_") as tmp_dir:
            tmp_docx = os.path.join(tmp_dir, "masked.docx")
            masked_obj.save(tmp_docx)
            convert_docx_to_doc(tmp_docx, output_dir=tmp_dir)
            shutil.move(os.path.join(tmp_dir, "masked.doc"), output_path)
    elif source_name_lower.endswith(".xls"):
        with tempfile.TemporaryDirectory(prefix="dify_mask_xls_out_") as tmp_dir:
            tmp_xlsx = os.path.join(tmp_dir, "masked.xlsx")
            masked_obj.save(tmp_xlsx)
            convert_xlsx_to_xls(tmp_xlsx, output_dir=tmp_dir)
            shutil.move(os.path.join(tmp_dir, "masked.xls"), output_path)
    else:
        # 正常情况：.docx / .xlsx / .pptx / PDF / image / TXT / audio / video / html
        # 的 Output.save 都接受 str，直接调用。
        masked_obj.save(output_path)


class _UnitUsage(TypedDict):
    """Aggregated usage of the model calls made by one processing unit."""

    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    context_size: int | None
    latency: float | None


class _ProgressDetailEntry(TypedDict):
    """One processing unit's detail inside the paragraph stage trail."""

    index: int
    status: str  # "completed" | "failed" | "interrupted"
    unit_kind: str
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int
    context_size: int | None
    latency: float | None
    chars: NotRequired[int]
    unit_start: NotRequired[int]
    unit_end: NotRequired[int]
    unit_count: NotRequired[int]
    sheet_name: NotRequired[str]


class _ProgressHistoryEntry(TypedDict):
    """One stage of a file's ``progress_history`` trail (see the model)."""

    stage: str
    processed: int
    total: int
    status: str  # "completed" | "failed" | "interrupted"
    details: NotRequired[list[_ProgressDetailEntry]]


def _mark_task_failed_globally(task_id: str, exc: Exception) -> None:
    """Last-resort failure marker so the UI never sticks on RUNNING/QUEUED."""
    logger.exception("Doc masking task %s failed globally: %s", task_id, exc)
    try:
        # Derive started_at from the files started in THIS run (first file's
        # actual start, bounded by the claim-time processing_started_at) so a
        # task that failed after queueing doesn't report queue time, and a
        # re-run never inherits the previous run's start timestamp.  When the
        # task was never claimed (processing_started_at is NULL) started_at
        # is left untouched.
        failing_task = db.session.scalar(
            select(DocMaskingTask).where(DocMaskingTask.id == task_id).limit(1)
        )
        run_started_boundary = failing_task.processing_started_at if failing_task else None
        earliest_started = None
        if run_started_boundary is not None:
            earliest_started = db.session.scalar(
                select(func.min(DocMaskingTaskFile.started_at)).where(
                    DocMaskingTaskFile.task_id == task_id,
                    DocMaskingTaskFile.started_at.isnot(None),
                    DocMaskingTaskFile.started_at >= run_started_boundary,
                )
            )
        fail_update: dict = {"status": DocMaskingTaskStatus.FAILED, "completed_at": beijing_now()}
        if earliest_started is not None:
            fail_update["started_at"] = earliest_started
        db.session.execute(
            DocMaskingTask.__table__.update()
            .where(
                DocMaskingTask.id == task_id,
                DocMaskingTask.status.in_([DocMaskingTaskStatus.RUNNING, DocMaskingTaskStatus.QUEUED]),
            )
            .values(**fail_update)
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

    # 本次运行实际使用的 RaNER 槽位（mode != "1" 时恒为 None）。任务级和
    # 文件级都写这个值：任务级供任务列表/仪表盘，文件级供橙色版本行按版本显示。
    raner_key = current_raner_model_key_for_mode(task.mode)

    if self.request.retries == 0:
        # Reset in-flight / previously-failed / interrupted files back to
        # PENDING so a restart retries everything that has not succeeded
        # yet; MASKED rows are never re-processed.  Their progress_history
        # and collected usage totals are cleared alongside — a re-run writes
        # a fresh trail and fresh totals when the file reaches its next
        # terminal state.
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
            .values(
                status=DocMaskingTaskFileStatus.PENDING,
                progress_history=None,
                total_tokens=0,
                completion_tokens=None,
                llm_latency=None,
                # A re-run starts timing from scratch: clear stale timestamps
                # left by the previous failed run.
                started_at=None,
                completed_at=None,
            )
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
            # RaNER 模式下 mode 只记 "1"，三个变体（base / large / 简历）靠
            # code_dictionary 里的槽位选择区分。任务真正开始执行的这一刻记下
            # 实际使用的槽位，任务列表与仪表盘才能如实显示；之后在设置页切换
            # 模型不会改写历史任务。
            "raner_model_key": raner_key,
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
            # processing_started_at marks this run's claim boundary: task
            # started_at stays NULL until the run finishes and is then derived
            # only from files started at/after this boundary (see finalise).
            "processing_started_at": beijing_now(),
            "started_at": None,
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
    if is_llm_mode(mode):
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
    from internal.audio_mask.masker import collect_audio_model_usage, mask_audio_file
    from internal.csv_mask.masker import build_masked_output_path as build_csv_path
    from internal.csv_mask.masker import mask_csv_file
    from internal.docx_mask.masker import build_masked_output_path as build_docx_path
    from internal.docx_mask.masker import mask_docx_file
    from internal.face_mask.processor import collect_face_model_usage
    from internal.html_mask.masker import build_masked_output_path as build_html_path
    from internal.html_mask.masker import mask_html_file
    from internal.image_detect import collect_image_engine_usage
    from internal.image_mask.masker import build_masked_output_path as build_image_path
    from internal.image_mask.masker import mask_image_file
    from internal.pdf_mask.masker import build_masked_output_path as build_pdf_path
    from internal.pdf_mask.masker import mask_pdf_file
    from internal.pptx_mask.masker import build_masked_output_path as build_pptx_path
    from internal.pptx_mask.masker import mask_pptx_file

    # Detection-call usage collector for the per-file token/latency totals.
    # Imported lazily here (same place as the maskers) so importing this task
    # module does not pull torch/modelscope at worker startup.
    from internal.raner_local.raner_infer import collect_detection_usage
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
        if ext == "csv":
            # CSV is masked by internal.csv_mask: the file is parsed by an
            # RFC 4180 scanner (delimiter sniffed once), all non-empty cells
            # of a row are joined and sent to detection once (xlsx-style row
            # granularity), and only the detected characters are rewritten
            # in place — delimiters, quotes and line endings stay
            # byte-identical. The output keeps the .csv extension and is
            # saved directly at the save site below.
            return build_csv_path, mask_csv_file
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
                # Always stamp this run's actual start: re-runs must not keep
                # the previous run's started_at (that inflated the duration).
                started_at=beijing_now(),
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

        # Detection-call usage of THIS file (reset every iteration so a
        # failure before the mask call never inherits the previous file's
        # totals). Filled by ``collect_detection_usage`` below; the paragraph
        # callback slices it per processing unit to record tokens in 历史进度.
        detection_usage: list[dict] = []
        # Slot holding the current sink list so the progress closures below
        # can read it through a default-bound reference (ruff B023): the sink
        # itself is re-bound later by ``collect_detection_usage``.
        usage_slot: list[list[dict]] = [detection_usage]
        # Per-stage trail for this file's ``progress_history`` column. Both
        # callbacks below record their last (processed, total) per stage —
        # stage_cb under its real stage name, the generic paragraph callback
        # under the ``paragraph`` pseudo-stage. Insertion order = execution
        # order, so the LAST key is the stage that was running when a
        # failure/interruption hit. The closures bind it via a default arg
        # (ruff B023): it is re-assigned on every file-loop iteration.
        progress_log: dict[str, tuple[int, int]] = {}
        # Per-batch details of the ``paragraph`` stage: filled incrementally
        # by report_paragraph_progress and persisted once in the file's
        # terminal update (never on the throttled live progress commits).
        paragraph_details: list[_ProgressDetailEntry] = []
        usage_cursor = 0

        def _consume_unit_usage(slot: list[list[dict]] = usage_slot) -> _UnitUsage:
            """Aggregate usage entries appended since the previous unit tick."""
            nonlocal usage_cursor
            sink = slot[0]
            new_entries = sink[usage_cursor:]
            usage_cursor = len(sink)
            prompt_tokens = sum(int(entry.get("prompt_tokens", 0) or 0) for entry in new_entries)
            completion_tokens = sum(int(entry.get("completion_tokens", 0) or 0) for entry in new_entries)
            total_tokens = sum(int(entry.get("total_tokens", 0) or 0) for entry in new_entries)
            context_size: int | None = None
            latency = 0.0
            for entry in new_entries:
                raw_context = entry.get("context_size")
                try:
                    parsed_context = int(raw_context) if raw_context not in (None, "") else None
                except (TypeError, ValueError):
                    parsed_context = None
                if parsed_context is not None:
                    context_size = parsed_context
                latency += float(entry.get("latency", 0) or 0)
            return {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": total_tokens,
                "context_size": context_size,
                "latency": latency or None,
            }

        def build_progress_history(
            terminal: str | None,
            log: dict[str, tuple[int, int]] = progress_log,
            details: list[_ProgressDetailEntry] = paragraph_details,
        ) -> list[_ProgressHistoryEntry] | None:
            """Serialise ``progress_log`` for the file's terminal update.

            ``terminal=None`` → every stage completed (file masked OK, or
            ``mask_file`` returned but a later save/DB step failed — no
            stage is at fault then). ``"failed"`` / ``"interrupted"`` → the
            last-reported stage carries that marker, and the paragraph stage
            gets a synthetic detail row for the unit that was interrupted
            before its completion tick. ``None`` when nothing was ever
            reported (e.g. the masker raised before its first progress
            callback).
            """
            if not log:
                return None
            entries: list[_ProgressHistoryEntry] = []
            for stage, (processed, total) in log.items():
                entry: _ProgressHistoryEntry = {
                    "stage": stage,
                    "processed": processed,
                    "total": total,
                    "status": "completed",
                }
                if stage == "paragraph":
                    stage_details = list(details)
                    if terminal in ("failed", "interrupted") and processed < total:
                        leftover = _consume_unit_usage()
                        fallback_context = next(
                            (
                                item.get("context_size")
                                for item in reversed(stage_details)
                                if item.get("context_size") is not None
                            ),
                            None,
                        )
                        synthetic: _ProgressDetailEntry = {
                            "index": processed + 1,
                            "status": terminal,
                            "unit_kind": "unknown",
                            "prompt_tokens": leftover["prompt_tokens"],
                            "completion_tokens": leftover["completion_tokens"],
                            "total_tokens": leftover["total_tokens"],
                            "context_size": (
                                leftover["context_size"]
                                if leftover["context_size"] is not None
                                else fallback_context
                            ),
                            "latency": leftover["latency"],
                        }
                        stage_details.append(synthetic)
                    if stage_details:
                        entry["details"] = stage_details
                entries.append(entry)
            if terminal is not None:
                entries[-1]["status"] = terminal
            return entries

        def report_paragraph_progress(
            processed: int,
            total: int,
            detail: ProgressUnitDetail | None = None,
            log: dict[str, tuple[int, int]] = progress_log,
            details: list[_ProgressDetailEntry] = paragraph_details,
            slot: list[list[dict]] = usage_slot,
        ) -> None:
            nonlocal last_paragraph_pct, usage_cursor
            log["paragraph"] = (processed, total)
            if processed == 0:
                details.clear()
                usage_cursor = len(slot[0])
            elif detail is not None:
                usage = _consume_unit_usage()
                record: _ProgressDetailEntry = {
                    "index": processed,
                    "status": "completed",
                    "unit_kind": detail["unit_kind"],
                    "prompt_tokens": usage["prompt_tokens"],
                    "completion_tokens": usage["completion_tokens"],
                    "total_tokens": usage["total_tokens"],
                    "context_size": usage["context_size"],
                    "latency": usage["latency"],
                }
                if "chars" in detail:
                    record["chars"] = detail["chars"]
                if "unit_start" in detail:
                    record["unit_start"] = detail["unit_start"]
                if "unit_end" in detail:
                    record["unit_end"] = detail["unit_end"]
                if "unit_count" in detail:
                    record["unit_count"] = detail["unit_count"]
                if "sheet_name" in detail:
                    record["sheet_name"] = detail["sheet_name"]
                details.append(record)
            else:
                _consume_unit_usage()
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
        # 对文档库脱敏产物，output_path 在 DB 里存 storage_key（不是
        # 本地路径）。cleanup 需要知道用 storage.delete 而不是 os.remove。
        output_storage_key: str | None = None
        # Tracks whether mask_file() returned. On failure, a False value
        # means the last reported stage is the one that failed; a True value
        # means every stage finished and the save/DB step after the masker
        # is at fault, so no stage gets the "failed" marker.
        mask_returned = False
        # 本文件实际调用图像检测所用的引擎值（每次迭代重置，避免失败在
        # mask 调用之前时沿用上一个文件的值）。由 ``collect_image_engine_usage``
        # 填充；未调用图像检测（txt/csv/audio 等）保持为空。
        image_engines: list[str] = []
        # 本文件实际走音频模型链路（SenseVoiceSmall + fsmn-vad）时记录的值；
        # 未走音频链路（txt/csv/图片等，或无音轨视频）保持为空。
        audio_models: list[str] = []
        # 本文件实际调用人像检测模型（BlazeFace）时记录的值；开关关闭或
        # 文件无可处理图片时保持为空。
        face_models: list[str] = []
        try:
            build_path, mask_file = _masker_for(task_file.file_name)

            # 所有 inputs 统一通过 ``load_once`` / ``Path.read_bytes`` 读
            # 进内存——零磁盘 I/O，跨平台（Windows 文件锁不触发，Docker
            # 容器可写层不膨胀）。masker 内部根据 ``file_ext`` 自行决定
            # 是否需要临时落盘（libreoffice / ffmpeg）。
            with _resolve_mask_io_paths(task_file, owner_id=account.id) as (
                _raw_bytes,
                file_ext,
                file_name,
                file_id,
            ):
                is_library = file_id is not None
                common_kwargs = {
                    "file_path": _raw_bytes,
                    "tenant_id": tenant_id,
                    "mode": mode,
                    "scope_ctx": scope_ctx,
                    "should_stop_cb": should_stop,
                    "file_ext": file_ext,
                }
                # Masking itself: every detection call the masker (or its
                # nested OCR / ASR paths) makes is recorded here so the file
                # row can report Tokens / 速率 / 生成速率 like 文档速检 does.
                # ``collect_image_engine_usage`` captures the effective image
                # detection engine (if any) so the version badge can show it.
                with (
                    collect_image_engine_usage() as collected_image_engines,
                    collect_audio_model_usage() as collected_audio_models,
                    collect_face_model_usage() as collected_face_models,
                    collect_detection_usage() as detection_usage,
                ):
                    usage_slot[0] = detection_usage
                    image_engines = collected_image_engines
                    audio_models = collected_audio_models
                    face_models = collected_face_models
                    if file_ext in AUDIO_EXTS or file_ext in VIDEO_EXTS:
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

                    # ---- 输出端 -------------------------------------------------
                    # 必须留在模型收集器作用域内：audio/video 的 Output.save()
                    # 是延迟执行的，视频逐帧涂抹时的人脸马赛克（BlazeFace）发生
                    # 在 save() 里，移出作用域会漏记 face_model。
                    # 按来源扩展名分流：.doc/.xls 要走完整的 .docx→.doc / .xlsx→.xls
                    # 反向转换，必须落盘；audio/video/html 的 Output.save 只接 str，
                    # 也必须落盘；其他（docx/xlsx/pptx/pdf/image/txt）可以直接
                    # bytes 化再上传 storage（零磁盘）。
                    source_name_lower = task_file.file_name.lower()
                    # is_library 模式 output 目标是 storage（bytes 或 path 上传）；
                    # 本地模式保持 build_path 磁盘文件不变。
                    if is_library and file_id is not None:
                        base = os.path.splitext(file_name)[0]
                        ts = datetime.utcnow().strftime("%Y%m%d_%H%M%S_%f")
                        output_name = f"{base}_masked_{ts}.{file_ext}"
                        output_storage_key = _build_masked_storage_key(
                            tenant_id=tenant_id,
                            task_id=task_id,
                            file_id=file_id,
                            output_name=output_name,
                        )
                        # 文档库模式：优先 bytes 上传，只有 .doc/.xls/audio/video/html
                        # 这些必须磁盘的才走 storage.save(pathlib.Path)。
                        db_file_size = _upload_output_to_storage(
                            masked_obj, source_name_lower, output_storage_key, file_ext,
                        )
                        db_output_path = output_storage_key
                    else:
                        # 本地模式：保持原来的 build_path + save 磁盘文件不变。
                        output_path = build_path(task_file.file_path)
                        _save_masked_obj_to_disk(masked_obj, source_name_lower, output_path)
                        db_output_path = output_path
                        db_file_size = os.path.getsize(output_path)
                file_total_tokens, file_completion_tokens, file_llm_latency = _sum_detection_usage(
                    detection_usage
                )

                db.session.execute(
                    DocMaskingTaskFile.__table__.update()
                    .where(DocMaskingTaskFile.id == task_file.id)
                    .values(
                        status=DocMaskingTaskFileStatus.MASKED,
                        raner_model_key=raner_key,
                        image_engine=image_engines[0] if image_engines else None,
                        audio_model=audio_models[0] if audio_models else None,
                        face_model=face_models[0] if face_models else None,
                        output_path=db_output_path,
                        output_file_name=output_name if is_library else os.path.basename(output_path),
                        file_size=db_file_size,
                        text_entities_count=stats["text_entities_count"],
                        image_entities_count=stats["image_entities_count"],
                        images_masked_count=stats["images_masked_count"],
                        masked_text_entities=stats["text_entities"] or None,
                        masked_image_entities=stats["image_entities"] or None,
                        transcript_segments=stats.get("transcript_segments") or None,
                        frame_ocr_segments=stats.get("frame_ocr_segments") or None,
                        progress_history=build_progress_history(None),
                        total_tokens=file_total_tokens,
                        completion_tokens=file_completion_tokens,
                        llm_latency=file_llm_latency,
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
            # Persist the usage consumed before the stop request: the
            # collector keeps every completed call's metadata even though
            # the masker aborted.
            interrupted_tokens, interrupted_completion, interrupted_latency = _sum_detection_usage(
                detection_usage
            )
            db.session.execute(
                DocMaskingTaskFile.__table__.update()
                .where(DocMaskingTaskFile.id == task_file.id)
                .values(
                    status=DocMaskingTaskFileStatus.INTERRUPTED,
                    raner_model_key=raner_key,
                    image_engine=image_engines[0] if image_engines else None,
                    audio_model=audio_models[0] if audio_models else None,
                    face_model=face_models[0] if face_models else None,
                    error_message="Task interrupted by user",
                    progress_history=build_progress_history("interrupted"),
                    total_tokens=interrupted_tokens,
                    completion_tokens=interrupted_completion,
                    llm_latency=interrupted_latency,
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
            # A single file failed detection or saving.  Mark this file
            # FAILED and keep processing the remaining files — one bad
            # file must not block the whole batch.  The task's final
            # status is decided after the loop: any failed file makes the
            # task FAILED, but every other file still gets masked.
            logger.exception("Failed to mask file: %s", task_file.file_name)
            # Clean up any orphan masked copy.  Two cases:
            #   1. 本地路径 — os.remove(output_path) 即可。
            #   2. 文档库模式 — output 临时文件在 contextmanager 退出后
            #      自动随 tmp_dir 删除，但 save 到 storage 的那份需要
            #      手动 storage.delete(output_storage_key)。
            try:
                if output_storage_key:
                    storage.delete(output_storage_key)
                    logger.warning(
                        "Removed orphan masked storage object %s after failure",
                        output_storage_key,
                    )
                elif output_path and os.path.exists(output_path):
                    os.remove(output_path)
                    logger.warning(
                        "Removed orphan masked file %s after failure", output_path
                    )
            except Exception:
                logger.exception(
                    "Failed to clean up orphan masked output for %s", task_file.file_name
                )
            total_failed += 1
            # Persist the usage consumed before the failure so a failed file
            # does not look like it made no model calls at all.
            failed_tokens, failed_completion, failed_latency = _sum_detection_usage(detection_usage)
            db.session.execute(
                DocMaskingTaskFile.__table__.update()
                .where(DocMaskingTaskFile.id == task_file.id)
                .values(
                    status=DocMaskingTaskFileStatus.FAILED,
                    raner_model_key=raner_key,
                    image_engine=image_engines[0] if image_engines else None,
                    audio_model=audio_models[0] if audio_models else None,
                    face_model=face_models[0] if face_models else None,
                    error_message=str(e),
                    progress_history=build_progress_history(None if mask_returned else "failed"),
                    total_tokens=failed_tokens,
                    completion_tokens=failed_completion,
                    llm_latency=failed_latency,
                    completed_at=beijing_now(),
                )
            )
            db.session.execute(
                DocMaskingTask.__table__.update()
                .where(DocMaskingTask.id == task_id)
                .values(
                    failed_files=total_failed,
                )
            )
            db.session.commit()
            # Do not return — the while loop continues to the next PENDING
            # file.  The task stays RUNNING until all files are processed.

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
    # Task-level timing is derived from THIS run's files — first file's start
    # at/after the claim boundary (processing_started_at) and last file's
    # finish — so neither queue wait time nor a previous run's timestamps
    # inflate the task's displayed duration.
    run_started_boundary = fresh_task.processing_started_at if fresh_task else None
    earliest_started = None
    if run_started_boundary is not None:
        earliest_started = db.session.scalar(
            select(func.min(DocMaskingTaskFile.started_at)).where(
                DocMaskingTaskFile.task_id == task_id,
                DocMaskingTaskFile.started_at.isnot(None),
                DocMaskingTaskFile.started_at >= run_started_boundary,
            )
        )
    latest_completed = db.session.scalar(
        select(func.max(DocMaskingTaskFile.completed_at)).where(
            DocMaskingTaskFile.task_id == task_id,
            DocMaskingTaskFile.completed_at.isnot(None),
        )
    )
    final_update: dict = {
        "status": final_status,
        "completed_files": final_completed,
        "failed_files": final_failed,
        "current_file_name": None,
        "current_paragraph_index": 0,
        "current_paragraph_total": 0,
        # Zero-file edge case (e.g. all files vanished) falls back to now.
        "completed_at": latest_completed or beijing_now(),
    }
    if earliest_started is not None:
        final_update["started_at"] = earliest_started
    db.session.execute(DocMaskingTask.__table__.update().where(DocMaskingTask.id == task_id).values(**final_update))
    db.session.commit()
    logger.info(
        "Doc masking task %s finished: status=%s completed=%d failed=%d",
        task_id,
        final_status,
        final_completed,
        final_failed,
    )


def _sum_detection_usage(entries: list[dict]) -> tuple[int, int | None, float | None]:
    """Sum the per-call metadata collected while masking one file.

    Mirrors the detection pipeline's per-file aggregation: ``total_tokens``
    is prompt + completion, ``completion_tokens`` and ``llm_latency`` feed
    the 生成速率 column (completion / latency). The latter two stay ``None``
    when no call reported them (RaNER mode or a file that failed before its
    first LLM call), rendered as "-" exactly like the detection pipeline.
    """
    total_tokens = 0
    completion_tokens = 0
    llm_latency = 0.0
    for entry in entries:
        total_tokens += int(entry.get("total_tokens", 0) or 0)
        completion_tokens += int(entry.get("completion_tokens", 0) or 0)
        llm_latency += float(entry.get("latency", 0) or 0)
    return total_tokens, (completion_tokens or None), (llm_latency or None)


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
                # 有冻结快照的任务（基础参数/自定义）必须走快照执行入口，否则
                # 恢复后会读到实时全局设置，与首次执行使用的快照不一致。
                from internal.doc_masking_params.loader import get_task_params_row

                params_row = get_task_params_row(task.id)
                if params_row is not None and params_row.frozen_at is not None:
                    from tasks.doc_masking_custom_task import run_doc_masking_custom_task

                    run_doc_masking_custom_task.delay(task.id)
                else:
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
