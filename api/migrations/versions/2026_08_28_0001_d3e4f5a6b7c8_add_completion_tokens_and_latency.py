"""add completion_tokens and llm_latency to detection_task_files

Revision ID: d3e4f5a6b7c8
Revises: c2d3e4f5a6b7
Create Date: 2026-08-28 00:00:00.000000

Adds two columns to ``datasets_detection_task_files`` for a per-file
"generation rate" metric (completion_tokens / llm_latency, tok/s):

- ``completion_tokens``: accumulated output (completion) token count across
  all segment LLM calls in this file. Sourced from ``usage.completion_tokens``
  (= Ollama's native ``eval_count``), which litellm does pass through.
- ``llm_latency``: sum of per-call ``usage.latency`` (seconds). This is the
  client-measured wall clock of each ``invoke_llm`` round-trip, NOT Ollama's
  ``eval_duration`` -- litellm discards Ollama's native phase timings so
  ``usage.time_to_generate`` is always None in the non-stream path. We use the
  full per-call wall clock as a conservative lower bound for the rate.

Both columns are nullable so historical rows (and RaNER/regex-mode files that
never invoke the LLM) stay NULL; the frontend renders NULL as ``-``.
"""
from alembic import op
import sqlalchemy as sa


revision = 'd3e4f5a6b7c8'
down_revision = 'c2d3e4f5a6b7'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'datasets_detection_task_files',
        sa.Column('completion_tokens', sa.Integer(), nullable=True),
    )
    op.add_column(
        'datasets_detection_task_files',
        sa.Column('llm_latency', sa.Float(), nullable=True),
    )


def downgrade():
    op.drop_column('datasets_detection_task_files', 'llm_latency')
    op.drop_column('datasets_detection_task_files', 'completion_tokens')
