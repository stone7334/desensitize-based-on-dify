"""Celery task for asynchronous batch sensitive-information detection.

This task reads a :class:`DetectionTask` from the database, iterates
over its files, and for each file:
1. Reads the file from the server's local disk
2. Creates an :class:`UploadFile` record
3. Builds a :class:`Document` via the dataset service
4. Waits for indexing to complete
5. Runs sensitive-entity detection on all completed segments
6. Updates progress columns on both the task and file rows

Progress is persisted to the database after each file (and after
each chunk during detection), so the frontend can poll
``GET /datasets/{id}/detection-tasks/{task_id}/progress`` to
display a live progress bar showing "file X of Y, chunk M of N".

Interrupt handling: between files, the task checks if the task
status was set to ``interrupted`` by the stop endpoint and exits
gracefully if so.

Serial execution (hard invariant): the whole detection pipeline is
tenant-level strictly serial.  Within a task the file loop below
processes one file at a time (upload → indexing → detection → next
file).  Across tasks, :func:`_try_claim_serial_execution` gates the
PENDING → RUNNING transition so at most one detection task per tenant
is RUNNING at any moment; everything a task does after being picked up
(upload, segmentation, embedding/indexing, LLM detection) is considered
"检测中" execution, and every other task stays PENDING (排队中) until the
running one fully settles.  Stale RUNNING rows left by a killed worker
are re-queued by ``_recover_stale_running_detection_tasks`` on startup.
"""

import json
import logging
import mimetypes
import os
import sys
import time
from pathlib import Path

from libs.datetime_utils import beijing_now

# Ensure the api directory is in sys.path for Celery Worker
_api_dir = os.path.normcase(os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
_api_dir_in_path = any(os.path.normcase(os.path.realpath(p)) == _api_dir for p in sys.path if p and os.path.isdir(p))
if not _api_dir_in_path:
    sys.path.insert(0, _api_dir)

# Pre-import internal modules at module-load time to avoid gevent lazy-import issues.
# When Celery uses gevent pool, imports inside task-executing greenlets can fail
# with ModuleNotFoundError due to gevent's import hooks. Importing here (during
# module initialization) ensures the modules are cached in sys.modules before
# any greenlet runs.
from celery import shared_task
from celery.exceptions import Retry
from celery.signals import worker_init
from flask import current_app, g
from sqlalchemy import delete, func, select, text

# Pre-import cleanup modules to avoid gevent lazy-import issues
from core.db.session_factory import session_factory
from core.rag.index_processor.index_processor_factory import IndexProcessorFactory
from extensions.ext_database import db
from extensions.ext_storage import storage
from graphon.model_runtime.errors.invoke import (
    InvokeAuthorizationError,
    InvokeServerUnavailableError,
)
from internal.masking_common import load_segment_only_enabled
from internal.memprivacy.memprivacy_infer import (
    ScopeContextError,
)
from internal.memprivacy.memprivacy_infer import (
    _ensure_model_available as _preloaded_ensure_model_available,
)
from internal.memprivacy.memprivacy_infer import (
    apply_segment_token_usage as _preloaded_apply_segment_token_usage,
)
from internal.memprivacy.memprivacy_infer import (
    load_memprivacy_scope_context as _preloaded_load_memprivacy_scope_context,
)
from internal.memprivacy.memprivacy_infer import (
    render_prompt_template as _preloaded_render_prompt_template,
)
from internal.memprivacy.mode_utils import is_llm_mode, resolve_text_entities_field
from internal.raner_local.raner_infer import (
    _ensure_raner_available as _preloaded_ensure_raner_available,
)
from internal.raner_local.raner_infer import (
    get_all_sensitive_info as _preloaded_get_all_sensitive_info,
)
from internal.raner_local.raner_model_config import current_raner_model_key_for_mode
from models.dataset import Dataset, DatasetMetadataBinding, Document, DocumentSegment
from models.detection_task import (
    DetectionTask,
    DetectionTaskFile,
    TaskFileStatus,
    TaskKind,
    TaskStatus,
)
from models.model import UploadFile
from services.dataset_service import DocumentService
from services.file_service import FileService

logger = logging.getLogger(__name__)


class ModelUnavailableError(Exception):
    """Model backend is unreachable/unauthorized — environment-level fault.

    Raised when the detection model service cannot be reached (connection
    refused, server unavailable, auth failure).  Unlike per-segment data
    errors, retrying the remaining segments/files of the task is pointless,
    so the whole task is aborted.
    """


_LOCAL_FILE_ALLOWED_EXTENSIONS = {"docx", "pdf", "txt", "xlsx", "csv"}


def _guess_mime_type_from_ext(extension: str) -> str:
    """Best-effort MIME guess with explicit overrides for Office types."""
    ext = extension.lower().lstrip(".")
    overrides = {
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pdf": "application/pdf",
        "txt": "text/plain",
        "csv": "text/csv",
    }
    if ext in overrides:
        return overrides[ext]
    guessed, _ = mimetypes.guess_type("f." + ext)
    return guessed or "application/octet-stream"


def _wait_for_indexing(document_id: str, timeout_s: float = 120.0, poll_s: float = 0.5) -> bool:
    """Poll document indexing status until completed, errored, or timeout.

    Uses a fresh session each poll to avoid Flask-SQLAlchemy scoped session
    caching issues in the Celery gevent Worker.
    """
    from core.db.session_factory import session_factory
    from models.enums import IndexingStatus

    deadline = time.monotonic() + timeout_s
    poll_count = 0
    while time.monotonic() < deadline:
        with session_factory.create_session() as session:
            doc = session.scalar(select(Document).where(Document.id == document_id).limit(1))
            if not doc:
                logger.error("_wait_for_indexing: document %s not found", document_id)
                return False
            status = doc.indexing_status
            poll_count += 1
            if poll_count <= 3 or poll_count % 20 == 0:
                logger.info("_wait_for_indexing poll #%d: status=%s", poll_count, status)
            if status == IndexingStatus.COMPLETED:
                logger.info("_wait_for_indexing: COMPLETED after %d polls", poll_count)
                return True
            if status == IndexingStatus.ERROR:
                logger.error("_wait_for_indexing: document status=ERROR")
                return False
        time.sleep(poll_s)
    logger.error("_wait_for_indexing: TIMEOUT after %d polls (%.0fs)", poll_count, timeout_s)
    return False


def _detect_segments_and_update_progress(
    document_id: str,
    tenant_id: str,
    mode: str,
    task_id: str,
    scope_ctx=None,
    image_callback=None,
    strip_usage_keys: tuple = (),
    segment_ids: list[str] | None = None,
):
    """Run sensitive detection on all completed segments of a document.

    Persists per-chunk progress to the task row so the frontend
    can show "chunk M of N" for the current file.

    Optional extras (used by the single-document task, left unused by the
    batch pipeline so batch behaviour stays byte-identical):

    - ``scope_ctx``: MemPrivacy task-level taxonomy snapshot, loaded once by
      the caller (``load_memprivacy_scope_context()``) and forwarded to every
      ``get_all_sensitive_info`` call instead of re-reading per chunk.
    - ``image_callback(seg, tenant_id, mode)``: runs image detection for a
      segment right after its text detection.  The callback is expected to
      swallow its own errors (see ``controllers.console.raner.ner._run_image_detection``).
    - ``strip_usage_keys``: ``detection_token_usage`` keys to clear on each
      segment before detection (e.g. the mode key + ``"image"``), mirroring
      the streaming endpoint so stale usage records from a previous run are
      not kept.
    - ``segment_ids``: when a non-empty list, only these segments are
      detected (single-chunk re-detection from the segment card).  ``None``
      or empty keeps the original whole-document sweep untouched.

    Returns ``(updated_count, failed_count, total_segments, interrupted,
    tokens_used, completion_tokens, llm_latency)`` where the last two are the
    accumulated per-call output tokens and wall-clock latency used to compute
    the per-file generation rate.  ``interrupted`` is True when the task was
    marked ``interrupted`` (stop endpoint) between chunks.
    """
    from models.enums import SegmentStatus

    segment_query = (
        select(DocumentSegment)
        .where(
            DocumentSegment.document_id == document_id,
            DocumentSegment.tenant_id == tenant_id,
            DocumentSegment.enabled == True,
            DocumentSegment.status == SegmentStatus.COMPLETED,
        )
        .order_by(DocumentSegment.position.asc())
    )
    if segment_ids:
        # Single-chunk re-detection: restrict the sweep to the requested
        # segments (unknown/stale ids simply match nothing).
        segment_query = segment_query.where(DocumentSegment.id.in_(segment_ids))
    segments = db.session.scalars(segment_query).all()

    pending = [(i + 1, seg) for i, seg in enumerate(segments) if seg.content and seg.content.strip()]
    total = len(pending)
    logger.info("Detection starting: %d segments to process (mode=%s)", total, mode)

    # Strip stale per-segment token-usage records before re-detecting (only
    # used by the single-document task; the batch pipeline passes an empty
    # tuple so its behaviour is unchanged).  Mirrors the streaming endpoint:
    # the active text-mode key plus "image" when image detection is enabled.
    if strip_usage_keys:
        stripped_keys = set(strip_usage_keys)
        for seg in segments:
            usage_map = seg.detection_token_usage
            if not usage_map:
                continue
            seg.detection_token_usage = {k: v for k, v in usage_map.items() if k not in stripped_keys}

    updated = 0
    failed = 0
    total_tokens = 0
    # Per-call output tokens and wall-clock latency, accumulated for the
    # per-file "generation rate" metric (completion_tokens / llm_latency).
    # See DetectionTaskFile columns for why latency (not eval_duration) is used.
    completion_tokens = 0
    llm_latency = 0.0

    # 预写总段数 + 起始段号，让前端在首段推理期间就能显示
    # 「共 X 段 / 检测到第 1 段」，而不必等到第一段处理完
    # （L312-313 才首次写入 total）。
    if total > 0:
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                current_chunk_index=1,
                current_chunk_total=total,
            )
        )
        db.session.commit()

    for idx, seg in pending:
        logger.info("Detecting segment %d/%d (id=%s, len=%d)", idx, total, seg.id, len(seg.content))
        # 段处理前预写进度，让前端在推理期间就显示「检测到第 idx 段」。
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                current_chunk_index=idx,
                current_chunk_total=total,
            )
        )
        db.session.commit()
        raw = seg.content
        try:
            result = _preloaded_get_all_sensitive_info(
                raw,
                mode=mode,
                tenant_id=tenant_id,
                return_metadata=True,
                scope_ctx=scope_ctx,
            )
            ents, metadata = result
            call_tokens = 0
            if metadata and isinstance(metadata, dict):
                call_tokens = int(metadata.get("total_tokens", 0) or 0)
                total_tokens += call_tokens
                completion_tokens += int(metadata.get("completion_tokens", 0) or 0)
                llm_latency += float(metadata.get("latency", 0) or 0)
            # Persist per-segment token usage (mode-keyed JSON with the
            # credential context_size snapshot and a precomputed truncated
            # flag). No-op for RaNER metadata (zeroed tokens), so mode "1"
            # leaves the column NULL. See ``apply_segment_token_usage``.
            _preloaded_apply_segment_token_usage(seg, mode, metadata)
            # 方案 A：每轮推理后写快照（抗坑1：首推理时同时写 processing_started_at）
            if call_tokens > 0:
                now = beijing_now()
                # processing_started_at 只在第一次真正拿到 tokens 时写入 (抗坑 1)
                stmt = DetectionTask.__table__.update().where(DetectionTask.id == task_id)
                values_update = {
                    "last_snapshot_at": now,
                    "live_total_tokens": DetectionTask.__table__.c.live_total_tokens + call_tokens,
                    "live_completion_tokens": (
                        DetectionTask.__table__.c.live_completion_tokens
                        + int(metadata.get("completion_tokens", 0) or 0)
                    ),
                    "live_llm_latency": (
                        DetectionTask.__table__.c.live_llm_latency + float(metadata.get("latency", 0) or 0)
                    ),
                }
                # 只有当 processing_started_at 为 NULL 时才更新，用 CASE 做条件式 UPDATE
                from sqlalchemy import case as sa_case

                values_update["processing_started_at"] = sa_case(
                    (DetectionTask.__table__.c.processing_started_at.is_(None), now),
                    else_=DetectionTask.__table__.c.processing_started_at,
                )
                db.session.execute(stmt.values(**values_update))
            setattr(seg, resolve_text_entities_field(mode), ents or None)
            # Image detection (optional, orthogonal).  Only wired up by the
            # single-document task via ``image_callback``; the callback
            # swallows its own errors so a bad image never fails a segment.
            if image_callback is not None:
                image_callback(seg, tenant_id, mode=mode)
            updated += 1
        except (InvokeAuthorizationError, InvokeServerUnavailableError) as e:
            # Environment-level fault (backend down / auth broken):
            # abort the whole task via ModelUnavailableError.
            logger.exception("Model service unavailable (segment %s)", seg.id)
            raise ModelUnavailableError(str(e)) from e
        except ValueError:
            logger.exception("Detection failed for segment %s", seg.id)
            failed += 1
        except Exception:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            failed += 1

        task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
        if task:
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    current_chunk_index=idx,
                    current_chunk_total=total,
                )
            )
            db.session.commit()
            # Stop endpoint flipped the task to interrupted between chunks:
            # persist progress so far and bail out (the caller settles the
            # final task/file states).
            if task.status == TaskStatus.INTERRUPTED:
                logger.info("Detection interrupted at segment %d/%d (task %s)", idx, total, task_id)
                return updated, failed, total, True, total_tokens, completion_tokens, llm_latency

    try:
        db.session.commit()
    except Exception:
        logger.exception("DB commit failed during segment detection")
        db.session.rollback()
        raise

    return updated, failed, total, False, total_tokens, completion_tokens, llm_latency


def _clean_up_old_document_for_file(abs_path: str, dataset_id: str, doc_form: str):
    """Find and clean old documents for the same local file path.

    Returns the number of old documents cleaned (0 or more).
    """
    normalized_path = os.path.normcase(os.path.normpath(abs_path))

    with session_factory.create_session() as session:
        old_docs = session.scalars(
            select(Document).where(
                Document.dataset_id == dataset_id,
                Document.doc_metadata.isnot(None),
            )
        ).all()

        matching_docs = []
        for doc in old_docs:
            meta = doc.doc_metadata or {}
            if meta.get("local_file_path") == normalized_path:
                matching_docs.append(doc)

    if not matching_docs:
        return 0

    logger.info("Found %d old documents to clean for file: %s", len(matching_docs), abs_path)

    for old_doc in matching_docs:
        _clean_up_single_document(old_doc, dataset_id, doc_form)

    return len(matching_docs)


def _clean_up_single_document(doc: Document, dataset_id: str, doc_form: str):
    """Clean all data related to a single document."""
    document_id = doc.id
    file_ids = []

    # Collect upload_file_id from data_source_info
    if doc.data_source_type == "upload_file" and doc.data_source_info:
        try:
            info = json.loads(doc.data_source_info)
            uf_id = info.get("upload_file_id")
            if uf_id:
                file_ids.append(uf_id)
        except (json.JSONDecodeError, TypeError):
            pass

    with session_factory.create_session() as session:
        # Get segments and their index_node_ids
        segments = session.scalars(select(DocumentSegment).where(DocumentSegment.document_id == document_id)).all()

        index_node_ids = [seg.index_node_id for seg in segments if seg.index_node_id]
        segment_ids = [seg.id for seg in segments]

        # Collect storage keys
        storage_keys_to_delete = []
        if file_ids:
            files = session.scalars(select(UploadFile).where(UploadFile.id.in_(file_ids))).all()
            storage_keys_to_delete.extend([f.key for f in files if f and f.key])

        # Step 1: Clean vector index
        if index_node_ids:
            try:
                dataset = session.scalar(select(Dataset).where(Dataset.id == dataset_id).limit(1))
                if dataset:
                    index_processor = IndexProcessorFactory(doc_form).init_index_processor()
                    index_processor.clean(
                        dataset,
                        index_node_ids,
                        with_keywords=True,
                        delete_child_chunks=True,
                        delete_summaries=True,
                    )
                    logger.debug("Cleaned vector index for document %s, %d nodes", document_id, len(index_node_ids))
            except Exception:
                logger.exception("Failed to clean vector index for document %s", document_id)

    # Step 2: Delete metadata binding
    try:
        with session_factory.create_session() as session:
            session.execute(
                delete(DatasetMetadataBinding).where(
                    DatasetMetadataBinding.dataset_id == dataset_id,
                    DatasetMetadataBinding.document_id == document_id,
                )
            )
            session.commit()
    except Exception:
        logger.exception("Failed to delete metadata binding for document %s", document_id)

    # Step 3: Delete DocumentSegment records
    try:
        with session_factory.create_session() as session:
            session.execute(delete(DocumentSegment).where(DocumentSegment.document_id == document_id))
            session.commit()
    except Exception:
        logger.exception("Failed to delete DocumentSegment for document %s", document_id)

    # Step 4: Delete UploadFile records
    if file_ids:
        try:
            with session_factory.create_session() as session:
                session.execute(delete(UploadFile).where(UploadFile.id.in_(file_ids)))
                session.commit()
        except Exception:
            logger.exception("Failed to delete UploadFile for document %s", document_id)

    # Step 5: Delete storage files
    for storage_key in storage_keys_to_delete:
        try:
            storage.delete(storage_key)
        except Exception:
            logger.exception("Failed to delete storage file, key: %s", storage_key)

    # Step 6: Delete Document record
    try:
        with session_factory.create_session() as session:
            doc_obj = session.scalar(select(Document).where(Document.id == document_id).limit(1))
            if doc_obj:
                session.delete(doc_obj)
                session.commit()
                logger.info("Cleaned old document %s", document_id)
    except Exception:
        logger.exception("Failed to delete document %s", document_id)


def _upload_and_submit_indexing(task_file, dataset, account):
    """Upload a local file and create a document, triggering indexing.

    Returns the document_id. Raises on failure.
    """
    abs_path = task_file.file_path
    try:
        task_file.file_size = os.path.getsize(abs_path)
    except OSError:
        pass

    # Clean up old documents for the same file path before creating new ones
    cleaned = _clean_up_old_document_for_file(
        abs_path=abs_path,
        dataset_id=dataset.id,
        doc_form=dataset.doc_form or "paragraph",
    )
    if cleaned > 0:
        logger.info("Cleaned %d old documents for file: %s before re-indexing", cleaned, abs_path)

    from configs import dify_config

    size_limit_bytes = int(dify_config.UPLOAD_FILE_SIZE_LIMIT) * 1024 * 1024
    content_bytes = Path(abs_path).read_bytes()
    if len(content_bytes) > size_limit_bytes:
        raise ValueError(f"File too large (limit {size_limit_bytes // 1024 // 1024}MB)")
    if len(content_bytes) == 0:
        raise ValueError("File is empty")

    ext = os.path.splitext(abs_path)[1].lstrip(".").lower()
    mime = _guess_mime_type_from_ext(ext)
    file_basename = os.path.basename(abs_path)

    fs = FileService(db.engine)
    upload_file = fs.upload_file(
        filename=file_basename,
        content=content_bytes,
        mimetype=mime,
        user=account,
        source="datasets",
    )
    upload_file_id = upload_file.id

    default_doc_form = dataset.doc_form if getattr(dataset, "doc_form", None) else "paragraph"
    default_indexing = dataset.indexing_technique.value if getattr(dataset, "indexing_technique", None) else "economy"

    from services.entities.knowledge_entities.knowledge_entities import (
        DataSource,
        FileInfo,
        InfoList,
        KnowledgeConfig,
        ProcessRule,
    )

    data_source_obj = DataSource(
        info_list=InfoList(
            data_source_type="upload_file",
            file_info_list=FileInfo(file_ids=[upload_file_id]),
        )
    )
    process_rule_obj = ProcessRule(mode="automatic")

    knowledge_config = KnowledgeConfig(
        duplicate=False,
        indexing_technique=default_indexing,
        data_source=data_source_obj,
        process_rule=process_rule_obj,
        doc_form=default_doc_form,
        doc_language=getattr(dataset, "doc_language", "English") or "English",
        embedding_model=getattr(dataset, "embedding_model", None),
        embedding_model_provider=getattr(dataset, "embedding_model_provider", None),
        segment_only=load_segment_only_enabled(),
    )

    flask_app = current_app._get_current_object()  # type: ignore
    with flask_app.test_request_context():
        g._login_user = account
        documents, _batch = DocumentService.save_document_with_dataset_id(
            dataset=dataset,
            knowledge_config=knowledge_config,
            account=account,
            dataset_process_rule=None,
            created_from="web",
        )
    if not documents:
        raise ValueError("Document was not created")
    doc_id = documents[0].id

    try:
        normalized_path = os.path.normcase(os.path.normpath(abs_path))
        doc_obj = db.session.get(Document, doc_id)
        if doc_obj:
            metadata = doc_obj.doc_metadata or {}
            metadata["local_file_path"] = normalized_path
            doc_obj.doc_metadata = metadata
            db.session.commit()
    except Exception:
        logger.exception("Failed to save local_file_path to doc_metadata")

    return doc_id


def _mark_task_failed_globally(task_id: str, error: Exception):
    """Global safety net for unexpected worker crashes.

    Ensures the task and any in-flight file reach a terminal FAILED
    state instead of being stuck in RUNNING forever (which would make
    the frontend spin indefinitely).
    """
    logger.exception("Detection task %s crashed unexpectedly", task_id)
    try:
        db.session.rollback()
    except Exception:
        logger.exception("Session rollback failed while failing task %s", task_id)

    try:
        now = beijing_now()
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status.in_(
                    [
                        TaskFileStatus.UPLOADING,
                        TaskFileStatus.INDEXING,
                        TaskFileStatus.DETECTING,
                    ]
                ),
            )
            .values(
                status=TaskFileStatus.FAILED,
                error_message=f"Unexpected worker error: {error}",
                completed_at=now,
            )
        )
        total_file_tokens = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0
        )
        total_file_completion_abort = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0
        )
        total_file_llm_latency_abort = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0.0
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
        earliest_started = db.session.scalar(
            select(func.min(DetectionTaskFile.started_at)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.started_at.isnot(None),
            )
        )
        update_vals = {
            "status": TaskStatus.FAILED,
            "completed_files": completed_count,
            "failed_files": failed_count,
            "total_tokens": total_file_tokens,
            "live_total_tokens": total_file_tokens,
            "total_completion_tokens": total_file_completion_abort or None,
            "total_llm_latency": total_file_llm_latency_abort or None,
            "live_completion_tokens": total_file_completion_abort,
            "live_llm_latency": total_file_llm_latency_abort,
            "completed_at": now,
            "current_file_indexing_status": None,
        }
        if earliest_started:
            update_vals["started_at"] = earliest_started
        db.session.execute(
            DetectionTask.__table__.update()
            .where(
                DetectionTask.id == task_id,
                DetectionTask.status != TaskStatus.INTERRUPTED,
            )
            .values(**update_vals)
        )
        db.session.commit()
    except Exception:
        logger.exception("Failed to mark task %s as FAILED after crash", task_id)
        db.session.rollback()


def _archive_task_prompt_snapshot(task_id: str) -> None:
    """Archive the MemPrivacy task's assembled prompt template, once.

    The archived text is what the model receives minus the per-segment
    dialogue: seven fixed sections + PL level manuals + the checked types
    (the selection is enforced purely at assembly time — there is no
    detection-scope block), with the ``{real_name}`` /
    ``{input_dialogue_content}`` placeholders intact — so no dialogue
    content is ever persisted. Stored on
    ``datasets_detection_tasks.prompt_snapshot`` and reviewable from the
    task list. A conditional UPDATE makes it a one-shot: worker retries and
    resumed tasks keep the original archive. Archival is best-effort — a
    failure is logged and rolled back but never aborts detection.
    """
    try:
        snapshot = _preloaded_render_prompt_template()
    except Exception:
        logger.exception("Failed to assemble prompt snapshot for task %s", task_id)
        db.session.rollback()
        return
    try:
        db.session.execute(
            DetectionTask.__table__.update()
            .where(
                DetectionTask.id == task_id,
                DetectionTask.prompt_snapshot.is_(None),
            )
            .values(prompt_snapshot=snapshot)
        )
        db.session.commit()
    except Exception:
        logger.exception("Failed to persist prompt snapshot for task %s", task_id)
        db.session.rollback()


def _try_claim_serial_execution(task_id: str) -> bool:
    """Single-flight claim gating the PENDING → RUNNING transition.

    检测流水线是租户级严格串行的：同租户下任一时刻最多只有一个 RUNNING 检测
    任务。任务被领取后的所有动作（上传文件、分段、向量化/索引、LLM 敏感检测）
    都属于"检测中"执行阶段；其余任务保持 PENDING（排队中）等待，由调用方以
    ``self.retry(countdown=3)`` 轮询重试。

    The check-then-set runs inside a Postgres transaction-scoped advisory
    lock (``pg_advisory_xact_lock``, auto-released on commit/rollback) so
    two worker greenlets/processes picking two tasks concurrently cannot
    both pass the "no RUNNING task" check and double-claim.  The claim
    itself is a conditional UPDATE (WHERE status = PENDING), so a stop
    request that lands while the task waits in queue wins the race and the
    claim is a no-op.

    Returns True when the caller may proceed:
    - the task is not PENDING anymore (already claimed / terminal) — e.g.
      the segment-card re-detection re-dispatch of a live RUNNING task —
      nothing to claim; the impl re-checks the terminal states itself;
    - or the claim succeeded (task transitioned PENDING → RUNNING).

    Returns False when another detection task of the same tenant is still
    executing; the caller must retry later and leave the task PENDING.
    """
    task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if not task or task.status != TaskStatus.PENDING:
        return True

    db.session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"detection-task-serial:{task.tenant_id}"},
    )
    # RUNNING 统计排除 kind=3（文档禁传检测/批量任务）：该流水线走独立的
    # 串行门（offline-detection-task-serial:{tenant_id}），与上传/索引检测
    # 互不排队——kind 1/2 的原语义不变。
    running_count = db.session.scalar(
        select(func.count(DetectionTask.id)).where(
            DetectionTask.tenant_id == task.tenant_id,
            DetectionTask.status == TaskStatus.RUNNING,
            DetectionTask.kind != TaskKind.OFFLINE_BATCH,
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
        )
    )
    # Commit both the claim and the advisory lock release atomically.
    db.session.commit()
    return True


@shared_task(queue="dataset", bind=True, max_retries=None)
def run_detection_task(self, task_id: str):
    """Execute a detection task asynchronously with a global safety net.

    Any unexpected exception escaping the implementation is caught here
    so the task / in-flight files always reach a terminal FAILED state
    instead of leaving the Celery task (and the UI) stuck in RUNNING.
    Celery's ``Retry`` control-flow exception is re-raised untouched.
    """
    try:
        _run_detection_task_impl(self, task_id)
    except Retry:
        raise
    except Exception as e:
        _mark_task_failed_globally(task_id, e)


def _run_detection_task_impl(self, task_id: str):
    """Execute a detection task asynchronously using Celery retry.

    Instead of blocking on indexing completion, the task exits after
    submitting each file for indexing and re-enqueues itself via
    ``self.retry(countdown=3)`` to check back later. This frees the
    Worker to process the indexing task.

    Serial execution: the task may only start working after
    :func:`_try_claim_serial_execution` transitions it PENDING → RUNNING
    (tenant-level single-flight).  While another detection task of the
    same tenant is executing, this tick re-enqueues itself without
    touching any file rows; the first-tick reset/aggregation below is
    deferred until the claim succeeds (``claimed_now``), so queued tasks
    never mutate their files while waiting.
    """
    logger.info("Detection task tick: %s (retry=%s)", task_id, self.request.retries)

    task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if not task:
        logger.error("Task not found: %s", task_id)
        return

    if task.status == TaskStatus.INTERRUPTED:
        logger.info("Task %s interrupted, stopping", task_id)
        return

    claimed_now = False
    if task.status == TaskStatus.PENDING:
        if not _try_claim_serial_execution(task_id):
            logger.info("Detection task %s queued: another task is executing (serial)", task_id)
            raise self.retry(countdown=3)
        claimed_now = True
        # Re-read after the claim: a stop request may have landed while the
        # task waited in queue (status no longer RUNNING) — never resurrect
        # an interrupted/failed task by running the reset block below.
        task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
        if not task or task.status != TaskStatus.RUNNING:
            status = task.status if task else None
            logger.info("Detection task %s settled (status=%s) right after claim, stopping", task_id, status)
            return

    if self.request.retries == 0 or claimed_now:
        # Reset in-flight / previously-failed files back to PENDING so a
        # restart retries everything that has not succeeded yet, while
        # DETECTED rows are left untouched (never re-processed, no extra
        # token cost) to enable file-level resume on restart.
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status.in_(
                    [
                        TaskFileStatus.NOT_STARTED,
                        TaskFileStatus.UPLOADING,
                        TaskFileStatus.INDEXING,
                        TaskFileStatus.DETECTING,
                        TaskFileStatus.FAILED,
                    ]
                ),
            )
            .values(status=TaskFileStatus.PENDING)
        )

        # Aggregate totals from whatever files already finished (covers
        # the resume-after-interrupt case).  started_at / completed_at
        # are derived from the files so they remain accurate across
        # stop/resume cycles.  processing_started_at is preserved so
        # tok/s averages skip queuing time consistently.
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
        token_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id,
                )
            )
            or 0
        )
        token_completion_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id,
                )
            )
            or 0
        )
        token_llm_latency_sum = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                    DetectionTaskFile.task_id == task_id,
                )
            )
            or 0.0
        )
        earliest_started = db.session.scalar(
            select(func.min(DetectionTaskFile.started_at)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.started_at.isnot(None),
            )
        )
        latest_completed = db.session.scalar(
            select(func.max(DetectionTaskFile.completed_at)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.completed_at.isnot(None),
            )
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
            "total_tokens": token_sum,
            "live_total_tokens": token_sum,
            "total_completion_tokens": token_completion_sum or None,
            "total_llm_latency": token_llm_latency_sum or None,
            "live_completion_tokens": token_completion_sum,
            "live_llm_latency": token_llm_latency_sum,
            "last_snapshot_at": None,
        }
        if earliest_started is not None:
            task_update["started_at"] = earliest_started
        # Only clear completed_at if no files are done yet; otherwise keep
        # the latest finished-at so the UI doesn't drop historical timing.
        if latest_completed is not None:
            task_update["completed_at"] = None

        db.session.execute(DetectionTask.__table__.update().where(DetectionTask.id == task_id).values(**task_update))
        db.session.commit()

    files = db.session.scalars(
        select(DetectionTaskFile)
        .where(DetectionTaskFile.task_id == task_id)
        .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
    ).all()

    dataset = db.session.scalar(select(Dataset).where(Dataset.id == task.dataset_id).limit(1))
    if not dataset:
        logger.error("Dataset not found for task: %s", task_id)
        task.status = TaskStatus.FAILED
        db.session.commit()
        return

    tenant_id = task.tenant_id
    mode = task.mode
    total_docs = len(files)

    from models.account import Account

    account = db.session.get(Account, task.created_by)
    if not account:
        logger.error("Account not found: %s", task.created_by)
        task.status = TaskStatus.FAILED
        db.session.commit()
        return
    account.set_tenant_id(tenant_id)

    # MemPrivacy modes (2/3): load the taxonomy snapshot once per worker
    # invocation. A taxonomy outage fails the task instead of degrading.
    # The assembled prompt template is archived on the task row (template
    # only — placeholders intact, no dialogue content).
    scope_ctx = None
    if is_llm_mode(mode):
        try:
            scope_ctx = _preloaded_load_memprivacy_scope_context()
        except ScopeContextError:
            logger.exception("Detection taxonomy unavailable for task %s", task_id)
            task.status = TaskStatus.FAILED
            db.session.commit()
            return
        _archive_task_prompt_snapshot(task_id)

    if self.request.retries == 0:
        try:
            if is_llm_mode(mode):
                _preloaded_ensure_model_available(tenant_id=tenant_id, mode=mode)
            else:
                _preloaded_ensure_raner_available()
        except ValueError:
            logger.exception("Model not available for task %s", task_id)
            task.status = TaskStatus.FAILED
            db.session.commit()
            return

    total_updated = task.completed_files or 0
    total_failed = task.failed_files or 0
    last_file_total_segments = 0

    # Build index map for current_file_index display (IDs/order don't change)
    file_id_to_idx = {f.id: i for i, f in enumerate(files)}

    while True:
        # Check for interruption
        fresh_task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
        if fresh_task and fresh_task.status == TaskStatus.INTERRUPTED:
            logger.info("Task %s interrupted", task_id)
            return

        # Find the next file to process by status priority:
        # 1. DETECTING (detection in progress - resume it)
        # 2. INDEXING (indexing in progress - check status)
        # 3. PENDING or UPLOADING (start new upload)
        task_file = db.session.scalar(
            select(DetectionTaskFile)
            .where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.status == TaskFileStatus.DETECTING,
            )
            .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
            .limit(1)
        )

        if not task_file:
            task_file = db.session.scalar(
                select(DetectionTaskFile)
                .where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.status == TaskFileStatus.INDEXING,
                )
                .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
                .limit(1)
            )

        if not task_file:
            task_file = db.session.scalar(
                select(DetectionTaskFile)
                .where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.status.in_(
                        [
                            TaskFileStatus.PENDING,
                            TaskFileStatus.UPLOADING,
                        ]
                    ),
                )
                .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
                .limit(1)
            )

        if not task_file:
            # No more files to process
            break

        doc_idx = file_id_to_idx.get(task_file.id, 0)

        # Update current file info on task; reset progress fields when
        # starting a brand-new file (PENDING/UPLOADING) so stale values
        # from the previous file don't flash on the UI.
        if task_file.status in (TaskFileStatus.PENDING, TaskFileStatus.UPLOADING):
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    current_file_index=doc_idx,
                    current_file_name=task_file.file_name,
                    current_chunk_index=0,
                    current_chunk_total=0,
                    current_file_indexing_status=None,
                    current_file_completed_segments=0,
                    current_file_total_segments=0,
                )
            )
        else:
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    current_file_index=doc_idx,
                    current_file_name=task_file.file_name,
                )
            )
        db.session.commit()

        # ---- Stage 1: upload + create document (triggers indexing) ----
        if task_file.status in (TaskFileStatus.PENDING, TaskFileStatus.UPLOADING):
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(status=TaskFileStatus.UPLOADING, error_message=None)
            )
            db.session.commit()

            try:
                doc_id = _upload_and_submit_indexing(task_file, dataset, account)
            except Exception as e:
                logger.exception("Failed to upload/index file: %s", task_file.file_name)
                db.session.execute(
                    DetectionTaskFile.__table__.update()
                    .where(DetectionTaskFile.id == task_file.id)
                    .values(status=TaskFileStatus.FAILED, error_message=str(e))
                )
                db.session.commit()
                total_failed += 1
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(failed_files=total_failed)
                )
                db.session.commit()
                continue

            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    document_id=doc_id,
                    status=TaskFileStatus.INDEXING,
                    uploaded_at=beijing_now(),
                )
            )
            db.session.commit()

            logger.info(
                "[WORKER] File %d/%d submitted for indexing (doc=%s), retrying in 3s",
                doc_idx + 1,
                total_docs,
                doc_id,
            )
            raise self.retry(countdown=3)

        # ---- Stage 2: check indexing status ----
        if task_file.status == TaskFileStatus.INDEXING:
            from models.enums import IndexingStatus, SegmentStatus

            doc = db.session.get(Document, task_file.document_id)
            if not doc:
                logger.error("Document %s not found for task_file %s", task_file.document_id, task_file.id)
                db.session.execute(
                    DetectionTaskFile.__table__.update()
                    .where(DetectionTaskFile.id == task_file.id)
                    .values(status=TaskFileStatus.FAILED, error_message="Document not found")
                )
                db.session.commit()
                total_failed += 1
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(failed_files=total_failed)
                )
                db.session.commit()
                continue

            status = doc.indexing_status
            logger.info("[WORKER] Indexing status for doc %s: %s", task_file.document_id, status)

            completed_segments = (
                db.session.scalar(
                    select(func.count(DocumentSegment.id)).where(
                        DocumentSegment.completed_at.isnot(None),
                        DocumentSegment.document_id == task_file.document_id,
                        DocumentSegment.status != SegmentStatus.RE_SEGMENT,
                    )
                )
                or 0
            )
            total_segments = (
                db.session.scalar(
                    select(func.count(DocumentSegment.id)).where(
                        DocumentSegment.document_id == task_file.document_id,
                        DocumentSegment.status != SegmentStatus.RE_SEGMENT,
                    )
                )
                or 0
            )

            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    current_file_indexing_status=status,
                    current_file_completed_segments=completed_segments,
                    current_file_total_segments=total_segments,
                )
            )
            db.session.commit()

            if status == IndexingStatus.ERROR:
                db.session.execute(
                    DetectionTaskFile.__table__.update()
                    .where(DetectionTaskFile.id == task_file.id)
                    .values(status=TaskFileStatus.FAILED, error_message="Document indexing failed")
                )
                db.session.commit()
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(
                        current_file_indexing_status=None,
                        current_file_completed_segments=0,
                        current_file_total_segments=0,
                    )
                )
                db.session.commit()
                total_failed += 1
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(failed_files=total_failed)
                )
                db.session.commit()
                continue

            if status != IndexingStatus.COMPLETED:
                logger.info("[WORKER] Indexing not done (%s), retry in 3s", status)
                raise self.retry(countdown=3)

            # Indexing completed - count segments, backfill char_count/file_size, transition to DETECTING
            completed_segments = (
                db.session.scalar(
                    select(func.count(DocumentSegment.id)).where(
                        DocumentSegment.document_id == task_file.document_id,
                        DocumentSegment.status != SegmentStatus.RE_SEGMENT,
                    )
                )
                or 0
            )
            total_segments = completed_segments

            # Backfill char_count and processing-level file_size on the
            # task file row.  We intentionally compute the total character
            # length from DocumentSegment.content (which is always
            # populated and represents exactly what is sent into the LLM)
            # instead of relying on Document.word_count, because the
            # latter may stay NULL for some document parsers.
            segments_char_total = (
                db.session.scalar(
                    select(func.coalesce(func.sum(func.length(DocumentSegment.content)), 0)).where(
                        DocumentSegment.document_id == task_file.document_id,
                        DocumentSegment.status != SegmentStatus.RE_SEGMENT,
                    )
                )
                or 0
            )
            backfill_char_count = segments_char_total if segments_char_total > 0 else None

            detection_started_at = beijing_now()
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    char_count=backfill_char_count,
                    status=TaskFileStatus.DETECTING,
                    started_at=detection_started_at,
                )
            )
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    current_file_indexing_status=None,
                    current_file_completed_segments=completed_segments,
                    current_file_total_segments=total_segments,
                )
            )
            db.session.commit()
            # Fall through to Stage 3 in the same iteration

        # ---- Stage 3: run detection ----
        # Re-fetch to get latest status (may have just transitioned from INDEXING)
        task_file = db.session.get(DetectionTaskFile, task_file.id)
        if task_file and task_file.status == TaskFileStatus.DETECTING:
            try:
                (
                    updated,
                    failed,
                    total_segments,
                    _interrupted,
                    tokens_used,
                    file_completion_tokens,
                    file_llm_latency,
                ) = _detect_segments_and_update_progress(
                    task_file.document_id,
                    tenant_id,
                    mode,
                    task_id,
                    scope_ctx=scope_ctx,
                )
            except ModelUnavailableError as e:
                # Model backend is down/unauthorized: fail the current
                # file, mark the whole task FAILED and stop.  Remaining
                # files keep their status so a later re-run can resume.
                aborted_at = beijing_now()
                total_file_tokens = (
                    db.session.scalar(
                        select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                            DetectionTaskFile.task_id == task_id
                        )
                    )
                    or 0
                )
                total_file_completion_abort2 = (
                    db.session.scalar(
                        select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                            DetectionTaskFile.task_id == task_id
                        )
                    )
                    or 0
                )
                total_file_llm_latency_abort2 = (
                    db.session.scalar(
                        select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                            DetectionTaskFile.task_id == task_id
                        )
                    )
                    or 0.0
                )
                earliest_started = db.session.scalar(
                    select(func.min(DetectionTaskFile.started_at)).where(
                        DetectionTaskFile.task_id == task_id,
                        DetectionTaskFile.started_at.isnot(None),
                    )
                )
                total_failed += 1
                db.session.execute(
                    DetectionTaskFile.__table__.update()
                    .where(DetectionTaskFile.id == task_file.id)
                    .values(
                        status=TaskFileStatus.FAILED,
                        error_message=f"Model service unavailable: {e}",
                        detected_at=aborted_at,
                        completed_at=aborted_at,
                    )
                )
                task_abort_update = {
                    "status": TaskStatus.FAILED,
                    "completed_files": total_updated,
                    "failed_files": total_failed,
                    "total_tokens": total_file_tokens,
                    "live_total_tokens": total_file_tokens,
                    "total_completion_tokens": total_file_completion_abort2 or None,
                    "total_llm_latency": total_file_llm_latency_abort2 or None,
                    "live_completion_tokens": total_file_completion_abort2,
                    "live_llm_latency": total_file_llm_latency_abort2,
                    "completed_at": aborted_at,
                    "current_file_indexing_status": None,
                }
                if earliest_started:
                    task_abort_update["started_at"] = earliest_started
                db.session.execute(
                    DetectionTask.__table__.update().where(DetectionTask.id == task_id).values(**task_abort_update)
                )
                db.session.commit()
                logger.exception(
                    "Task %s aborted: model service unavailable. %d files completed, %d failed.",
                    task_id,
                    total_updated,
                    total_failed,
                )
                return

            detected_at = beijing_now()
            # Final-pass backfill for char_count / file_size.  In the
            # resume-from-DETECTING path we skip Stage 2 entirely, so
            # the INDEXING->DETECTING transition never runs.  Compute
            # values here too (only when still NULL) to guarantee the
            # fields are populated by the time the file reaches a
            # terminal state.
            needs_char = task_file.char_count is None and task_file.document_id is not None
            needs_size = task_file.file_size is None and task_file.document_id is not None
            final_char_count = task_file.char_count
            final_file_size = task_file.file_size
            if needs_char or needs_size:
                if needs_char:
                    final_char_count = (
                        db.session.scalar(
                            select(func.coalesce(func.sum(func.length(DocumentSegment.content)), 0)).where(
                                DocumentSegment.document_id == task_file.document_id,
                                DocumentSegment.status != SegmentStatus.RE_SEGMENT,
                            )
                        )
                        or 0
                    )
                    if final_char_count <= 0:
                        final_char_count = None
                if needs_size:
                    # Document has no file_size column; fall back to the
                    # local file's actual size on disk.
                    try:
                        final_file_size = os.path.getsize(task_file.file_path)
                    except OSError:
                        final_file_size = None

            if failed > 0:
                update_vals = {
                    "status": TaskFileStatus.FAILED,
                    "error_message": f"Detection failed for {failed}/{total_segments} segments",
                    "detected_at": detected_at,
                    "total_tokens": tokens_used,
                    "completion_tokens": file_completion_tokens,
                    "llm_latency": file_llm_latency,
                    "completed_at": detected_at,
                }
                if final_char_count is not None:
                    update_vals["char_count"] = final_char_count
                if final_file_size is not None:
                    update_vals["file_size"] = final_file_size
                db.session.execute(
                    DetectionTaskFile.__table__.update()
                    .where(DetectionTaskFile.id == task_file.id)
                    .values(**update_vals)
                )
                db.session.commit()
                total_failed += 1
            else:
                update_vals = {
                    "status": TaskFileStatus.DETECTED,
                    "detected_at": detected_at,
                    "total_tokens": tokens_used,
                    "completion_tokens": file_completion_tokens,
                    "llm_latency": file_llm_latency,
                    "completed_at": detected_at,
                }
                if final_char_count is not None:
                    update_vals["char_count"] = final_char_count
                if final_file_size is not None:
                    update_vals["file_size"] = final_file_size
                db.session.execute(
                    DetectionTaskFile.__table__.update()
                    .where(DetectionTaskFile.id == task_file.id)
                    .values(**update_vals)
                )
                db.session.commit()
                total_updated += 1
                last_file_total_segments = total_segments

            # Update task total_tokens by summing all file tokens
            total_file_tokens = (
                db.session.scalar(
                    select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                        DetectionTaskFile.task_id == task_id
                    )
                )
                or 0
            )

            # Aggregate generation-rate metrics across all completed files
            # (conservative lower bound on true eval_rate; see file columns).
            total_file_completion = (
                db.session.scalar(
                    select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                        DetectionTaskFile.task_id == task_id
                    )
                )
                or 0
            )
            total_file_llm_latency = (
                db.session.scalar(
                    select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                        DetectionTaskFile.task_id == task_id
                    )
                )
                or 0.0
            )

            # Update task started_at from earliest file started_at
            earliest_started = db.session.scalar(
                select(func.min(DetectionTaskFile.started_at)).where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.started_at.isnot(None),
                )
            )

            # Update task completed_at to latest file completed_at
            latest_completed = db.session.scalar(
                select(func.max(DetectionTaskFile.completed_at)).where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.completed_at.isnot(None),
                )
            )

            update_values = {
                "completed_files": total_updated,
                "failed_files": total_failed,
                "total_tokens": total_file_tokens,
                # 结束时把 live_total_tokens 和最终聚合值对齐 (兜底)
                "live_total_tokens": total_file_tokens,
                "total_completion_tokens": total_file_completion or None,
                "total_llm_latency": total_file_llm_latency or None,
                # 把 live 指标也对齐为最终聚合值，便于后续重启/恢复
                "live_completion_tokens": total_file_completion,
                "live_llm_latency": total_file_llm_latency,
            }
            if earliest_started:
                update_values["started_at"] = earliest_started
            if latest_completed:
                update_values["completed_at"] = latest_completed

            db.session.execute(
                DetectionTask.__table__.update().where(DetectionTask.id == task_id).values(**update_values)
            )
            db.session.commit()
            continue

    final_task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if final_task and final_task.status != TaskStatus.INTERRUPTED:
        # Recalculate totals from files
        total_file_tokens = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.total_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0
        )

        total_file_completion = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.completion_tokens), 0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0
        )
        total_file_llm_latency = (
            db.session.scalar(
                select(func.coalesce(func.sum(DetectionTaskFile.llm_latency), 0.0)).where(
                    DetectionTaskFile.task_id == task_id
                )
            )
            or 0.0
        )

        earliest_started = db.session.scalar(
            select(func.min(DetectionTaskFile.started_at)).where(
                DetectionTaskFile.task_id == task_id,
                DetectionTaskFile.started_at.isnot(None),
            )
        )

        latest_completed = (
            db.session.scalar(
                select(func.max(DetectionTaskFile.completed_at)).where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.completed_at.isnot(None),
                )
            )
            or beijing_now()
        )

        final_status = TaskStatus.COMPLETED if total_updated > 0 else TaskStatus.FAILED

        update_data = {
            "status": final_status,
            "completed_files": total_updated,
            "failed_files": total_failed,
            "current_file_index": total_docs,
            "current_file_indexing_status": None,
            "completed_at": latest_completed,
            "total_tokens": total_file_tokens,
            "total_completion_tokens": total_file_completion or None,
            "total_llm_latency": total_file_llm_latency or None,
            "live_completion_tokens": total_file_completion,
            "live_llm_latency": total_file_llm_latency,
        }
        if earliest_started:
            update_data["started_at"] = earliest_started

        db.session.execute(DetectionTask.__table__.update().where(DetectionTask.id == task_id).values(**update_data))
        db.session.commit()

        if total_updated > 0:
            last_file_total_segments = 0
            last_file = db.session.scalar(
                select(DetectionTaskFile)
                .where(
                    DetectionTaskFile.task_id == task_id,
                    DetectionTaskFile.status == TaskFileStatus.DETECTED,
                )
                .order_by(DetectionTaskFile.created_at.desc(), DetectionTaskFile.id.desc())
                .limit(1)
            )
            if last_file and last_file.document_id:
                last_file_total_segments = (
                    db.session.scalar(
                        select(func.count(DocumentSegment.id)).where(
                            DocumentSegment.document_id == last_file.document_id,
                            DocumentSegment.status != SegmentStatus.RE_SEGMENT,
                        )
                    )
                    or 0
                )
            if last_file_total_segments > 0:
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(
                        current_chunk_index=last_file_total_segments,
                        current_chunk_total=last_file_total_segments,
                        current_file_completed_segments=last_file_total_segments,
                        current_file_total_segments=last_file_total_segments,
                    )
                )
                db.session.commit()
            else:
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task_id)
                    .values(
                        current_chunk_index=0,
                        current_chunk_total=0,
                        current_file_completed_segments=0,
                        current_file_total_segments=0,
                    )
                )
                db.session.commit()
        else:
            db.session.execute(
                DetectionTask.__table__.update()
                .where(DetectionTask.id == task_id)
                .values(
                    current_chunk_index=0,
                    current_chunk_total=0,
                    current_file_completed_segments=0,
                    current_file_total_segments=0,
                )
            )
            db.session.commit()

    logger.info(
        "Detection task %s finished: %d/%d files processed, %d failed",
        task_id,
        total_updated,
        total_docs,
        total_failed,
    )


# ---------------------------------------------------------------------------
# Single-document re-detection (kind=TaskKind.DOCUMENT)
#
# Triggered from the document detail page ("检测并保存").  Unlike the batch
# pipeline there is no upload/index stage — the document already exists in
# the dataset — so the task only runs segment detection + optional image
# detection and settles the single DetectionTaskFile row.  Progress is
# persisted per chunk exactly like the batch pipeline, which lets the
# frontend poll the same progress endpoint and resume the indicator after
# a page refresh / browser close.
# ---------------------------------------------------------------------------


@shared_task(queue="dataset", bind=True, max_retries=None)
def run_document_detection_task(self, task_id: str, segment_ids: list[str] | None = None):
    """Run sensitive detection for a single already-indexed document.

    Thin wrapper with the same global safety net as
    :func:`run_detection_task`: any unexpected exception settles the task
    (and its in-flight file row) into FAILED instead of leaving the UI
    spinning forever.

    ``segment_ids`` restricts the sweep to specific segments (single-chunk
    re-detection from the segment card); ``None`` detects the whole document.

    Serial execution: a PENDING task is claimed through
    :func:`_try_claim_serial_execution` first (tenant-level single-flight)
    and re-enqueues itself while another detection task of the same tenant
    is executing — hence ``max_retries=None``.  A re-dispatch of an already
    RUNNING task (segment re-detection) passes the gate untouched.
    """
    try:
        if not _try_claim_serial_execution(task_id):
            logger.info("Document detection task %s queued: another task is executing (serial)", task_id)
            raise self.retry(countdown=3)
        _run_document_detection_task_impl(task_id, segment_ids=segment_ids)
    except Retry:
        raise
    except Exception as e:
        _mark_task_failed_globally(task_id, e)


def _run_document_detection_task_impl(task_id: str, segment_ids: list[str] | None = None):
    """Actual implementation of :func:`run_document_detection_task`."""
    from models.detection_task import TaskKind

    logger.info("Document detection task starting: %s", task_id)

    task = db.session.scalar(select(DetectionTask).where(DetectionTask.id == task_id).limit(1))
    if not task:
        logger.error("Document detection task not found: %s", task_id)
        return

    if task.status == TaskStatus.INTERRUPTED:
        logger.info("Document detection task %s interrupted before start, stopping", task_id)
        return

    tenant_id = task.tenant_id
    mode = task.mode

    # A kind=1 task has exactly one placeholder file row linking to the
    # existing document (file_path is empty by contract).
    task_file = db.session.scalar(
        select(DetectionTaskFile)
        .where(DetectionTaskFile.task_id == task_id)
        .order_by(DetectionTaskFile.created_at.asc(), DetectionTaskFile.id.asc())
        .limit(1)
    )
    if not task_file or not task_file.document_id:
        logger.error("Document detection task %s has no linked document file row", task_id)
        now = beijing_now()
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(status=TaskStatus.FAILED, completed_at=now)
        )
        if task_file:
            db.session.execute(
                DetectionTaskFile.__table__.update()
                .where(DetectionTaskFile.id == task_file.id)
                .values(
                    status=TaskFileStatus.FAILED,
                    error_message="No linked document for this detection task",
                    completed_at=now,
                )
            )
        db.session.commit()
        return

    document_id = task_file.document_id
    document = db.session.get(Document, document_id)
    if not document:
        logger.error("Document %s not found for task %s", document_id, task_id)
        now = beijing_now()
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.id == task_file.id)
            .values(
                status=TaskFileStatus.FAILED,
                error_message="Document not found",
                completed_at=now,
            )
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                status=TaskStatus.FAILED,
                failed_files=1,
                total_files=1,
                completed_at=now,
            )
        )
        db.session.commit()
        return

    # ---- Model pre-check + MemPrivacy taxonomy snapshot (once per task) ----
    scope_ctx = None
    try:
        if is_llm_mode(mode):
            _preloaded_ensure_model_available(tenant_id=tenant_id, mode=mode)
            # Taxonomy outage must fail the task — never silently fall back
            # to a default type set (project constraint).
            scope_ctx = _preloaded_load_memprivacy_scope_context()
            # Archive the assembled template (placeholders intact, no
            # dialogue content) so it can be reviewed from the task list.
            _archive_task_prompt_snapshot(task_id)
        else:
            _preloaded_ensure_raner_available()
    except ValueError as e:
        logger.exception("Model not available for document detection task %s", task_id)
        now = beijing_now()
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.id == task_file.id)
            .values(
                status=TaskFileStatus.FAILED,
                error_message=f"Model service unavailable: {e}",
                completed_at=now,
            )
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                status=TaskStatus.FAILED,
                failed_files=1,
                total_files=1,
                completed_at=now,
            )
        )
        db.session.commit()
        return
    except ScopeContextError as e:
        logger.exception("Detection taxonomy unavailable for task %s", task_id)
        now = beijing_now()
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.id == task_file.id)
            .values(
                status=TaskFileStatus.FAILED,
                error_message=str(e),
                completed_at=now,
            )
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                status=TaskStatus.FAILED,
                failed_files=1,
                total_files=1,
                completed_at=now,
            )
        )
        db.session.commit()
        return

    # Image detection is wired in from the console controller (lazy import
    # avoids a tasks <-> controllers import cycle; the helper swallows its
    # own errors).
    from controllers.console.raner.ner import (
        _run_image_detection,
        get_image_detection_enabled,
    )

    image_enabled = get_image_detection_enabled()
    strip_usage_keys = (mode, "image") if image_enabled else (mode,)

    # ---- Mark task/file as actively detecting ----
    started_at = beijing_now()
    db.session.execute(
        DetectionTaskFile.__table__.update()
        .where(DetectionTaskFile.id == task_file.id)
        .values(
            status=TaskFileStatus.DETECTING,
            started_at=started_at,
            error_message=None,
        )
    )
    db.session.execute(
        DetectionTask.__table__.update()
        .where(DetectionTask.id == task_id)
        .values(
            status=TaskStatus.RUNNING,
            kind=TaskKind.DOCUMENT,
            # 单文档重检测同样记录实际使用的 RaNER 槽位（mode="1" 时非空）。
            raner_model_key=current_raner_model_key_for_mode(task.mode),
            total_files=1,
            current_file_index=0,
            current_file_name=task_file.file_name,
            current_chunk_index=0,
            current_chunk_total=0,
            current_file_indexing_status=None,
            current_file_completed_segments=0,
            current_file_total_segments=0,
            started_at=started_at,
            completed_at=None,
        )
    )
    db.session.commit()

    # ---- Run segment detection (progress persisted per chunk) ----
    # Pre-bound so the ModelUnavailableError branch can still persist
    # whatever partial progress was accumulated before the abort.
    tokens_used = 0
    file_completion_tokens = None
    file_llm_latency = None
    try:
        (
            updated,
            failed,
            total_segments,
            interrupted,
            tokens_used,
            file_completion_tokens,
            file_llm_latency,
        ) = _detect_segments_and_update_progress(
            document_id,
            tenant_id,
            mode,
            task_id,
            scope_ctx=scope_ctx,
            image_callback=_run_image_detection,
            strip_usage_keys=strip_usage_keys,
            segment_ids=segment_ids,
        )
    except ModelUnavailableError as e:
        logger.exception("Document detection task %s aborted: model unavailable", task_id)
        aborted_at = beijing_now()
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.id == task_file.id)
            .values(
                status=TaskFileStatus.FAILED,
                error_message=f"Model service unavailable: {e}",
                detected_at=aborted_at,
                completed_at=aborted_at,
                total_tokens=tokens_used,
                completion_tokens=file_completion_tokens,
                llm_latency=file_llm_latency,
            )
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                status=TaskStatus.FAILED,
                completed_files=0,
                failed_files=1,
                total_files=1,
                total_tokens=tokens_used,
                live_total_tokens=tokens_used,
                completed_at=aborted_at,
                current_file_indexing_status=None,
            )
        )
        db.session.commit()
        return

    finished_at = beijing_now()

    # Backfill char_count from segment contents (exactly what is sent to
    # the model), mirroring the batch pipeline's final-pass backfill.
    char_count = (
        db.session.scalar(
            select(func.coalesce(func.sum(func.length(DocumentSegment.content)), 0)).where(
                DocumentSegment.document_id == document_id,
            )
        )
        or 0
    )
    if char_count <= 0:
        char_count = None

    if interrupted:
        # Stop endpoint interrupted the run: the file never finished, so
        # settle it back to PENDING ("未检测") instead of leaving an eternal
        # DETECTING spinner.  Task status stays INTERRUPTED (already set by
        # the stop endpoint); progress fields keep their last values.
        db.session.execute(
            DetectionTaskFile.__table__.update()
            .where(DetectionTaskFile.id == task_file.id)
            .values(
                status=TaskFileStatus.PENDING,
                started_at=None,
                error_message=None,
            )
        )
        db.session.execute(
            DetectionTask.__table__.update()
            .where(DetectionTask.id == task_id)
            .values(
                status=TaskStatus.INTERRUPTED,
                current_file_indexing_status=None,
            )
        )
        db.session.commit()
        logger.info(
            "Document detection task %s interrupted at %d/%d segments",
            task_id,
            updated + failed,
            total_segments,
        )
        return

    if failed > 0:
        file_status = TaskFileStatus.FAILED
        file_error = f"Detection failed for {failed}/{total_segments} segments"
        task_status = TaskStatus.FAILED
        completed_files = 0
        failed_files = 1
    else:
        file_status = TaskFileStatus.DETECTED
        file_error = None
        task_status = TaskStatus.COMPLETED
        completed_files = 1
        failed_files = 0

    db.session.execute(
        DetectionTaskFile.__table__.update()
        .where(DetectionTaskFile.id == task_file.id)
        .values(
            status=file_status,
            error_message=file_error,
            char_count=char_count,
            detected_at=finished_at,
            completed_at=finished_at,
            total_tokens=tokens_used,
            completion_tokens=file_completion_tokens,
            llm_latency=file_llm_latency,
        )
    )
    db.session.execute(
        DetectionTask.__table__.update()
        .where(DetectionTask.id == task_id)
        .values(
            status=task_status,
            total_files=1,
            completed_files=completed_files,
            failed_files=failed_files,
            current_file_index=1,
            current_file_name=task_file.file_name,
            current_chunk_index=total_segments,
            current_chunk_total=total_segments,
            current_file_indexing_status=None,
            current_file_completed_segments=total_segments,
            current_file_total_segments=total_segments,
            total_tokens=tokens_used,
            live_total_tokens=tokens_used,
            total_completion_tokens=file_completion_tokens,
            total_llm_latency=file_llm_latency,
            live_completion_tokens=file_completion_tokens,
            live_llm_latency=file_llm_latency,
            completed_at=finished_at,
        )
    )
    db.session.commit()

    # Pre-burn masked copies for every image that got sensitive entities so
    # the first view of the document hits the storage cache directly — the
    # masked-image endpoint no longer burns on demand (view-path lazy burn
    # removed), so this is the step that makes copies exist.  Entities were
    # committed above, which collect_entities_for_image reads back.  Failures
    # are non-fatal: the endpoint answers 404 and the UI shows the error
    # placeholder (never the original image).  Mirrors the legacy sync path
    # in controllers/console/raner/ner.py::_detect_and_persist_segments.
    if image_enabled and not interrupted:
        from controllers.console.raner.ner import _FILE_PREVIEW_URL_RE
        from internal.image_mask.burn_in import delete_masked_copies, get_or_burn_masked_image

        image_segments = db.session.scalars(
            select(DocumentSegment).where(
                DocumentSegment.document_id == document_id,
                DocumentSegment.sensitive_entities_image.is_not(None),
            )
        ).all()
        burn_uuids: set[str] = set()
        for seg in image_segments:
            image_ents = seg.sensitive_entities_image
            if not isinstance(image_ents, dict):
                continue
            for ents in image_ents.values():
                for ent in ents or []:
                    m = _FILE_PREVIEW_URL_RE.search((ent or {}).get("image_url") or "")
                    if m:
                        burn_uuids.add(m.group(1))
        for image_uuid in burn_uuids:
            try:
                # Re-detection must re-burn: drop the cached copy first, or
                # get_or_burn_masked_image cache-hits and keeps serving the
                # copy burned under the previous settings (mask char rules,
                # engine, …).
                delete_masked_copies(image_uuid)
                get_or_burn_masked_image(image_uuid, tenant_id)
            except Exception:
                logger.exception("pre-burn masked image failed for %s (task %s)", image_uuid, task_id)

    logger.info(
        "Document detection task %s finished: %d/%d segments detected, %d failed",
        task_id,
        updated,
        total_segments,
        failed,
    )


@worker_init.connect
def _recover_stale_running_detection_tasks(sender=None, **kwargs):
    """Re-enqueue detection tasks left RUNNING by a killed/restarted worker.

    The RUNNING flag is written when the worker picks a task up (early ack),
    so when the worker process exits mid-task (restart, crash, deploy) the DB
    keeps the stale RUNNING state forever: the task is never scheduled again
    and the UI shows a false 检测中. ``worker_init`` fires before the consumer
    starts, so anything still RUNNING here is guaranteed stale (no race with
    a freshly picked-up task).

    Each stale task is re-dispatched (oldest first) and reset to PENDING, so
    in solo/single-process mode it queues behind any work already queued and
    resumes when reached: the re-run path resets in-flight files to PENDING
    and keeps DETECTED ones (file-level resume, no double token cost).
    """
    from app import app  # local import: resolve the Flask app at signal time

    with app.app_context():
        stale_tasks = db.session.scalars(
            select(DetectionTask)
            .where(DetectionTask.status == TaskStatus.RUNNING)
            .order_by(DetectionTask.created_at.asc(), DetectionTask.id.asc())
        ).all()
        if not stale_tasks:
            return
        for task in stale_tasks:
            try:
                # kind=1 tasks run via run_document_detection_task, kind=2
                # (batch) via run_detection_task, kind=3 (文档禁传检测/批量
                # 任务) via run_offline_detection_task — same split as
                # creation/run dispatch.
                if task.kind == TaskKind.DOCUMENT:
                    run_document_detection_task.delay(task.id)
                elif task.kind == TaskKind.OFFLINE_BATCH:
                    from tasks.offline_detection_task import run_offline_detection_task

                    run_offline_detection_task.delay(task.id)
                else:
                    run_detection_task.delay(task.id)
                db.session.execute(
                    DetectionTask.__table__.update()
                    .where(DetectionTask.id == task.id, DetectionTask.status == TaskStatus.RUNNING)
                    .values(status=TaskStatus.PENDING)
                )
                db.session.commit()
            except Exception:
                db.session.rollback()
                logger.exception("Startup recovery failed for detection task %s", task.id)
        logger.warning(
            "Startup recovery: re-enqueued %d detection task(s) left RUNNING by a previous worker: %s",
            len(stale_tasks),
            ", ".join(t.id for t in stale_tasks),
        )
