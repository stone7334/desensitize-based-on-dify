from flask_restx import fields

from libs.helper import TimestampField

child_chunk_fields = {
    "id": fields.String,
    "segment_id": fields.String,
    "content": fields.String,
    "position": fields.Integer,
    "word_count": fields.Integer,
    "type": fields.String,
    "created_at": TimestampField,
    "updated_at": TimestampField,
}

attachment_fields = {
    "id": fields.String,
    "name": fields.String,
    "size": fields.Integer,
    "extension": fields.String,
    "mime_type": fields.String,
    "source_url": fields.String,
}

segment_fields = {
    "id": fields.String,
    "position": fields.Integer,
    "document_id": fields.String,
    "content": fields.String,
    "sign_content": fields.String,
    "answer": fields.String,
    "word_count": fields.Integer,
    "tokens": fields.Integer,
    "keywords": fields.List(fields.String),
    "sensitive_entities": fields.List(fields.Raw),
    "sensitive_entities_memprivacy": fields.List(fields.Raw),
    "sensitive_entities_memprivacy_17b": fields.List(fields.Raw),
    # OpenAI-API-compatible detection results (PII mode "oc:<provider>:<model>")
    "sensitive_entities_openai": fields.List(fields.Raw),
    # Ollama model detection results (PII mode "ol:<provider>:<model>")
    "sensitive_entities_ollama": fields.List(fields.Raw),
    # Image-detection PII entities, dict keyed by source engine
    # (e.g. {"qwen2-vl": [...], "pp-ocrv6-medium": [...]}).  Merged into
    # sensitive_entities inside datasets_segments._resolve_sensitive_entities
    # before returning to the UI; kept as a separate field here so callers
    # can still access the raw per-engine slice if they need to.
    "sensitive_entities_image": fields.Raw,
    # Mode-keyed LLM token usage per segment (see DocumentSegment docstring);
    # NULL for segments not detected via an LLM engine.
    "detection_token_usage": fields.Raw,
    "index_node_id": fields.String,
    "index_node_hash": fields.String,
    "hit_count": fields.Integer,
    "enabled": fields.Boolean,
    "disabled_at": TimestampField,
    "disabled_by": fields.String,
    "status": fields.String,
    "created_by": fields.String,
    "created_at": TimestampField,
    "updated_at": TimestampField,
    "updated_by": fields.String,
    "indexing_at": TimestampField,
    "completed_at": TimestampField,
    "error": fields.String,
    "stopped_at": TimestampField,
    "child_chunks": fields.List(fields.Nested(child_chunk_fields)),
    "attachments": fields.List(fields.Nested(attachment_fields)),
    "summary": fields.String,  # Summary content for the segment
}
