"""add sensitive_entities_openai to document_segments

Revision ID: c9d0e1f2a3b4
Revises: b2c3d4e5f6a7
Create Date: 2026-12-08 00:00:00.000000

Adds a ``sensitive_entities_openai`` JSON column to ``document_segments``.
It stores detection results produced by an LLM configured under an
OpenAI-API-compatible model provider (PII mode = ``oc:<provider>:<model>``),
keeping them separate from the RaNER (mode "1"), MemPrivacy-4B (mode "2") and
MemPrivacy-1.7B (mode "3") columns so switching engines preserves every
result set.

Cross-dialect notes:
- Column type is ``sa.JSON`` on MySQL and ``JSONB`` on PostgreSQL, matching
  the other ``sensitive_entities*`` columns.
- The column is nullable so existing rows are unaffected.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = "c9d0e1f2a3b4"
down_revision = "b2c3d4e5f6a7"
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()
    with op.batch_alter_table("document_segments", schema=None) as batch_op:
        batch_op.add_column(sa.Column("sensitive_entities_openai", _json_type(conn), nullable=True))


def downgrade():
    with op.batch_alter_table("document_segments", schema=None) as batch_op:
        batch_op.drop_column("sensitive_entities_openai")
