"""add generation-rate aggregate columns to detection_tasks

Revision ID: e4f5a6b7c8d9
Revises: d3e4f5a6b7c8
Create Date: 2026-08-28 00:00:00.000000

Adds four columns to ``datasets_detection_tasks`` for task-level
generation-rate tracking (completion_tokens / llm_latency, tok/s):

- ``total_completion_tokens`` / ``total_llm_latency``: final aggregated
  output-token count and per-call latency sum across all completed files,
  used for the task's final generation-rate display (conservative lower
  bound on true eval_rate).
- ``live_completion_tokens`` / ``live_llm_latency``: monotonically increasing
  counters updated after every segment inference call. The frontend sliding
  window uses these to compute an instant generation rate for running tasks.
"""
from alembic import op
import sqlalchemy as sa


revision = 'e4f5a6b7c8d9'
down_revision = 'd3e4f5a6b7c8'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('total_completion_tokens', sa.Integer(), nullable=True),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('total_llm_latency', sa.Float(), nullable=True),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('live_completion_tokens', sa.Integer(), server_default=sa.text('0'), nullable=False),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('live_llm_latency', sa.Float(), server_default=sa.text('0'), nullable=False),
    )


def downgrade():
    op.drop_column('datasets_detection_tasks', 'live_llm_latency')
    op.drop_column('datasets_detection_tasks', 'live_completion_tokens')
    op.drop_column('datasets_detection_tasks', 'total_llm_latency')
    op.drop_column('datasets_detection_tasks', 'total_completion_tokens')
