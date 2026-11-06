"""add gb_level to file_grading_records

Persists the GB/T 42460-2023 grading result (1级 highest risk … 4级 no
identifier) alongside the legacy PL columns.  The column is nullable so
historical rows keep ``NULL`` until the user re-runs 一键全库定级 /
选中定级, which now compute the GB/T level with the default environment
parameters (see ``services.gbt_grading_service.DEFAULT_GBT_ENV``).

Revision ID: b2c3d4e5f6a7
Revises: 9a8b7c6d5e4f
Create Date: 2026-11-05 02:00:00.000000
"""
import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "b2c3d4e5f6a7"
down_revision = "9a8b7c6d5e4f"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("file_grading_records", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column(
                "gb_level",
                sa.SmallInteger(),
                nullable=True,
                comment="GB/T 42460-2023 等级：1级(最高风险) ~ 4级(无标识符)；NULL 表示历史行未按 GB/T 口径计算。",
            )
        )


def downgrade():
    with op.batch_alter_table("file_grading_records", schema=None) as batch_op:
        batch_op.drop_column("gb_level")
