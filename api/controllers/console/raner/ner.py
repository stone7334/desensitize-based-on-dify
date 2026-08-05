import logging
import operator
import re
from uuid import UUID

from flask import request
from flask_restx import Resource
from pydantic import BaseModel, Field
from sqlalchemy import select
from werkzeug.exceptions import Forbidden, NotFound

import services
from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from extensions.ext_database import db
from libs.login import current_account_with_tenant, login_required
from models.dataset import DocumentSegment
from models.enums import SegmentStatus
from services.dataset_service import DatasetService, DocumentService

logger = logging.getLogger(__name__)


def _get_raner_funcs():
    """延迟导入：仅在首次调用时加载 torch/transformers，避免 Dify 启动阻塞"""
    from internal.raner_local.raner_infer import get_all_sensitive_info, raner_predict, regex_pii_extract

    return raner_predict, regex_pii_extract, get_all_sensitive_info


def _format_text_with_entities(text: str, entities: list[dict]) -> str:
    """将原文中的实体用 <【类型】>实体</类型> 标签包裹返回

    按 start 倒序插入，避免坐标偏移。重叠实体取第一个。
    """
    if not entities:
        return text

    sorted_ents = sorted(entities, key=operator.itemgetter("start"), reverse=True)

    result = text
    last_end = len(result) + 1
    for ent in sorted_ents:
        start = ent["start"]
        end = ent["end"]
        if end > last_end:
            continue
        label = f"<【{ent['entity_type']}】>{ent['entity_text']}</【{ent['entity_type']}】>"
        result = result[:start] + label + result[end:]
        last_end = start

    return result


_NER_TAG_PATTERN = re.compile(r"<【([^】]+)】>([\s\S]*?)</【\1】>")


def strip_ner_tags(text: str) -> str:
    """Remove NER annotation tags from text, restoring plain content.

    Example: "<【人名】>张三</【人名】>在<【地名】>上海</【地名】>" -> "张三在上海"

    Used before re-detection so that repeated detection-and-save runs do not
    double-wrap already annotated content.
    """
    return _NER_TAG_PATTERN.sub(r"\2", text)


class NerTextPayload(BaseModel):
    text: str = Field(description="Input text for NER extraction", min_length=1)
    format: str = Field(
        default="json",
        description="Return format: 'json' (separate), 'all' (combined), 'text' (formatted)",
    )


register_schema_model(console_ns, NerTextPayload)


@console_ns.route("/inner/raner/ner")
class NerApi(Resource):
    @console_ns.doc("raner_ner_extract")
    @console_ns.doc(description="Extract entities with format parameter")
    @console_ns.expect(console_ns.models[NerTextPayload.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Extract named entities and PII from text using RaNER + regex.

        format parameter controls the response shape:
        - 'json' (default): returns separate entities and pii_entities lists
        - 'all': returns single combined entities list
        - 'text': returns original text with entities wrapped in <【type】> tags

        Returns:
            dict: entity results or formatted text
        """
        args = NerTextPayload.model_validate(request.get_json(silent=True) or {})
        text = args.text
        output_format = args.format

        raner_predict, regex_pii_extract, get_all_sensitive_info = _get_raner_funcs()

        if output_format == "text":
            try:
                all_ents = get_all_sensitive_info(text)
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            formatted = _format_text_with_entities(text, all_ents)
            return {"formatted_text": formatted}, 200

        if output_format == "all":
            try:
                all_ents = get_all_sensitive_info(text)
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            return {"entities": all_ents}, 200

        # default: separate NER entities and PII entities
        try:
            ner_ents = raner_predict(text)
        except Exception:
            logger.exception("RaNER model inference failed")
            ner_ents = []

        try:
            pii_ents = regex_pii_extract(text)
        except Exception:
            logger.exception("Regex PII extraction failed")
            pii_ents = []

        return {
            "entities": ner_ents,
            "pii_entities": pii_ents,
        }, 200


def _detect_and_persist_segments(document_id: str, tenant_id: str) -> tuple[int, int, int]:
    """Detect sensitive entities in all completed segments of a document and
    write the annotated text back to ``DocumentSegment.content`` in a single
    transaction.

    The vector index is intentionally NOT refreshed: the persisted annotated
    content is for display only, while retrieval keeps using the original
    (pre-annotation) vectors to avoid polluting search quality.

    Re-running on already-annotated content is safe: existing NER tags are
    stripped before re-detection so content is never double-wrapped.

    Args:
        document_id: Document whose segments should be annotated.
        tenant_id: Tenant scope for the segment query.

    Returns:
        ``(updated, failed, total)`` — segments whose content changed, segments
        where detection raised, and total segments scanned.
    """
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

    _, _, get_all_sensitive_info = _get_raner_funcs()

    updated = 0
    failed = 0
    for seg in segments:
        raw = strip_ner_tags(seg.content)
        if not raw.strip():
            continue
        try:
            ents = get_all_sensitive_info(raw)
            seg.content = _format_text_with_entities(raw, ents)
            updated += 1
        except Exception:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            failed += 1

    db.session.commit()
    return updated, failed, len(segments)


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/detect-sensitive-save")
class DatasetSensitiveDetectSaveApi(Resource):
    @console_ns.doc("dataset_sensitive_detect_save")
    @console_ns.doc(description="Detect sensitive info in all document segments and persist annotated content")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, document_id: UUID):
        """Detect sensitive entities in every completed segment of a document and
        persist annotated content to the database.

        See ``_detect_and_persist_segments`` for detection semantics and the
        rationale for not refreshing the vector index.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        # check dataset
        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        # check document
        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        # editor role required (mirrors segment update endpoint)
        if not current_user.is_dataset_editor:
            raise Forbidden()

        updated, failed, total = _detect_and_persist_segments(document_id_str, current_tenant_id)
        return {"updated": updated, "failed": failed, "total": total}, 200
