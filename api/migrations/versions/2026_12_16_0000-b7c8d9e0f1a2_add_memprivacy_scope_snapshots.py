"""add memprivacy_scope_snapshots table

Revision ID: b7c8d9e0f1a2
Revises: f3a4b5c6d7e8
Create Date: 2026-12-16 00:00:00.000000

敏感信息范围（文本模式 2/3）此前只有一份勾选状态：保存即覆盖
``memprivacy_scope_types.enabled``。本次新增 ``memprivacy_scope_snapshots``
表，用于按名字保存多份勾选快照（如 aaa / bbb），加载时恢复整批勾选。

要点：

- ``codes`` 存 JSON 数组文本，不对 ``memprivacy_scope_types`` 建外键：类型被
  删除后旧快照仍可加载，加载端只取仍存在的 code。
- ``name`` 唯一：同名保存视为覆盖该快照。
- 快照不是生效配置；检测依旧只读 ``memprivacy_scope_types.enabled``。
"""

import sqlalchemy as sa
from alembic import op

import models

# revision identifiers, used by Alembic.
revision = "b7c8d9e0f1a2"
down_revision = "f3a4b5c6d7e8"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "memprivacy_scope_snapshots",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("codes", models.types.LongText(), nullable=False),
        sa.Column("enabled_count", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="memprivacy_scope_snapshot_pkey"),
        sa.UniqueConstraint("name", name="memprivacy_scope_snapshot_name_unique"),
    )


def downgrade():
    op.drop_table("memprivacy_scope_snapshots")
