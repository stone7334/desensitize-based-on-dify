"""add transcript_segments / frame_ocr_segments / images_masked_count to detection task files

Revision ID: b1b2c3d4e5f6
Revises: ik001103add02
Create Date: 2026-11-04 00:00:00.000000

Enables the 文档敏感信息检测（批次）offline pipeline to run audio/video
detection alongside the existing document/image formats.  The offline masker
reuses the audio_mask / video_mask pipelines (shared with 文档敏感信息脱敏
（批次）, the reference standard) which already produce:

- ``transcript_segments``: VAD sentence segments captured while transcribing
  audio/video — ``[{index, start_ms, end_ms, text}]``.
- ``frame_ocr_segments``: complete OCR text of every stable video picture —
  ``[{index, start_ms, end_ms, text}]``.
- ``images_masked_count``: integer (0 for audio, for video the number of
  frame entities that were actually paint-ready; stays 0 in detection-only
  mode since detection never writes a masked copy).

These three columns already exist on ``datasets_doc_masking_task_files`` (added
by migrations c8d9eaf0b1c3 and f6a7b8c9d0e1).  This migration mirrors them for
``datasets_detection_task_files`` so the offline-detection Celery task can
persist the same stats and the preview window can render audio/video
transcripts, 画面文字 OCR tab and the 侧栏 entity timeline.

Cross-dialect notes:
- JSON columns are postgresql JSONB elsewhere (``sa.JSON`` fallback), nullable.
- ``images_masked_count`` is a plain Integer with server_default 0 so existing
  rows keep 0 instead of NULL (matching the doc_masking convention).
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'b1b2c3d4e5f6'
down_revision = 'ik001103add02'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()

    with op.batch_alter_table('datasets_detection_task_files', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column('transcript_segments', _json_type(conn), nullable=True)
        )
        batch_op.add_column(
            sa.Column('frame_ocr_segments', _json_type(conn), nullable=True)
        )
        batch_op.add_column(
            sa.Column(
                'images_masked_count',
                sa.Integer(),
                nullable=False,
                server_default=sa.text("0"),
            )
        )


def downgrade():
    with op.batch_alter_table('datasets_detection_task_files', schema=None) as batch_op:
        batch_op.drop_column('images_masked_count')
        batch_op.drop_column('frame_ocr_segments')
        batch_op.drop_column('transcript_segments')
