"""add datasets_doc_masking_tasks and datasets_doc_masking_task_files tables

Revision ID: a5b6c7d8e9f0
Revises: d4e5f6a7b8c9
Create Date: 2026-09-14 00:00:00.000000

Creates two new tables for the batch document (docx) masking feature:

- ``datasets_doc_masking_tasks``: one row per masking task, scoped by
  ``(tenant_id, dataset_id)``.  Tracks overall progress (current file
  index, completed / failed counts).
- ``datasets_doc_masking_task_files``: one row per file within a task,
  tracking per-file status and the masked copy written next to the
  original file on local disk.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'a5b6c7d8e9f0'
down_revision = 'd4e5f6a7b8c9'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'datasets_doc_masking_tasks',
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
        sa.Column('started_at', sa.DateTime(), nullable=True),
        sa.Column('completed_at', sa.DateTime(), nullable=True),
        sa.Column('processing_started_at', sa.DateTime(), nullable=True),
        sa.Column('created_by', postgresql.UUID(), nullable=False),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='doc_masking_task_pkey'),
    )
    op.create_index('doc_masking_task_tenant_idx', 'datasets_doc_masking_tasks', ['tenant_id'])
    op.create_index('doc_masking_task_dataset_idx', 'datasets_doc_masking_tasks', ['dataset_id'])
    op.create_index('doc_masking_task_status_idx', 'datasets_doc_masking_tasks', ['status'])

    op.create_table(
        'datasets_doc_masking_task_files',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('task_id', postgresql.UUID(), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('dataset_id', postgresql.UUID(), nullable=False),
        sa.Column('file_path', sa.Text(), nullable=False),
        sa.Column('file_name', sa.String(length=500), nullable=False),
        sa.Column('file_size', sa.Integer(), nullable=True),
        sa.Column('status', sa.String(length=50), server_default=sa.text("'pending'"), nullable=False),
        sa.Column('output_path', sa.Text(), nullable=True),
        sa.Column('output_file_name', sa.String(length=500), nullable=True),
        sa.Column('text_entities_count', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('image_entities_count', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('images_masked_count', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('error_message', sa.Text(), nullable=True),
        sa.Column('masked_at', sa.DateTime(), nullable=True),
        sa.Column('started_at', sa.DateTime(), nullable=True),
        sa.Column('completed_at', sa.DateTime(), nullable=True),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='doc_masking_task_file_pkey'),
    )
    op.create_index('doc_masking_task_file_task_idx', 'datasets_doc_masking_task_files', ['task_id'])
    op.create_index('doc_masking_task_file_tenant_idx', 'datasets_doc_masking_task_files', ['tenant_id'])
    op.create_index('doc_masking_task_file_dataset_idx', 'datasets_doc_masking_task_files', ['dataset_id'])
    op.create_index('doc_masking_task_file_status_idx', 'datasets_doc_masking_task_files', ['status'])


def downgrade():
    op.drop_index('doc_masking_task_file_status_idx', table_name='datasets_doc_masking_task_files')
    op.drop_index('doc_masking_task_file_dataset_idx', table_name='datasets_doc_masking_task_files')
    op.drop_index('doc_masking_task_file_tenant_idx', table_name='datasets_doc_masking_task_files')
    op.drop_index('doc_masking_task_file_task_idx', table_name='datasets_doc_masking_task_files')
    op.drop_table('datasets_doc_masking_task_files')

    op.drop_index('doc_masking_task_status_idx', table_name='datasets_doc_masking_tasks')
    op.drop_index('doc_masking_task_dataset_idx', table_name='datasets_doc_masking_tasks')
    op.drop_index('doc_masking_task_tenant_idx', table_name='datasets_doc_masking_tasks')
    op.drop_table('datasets_doc_masking_tasks')
