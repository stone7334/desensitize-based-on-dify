"""add data_source to file_grading_records

Records whether a grading row's numbers came from 脱敏优先
(SOURCE_MASKING = "masking") or detection-only
(SOURCE_DETECTION = "detection").  The column is nullable so rows
produced by the legacy 一键全库定级（检测快照口径）keep ``NULL``
until the user re-runs 选中定级（报告实时口径）for them.

Revision ID: 9a8b7c6d5e4f
Revises: 8f7e6d5c4b3a
Create Date: 2026-11-05 01:00:00.000000
"""
import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "9a8b7c6d5e4f"
down_revision = "8f7e6d5c4b3a"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("file_grading_records", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column(
                "data_source",
                sa.String(length=20),
                nullable=True,
                comment='Source of the grading numbers: "masking" (脱敏优先) or "detection" (检测 only). NULL for legacy rows.',
            )
        )


def downgrade():
    with op.batch_alter_table("file_grading_records", schema=None) as batch_op:
        batch_op.drop_column("data_source")
