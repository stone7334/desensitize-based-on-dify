"""add frame_ocr_segments column to doc masking task files

Revision ID: f6a7b8c9d0e1
Revises: e5f6a7b8c9d0
Create Date: 2026-10-21 01:00:00.000000

Adds one nullable JSON column to ``datasets_doc_masking_task_files`` for the
video masking pipeline (internal.video_mask):

- ``frame_ocr_segments``: the complete OCR text of every stable picture —
  ``[{index, start_ms, end_ms, text}]`` — saved whether or not the picture
  hit a sensitive entity, so the preview page can show the full 画面文字
  report (not just the detected entities).

Existing rows (masked before this migration) stay NULL and are read back as
empty lists; non-video maskers never populate it, and videos masked with
画面检测 off leave it NULL.

Cross-dialect notes:
- Column type is postgresql JSONB (``sa.JSON`` elsewhere), nullable.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'f6a7b8c9d0e1'
down_revision = 'e5f6a7b8c9d0'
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
            sa.Column('frame_ocr_segments', _json_type(conn), nullable=True)
        )


def downgrade():
    with op.batch_alter_table('datasets_doc_masking_task_files', schema=None) as batch_op:
        batch_op.drop_column('frame_ocr_segments')
