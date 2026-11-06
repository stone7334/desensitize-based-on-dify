"""add current_stage to detection tasks + progress_history to detection task files

Revision ID: 8f7e6d5c4b3a
Revises: b1b2c3d4e5f6
Create Date: 2026-11-05 00:00:00.000000

Enables staged progress reporting for the 文档敏感信息检测（批次）pipeline,
mirroring the columns the 文档敏感信息脱敏（批次）task already uses:

- ``datasets_detection_tasks.current_stage``: the running masker stage
  (audio: decode/vad/asr/detect; video: v_decode/v_vad/v_asr/v_adetect/
  v_frame/v_ocr/v_detect).  Masking-only stages (mask/v_mask/v_paint/
  v_remux) are never reported by the detection task — it discards the
  masked output, so the frontend renders only the detection stage bars.
- ``datasets_detection_task_files.progress_history``: per-stage trail
  ``[{stage, processed, total, status}]`` for the read-only history modal,
  same JSON shape as ``DocMaskingTaskFile.progress_history``.

The audio/video maskers already emit ``stage_cb`` (shared with the masking
pipeline, which stays untouched) — the detection task simply starts
consuming it.

NOTE (2026-11-05): revision was renamed from ``c2d3e4f5a6b7`` to
``8f7e6d5c4b3a`` because the former was already taken by the 2026-08-27
``add_rate_snapshot_fields`` migration.  Upgrade / downgrade bodies are
unchanged so database state is fully preserved.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = '8f7e6d5c4b3a'
down_revision = 'b1b2c3d4e5f6'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()

    with op.batch_alter_table('datasets_detection_tasks', schema=None) as batch_op:
        batch_op.add_column(sa.Column('current_stage', sa.String(length=20), nullable=True))

    with op.batch_alter_table('datasets_detection_task_files', schema=None) as batch_op:
        batch_op.add_column(sa.Column('progress_history', _json_type(conn), nullable=True))


def downgrade():
    with op.batch_alter_table('datasets_detection_task_files', schema=None) as batch_op:
        batch_op.drop_column('progress_history')

    with op.batch_alter_table('datasets_detection_tasks', schema=None) as batch_op:
        batch_op.drop_column('current_stage')
