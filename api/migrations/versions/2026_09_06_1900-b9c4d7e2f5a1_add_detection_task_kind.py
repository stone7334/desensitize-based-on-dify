"""add kind column to detection tasks (1=single-document, 2=batch)

Revision ID: b9c4d7e2f5a1
Revises: f8a3c1d5e2b9
Create Date: 2026-09-06 19:00:00.000000

Adds ``kind`` to ``datasets_detection_tasks`` so single-document
re-detection tasks (dispatched from the document detail page and executed
by ``run_document_detection_task``) can be distinguished from the original
local-file batch tasks:

- kind = 1 (DOCUMENT): re-detection of one already-indexed document.  The
  task skips the upload/index pipeline; its single
  ``datasets_detection_task_files`` row only links to the existing document
  (``file_path`` is empty) and must never trigger document cleanup on
  delete.
- kind = 2 (BATCH): the existing local-file batch flow.  All historical rows
  default to this via the server-side default.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "b9c4d7e2f5a1"
down_revision = "f8a3c1d5e2b9"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "datasets_detection_tasks",
        sa.Column(
            "kind",
            sa.Integer(),
            nullable=False,
            server_default=sa.text("2"),
        ),
    )


def downgrade():
    op.drop_column("datasets_detection_tasks", "kind")
