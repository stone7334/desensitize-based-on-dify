"""add sensitive_entities_ollama to document_segments

Revision ID: d0e1f2a3b4c5
Revises: c9d0e1f2a3b4
Create Date: 2026-12-09 00:00:00.000000

Adds a ``sensitive_entities_ollama`` JSON column to ``document_segments``.
It stores detection results produced by a model selected from the Ollama
provider list (PII mode = ``ol:<provider>:<model>``). Keeping it separate from
the fixed mode "2"/"3" columns and the OpenAI-compatible column means
switching engines preserves every engine's persisted result set.

Cross-dialect notes:
- Column type is ``sa.JSON`` on MySQL and ``JSONB`` on PostgreSQL, matching
  the other ``sensitive_entities*`` columns.
- The column is nullable so existing rows are unaffected.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = "d0e1f2a3b4c5"
down_revision = "c9d0e1f2a3b4"
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()
    with op.batch_alter_table("document_segments", schema=None) as batch_op:
        batch_op.add_column(sa.Column("sensitive_entities_ollama", _json_type(conn), nullable=True))


def downgrade():
    with op.batch_alter_table("document_segments", schema=None) as batch_op:
        batch_op.drop_column("sensitive_entities_ollama")
