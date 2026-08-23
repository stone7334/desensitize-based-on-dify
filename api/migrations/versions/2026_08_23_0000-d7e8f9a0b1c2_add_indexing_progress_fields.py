"""add indexing progress fields to detection_tasks

Revision ID: d7e8f9a0b1c2
Revises: c4e5a7b8f9d1
Create Date: 2026-08-23 00:00:00.000000

Adds three columns to ``datasets_detection_tasks`` so the
frontend can display per-file embedding (indexing) progress
during detection task execution.
"""
from alembic import op
import sqlalchemy as sa


revision = 'd7e8f9a0b1c2'
down_revision = 'c4e5a7b8f9d1'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('current_file_indexing_status', sa.String(length=50), nullable=True),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('current_file_completed_segments', sa.Integer(), server_default=sa.text("0"), nullable=False),
    )
    op.add_column(
        'datasets_detection_tasks',
        sa.Column('current_file_total_segments', sa.Integer(), server_default=sa.text("0"), nullable=False),
    )


def downgrade():
    op.drop_column('datasets_detection_tasks', 'current_file_total_segments')
    op.drop_column('datasets_detection_tasks', 'current_file_completed_segments')
    op.drop_column('datasets_detection_tasks', 'current_file_indexing_status')
