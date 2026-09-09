"""add ui_disabled flag to memprivacy_scope_types

Revision ID: 2026_09_09_2100
Revises: 2026_09_06_1800
Create Date: 2026-09-09 21:00:00.000000

Adds the ``ui_disabled`` boolean column to ``memprivacy_scope_types`` so an
admin can permanently retire a type from the settings UI without deleting its
row. A ui_disabled row is greyed out, its checkbox/edit/delete are disabled,
and the backend forces ``enabled=False`` on every scope save.

P208 (Relationship Info) is retired in this migration: ``ui_disabled=True``
and ``enabled=False``.
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "2026_09_09_2100"
down_revision = "b9c4d7e2f5a1"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "memprivacy_scope_types",
        sa.Column(
            "ui_disabled",
            sa.Boolean(),
            nullable=False,
            server_default=sa.text("false"),
        ),
    )
    # Retire P208 (Relationship Info): permanently unavailable in the UI and
    # forced off. Other types keep the default (ui_disabled=false).
    op.execute(
        sa.text(
            "UPDATE memprivacy_scope_types "
            "SET ui_disabled = true, enabled = false "
            "WHERE code = 'P208'"
        )
    )


def downgrade():
    op.drop_column("memprivacy_scope_types", "ui_disabled")
