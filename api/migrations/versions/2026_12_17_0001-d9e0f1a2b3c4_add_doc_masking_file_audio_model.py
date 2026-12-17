"""add ``audio_model`` to doc masking task files

Revision ID: d9e0f1a2b3c4
Revises: c8d9e0f1a2b3
Create Date: 2026-12-17 00:00:01.000000

音频/视频脱敏会调用本地 FunASR 音频模型（SenseVoiceSmall 转写 + fsmn-vad
分句），再把转写文本送入文本检测模型；但任务文件行此前只记录了文本检测
模式（``mode``）与图像引擎（``image_engine``），橙色版本行无法反映该版本
也使用了音频模型。

本次为 ``datasets_doc_masking_task_files`` 增加可空列 ``audio_model``：
worker 在执行该文件脱敏时通过 ``collect_audio_model_usage`` 捕获实际跑过
音频链路的模型标识（当前固定为 ``"SenseVoiceSmall"``）并写入；未走音频
链路的文件（txt/csv/图片等，或无音轨视频）与历史数据保持 NULL（前端不显示
音频模型徽标）。只加可空列，``batch_alter_table`` 保持 PostgreSQL / MySQL /
SQLite（测试库）可移植。
"""

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "d9e0f1a2b3c4"
down_revision = "c8d9e0f1a2b3"
branch_labels = None
depends_on = None

_COLUMN = "audio_model"
_TABLE = "datasets_doc_masking_task_files"


def upgrade():
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.add_column(sa.Column(_COLUMN, sa.String(length=128), nullable=True))


def downgrade():
    with op.batch_alter_table(_TABLE, schema=None) as batch_op:
        batch_op.drop_column(_COLUMN)
