"""add token and time fields to detection_tasks

Revision ID: a1b2c3d4e5f6
Revises: d7e8f9a0b1c2
Create Date: 2026-08-27 00:00:00.000000

Adds three columns to ``datasets_detection_tasks``:
- ``total_tokens``: cumulative token usage during detection
- ``started_at``: task start timestamp
- ``completed_at``: task completion timestamp
"""
from alembic import op
import sqlalchemy as sa


revision = 'a1b2c3d4e5f6'
down_revision = 'd7e8f9a0b1c2'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('total_tokens', sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('started_at', sa.DateTime(), nullable=True),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('completed_at', sa.DateTime(), nullable=True),
    )


def downgrade():
    op.drop_column('datasets_detection_tasks', 'completed_at')
    op.drop_column('datasets_detection_tasks', 'started_at')
    op.drop_column('datasets_detection_tasks', 'total_tokens')
