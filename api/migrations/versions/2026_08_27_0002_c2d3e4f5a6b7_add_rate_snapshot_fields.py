"""add rate snapshot fields to detection_tasks

Revision ID: c2d3e4f5a6b7
Revises: b1c2d3e4f5a6
Create Date: 2026-08-27 00:00:00.000000

Adds three columns to ``datasets_detection_tasks`` for realtime tok/s rate tracking:
- ``processing_started_at``: when the first real inference call finished (excludes Celery queue wait)
- ``last_snapshot_at``: server-time of the most recent live-tokens snapshot
- ``live_total_tokens``: monotonically-increasing token counter, updated after every inference call
"""
from alembic import op
import sqlalchemy as sa


revision = 'c2d3e4f5a6b7'
down_revision = 'b1c2d3e4f5a6'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('processing_started_at', sa.DateTime(), nullable=True),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('last_snapshot_at', sa.DateTime(), nullable=True),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('live_total_tokens', sa.BigInteger(), server_default=sa.text('0'), nullable=False),
    )


def downgrade():
    op.drop_column('datasets_detection_tasks', 'live_total_tokens')
    op.drop_column('datasets_detection_tasks', 'last_snapshot_at')
    op.drop_column('datasets_detection_tasks', 'processing_started_at')
