"""add progress_history column to doc masking task files

Revision ID: e5f6a7b8c9d0
Revises: d1e2f3a4b5c6
Create Date: 2026-10-21 00:00:00.000000

Adds one nullable JSON column to ``datasets_doc_masking_task_files``:

- ``progress_history``: the per-stage progress trail of that file,
  ``[{stage, processed, total, status}]`` in execution order, where
  ``status`` is ``completed`` / ``failed`` / ``interrupted``. Feeds the
  task-file table's "历史进度" read-only dialog so a finished task can
  still show how far each pipeline stage got (audio 5 stages, video 10,
  other formats a single ``paragraph`` pseudo-stage).

Existing rows (masked before this migration) stay NULL; the frontend
renders a plain "-" for them. Files re-run after a failure/interruption
get the column cleared back to NULL together with their PENDING reset.

Cross-dialect notes:
- Column type is postgresql JSONB (``sa.JSON`` elsewhere), nullable.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'e5f6a7b8c9d0'
down_revision = 'd1e2f3a4b5c6'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()

    with op.batch_alter_table('datasets_doc_masking_task_files', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column('progress_history', _json_type(conn), nullable=True)
        )


def downgrade():
    with op.batch_alter_table('datasets_doc_masking_task_files', schema=None) as batch_op:
        batch_op.drop_column('progress_history')
