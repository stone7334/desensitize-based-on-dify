"""add kind column to user_upload_folders

Revision ID: c8d4e5f6a7b8
Revises: b7c3d9e1f2a4
Create Date: 2026-10-22 01:00:00.000000

Adds a ``kind`` discriminator to ``user_upload_folders`` so the backend
can distinguish user-created folders (``'user'``, the default) from
system-seeded top-level folders like the built-in 敏感文档库
(``'system'``).  System folders cannot be deleted or renamed through the
file-manager API.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = 'c8d4e5f6a7b8'
down_revision = 'b7c3d9e1f2a4'
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        'user_upload_folders',
        sa.Column(
            'kind',
            sa.String(length=20),
            nullable=False,
            server_default=sa.text("'user'"),
        ),
    )
    op.create_index(
        'user_upload_folder_kind_idx',
        'user_upload_folders',
        ['kind'],
    )


def downgrade():
    op.drop_index('user_upload_folder_kind_idx', table_name='user_upload_folders')
    op.drop_column('user_upload_folders', 'kind')
