"""add token and time fields to detection_task_files

Revision ID: b1c2d3e4f5a6
Revises: a1b2c3d4e5f6
Create Date: 2026-08-27 00:00:00.000000

Adds three columns to ``datasets_detection_task_files``:
- ``total_tokens``: token usage for this file
- ``started_at``: file detection start timestamp
- ``completed_at``: file detection completion timestamp
"""
from alembic import op
import sqlalchemy as sa


revision = 'b1c2d3e4f5a6'
down_revision = 'a1b2c3d4e5f6'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'datasets_detection_task_files',
        sa.Column('total_tokens', sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.add_column(
        'datasets_detection_task_files',
        sa.Column('started_at', sa.DateTime(), nullable=True),
    )
    op.add_column(
        'datasets_detection_task_files',
        sa.Column('completed_at', sa.DateTime(), nullable=True),
    )


def downgrade():
    op.drop_column('datasets_detection_task_files', 'completed_at')
    op.drop_column('datasets_detection_task_files', 'started_at')
    op.drop_column('datasets_detection_task_files', 'total_tokens')
