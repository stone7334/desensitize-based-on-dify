"""add LLM usage columns to doc masking task files

Revision ID: b3c4d5e6f7a8
Revises: e2f3a4b5c6d7
Create Date: 2026-10-25 00:00:00.000000

Adds three nullable/defaulted columns to ``datasets_doc_masking_task_files``
so masking tasks can report the same three metrics as the detection
(文档速检) pipeline:

- ``total_tokens``: sum of ``total_tokens`` reported by every detection
  call made while masking this file (prompt + completion).
- ``completion_tokens``: sum of the per-call output tokens.
- ``llm_latency``: sum of the per-call wall-clock latency (seconds).

The frontend derives 速率 (total_tokens / file elapsed) and 生成速率
(completion_tokens / llm_latency, tok/s) from these, mirroring
``_serialize_task_file`` in ``controllers/console/raner/detection_tasks.py``.

Existing rows (masked before this migration) keep the defaults, so their
metrics render as "-"; RaNER (mode "1") calls no LLM and therefore also
stays at 0 as in the detection pipeline.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "b3c4d5e6f7a8"
down_revision = "e2f3a4b5c6d7"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("datasets_doc_masking_task_files", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column("total_tokens", sa.Integer(), server_default=sa.text("0"), nullable=False)
        )
        batch_op.add_column(sa.Column("completion_tokens", sa.Integer(), nullable=True))
        batch_op.add_column(sa.Column("llm_latency", sa.Float(), nullable=True))


def downgrade():
    with op.batch_alter_table("datasets_doc_masking_task_files", schema=None) as batch_op:
        batch_op.drop_column("llm_latency")
        batch_op.drop_column("completion_tokens")
        batch_op.drop_column("total_tokens")
