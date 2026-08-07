"""add sensitive_regex_rules table

Revision ID: a3f7c2e91b4d
Revises: d4a5e1f3c9b7
Create Date: 2026-08-07 14:30:00.000000

Persisted regex rules for structured PII detection
(phone/ID-card/email/IP/bank-card). Loaded by
``internal.raner_local.raner_infer.regex_pii_extract`` via
``_get_regex_rules()`` with a process-local cache; there is no hardcoded
fallback. This migration seeds the five rules previously hardcoded in
``raner_infer.py`` so detection behaviour is preserved.

Cross-dialect notes:
- The ``id`` column uses ``models.types.StringUUID`` (UUID on PG, CHAR(36)
  on MySQL). Seed rows are assigned a uuidv7 id on the Python side so the
  INSERT is valid on both dialects without relying on a server-side
  default.
- ``pattern`` is stored as the raw regex string (the literal value of the
  Python ``r"..."`` form) and read back directly by ``re.compile``.
"""
import sqlalchemy as sa
from alembic import op

import models
from libs.uuid_utils import uuidv7

# revision identifiers, used by Alembic.
revision = "a3f7c2e91b4d"
down_revision = "d4a5e1f3c9b7"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "sensitive_regex_rules",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("entity_type", sa.String(length=255), nullable=False),
        sa.Column("pattern", models.types.LongText(), nullable=False),
        sa.Column("priority", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column("description", models.types.LongText(), nullable=True),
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
        sa.PrimaryKeyConstraint("id", name="sensitive_regex_rule_pkey"),
    )
    op.create_index(
        "sensitive_regex_rule_priority_idx",
        "sensitive_regex_rules",
        ["priority"],
        unique=False,
    )
    op.create_index(
        "sensitive_regex_rule_enabled_idx",
        "sensitive_regex_rules",
        ["enabled"],
        unique=False,
    )

    # Seed the five rules previously hardcoded in raner_infer.py.
    # priority preserves the original list order (more specific types first)
    # which the overlap-dedup logic in regex_pii_extract depends on.
    seed = [
        {
            "name": "身份证号",
            "entity_type": "身份证号",
            "pattern": r"(?<![0-9])[1-9]\d{5}(18|19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])",
            "priority": 1,
        },
        {
            "name": "手机号码",
            "entity_type": "手机号码",
            "pattern": r"(?<![0-9])1[3-9]\d{9}(?![0-9])",
            "priority": 2,
        },
        {
            "name": "邮箱",
            "entity_type": "邮箱",
            "pattern": r"(?<![a-zA-Z0-9_.\-])[a-zA-Z0-9_\-]+@[a-zA-Z0-9_\-]+(\.[a-zA-Z0-9_\-]+)+(?![a-zA-Z0-9_.\-])",
            "priority": 3,
        },
        {
            "name": "IP地址",
            "entity_type": "IP地址",
            "pattern": r"(?<![0-9.])(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?![0-9.])",
            "priority": 4,
        },
        {
            "name": "银行卡号",
            "entity_type": "银行卡号",
            "pattern": r"(?<![0-9])\d{16,19}(?![0-9])",
            "priority": 5,
        },
    ]
    bind = op.get_bind()
    insert_stmt = sa.text(
        "INSERT INTO sensitive_regex_rules "
        "(id, name, entity_type, pattern, priority, enabled, description) "
        "VALUES (:id, :name, :entity_type, :pattern, :priority, true, NULL)"
    )
    for row in seed:
        bind.execute(
            insert_stmt,
            {
                "id": str(uuidv7()),
                "name": row["name"],
                "entity_type": row["entity_type"],
                "pattern": row["pattern"],
                "priority": row["priority"],
            },
        )


def downgrade():
    op.drop_index("sensitive_regex_rule_enabled_idx", table_name="sensitive_regex_rules")
    op.drop_index("sensitive_regex_rule_priority_idx", table_name="sensitive_regex_rules")
    op.drop_table("sensitive_regex_rules")
