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
"""

import logging
import mimetypes
import os
import sys
import time
from datetime import datetime
from pathlib import Path

# Ensure the api directory is in sys.path for Celery Worker
_api_dir = os.path.normcase(os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
_api_dir_in_path = any(
    os.path.normcase(os.path.realpath(p)) == _api_dir
    for p in sys.path
    if p and os.path.isdir(p)
)
if not _api_dir_in_path:
    sys.path.insert(0, _api_dir)

# Pre-import internal modules at module-load time to avoid gevent lazy-import issues.
# When Celery uses gevent pool, imports inside task-executing greenlets can fail
# with ModuleNotFoundError due to gevent's import hooks. Importing here (during
# module initialization) ensures the modules are cached in sys.modules before
# any greenlet runs.
from celery import shared_task
from flask import current_app, g
from sqlalchemy import select

from extensions.ext_database import db
from internal.memprivacy.memprivacy_infer import (
    _ensure_model_available as _preloaded_ensure_model_available,
)
from internal.raner_local.raner_infer import (
    _ensure_raner_available as _preloaded_ensure_raner_available,
)
from internal.raner_local.raner_infer import (
    get_all_sensitive_info as _preloaded_get_all_sensitive_info,
)
from models.dataset import Dataset, Document, DocumentSegment
from models.detection_task import (
    DetectionTask,
    DetectionTaskFile,
    TaskFileStatus,
    TaskStatus,
)
from services.dataset_service import DocumentService
from services.file_service import FileService

logger = logging.getLogger(__name__)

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
            doc = session.scalar(
                select(Document).where(Document.id == document_id).limit(1)
            )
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
):
    """Run sensitive detection on all completed segments of a document.

    Persists per-chunk progress to the task row so the frontend
    can show "chunk M of N" for the current file.

    Returns ``(updated_count, failed_count, total_segments, interrupted)``.
    """
    from models.enums import SegmentStatus

    segments = db.session.scalars(
        select(DocumentSegment)
        .where(
            DocumentSegment.document_id == document_id,
            DocumentSegment.tenant_id == tenant_id,
            DocumentSegment.enabled == True,
            DocumentSegment.status == SegmentStatus.COMPLETED,
        )
        .order_by(DocumentSegment.position.asc())
    ).all()

    pending = [(i + 1, seg) for i, seg in enumerate(segments) if seg.content and seg.content.strip()]
    total = len(pending)
    logger.info("Detection starting: %d segments to process (mode=%s)", total, mode)

    updated = 0
    failed = 0

    for idx, seg in pending:
        task = db.session.scalar(
            select(DetectionTask).where(DetectionTask.id == task_id).limit(1)
        )
        if task and task.status == TaskStatus.INTERRUPTED:
            logger.info("Task %s interrupted during detection", task_id)
            return updated, failed, total, True

        logger.info("Detecting segment %d/%d (id=%s, len=%d)", idx, total, seg.id, len(seg.content))
        raw = seg.content
        try:
            ents = _preloaded_get_all_sensitive_info(raw, mode=mode, tenant_id=tenant_id)
            if mode == "3":
                seg.sensitive_entities_memprivacy_17b = ents or None
            elif mode == "2":
                seg.sensitive_entities_memprivacy = ents or None
            else:
                seg.sensitive_entities = ents or None
            updated += 1
        except ValueError:
            logger.exception("Model unavailable during detection (segment %s)", seg.id)
            failed += 1
        except Exception:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            failed += 1

        task = db.session.scalar(
            select(DetectionTask).where(DetectionTask.id == task_id).limit(1)
        )
        if task:
            task.current_chunk_index = idx
            task.current_chunk_total = total
            db.session.commit()

    try:
        db.session.commit()
    except Exception:
        logger.exception("DB commit failed during segment detection")
        db.session.rollback()
        raise

    return updated, failed, total, False


def _upload_and_submit_indexing(task_file, dataset, account):
    """Upload a local file and create a document, triggering indexing.

    Returns the document_id. Raises on failure.
    """
    abs_path = task_file.file_path
    try:
        task_file.file_size = os.path.getsize(abs_path)
    except OSError:
        pass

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

    default_doc_form = (
        dataset.doc_form
        if getattr(dataset, "doc_form", None)
        else "paragraph"
    )
    default_indexing = (
        dataset.indexing_technique.value
        if getattr(dataset, "indexing_technique", None)
        else "economy"
    )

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
            metadata['local_file_path'] = normalized_path
            doc_obj.doc_metadata = metadata
            db.session.commit()
    except Exception:
        logger.exception("Failed to save local_file_path to doc_metadata")

    return doc_id


@shared_task(queue="dataset", bind=True, max_retries=None)
def run_detection_task(self, task_id: str):
    """Execute a detection task asynchronously using Celery retry.

    Instead of blocking on indexing completion, the task exits after
    submitting each file for indexing and re-enqueues itself via
    ``self.retry(countdown=3)`` to check back later. This frees the
    Worker to process the indexing task.
    """
    logger.info("Detection task tick: %s (retry=%s)", task_id, self.request.retries)

    task = db.session.scalar(
        select(DetectionTask).where(DetectionTask.id == task_id).limit(1)
    )
    if not task:
        logger.error("Task not found: %s", task_id)
        return

    if task.status == TaskStatus.INTERRUPTED:
        logger.info("Task %s interrupted, stopping", task_id)
        return

    if self.request.retries == 0:
        task.status = TaskStatus.RUNNING
        task.current_file_index = 0
        task.current_file_name = None
        task.current_chunk_index = 0
        task.current_chunk_total = 0
        task.completed_files = 0
        task.failed_files = 0
        db.session.commit()

    files = db.session.scalars(
        select(DetectionTaskFile)
        .where(DetectionTaskFile.task_id == task_id)
        .order_by(DetectionTaskFile.created_at.asc())
    ).all()

    dataset = db.session.scalar(
        select(Dataset).where(Dataset.id == task.dataset_id).limit(1)
    )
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

    if self.request.retries == 0:
        try:
            if mode in {"2", "3"}:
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

    for doc_idx, task_file in enumerate(files):
        if task_file.status in (TaskFileStatus.DETECTED, TaskFileStatus.FAILED):
            continue

        fresh_task = db.session.scalar(
            select(DetectionTask).where(DetectionTask.id == task_id).limit(1)
        )
        if fresh_task and fresh_task.status == TaskStatus.INTERRUPTED:
            logger.info("Task %s interrupted at file %d/%d", task_id, doc_idx + 1, total_docs)
            return

        task.current_file_index = doc_idx
        task.current_file_name = task_file.file_name
        task.current_chunk_index = 0
        task.current_chunk_total = 0
        db.session.commit()

        # ---- Stage 1: upload + create document (triggers indexing) ----
        if task_file.status not in {TaskFileStatus.INDEXING, TaskFileStatus.DETECTING}:
            task_file.status = TaskFileStatus.UPLOADING
            task_file.error_message = None
            db.session.commit()

            try:
                doc_id = _upload_and_submit_indexing(task_file, dataset, account)
            except Exception as e:
                logger.exception("Failed to upload/index file: %s", task_file.file_path)
                task_file.status = TaskFileStatus.FAILED
                task_file.error_message = str(e)
                db.session.commit()
                total_failed += 1
                task.failed_files = total_failed
                db.session.commit()
                continue

            task_file.document_id = doc_id
            task_file.status = TaskFileStatus.INDEXING
            task_file.uploaded_at = datetime.utcnow()
            db.session.commit()

            logger.info(
                "[WORKER] File %d/%d submitted for indexing (doc=%s), retrying in 3s",
                doc_idx + 1, total_docs, doc_id,
            )
            raise self.retry(countdown=3)

        # ---- Stage 2: check indexing status ----
        if task_file.status == TaskFileStatus.INDEXING:
            from models.enums import IndexingStatus
            doc = db.session.get(Document, task_file.document_id)
            if not doc:
                logger.error("Document %s not found for task_file %s", task_file.document_id, task_file.id)
                task_file.status = TaskFileStatus.FAILED
                task_file.error_message = "Document not found"
                db.session.commit()
                total_failed += 1
                task.failed_files = total_failed
                db.session.commit()
                continue

            status = doc.indexing_status
            logger.info("[WORKER] Indexing status for doc %s: %s", task_file.document_id, status)

            if status == IndexingStatus.ERROR:
                task_file.status = TaskFileStatus.FAILED
                task_file.error_message = "Document indexing failed"
                db.session.commit()
                total_failed += 1
                task.failed_files = total_failed
                db.session.commit()
                continue

            if status != IndexingStatus.COMPLETED:
                logger.info("[WORKER] Indexing not done (%s), retry in 3s", status)
                raise self.retry(countdown=3)

            task_file.status = TaskFileStatus.DETECTING
            db.session.commit()

        # ---- Stage 3: run detection ----
        if task_file.status == TaskFileStatus.DETECTING:
            updated, failed, total_segments, interrupted = _detect_segments_and_update_progress(
                task_file.document_id, tenant_id, mode, task_id
            )

            if interrupted:
                task.status = TaskStatus.INTERRUPTED
                task.completed_files = total_updated
                task.failed_files = total_failed + failed
                db.session.commit()
                return

            if failed > 0:
                task_file.status = TaskFileStatus.FAILED
                task_file.error_message = f"Detection failed for {failed}/{total_segments} segments"
                total_failed += 1
            else:
                task_file.status = TaskFileStatus.DETECTED
                total_updated += 1

            task_file.detected_at = datetime.utcnow()
            db.session.commit()

            task.completed_files = total_updated
            task.failed_files = total_failed
            db.session.commit()
            continue

    final_task = db.session.scalar(
        select(DetectionTask).where(DetectionTask.id == task_id).limit(1)
    )
    if final_task and final_task.status != TaskStatus.INTERRUPTED:
        if total_updated > 0:
            final_task.status = TaskStatus.COMPLETED
        else:
            final_task.status = TaskStatus.FAILED
        final_task.completed_files = total_updated
        final_task.failed_files = total_failed
        final_task.current_file_index = total_docs
        final_task.current_chunk_index = 0
        final_task.current_chunk_total = 0
        db.session.commit()

    logger.info(
        "Detection task %s finished: %d/%d files processed, %d failed",
        task_id, total_updated, total_docs, total_failed,
    )
