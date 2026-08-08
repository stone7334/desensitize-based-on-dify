"""add code_dictionary table

Revision ID: c5f0a2b3d4e6
Revises: a3f7c2e91b4d
Create Date: 2026-08-08 09:00:00.000000

System-level code dictionary for storing categorized code-value lookup
data. Each row holds a ``code_type`` (e.g. ``"gender"``), a two-level
encoding (``code_level1`` required, ``code_level2`` optional), and a
display ``code_name``. The table is global (no ``tenant_id``) and serves
as standard reference data shared across tenants.

Cross-dialect notes:
- The ``id`` column uses ``models.types.StringUUID`` (UUID on PG, CHAR(36)
  on MySQL). Application generates ids via ``libs.uuid_utils.uuidv7``.
- The unique constraint on ``(code_type, code_level1, code_level2)``
  treats NULL ``code_level2`` values as distinct on PostgreSQL (multiple
  NULLs allowed), matching the MySQL behaviour. Application logic must
  ensure at most one NULL-level2 row per (type, level1).
"""

import sqlalchemy as sa
from alembic import op

import models

# revision identifiers, used by Alembic.
revision = "c5f0a2b3d4e6"
down_revision = "a3f7c2e91b4d"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "code_dictionary",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("code_type", sa.String(length=20), nullable=False),
        sa.Column("type_name", sa.String(length=30), nullable=False),
        sa.Column("code_level1", sa.String(length=20), nullable=False),
        sa.Column("code_name", sa.String(length=256), nullable=False),
        sa.Column("code_level2", sa.String(length=20), nullable=True),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column(
            "created_at",
            sa.DateTime(),
            server_default=sa.func.current_timestamp(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(),
            server_default=sa.func.current_timestamp(),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name="code_dictionary_pkey"),
        sa.UniqueConstraint(
            "code_type",
            "code_level1",
            "code_level2",
            name="uq_code_dictionary_type_code",
        ),
    )
    op.create_index(
        "code_dictionary_type_idx",
        "code_dictionary",
        ["code_type"],
        unique=False,
    )
    op.create_index(
        "code_dictionary_enabled_idx",
        "code_dictionary",
        ["enabled"],
        unique=False,
    )


def downgrade():
    op.drop_index("code_dictionary_enabled_idx", table_name="code_dictionary")
    op.drop_index("code_dictionary_type_idx", table_name="code_dictionary")
    op.drop_table("code_dictionary")
