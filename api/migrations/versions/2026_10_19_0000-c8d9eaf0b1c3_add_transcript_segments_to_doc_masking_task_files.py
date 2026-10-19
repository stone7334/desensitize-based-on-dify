"""add transcript_segments column to doc masking task files

Revision ID: c8d9eaf0b1c3
Revises: d3a5b7c9e1f2
Create Date: 2026-10-19 00:00:00.000000

Adds one nullable JSON column to ``datasets_doc_masking_task_files`` for the
audio masking pipeline (internal.audio_mask, FunASR SenseVoiceSmall):

- ``transcript_segments``: the VAD sentence segments captured while
  transcribing — ``[{index, start_ms, end_ms, text}]`` — so the preview page
  can render the sentence list and drive playback highlight / entity seek.

Existing rows (masked before this migration) stay NULL and are read back as
empty lists; non-audio maskers never populate it.

Cross-dialect notes:
- Column type is postgresql JSONB (``sa.JSON`` elsewhere), nullable.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'c8d9eaf0b1c3'
down_revision = 'd3a5b7c9e1f2'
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
            sa.Column('transcript_segments', _json_type(conn), nullable=True)
        )


def downgrade():
    with op.batch_alter_table('datasets_doc_masking_task_files', schema=None) as batch_op:
        batch_op.drop_column('transcript_segments')
