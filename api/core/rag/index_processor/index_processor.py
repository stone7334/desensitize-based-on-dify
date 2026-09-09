import concurrent.futures
import datetime
import logging
import re
import time
from collections.abc import Mapping
from typing import Any

from flask import current_app
from sqlalchemy import delete, func, select, update

from core.db.session_factory import session_factory
from core.rag.datasource.vdb.vector_factory import Vector
from core.rag.index_processor.constant.index_type import IndexTechniqueType
from core.rag.index_processor.index_processor_base import SummaryIndexSettingDict
from core.workflow.nodes.knowledge_index.exc import KnowledgeIndexNodeError
from core.workflow.nodes.knowledge_index.protocols import IndexingResultDict, Preview, PreviewItem, QaPreview
from models.dataset import (
    ChildChunk,
    Dataset,
    Document,
    DocumentSegment,
    DocumentSegmentSummary,
    SegmentAttachmentBinding,
)

from .index_processor_factory import IndexProcessorFactory
from .processor.paragraph_index_processor import ParagraphIndexProcessor

logger = logging.getLogger(__name__)

# image_url stored in ``sensitive_entities_image`` entity dicts points at the
# original image's preview endpoint; the uuid is the storage key of the burned
# masked copies (``image_mask/<uuid>_<mode>.png``, see
# ``internal/image_mask/burn_in.py``).
_FILE_PREVIEW_URL_RE = re.compile(r"/files/([0-9a-f-]{36})/file-preview")


def _extract_masked_image_uuids(sensitive_entities_image: Any) -> set[str]:
    """Collect the original-image uuids referenced by one segment's
    ``sensitive_entities_image`` column.

    The column is a dict keyed by detection-engine source; each value is a
    list of entity dicts that may carry an ``image_url``. Mirrors the
    extraction in ``controllers/console/raner/ner.py`` (clear-sensitive) so
    both paths resolve exactly the same image set.
    """
    if not isinstance(sensitive_entities_image, dict):
        return set()
    uuids: set[str] = set()
    for entities in sensitive_entities_image.values():
        if not isinstance(entities, list):
            continue
        for ent in entities:
            if isinstance(ent, dict):
                m = _FILE_PREVIEW_URL_RE.search(ent.get("image_url") or "")
                if m:
                    uuids.add(m.group(1))
    return uuids


class IndexProcessor:
    def format_preview(self, chunk_structure: str, chunks: Any) -> Preview:
        index_processor = IndexProcessorFactory(chunk_structure).init_index_processor()
        preview = index_processor.format_preview(chunks)
        data = Preview(
            chunk_structure=preview["chunk_structure"],
            total_segments=preview["total_segments"],
            preview=[],
            parent_mode=None,
            qa_preview=[],
        )
        if "parent_mode" in preview:
            data.parent_mode = preview["parent_mode"]

        # Different index processors return different preview shapes:
        # - paragraph/parent-child processors: {"preview": [...]}
        # - QA processor: {"qa_preview": [...]} (no "preview" key)
        for item in preview.get("preview", []):
            if "content" in item and "child_chunks" in item:
                data.preview.append(
                    PreviewItem(content=item["content"], child_chunks=item["child_chunks"], summary=None)
                )
            elif "question" in item and "answer" in item:
                data.qa_preview.append(QaPreview(question=item["question"], answer=item["answer"]))
            elif "content" in item:
                data.preview.append(PreviewItem(content=item["content"], child_chunks=None, summary=None))

        for item in preview.get("qa_preview", []):
            if "question" in item and "answer" in item:
                data.qa_preview.append(QaPreview(question=item["question"], answer=item["answer"]))
        return data

    def index_and_clean(
        self,
        dataset_id: str,
        document_id: str,
        original_document_id: str,
        chunks: Mapping[str, Any],
        batch: Any,
        summary_index_setting: SummaryIndexSettingDict | None = None,
    ) -> IndexingResultDict:
        with session_factory.create_session() as session:
            document = session.scalar(select(Document).where(Document.id == document_id).limit(1))
            if not document:
                raise KnowledgeIndexNodeError(f"Document {document_id} not found.")

            dataset = session.scalar(select(Dataset).where(Dataset.id == dataset_id).limit(1))
            if not dataset:
                raise KnowledgeIndexNodeError(f"Dataset {dataset_id} not found.")

            dataset_name_value = dataset.name
            document_name_value = document.name
            created_at_value = document.created_at
            if summary_index_setting is None:
                summary_index_setting = dataset.summary_index_setting
            index_node_ids = []

            index_processor = IndexProcessorFactory(dataset.chunk_structure).init_index_processor()
            if original_document_id:
                segments = session.scalars(
                    select(DocumentSegment).where(DocumentSegment.document_id == original_document_id)
                ).all()
                if segments:
                    index_node_ids = [segment.index_node_id for segment in segments if segment.index_node_id]

        # Best-effort cleanup of vector / keyword / summary indexes left over
        # from the previous run. Wrapped in try/except (mirrors
        # ``tasks/clean_document_task.py``) so a transient vector-backend
        # failure cannot abort the relational purge below and leave duplicate
        # segments behind.
        if index_node_ids:
            try:
                index_processor.clean(
                    dataset,
                    index_node_ids,
                    with_keywords=True,
                    delete_child_chunks=True,
                    delete_summaries=True,
                )
            except Exception:
                logger.exception(
                    "Failed to clean vector/keyword index before re-indexing "
                    "(dataset_id=%s, original_document_id=%s). Continuing with relational data cleanup.",
                    dataset_id,
                    original_document_id,
                )

        # Unconditionally purge everything the previous run produced before
        # re-indexing. Must NOT be gated on ``index_node_ids`` or on the
        # vector-cleanup success above: every (re)index creates segments with
        # brand-new index_node_ids, and sensitive-detection results
        # (``sensitive_entities*`` / ``detection_token_usage``) live on the
        # segment rows themselves, so leaving the old rows in place duplicates
        # every chunk and keeps the stale detection results.
        if original_document_id:
            self.cleanup_document_before_reindex(dataset, original_document_id)

        indexing_start_at = time.perf_counter()
        index_processor.index(dataset, document, chunks)
        indexing_end_at = time.perf_counter()

        with session_factory.create_session() as session, session.begin():
            document.indexing_latency = indexing_end_at - indexing_start_at
            document.indexing_status = "completed"
            document.completed_at = datetime.datetime.now(datetime.UTC).replace(tzinfo=None)
            document.word_count = (
                session.scalar(
                    select(func.sum(DocumentSegment.word_count)).where(
                        DocumentSegment.document_id == document_id,
                        DocumentSegment.dataset_id == dataset_id,
                    )
                )
            ) or 0
            # Update need_summary based on dataset's summary_index_setting
            if summary_index_setting and summary_index_setting.get("enable") is True:
                document.need_summary = True
            else:
                document.need_summary = False
            session.add(document)
            # update document segment status
            session.execute(
                update(DocumentSegment)
                .where(
                    DocumentSegment.document_id == document_id,
                    DocumentSegment.dataset_id == dataset_id,
                )
                .values(
                    status="completed",
                    enabled=True,
                    completed_at=datetime.datetime.now(datetime.UTC).replace(tzinfo=None),
                )
            )

        result: IndexingResultDict = {
            "dataset_id": dataset_id,
            "dataset_name": dataset_name_value,
            "batch": batch,
            "document_id": document_id,
            "document_name": document_name_value,
            "created_at": created_at_value.timestamp(),
            "display_status": "completed",
        }
        return result

    @staticmethod
    def cleanup_document_before_reindex(dataset: Dataset, document_id: str) -> None:
        """
        Drop every artifact of a document's previous (re)segmentation run so a
        new run cannot append duplicate chunks or keep stale detection data.

        Shared by both re-index entry points: the pipeline knowledge-index node
        (``index_and_clean``) and ``tasks/document_indexing_update_task.py``.
        Order matters: attachment ids / masked-image uuids are read from the
        relational rows first, then the vector / storage side is cleaned
        best-effort, and only then are the relational rows purged.

        Cleaned artifacts:

        * multimodal attachment vectors – keyed by the attachment's upload file
          id, which ``index_processor.clean`` never touches (it only removes
          segment / child-chunk index_node_ids). Referenced-type files keep the
          same id across runs and are simply re-created (same id = upsert), so
          deleting their vectors is safe; downloaded-type attachments get a new
          id per run, making this the only step that removes the orphans.
        * burned masked copies – object-storage copies keyed by the original
          image uuid (``internal/image_mask/burn_in.py``), not tied to segments;
          without this they would outlive the detection results they were
          generated from when images no longer appear in the new chunking.
        * relational rows – ``segment_attachment_bindings``, ``child_chunks``,
          ``document_segment_summaries`` and ``document_segments``; deleting the
          segments also wipes the sensitive-detection columns
          (``sensitive_entities*`` / ``detection_token_usage``). None of these
          tables has a DB-level ON DELETE CASCADE, mirroring
          ``tasks/clean_document_task.py``.

        Attachment *files* (``UploadFile`` rows and storage blobs) are kept on
        purpose: markdown-referenced images are part of the document's source
        content and cannot be told apart from per-run downloads here; only
        their vectors / burned copies are cleaned.

        Vector and storage failures are logged and swallowed (a transient
        backend hiccup must not abort re-indexing); a failure of the relational
        purge itself propagates to the caller so the new run never starts on
        top of stale rows.

        Runs on its own ``session_factory`` session so it is usable from both
        Flask request contexts and Celery tasks.
        """
        dataset_id = dataset.id

        with session_factory.create_session() as session:
            attachment_ids = list(
                session.scalars(
                    select(SegmentAttachmentBinding.attachment_id).where(
                        SegmentAttachmentBinding.dataset_id == dataset_id,
                        SegmentAttachmentBinding.document_id == document_id,
                    )
                ).all()
            )
            segments = session.scalars(
                select(DocumentSegment).where(
                    DocumentSegment.dataset_id == dataset_id,
                    DocumentSegment.document_id == document_id,
                )
            ).all()
            masked_image_uuids: set[str] = set()
            for segment in segments:
                masked_image_uuids |= _extract_masked_image_uuids(segment.sensitive_entities_image)

        if attachment_ids and dataset.indexing_technique == IndexTechniqueType.HIGH_QUALITY:
            try:
                Vector(dataset).delete_by_ids(attachment_ids)
            except Exception:
                logger.exception(
                    "Failed to delete stale multimodal attachment vectors before re-indexing "
                    "(dataset_id=%s, document_id=%s, attachment_count=%d).",
                    dataset_id,
                    document_id,
                    len(attachment_ids),
                )

        if masked_image_uuids:
            from internal.image_mask.burn_in import delete_masked_copies

            for image_uuid in masked_image_uuids:
                try:
                    delete_masked_copies(image_uuid)
                except Exception:
                    logger.exception("Failed to delete masked copy for image %s.", image_uuid)

        with session_factory.create_session() as session, session.begin():
            session.execute(
                delete(SegmentAttachmentBinding).where(
                    SegmentAttachmentBinding.dataset_id == dataset_id,
                    SegmentAttachmentBinding.document_id == document_id,
                )
            )
            session.execute(
                delete(ChildChunk).where(
                    ChildChunk.dataset_id == dataset_id,
                    ChildChunk.document_id == document_id,
                )
            )
            session.execute(
                delete(DocumentSegmentSummary).where(
                    DocumentSegmentSummary.dataset_id == dataset_id,
                    DocumentSegmentSummary.document_id == document_id,
                )
            )
            session.execute(
                delete(DocumentSegment).where(
                    DocumentSegment.dataset_id == dataset_id,
                    DocumentSegment.document_id == document_id,
                )
            )
        logger.info(
            "Purged stale segments and related rows for re-indexing (dataset_id=%s, document_id=%s)",
            dataset_id,
            document_id,
        )

    def get_preview_output(
        self,
        chunks: Any,
        dataset_id: str,
        document_id: str,
        chunk_structure: str,
        summary_index_setting: SummaryIndexSettingDict | None,
    ) -> Preview:
        doc_language = None
        with session_factory.create_session() as session:
            if document_id:
                document = session.scalar(select(Document).where(Document.id == document_id).limit(1))
            else:
                document = None

            dataset = session.scalar(select(Dataset).where(Dataset.id == dataset_id).limit(1))
            if not dataset:
                raise KnowledgeIndexNodeError(f"Dataset {dataset_id} not found.")

            if summary_index_setting is None:
                summary_index_setting = dataset.summary_index_setting

            if document:
                doc_language = document.doc_language
            indexing_technique = dataset.indexing_technique
            tenant_id = dataset.tenant_id

        preview_output = self.format_preview(chunk_structure, chunks)
        if indexing_technique != IndexTechniqueType.HIGH_QUALITY:
            return preview_output

        if not summary_index_setting or not summary_index_setting.get("enable"):
            return preview_output

        if preview_output.preview is not None:
            chunk_count = len(preview_output.preview)
            logger.info(
                "Generating summaries for %s chunks in preview mode (dataset: %s)",
                chunk_count,
                dataset_id,
            )

            flask_app = None
            try:
                flask_app = current_app._get_current_object()  # type: ignore
            except RuntimeError:
                logger.warning("No Flask application context available, summary generation may fail")

            def generate_summary_for_chunk(preview_item: PreviewItem) -> None:
                """Generate summary for a single chunk."""
                if flask_app:
                    with flask_app.app_context():
                        if preview_item.content is not None:
                            # Set Flask application context in worker thread
                            summary, _ = ParagraphIndexProcessor.generate_summary(
                                tenant_id=tenant_id,
                                text=preview_item.content,
                                summary_index_setting=summary_index_setting,
                                document_language=doc_language,
                            )
                            if summary:
                                preview_item.summary = summary

                        else:
                            summary, _ = ParagraphIndexProcessor.generate_summary(
                                tenant_id=tenant_id,
                                text=preview_item.content if preview_item.content is not None else "",
                                summary_index_setting=summary_index_setting,
                                document_language=doc_language,
                            )
                            if summary:
                                preview_item.summary = summary

            # Generate summaries concurrently using ThreadPoolExecutor
            # Set a reasonable timeout to prevent hanging (60 seconds per chunk, max 5 minutes total)
            timeout_seconds = min(300, 60 * len(preview_output.preview))
            errors: list[Exception] = []

            with concurrent.futures.ThreadPoolExecutor(max_workers=min(10, len(preview_output.preview))) as executor:
                futures = [
                    executor.submit(generate_summary_for_chunk, preview_item) for preview_item in preview_output.preview
                ]
                # Wait for all tasks to complete with timeout
                done, not_done = concurrent.futures.wait(futures, timeout=timeout_seconds)

                # Cancel tasks that didn't complete in time
                if not_done:
                    timeout_error_msg = (
                        f"Summary generation timeout: {len(not_done)} chunks did not complete within {timeout_seconds}s"
                    )
                    logger.warning("%s. Cancelling remaining tasks...", timeout_error_msg)
                    # In preview mode, timeout is also an error
                    errors.append(TimeoutError(timeout_error_msg))
                    for future in not_done:
                        future.cancel()
                    # Wait a bit for cancellation to take effect
                    concurrent.futures.wait(not_done, timeout=5)

                # Collect exceptions from completed futures
                for future in done:
                    try:
                        future.result()  # This will raise any exception that occurred
                    except Exception as e:
                        logger.exception("Error in summary generation future")
                        errors.append(e)

            # In preview mode, if there are any errors, fail the request
            if errors:
                error_messages = [str(e) for e in errors]
                error_summary = (
                    f"Failed to generate summaries for {len(errors)} chunk(s). "
                    f"Errors: {'; '.join(error_messages[:3])}"  # Show first 3 errors
                )
                if len(errors) > 3:
                    error_summary += f" (and {len(errors) - 3} more)"
                logger.error("Summary generation failed in preview mode: %s", error_summary)
                raise KnowledgeIndexNodeError(error_summary)

            completed_count = sum(1 for item in preview_output.preview if item.summary is not None)
            logger.info(
                "Completed summary generation for preview chunks: %s/%s succeeded",
                completed_count,
                len(preview_output.preview),
            )
        return preview_output
