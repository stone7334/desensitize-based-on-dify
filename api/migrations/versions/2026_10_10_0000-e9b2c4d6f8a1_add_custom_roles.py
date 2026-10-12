"""add custom_roles table and tenant_account_joins.custom_role_id

Revision ID: e9b2c4d6f8a1
Revises: c7d8e9f0a1b2
Create Date: 2026-10-10 00:00:00.000000

Layered custom roles for workspace menu authorization:

- ``custom_roles``: one row per tenant-defined role. ``menus`` holds a JSON
  array of console menu keys the role may see. Built-in roles remain
  enum-only and are not seeded here.
- ``tenant_account_joins.custom_role_id``: nullable reference. When set, the
  join keeps a derived built-in role in ``role`` so all existing capability
  checks keep working unchanged.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'e9b2c4d6f8a1'
down_revision = 'c7d8e9f0a1b2'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'custom_roles',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('name', sa.String(length=64), nullable=False),
        sa.Column('description', sa.String(length=255), nullable=True),
        sa.Column('menus', sa.Text(), server_default=sa.text("'[]'"), nullable=False),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='custom_role_pkey'),
        sa.UniqueConstraint('tenant_id', 'name', name='unique_custom_role_tenant_name'),
    )
    op.create_index('custom_role_tenant_id_idx', 'custom_roles', ['tenant_id'])

    with op.batch_alter_table('tenant_account_joins', schema=None) as batch_op:
        batch_op.add_column(sa.Column('custom_role_id', postgresql.UUID(), nullable=True))
    op.create_index('tenant_account_join_custom_role_id_idx', 'tenant_account_joins', ['custom_role_id'])


def downgrade():
    with op.batch_alter_table('tenant_account_joins', schema=None) as batch_op:
        batch_op.drop_column('custom_role_id')
    op.drop_index('tenant_account_join_custom_role_id_idx', table_name='tenant_account_joins')

    op.drop_index('custom_role_tenant_id_idx', table_name='custom_roles')
    op.drop_table('custom_roles')
