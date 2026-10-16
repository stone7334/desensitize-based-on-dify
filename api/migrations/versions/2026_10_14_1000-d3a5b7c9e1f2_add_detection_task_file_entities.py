"""add sensitive entity columns to detection task files

Revision ID: d3a5b7c9e1f2
Revises: e9b2c4d6f8a1
Create Date: 2026-10-14 10:00:00.000000

Adds ``sensitive_text_entities`` / ``sensitive_image_entities`` to
``datasets_detection_task_files`` for the 文档禁传检测（批量任务） pipeline
(``TaskKind.OFFLINE_BATCH`` = 3, executed by
``tasks/offline_detection_task.py``).  These columns persist the
detected-entity detail JSON returned by the doc-masking pipelines
(``stats["text_entities"]`` / ``stats["image_entities"]``) so the preview
window can render highlights + entity sidebar without any masked file on
disk.  Empty lists are stored as NULL (same convention as the doc-masking
``masked_text_entities*`` columns); always NULL for kind 1/2 task files.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'd3a5b7c9e1f2'
down_revision = 'e9b2c4d6f8a1'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()

    with op.batch_alter_table('datasets_detection_task_files', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column('sensitive_text_entities', _json_type(conn), nullable=True)
        )
        batch_op.add_column(
            sa.Column('sensitive_image_entities', _json_type(conn), nullable=True)
        )


def downgrade():
    with op.batch_alter_table('datasets_detection_task_files', schema=None) as batch_op:
        batch_op.drop_column('sensitive_image_entities')
        batch_op.drop_column('sensitive_text_entities')
