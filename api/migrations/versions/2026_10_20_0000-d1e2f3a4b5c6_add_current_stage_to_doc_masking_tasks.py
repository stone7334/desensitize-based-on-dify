"""add current_stage column to doc masking tasks

Revision ID: d1e2f3a4b5c6
Revises: c8d9eaf0b1c3
Create Date: 2026-10-20 00:00:00.000000

Adds one nullable string column to ``datasets_doc_masking_tasks`` so the
audio masking pipeline can report which processing stage the current file is
in. The second progress bar then shows a stage-specific label
(解码 / VAD切段 / 逐段转写 / 文字检测 / 音频脱敏) instead of the generic
"段落脱敏进度" label:

- ``current_stage``: the current file's stage key
  (``decode`` / ``vad`` / ``asr`` / ``detect`` / ``mask``).

Existing rows (and every non-audio format) stay NULL and fall back to the
generic paragraph label in the UI.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = 'd1e2f3a4b5c6'
down_revision = 'c8d9eaf0b1c3'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('datasets_doc_masking_tasks', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column('current_stage', sa.String(length=20), nullable=True)
        )


def downgrade():
    with op.batch_alter_table('datasets_doc_masking_tasks', schema=None) as batch_op:
        batch_op.drop_column('current_stage')
