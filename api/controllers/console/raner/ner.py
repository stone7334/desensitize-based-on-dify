import json
import logging
import operator
from datetime import datetime
from uuid import UUID

from flask import Response, request, stream_with_context
from flask_restx import Resource, fields
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from werkzeug.exceptions import Forbidden, NotFound

import services
from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.error import ModelNotConfiguredError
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


def get_current_pii_mode() -> str:
    """从 ``code_dictionary`` 表读取当前敏感信息检测模式。

    查询 ``code_type='piimodeselect'`` 的记录，返回其 ``code_name``：
    - ``"1"``: 正则 + RaNER 模型
    - ``"2"``: Qwen3-4B-MemPrivacy-4B-RL
    - ``"3"``: Qwen3-1.7B-MemPrivacy-1.7B-RL

    无记录时默认返回 ``"1"``（保持现有行为，向后兼容）。
    """
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == "piimodeselect")
    )
    mode = entry.code_name if entry else "1"
    return mode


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
        """Extract named entities and PII from text.

        Detection engine is selected by the ``piimodeselect`` entry in
        ``code_dictionary`` (see ``get_current_pii_mode``):
        - mode ``"1"``: RaNER + regex (default)
        - mode ``"2"``: MemPrivacy-4B-RL via Dify's internal ModelManager

        format parameter controls the response shape:
        - 'json' (default): returns separate entities and pii_entities lists
          (RaNER mode only; MemPrivacy mode returns everything in 'entities')
        - 'all': returns single combined entities list
        - 'text': returns original text with entities wrapped in <【type】> tags

        Returns:
            dict: entity results or formatted text
        """
        args = NerTextPayload.model_validate(request.get_json(silent=True) or {})
        text = args.text
        output_format = args.format

        current_user, current_tenant_id = current_account_with_tenant()
        raner_predict, regex_pii_extract, get_all_sensitive_info = _get_raner_funcs()
        mode = get_current_pii_mode()

        if output_format == "text":
            try:
                all_ents = get_all_sensitive_info(text, mode=mode, tenant_id=current_tenant_id)
            except ValueError as e:
                raise ModelNotConfiguredError(str(e))
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            formatted = _format_text_with_entities(text, all_ents)
            return {"formatted_text": formatted}, 200

        if output_format == "all":
            try:
                all_ents = get_all_sensitive_info(text, mode=mode, tenant_id=current_tenant_id)
            except ValueError as e:
                raise ModelNotConfiguredError(str(e))
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            return {"entities": all_ents}, 200

        # MemPrivacy mode (4B or 1.7B): single combined list, no separate regex entities.
        if mode in {"2", "3"}:
            try:
                all_ents = get_all_sensitive_info(text, mode=mode, tenant_id=current_tenant_id)
            except ValueError as e:
                raise ModelNotConfiguredError(str(e))
            except Exception:
                logger.exception("MemPrivacy detection failed")
                all_ents = []
            return {
                "entities": all_ents,
                "pii_entities": [],
            }, 200

        # default (RaNER mode): separate NER entities and PII entities
        try:
            ner_ents = raner_predict(text)
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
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
    write the entity list (type + start/end offsets) to the segment.

    The target column is selected by the current PII detection mode:
    - mode ``"1"`` (RaNER + regex): writes to ``sensitive_entities``
    - mode ``"2"`` (MemPrivacy):   writes to ``sensitive_entities_memprivacy``

    The two columns are independent — switching mode does not overwrite the
    other engine's previously persisted results, so toggling back and forth
    preserves both datasets without re-running detection.

    The original ``content`` is NEVER mutated — the frontend renders
    highlights purely from the coordinate data, so vector indexes remain
    valid and the raw text stays intact.

    Args:
        document_id: Document whose segments should be annotated.
        tenant_id: Tenant scope for the segment query.

    Returns:
        ``(updated, failed, total)`` — segments with entity data written,
        segments where detection raised, and total segments scanned.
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
    mode = get_current_pii_mode()

    # Clear the active mode's column for ALL segments of this document
    # before re-detection, so stale data from segments that are skipped
    # (empty content, disabled, failed, etc.) does not persist.
    if mode == "3":
        col = DocumentSegment.sensitive_entities_memprivacy_17b
    elif mode == "2":
        col = DocumentSegment.sensitive_entities_memprivacy
    else:
        col = DocumentSegment.sensitive_entities
    db.session.execute(
        update(DocumentSegment)
        .where(DocumentSegment.document_id == document_id)
        .values({col: None})
    )

    updated = 0
    failed = 0
    for seg in segments:
        raw = seg.content
        if not raw.strip():
            continue
        try:
            ents = get_all_sensitive_info(raw, mode=mode, tenant_id=tenant_id)
            # Route results to the column matching the active mode so the
            # other engine's persisted data is left intact.
            if mode == "3":
                seg.sensitive_entities_memprivacy_17b = ents or None
            elif mode == "2":
                seg.sensitive_entities_memprivacy = ents or None
            else:
                seg.sensitive_entities = ents or None
            updated += 1
        except ValueError:
            logger.exception("Model unavailable during detection (segment %s, mode %s)", seg.id, mode)
            failed += 1
        except Exception:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            failed += 1

    try:
        db.session.commit()
    except Exception:
        logger.exception("Database commit failed during detection")
        db.session.rollback()
        raise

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

        try:
            updated, failed, total = _detect_and_persist_segments(document_id_str, current_tenant_id)
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))
        return {"updated": updated, "failed": failed, "total": total}, 200


def _stream_detect_and_persist(document_id: str, tenant_id: str):
    """Generator that detects sensitive entities segment-by-segment and yields
    SSE-formatted progress events.

    Used by the streaming detection endpoint so the frontend can render a
    live progress indicator (``current/total``) while MemPrivacy inference
    is running — each chunk can take several seconds because it is an LLM
    call, so a single blocking HTTP response would feel frozen.

    Yields ``data: {json}\\n\\n`` lines with one of these shapes:
    - ``{"event": "start", "total": N, "mode": "2"}``
    - ``{"event": "progress", "current": i, "total": N, "segment_id": "...", "entities": k}``
    - ``{"event": "done", "updated": U, "failed": F, "total": N}``

    The DB commit happens at the end (after the loop) so partial failures
    don't leave half-written rows.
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

    # Filter out empty segments up front so "total" reflects real work.
    pending = [(i + 1, seg) for i, seg in enumerate(segments) if seg.content and seg.content.strip()]
    total = len(pending)

    _, _, get_all_sensitive_info = _get_raner_funcs()
    mode = get_current_pii_mode()

    yield f"data: {json.dumps({'event': 'start', 'total': total, 'mode': mode})}\n\n"

    updated = 0
    failed = 0
    for idx, seg in pending:
        raw = seg.content
        try:
            ents = get_all_sensitive_info(raw, mode=mode, tenant_id=tenant_id)
            if mode == "3":
                seg.sensitive_entities_memprivacy_17b = ents or None
            elif mode == "2":
                seg.sensitive_entities_memprivacy = ents or None
            else:
                seg.sensitive_entities = ents or None
            updated += 1
            ent_count = len(ents) if ents else 0
        except ValueError:
            logger.exception("Model unavailable during streaming detection (segment %s, mode %s)", seg.id, mode)
            failed += 1
            ent_count = 0
        except Exception:
            logger.exception("Sensitive detection failed for segment %s", seg.id)
            failed += 1
            ent_count = 0

        progress_payload = {
            "event": "progress",
            "current": idx,
            "total": total,
            "segment_id": seg.id,
            "entities": ent_count,
        }
        yield f"data: {json.dumps(progress_payload)}\n\n"

    try:
        db.session.commit()
    except Exception:
        logger.exception("Database commit failed during streaming detection")
        db.session.rollback()
        yield f"data: {json.dumps({'event': 'done', 'updated': updated, 'failed': failed + 1, 'total': total})}\n\n"
        return

    yield f"data: {json.dumps({'event': 'done', 'updated': updated, 'failed': failed, 'total': total})}\n\n"


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/detect-sensitive-save-stream")
class DatasetSensitiveDetectSaveStreamApi(Resource):
    @console_ns.doc("dataset_sensitive_detect_save_stream")
    @console_ns.doc(description="Detect sensitive info with streaming progress events (SSE)")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def post(self, dataset_id: UUID, document_id: UUID):
        """Stream sensitive-entity detection progress as Server-Sent Events.

        Designed for MemPrivacy mode where each chunk is an LLM call and can
        take several seconds. The response is a ``text/event-stream`` of
        ``data: {json}`` lines (see ``_stream_detect_and_persist`` for the
        event schema). The frontend reads these to render a live
        ``current/total`` progress indicator next to the detect button.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        if not current_user.is_dataset_editor:
            raise Forbidden()

        mode = get_current_pii_mode()

        # Pre-check model availability BEFORE constructing the streaming
        # Response so that model-availability errors surface as a proper
        # 400 JSON response instead of an SSE stream.
        try:
            if mode in ("2", "3"):
                from internal.memprivacy.memprivacy_infer import _ensure_model_available

                _ensure_model_available(tenant_id=current_tenant_id, mode=mode)
            else:
                from internal.raner_local.raner_infer import _ensure_raner_available

                _ensure_raner_available()
        except ValueError as e:
            raise ModelNotConfiguredError(str(e))

        return Response(
            stream_with_context(_stream_detect_and_persist(document_id_str, current_tenant_id)),
            mimetype="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",  # disable nginx buffering
            },
        )


@console_ns.route("/inner/raner/code-dictionary")
class CodeDictionaryApi(Resource):
    @console_ns.doc("get_code_dictionary")
    @console_ns.doc(description="Get enabled code dictionary entries by type")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Get enabled code dictionary entries filtered by code_type.

        Returns a list of enabled entries matching the given code_type
        (default: 'ranermodel'). Used by the frontend to display
        RaNER model paths in dataset settings.
        """
        from models.code_dictionary import CodeDictionary

        code_type = request.args.get("code_type", "ranermodel")

        entries = db.session.scalars(
            select(CodeDictionary)
            .where(
                CodeDictionary.code_type == code_type,
                CodeDictionary.enabled == True,
            )
            .order_by(CodeDictionary.sort_order.asc())
        ).all()

        return {
            "entries": [
                {
                    "id": entry.id,
                    "code_type": entry.code_type,
                    "type_name": entry.type_name,
                    "code_level1": entry.code_level1,
                    "code_level2": entry.code_level2,
                    "code_name": entry.code_name,
                    "sort_order": entry.sort_order,
                }
                for entry in entries
            ],
            "total": len(entries),
        }, 200

    @console_ns.doc("save_pii_detection_mode")
    @console_ns.doc(description="Save PII detection mode selection (raner or memprivacy)")
    @console_ns.expect(
        console_ns.model(
            "SavePIIDetectionModeRequest",
            {
                "code_type": fields.String(
                    required=True,
                    description="Code type identifier (e.g., 'piimodeselect')",
                ),
                "code_name": fields.String(
                    required=True,
                    description="Selected mode value: '1' for raner, '2' for MemPrivacy-4B, '3' for MemPrivacy-1.7B",
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Save the PII detection mode to code_dictionary table.

        If an entry with the given code_type already exists, updates its code_name.
        Otherwise creates a new entry. The special code_type 'piimodeselect'
        stores the user's choice between:
        - ``"1"``: RaNER + regex
        - ``"2"``: Qwen3-4B-MemPrivacy-4B-RL
        - ``"3"``: Qwen3-1.7B-MemPrivacy-1.7B-RL
        """
        from models.code_dictionary import CodeDictionary

        data = request.json
        code_type = data.get("code_type", "").strip()
        code_name = data.get("code_name", "").strip()

        if not code_type or not code_name:
            return {"error": "code_type and code_name are required"}, 400

        existing = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == code_type)
        )

        if existing:
            existing.code_name = code_name
            existing.updated_at = datetime.utcnow()
        else:
            new_entry = CodeDictionary(
                code_type=code_type,
                type_name="PII Detection Mode",
                code_level1="default",
                code_level2="",
                code_name=code_name,
                enabled=True,
                sort_order=0,
            )
            db.session.add(new_entry)

        db.session.commit()

        return {
            "code_type": code_type,
            "code_name": code_name,
        }, 200


@console_ns.route("/inner/raner/sensitive-regex-rules")
class SensitiveRegexRulesApi(Resource):
    @console_ns.doc("get_sensitive_regex_rules")
    @console_ns.doc(description="Get all sensitive regex rules for management UI")
    @setup_required
    @login_required
    @account_initialization_required
    def get(self):
        """Get all sensitive regex rules ordered by priority (for management)."""
        from models.sensitive_regex_rule import SensitiveRegexRule

        rules = db.session.scalars(
            select(SensitiveRegexRule)
            .order_by(SensitiveRegexRule.priority.asc())
        ).all()

        return {
            "rules": [
                {
                    "id": rule.id,
                    "name": rule.name,
                    "entity_type": rule.entity_type,
                    "pattern": rule.pattern,
                    "priority": rule.priority,
                    "enabled": rule.enabled,
                    "description": rule.description,
                }
                for rule in rules
            ],
            "total": len(rules),
        }, 200

    @console_ns.doc("create_sensitive_regex_rule")
    @console_ns.doc(description="Create a new sensitive regex rule")
    @console_ns.expect(
        console_ns.model(
            "CreateSensitiveRegexRuleRequest",
            {
                "name": fields.String(required=True, description="Rule display name"),
                "entity_type": fields.String(
                    required=True, description="Entity type identifier"
                ),
                "pattern": fields.String(
                    required=True, description="Regex pattern string"
                ),
                "priority": fields.Integer(
                    required=False, default=0,
                    description="Match priority (lower = first)"
                ),
                "enabled": fields.Boolean(
                    required=False, default=True,
                    description="Whether the rule is enabled"
                ),
                "description": fields.String(
                    required=False, description="Rule description"
                ),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Create a new sensitive regex rule."""
        import re

        data = request.json
        name = data.get("name", "").strip()
        entity_type = data.get("entity_type", "").strip()
        pattern = data.get("pattern", "").strip()

        if not name or not entity_type or not pattern:
            return {"error": "name, entity_type, and pattern are required"}, 400

        try:
            re.compile(pattern)
        except re.error as e:
            return {"error": f"Invalid regex pattern: {e}"}, 400

        from models.sensitive_regex_rule import SensitiveRegexRule

        rule = SensitiveRegexRule(
            name=name,
            entity_type=entity_type,
            pattern=pattern,
            priority=data.get("priority", 0),
            enabled=data.get("enabled", True),
            description=data.get("description", ""),
        )
        db.session.add(rule)
        db.session.commit()

        return {
            "id": rule.id,
            "name": rule.name,
            "entity_type": rule.entity_type,
            "pattern": rule.pattern,
            "priority": rule.priority,
            "enabled": rule.enabled,
            "description": rule.description,
        }, 201


@console_ns.route("/inner/raner/sensitive-regex-rules/<rule_id>")
class SensitiveRegexRuleApi(Resource):
    @console_ns.doc("update_sensitive_regex_rule")
    @console_ns.doc(description="Update an existing sensitive regex rule")
    @console_ns.expect(
        console_ns.model(
            "UpdateSensitiveRegexRuleRequest",
            {
                "name": fields.String(required=False),
                "entity_type": fields.String(required=False),
                "pattern": fields.String(required=False),
                "priority": fields.Integer(required=False),
                "enabled": fields.Boolean(required=False),
                "description": fields.String(required=False),
            },
        )
    )
    @setup_required
    @login_required
    @account_initialization_required
    def put(self, rule_id: str):
        """Update an existing sensitive regex rule."""
        import re

        from models.sensitive_regex_rule import SensitiveRegexRule

        rule = db.session.get(SensitiveRegexRule, rule_id)
        if not rule:
            return {"error": "Rule not found"}, 404

        data = request.json

        pattern = data.get("pattern")
        if pattern:
            try:
                re.compile(pattern)
            except re.error as e:
                return {"error": f"Invalid regex pattern: {e}"}, 400

        for field in ("name", "entity_type", "pattern", "priority", "enabled", "description"):
            if field in data:
                setattr(rule, field, data[field])

        db.session.commit()

        return {
            "id": rule.id,
            "name": rule.name,
            "entity_type": rule.entity_type,
            "pattern": rule.pattern,
            "priority": rule.priority,
            "enabled": rule.enabled,
            "description": rule.description,
        }, 200

    @console_ns.doc("delete_sensitive_regex_rule")
    @console_ns.doc(description="Delete a sensitive regex rule")
    @setup_required
    @login_required
    @account_initialization_required
    def delete(self, rule_id: str):
        """Delete a sensitive regex rule."""
        from models.sensitive_regex_rule import SensitiveRegexRule

        rule = db.session.get(SensitiveRegexRule, rule_id)
        if not rule:
            return {"error": "Rule not found"}, 404

        db.session.delete(rule)
        db.session.commit()

        return {"message": "Rule deleted successfully"}, 204


@console_ns.route("/datasets/<uuid:dataset_id>/documents/<uuid:document_id>/segments/sensitive-entities")
class DatasetSensitiveEntitiesApi(Resource):
    @console_ns.doc("dataset_sensitive_entities")
    @console_ns.doc(description="Get all sensitive entities across all document segments")
    @console_ns.doc(params={"dataset_id": "Dataset ID", "document_id": "Document ID"})
    @setup_required
    @login_required
    @account_initialization_required
    def get(self, dataset_id: UUID, document_id: UUID):
        """Return a flattened list of every sensitive entity stored in the
        segment JSON field, together with the segment position and id so the
        frontend can jump to it.

        The source column is selected by the current PII detection mode:
        - mode ``"1"`` (RaNER + regex): reads ``sensitive_entities``
        - mode ``"2"`` (MemPrivacy):   reads ``sensitive_entities_memprivacy``

        Only segments that have already been processed for the active mode
        (i.e. have a non-null column for that mode) are included.
        """
        current_user, current_tenant_id = current_account_with_tenant()

        dataset_id_str = str(dataset_id)
        dataset = DatasetService.get_dataset(dataset_id_str)
        if not dataset:
            raise NotFound("Dataset not found.")
        try:
            DatasetService.check_dataset_permission(dataset, current_user)
        except services.errors.account.NoPermissionError as e:
            raise Forbidden(str(e))

        document_id_str = str(document_id)
        document = DocumentService.get_document(dataset_id_str, document_id_str)
        if not document:
            raise NotFound("Document not found.")

        # Pick the column matching the active mode so the frontend shows the
        # entities produced by the engine the user currently has selected.
        mode = get_current_pii_mode()
        if mode == "3":
            target_column = DocumentSegment.sensitive_entities_memprivacy_17b
            target_attr = "sensitive_entities_memprivacy_17b"
        elif mode == "2":
            target_column = DocumentSegment.sensitive_entities_memprivacy
            target_attr = "sensitive_entities_memprivacy"
        else:
            target_column = DocumentSegment.sensitive_entities
            target_attr = "sensitive_entities"

        segments = db.session.scalars(
            select(DocumentSegment)
            .where(
                DocumentSegment.document_id == document_id_str,
                DocumentSegment.tenant_id == current_tenant_id,
                DocumentSegment.enabled == True,
                DocumentSegment.status == SegmentStatus.COMPLETED,
                target_column.isnot(None),
            )
            .order_by(DocumentSegment.position.asc())
        ).all()

        entities = []
        for seg in segments:
            seg_entities = getattr(seg, target_attr)
            if not seg_entities:
                continue
            for idx, ent in enumerate(seg_entities):
                entities.append({
                    "segment_id": seg.id,
                    "segment_position": seg.position,
                    "entity_index": idx,
                    "entity_text": ent.get("entity_text", ""),
                    "entity_type": ent.get("entity_type", ""),
                    "start": ent.get("start", 0),
                    "end": ent.get("end", 0),
                    "prob": ent.get("prob"),
                    "source": ent.get("source"),
                    "privacy_level": ent.get("privacy_level"),
                })

        return {
            "entities": entities,
            "total": len(entities),
        }, 200
