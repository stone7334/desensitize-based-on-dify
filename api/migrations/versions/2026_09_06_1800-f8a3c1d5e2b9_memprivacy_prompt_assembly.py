"""memprivacy prompt structured assembly (type english fields + prompt levels)

Revision ID: f8a3c1d5e2b9
Revises: e7b2c9d4f1a8
Create Date: 2026-09-06 18:00:00.000000

The MemPrivacy detection prompt (``internal/memprivacy/prompts/detect.txt``)
used to live only as a manually-edited text file. Its three Privacy Level
sections (heading / definition / core standard / classification bullets /
standard type tags) are now table-driven:

1. new ``memprivacy_prompt_levels`` table — one row per PL4/PL3/PL2 holding
   the English heading / definition / core-standard text;
2. new English columns on ``memprivacy_scope_types`` (``group_en``,
   ``rule_en``, ``rule_note_en``) — the per-type fragments the prompt
   assembler concatenates into each level's Classification Rules bullets.

Both are seeded verbatim from the factory ``detect.txt`` so assembling the
prompt from this data reproduces the factory file byte-for-byte (verified by
``dev/memprivacy_prompt_zero_diff.py``). Custom types keep leaving these
columns NULL — they are taught to the model via the runtime custom-
definitions block, not the static manual.

The on-disk ``detect.txt`` is untouched by this migration; it is rewritten by
the assembler only when the admin edits the structured sections.
"""

import sqlalchemy as sa
from alembic import op

from internal.memprivacy.prompt_factory_data import FACTORY_LEVELS, FACTORY_TYPE_EN
from models.types import LongText

# revision identifiers, used by Alembic.
revision = "f8a3c1d5e2b9"
down_revision = "e7b2c9d4f1a8"
branch_labels = None
depends_on = None


def upgrade():
    # ---- 1. English fragment columns on the taxonomy table ---------------
    op.add_column(
        "memprivacy_scope_types",
        sa.Column("group_en", sa.String(length=255), nullable=True),
    )
    op.add_column(
        "memprivacy_scope_types",
        sa.Column("rule_en", LongText(), nullable=True),
    )
    op.add_column(
        "memprivacy_scope_types",
        sa.Column("rule_note_en", LongText(), nullable=True),
    )

    # ---- 2. level metadata table -----------------------------------------
    op.create_table(
        "memprivacy_prompt_levels",
        sa.Column("level", sa.String(length=8), nullable=False),
        sa.Column("heading_en", LongText(), nullable=False),
        sa.Column("heading_tag_en", sa.String(length=64), nullable=False, server_default=sa.text("''")),
        sa.Column("definition_en", LongText(), nullable=False),
        sa.Column("core_standard_en", LongText(), nullable=False),
        sa.Column("bullet_sep", sa.String(length=8), nullable=False, server_default=sa.text("'. '")),
        sa.Column("is_customized", sa.Boolean(), nullable=False, server_default=sa.text("false")),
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
        sa.PrimaryKeyConstraint("level", name="memprivacy_prompt_level_pkey"),
    )

    # ---- 3. seed factory English text (verbatim from factory detect.txt) -
    conn = op.get_bind()
    for row_level in FACTORY_LEVELS:
        conn.execute(
            sa.text(
                "INSERT INTO memprivacy_prompt_levels "
                "(level, heading_en, heading_tag_en, definition_en, core_standard_en, "
                " bullet_sep, is_customized, created_at, updated_at) "
                "VALUES (:level, :heading_en, :heading_tag_en, :definition_en, "
                " :core_standard_en, :bullet_sep, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            ),
            {
                "level": row_level["level"],
                "heading_en": row_level["heading_en"],
                "heading_tag_en": row_level["heading_tag_en"],
                "definition_en": row_level["definition_en"],
                "core_standard_en": row_level["core_standard_en"],
                "bullet_sep": row_level["bullet_sep"],
            },
        )

    for code, frag in FACTORY_TYPE_EN.items():
        conn.execute(
            sa.text(
                "UPDATE memprivacy_scope_types "
                "SET group_en = :group_en, rule_en = :rule_en, rule_note_en = :rule_note_en "
                "WHERE code = :code"
            ),
            {
                "code": code,
                "group_en": frag["group_en"],
                "rule_en": frag["rule_en"],
                "rule_note_en": frag["rule_note_en"],
            },
        )


def downgrade():
    op.drop_table("memprivacy_prompt_levels")
    op.drop_column("memprivacy_scope_types", "rule_note_en")
    op.drop_column("memprivacy_scope_types", "rule_en")
    op.drop_column("memprivacy_scope_types", "group_en")
