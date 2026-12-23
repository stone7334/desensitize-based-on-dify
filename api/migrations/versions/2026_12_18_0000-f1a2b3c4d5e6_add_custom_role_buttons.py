"""add custom_roles.buttons for settings-page button permissions

Revision ID: f1a2b3c4d5e6
Revises: e0f1a2b3c4d5
Create Date: 2026-12-18 00:00:00.000000

Custom roles gain a second permission dimension beside ``menus``: ``buttons``
stores a JSON array of settings-page button keys the role's members may click.
Existing roles start with ``[]`` (no settings button permissions); built-in
roles keep full access because they are not stored as custom role rows.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = 'f1a2b3c4d5e6'
down_revision = 'e0f1a2b3c4d5'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('custom_roles', schema=None) as batch_op:
        batch_op.add_column(
            sa.Column('buttons', sa.Text(), server_default=sa.text("'[]'"), nullable=False)
        )


def downgrade():
    with op.batch_alter_table('custom_roles', schema=None) as batch_op:
        batch_op.drop_column('buttons')
