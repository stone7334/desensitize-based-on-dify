"""add ``face_model`` to doc masking task files

Revision ID: e0f1a2b3c4d5
Revises: d9e0f1a2b3c4
Create Date: 2026-12-17 00:00:02.000000

开启「图片人像马赛克」后，脱敏时会额外调用本地 MediaPipe BlazeFace 模型
对图片中的人脸区域做像素化马赛克；任务文件行此前只记录文本模式、图像引擎
与音频模型，橙色版本行无法反映该版本也使用了人像检测模型。

本次为 ``datasets_doc_masking_task_files`` 增加可空列 ``face_model``：worker
执行该文件脱敏时通过 ``collect_face_model_usage`` 捕获实际跑过人像检测的
模型标识（当前固定为 ``"BlazeFace"``）并写入；开关关闭、文件无可处理图片
与历史数据保持 NULL（前端不显示人像模型徽标）。只加可空列，
``batch_alter_table`` 保持 PostgreSQL / MySQL / SQLite（测试库）可移植。
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "e0f1a2b3c4d5"
down_revision = "d9e0f1a2b3c4"
branch_labels = None
depends_on = None

_COLUMN = "face_model"
_TABLE = "datasets_doc_masking_task_files"


def upgrade():
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.String(length=128), nullable=True))


def downgrade():
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.drop_column(_COLUMN)
