"""add paragraph progress columns to doc masking tasks

Revision ID: c7d8e9f0a1b2
Revises: b6c7d8e9f0a1
Create Date: 2026-09-16 00:00:00.000000

Adds two integer columns to ``datasets_doc_masking_tasks`` so the docx
masking worker can report per-file paragraph progress (the local masking
pipeline has no upload/segment stage, so its third progress bar is driven
by processed paragraphs instead of chunks):

- ``current_paragraph_index``: paragraphs already masked in the current
  file (body + table paragraphs, same enumeration as the masker).
- ``current_paragraph_total``: total paragraphs of the current file,
  counted right after the document is opened.

Both default to 0 and are reset whenever a new tick / new file starts.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = 'c7d8e9f0a1b2'
down_revision = 'b6c7d8e9f0a1'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('datasets_doc_masking_tasks', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column(
                'current_paragraph_index',
                sa.Integer(),
                nullable=False,
                server_default='0',
            )
        )
        batch_op.add_column(
            sa.Column(
                'current_paragraph_total',
                sa.Integer(),
                nullable=False,
                server_default='0',
            )
        )


def downgrade():
    with op.batch_alter_table('datasets_doc_masking_tasks', schema=None) as batch_op:
        batch_op.drop_column('current_paragraph_total')
        batch_op.drop_column('current_paragraph_index')
