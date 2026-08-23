"""add datasets_detection_tasks and datasets_detection_task_files tables

Revision ID: c4e5a7b8f9d1
Revises: b3d8a7c2e9f4
Create Date: 2026-08-22 00:00:00.000000

Creates two new tables for tracking batch sensitive-information
detection tasks:

- ``datasets_detection_tasks``: one row per task, scoped by
  ``(tenant_id, dataset_id)``.  Tracks overall progress
  (current file index, chunk index, completed / failed counts).
- ``datasets_detection_task_files``: one row per file within a
  task, tracking per-file status from upload through detection.

These tables are used by the async Celery detection task so that
long-running batch operations survive page refreshes and the
frontend can poll progress.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


# revision identifiers, used by Alembic.
revision = 'c4e5a7b8f9d1'
down_revision = 'b3d8a7c2e9f4'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'datasets_detection_tasks',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('dataset_id', postgresql.UUID(), nullable=False),
        sa.Column('name', sa.String(length=255), nullable=False),
        sa.Column('description', sa.Text(), nullable=True),
        sa.Column('status', sa.String(length=50), server_default=sa.text("'pending'"), nullable=False),
        sa.Column('mode', sa.String(length=20), server_default=sa.text("'1'"), nullable=False),
        sa.Column('total_files', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('completed_files', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('failed_files', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('current_file_index', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('current_file_name', sa.String(length=500), nullable=True),
        sa.Column('current_chunk_index', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('current_chunk_total', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('created_by', postgresql.UUID(), nullable=False),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='detection_task_pkey'),
    )
    op.create_index('detection_task_tenant_idx', 'datasets_detection_tasks', ['tenant_id'])
    op.create_index('detection_task_dataset_idx', 'datasets_detection_tasks', ['dataset_id'])
    op.create_index('detection_task_status_idx', 'datasets_detection_tasks', ['status'])

    op.create_table(
        'datasets_detection_task_files',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('task_id', postgresql.UUID(), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('dataset_id', postgresql.UUID(), nullable=False),
        sa.Column('file_path', sa.Text(), nullable=False),
        sa.Column('file_name', sa.String(length=500), nullable=False),
        sa.Column('file_size', sa.Integer(), nullable=True),
        sa.Column('char_count', sa.Integer(), nullable=True),
        sa.Column('status', sa.String(length=50), server_default=sa.text("'pending'"), nullable=False),
        sa.Column('document_id', postgresql.UUID(), nullable=True),
        sa.Column('error_message', sa.Text(), nullable=True),
        sa.Column('uploaded_at', sa.DateTime(), nullable=True),
        sa.Column('detected_at', sa.DateTime(), nullable=True),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='detection_task_file_pkey'),
    )
    op.create_index('detection_task_file_task_idx', 'datasets_detection_task_files', ['task_id'])
    op.create_index('detection_task_file_tenant_idx', 'datasets_detection_task_files', ['tenant_id'])
    op.create_index('detection_task_file_dataset_idx', 'datasets_detection_task_files', ['dataset_id'])
    op.create_index('detection_task_file_status_idx', 'datasets_detection_task_files', ['status'])


def downgrade():
    op.drop_index('detection_task_file_status_idx', table_name='datasets_detection_task_files')
    op.drop_index('detection_task_file_dataset_idx', table_name='datasets_detection_task_files')
    op.drop_index('detection_task_file_tenant_idx', table_name='datasets_detection_task_files')
    op.drop_index('detection_task_file_task_idx', table_name='datasets_detection_task_files')
    op.drop_table('datasets_detection_task_files')

    op.drop_index('detection_task_status_idx', table_name='datasets_detection_tasks')
    op.drop_index('detection_task_dataset_idx', table_name='datasets_detection_tasks')
    op.drop_index('detection_task_tenant_idx', table_name='datasets_detection_tasks')
    op.drop_table('datasets_detection_tasks')
