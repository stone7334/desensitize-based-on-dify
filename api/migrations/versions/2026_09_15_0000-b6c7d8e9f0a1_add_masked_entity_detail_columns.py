"""add masked entity detail columns to doc masking task files

Revision ID: b6c7d8e9f0a1
Revises: a5b6c7d8e9f0
Create Date: 2026-09-15 00:00:00.000000

Adds two nullable JSON columns to ``datasets_doc_masking_task_files`` so the
docx masking pipeline can persist the sensitive entities it detects while
masking, for the future "all sensitive types" sidebar (mirroring how the
detection pipeline stores entities on ``document_segments``):

- ``masked_text_entities``: text hits per paragraph / table cell, each with
  ``entity_type`` and char offsets plus a docx ``location``
  (paragraph_index, in_table, table_index, table_path, row_index,
  col_index, cell_paragraph_index).
- ``masked_image_entities``: image hits with ``entity_type``, image part
  ordinal/partname and a 0-1000 normalized ``image_bbox``.

Existing rows (already masked before this migration) stay NULL and are read
back as empty lists. The masked output files themselves are unaffected.

Cross-dialect notes:
- Column type is postgresql JSONB (``sa.JSON`` elsewhere), nullable.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'b6c7d8e9f0a1'
down_revision = 'a5b6c7d8e9f0'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()

    with op.batch_alter_table('datasets_doc_masking_task_files', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column('masked_text_entities', _json_type(conn), nullable=True)
        )
        batch_op.add_column(
            sa.Column('masked_image_entities', _json_type(conn), nullable=True)
        )


def downgrade():
    with op.batch_alter_table('datasets_doc_masking_task_files', schema=None) as batch_op:
        batch_op.drop_column('masked_image_entities')
        batch_op.drop_column('masked_text_entities')
