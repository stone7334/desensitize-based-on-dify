"""add detection_token_usage to document_segments

Revision ID: f0a1b2c3d4e5
Revises: e4f5a6b7c8d9
Create Date: 2026-08-29 00:00:00.000000

Adds a ``detection_token_usage`` JSON column to the ``document_segments``
table. It stores per-segment LLM token usage of PII detection (modes "2"/"3"),
keyed by PII mode so the engines never clobber each other's records:

    {"2": {"prompt_tokens": ..., "completion_tokens": ..., "total_tokens": ...,
           "context_size": ..., "latency": ..., "truncated": ...,
           "detected_at": "..."}}

``context_size`` is a snapshot of the Ollama credential at detection time and
``truncated`` is precomputed (``total_tokens >= context_size - 64``) so the
"did this call hit the context window" question can be audited later. RaNER
(mode "1") does not go through the LLM runtime and never writes this column.

Cross-dialect notes:
- On PostgreSQL the column is created as ``JSONB``, matching the
  ``AdjustedJSON`` model type (and the jsonb conversion previously applied
  to the ``sensitive_entities_*`` columns).
- On other dialects ``sa.JSON`` is used; the column is nullable so existing
  rows are unaffected and simply remain NULL.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'f0a1b2c3d4e5'
down_revision = 'e4f5a6b7c8d9'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()
    with op.batch_alter_table('document_segments', schema=None) as batch_op:
        batch_op.add_column(sa.Column('detection_token_usage', _json_type(conn), nullable=True))


def downgrade():
    with op.batch_alter_table('document_segments', schema=None) as batch_op:
        batch_op.drop_column('detection_token_usage')
