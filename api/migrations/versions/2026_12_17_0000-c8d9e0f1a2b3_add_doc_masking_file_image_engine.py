"""add ``image_engine`` to doc masking task files

Revision ID: c8d9e0f1a2b3
Revises: b7c8d9e0f1a2
Create Date: 2026-12-17 00:00:00.000000

图像检测引擎（``code_dictionary.imgdetectengine``，取值 ``ocr`` / ``vl`` /
``ol:<provider>:<model>`` / ``oc:<provider>:<model>``）此前是全局设置，脱敏
任务文件行只记录了文本检测模式（``mode``）与 RaNER 槽位（``raner_model_key``）。
独立图片、以及 docx/pdf/pptx/xlsx 的内嵌图片在脱敏时实际用的是图像检测引擎，
不落库的话，脱敏页的橙色版本行只能显示文本模型徽标，且管理员切换引擎后历史
版本无法如实反映当时使用的模型。

本次为 ``datasets_doc_masking_task_files`` 增加可空列 ``image_engine``：worker
在执行该文件的脱敏时通过 ``collect_image_engine_usage`` 捕获真正调用过的
图像引擎并写入；未调用图像检测的文件与历史数据保持 NULL（前端只显示原文本
模型徽标）。只加可空列，``batch_alter_table`` 保持 PostgreSQL / MySQL /
SQLite（测试库）可移植。
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "c8d9e0f1a2b3"
down_revision = "b7c8d9e0f1a2"
branch_labels = None
depends_on = None

_COLUMN = "image_engine"
_TABLE = "datasets_doc_masking_task_files"


def upgrade():
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.String(length=256), nullable=True))


def downgrade():
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.drop_column(_COLUMN)
