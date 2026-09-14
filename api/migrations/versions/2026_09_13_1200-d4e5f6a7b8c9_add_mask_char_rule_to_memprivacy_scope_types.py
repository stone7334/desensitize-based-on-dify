"""add mask_char_rule to memprivacy_scope_types

Revision ID: d4e5f6a7b8c9
Revises: c1d2e3f4a5b6
Create Date: 2026-09-13 12:00:00.000000

Adds the ``mask_char_rule`` column to ``memprivacy_scope_types`` so the
blackout burn-in can mask a configurable character range per type instead of
the hardcoded P301/P201 branches.

Format (``NULL`` / empty = mask every character, the historical default):
``"start,end"`` — 1-based inclusive character indexes into the matched
entity text; negative values count from the end (``-1`` = last character);
an empty ``end`` means "through the last character".  Examples seeded here:

- ``P301`` (ID Number)  → ``"-4,-1"``  mask only the last 4 characters
- ``P201`` (Real Name)  → ``"2,"``     keep the surname, mask the rest
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "d4e5f6a7b8c9"
down_revision = "c1d2e3f4a5b6"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "memprivacy_scope_types",
        sa.Column("mask_char_rule", sa.String(32), nullable=True),
    )
    # Seed the two types whose char-level rules were previously hardcoded in
    # internal/image_mask/burn_in.py::_char_mask_rects.
    op.execute(
        sa.text(
            "UPDATE memprivacy_scope_types SET mask_char_rule = '-4,-1' WHERE code = 'P301'"
        )
    )
    op.execute(
        sa.text(
            "UPDATE memprivacy_scope_types SET mask_char_rule = '2,' WHERE code = 'P201'"
        )
    )


def downgrade():
    op.drop_column("memprivacy_scope_types", "mask_char_rule")
