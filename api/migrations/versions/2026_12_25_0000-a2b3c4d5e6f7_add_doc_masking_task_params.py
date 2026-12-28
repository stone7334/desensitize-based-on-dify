"""add per-task custom parameter snapshots for doc masking tasks

Revision ID: a2b3c4d5e6f7
Revises: f1a2b3c4d5e6
Create Date: 2026-12-25 00:00:00.000000

「文档敏感信息脱敏（批次）」新增按任务自定义参数能力：新增
``datasets_doc_masking_task_params`` 表，每个任务至多一行（``task_id``
唯一 + 外键 ON DELETE CASCADE）。

- ``params``：归一化设置 + 原始全量行快照（JSON / PG JSONB 文本）。
- ``prompt_snapshot``：保存时按任务自身组件组装好的 MemPrivacy 提示词模板。
- ``params_hash``：快照规范化 JSON 的 SHA-256，用于判断是否变化。
- ``frozen_at``：首次开始执行时冻结时间；为空表示仍可编辑。
- 基础参数任务（跟随系统设置）不写本表，保持零侵入。
"""

import sqlalchemy as sa
from alembic import op

import models

# revision identifiers, used by Alembic.
revision = "a2b3c4d5e6f7"
down_revision = "f1a2b3c4d5e6"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "datasets_doc_masking_task_params",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("task_id", models.types.StringUUID(), nullable=False),
        sa.Column("tenant_id", models.types.StringUUID(), nullable=False),
        sa.Column("created_by", models.types.StringUUID(), nullable=False),
        sa.Column("params", models.types.AdjustedJSON(), nullable=False),
        sa.Column("params_hash", sa.String(length=64), nullable=False),
        sa.Column("source", sa.String(length=16), nullable=False, server_default=sa.text("'custom'")),
        sa.Column("schema_version", sa.Integer(), nullable=False, server_default=sa.text("1")),
        sa.Column("prompt_snapshot", models.types.LongText(), nullable=True),
        sa.Column("frozen_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="doc_masking_task_params_pkey"),
        sa.ForeignKeyConstraint(
            ["task_id"],
            ["datasets_doc_masking_tasks.id"],
            name="doc_masking_task_params_task_fk",
            ondelete="CASCADE",
        ),
        sa.UniqueConstraint("task_id", name="doc_masking_task_params_task_unique"),
    )
    op.create_index("doc_masking_task_params_tenant_idx", "datasets_doc_masking_task_params", ["tenant_id"])


def downgrade():
    op.drop_index("doc_masking_task_params_tenant_idx", table_name="datasets_doc_masking_task_params")
    op.drop_table("datasets_doc_masking_task_params")
