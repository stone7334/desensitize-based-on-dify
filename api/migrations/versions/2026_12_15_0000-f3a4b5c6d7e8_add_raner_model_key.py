"""add ``raner_model_key`` to detection/masking tasks and masking task files

Revision ID: f3a4b5c6d7e8
Revises: e1f2a3b4c5d6
Create Date: 2026-12-15 00:00:00.000000

正则+RaNER 模式（``mode='1'``）下有三个可选模型槽位（01/02/03，即
base / large / 简历），槽位选择存在 ``code_dictionary``，任务表的 ``mode``
只有 ``"1"``，因此历史上无法知道某个任务/某个脱敏副本到底用的哪个槽位，
前端徽标只能显示"当前设置里选中的那个"，会把历史记录全部标成同一个模型。

本次为任务级与脱敏文件级各加一列记录"实际使用的槽位 key"（仅 ``mode='1'``
时有值，其他模式为 NULL）：

- ``datasets_detection_tasks`` / ``datasets_doc_masking_tasks``：worker 真正
  开始执行时写入，供任务列表、仪表盘按变体区分。
- ``datasets_doc_masking_task_files``：该文件落终态（masked/failed/
  interrupted）时写入，供脱敏页的橙色版本行按版本显示真实模型。

只加可空列，旧数据保持 NULL（前端对 NULL 回退为通用文案「正则+RANER模型」）。
``batch_alter_table`` 保持 PostgreSQL / MySQL / SQLite（测试库）可移植。
"""
import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "f3a4b5c6d7e8"
down_revision = "e1f2a3b4c5d6"
branch_labels = None
depends_on = None

_COLUMN = "raner_model_key"
_TABLES = (
    "datasets_detection_tasks",
    "datasets_doc_masking_tasks",
    "datasets_doc_masking_task_files",
)


def upgrade():
    for table in _TABLES:
        with op.batch_alter_table(table, schema=None) as batch_op:
            batch_op.add_column(sa.Column(_COLUMN, sa.String(length=8), nullable=True))


def downgrade():
    for table in _TABLES:
        with op.batch_alter_table(table, schema=None) as batch_op:
            batch_op.drop_column(_COLUMN)
