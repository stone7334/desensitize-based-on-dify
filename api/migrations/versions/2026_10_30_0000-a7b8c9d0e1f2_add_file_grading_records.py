"""add file_grading_records table

Persists 文件定级 snapshots: one row per graded file, keyed by
``(tenant_id, dataset_id, file_path)`` (unique — re-grading upserts).
``report_no`` is unique per row and generated once so re-grades keep the
original report number.

Revision ID: a7b8c9d0e1f2
Revises: b3c4d5e6f7a8
Create Date: 2026-10-30 00:00:00.000000

"""
import sqlalchemy as sa
from alembic import op

import models as models

# revision identifiers, used by Alembic.
revision = "a7b8c9d0e1f2"
down_revision = "b3c4d5e6f7a8"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "file_grading_records",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("tenant_id", models.types.StringUUID(), nullable=False),
        sa.Column("dataset_id", models.types.StringUUID(), nullable=False),
        sa.Column("file_path", sa.String(length=1024), nullable=False),
        sa.Column("file_name", sa.String(length=500), nullable=False),
        sa.Column("ext", sa.String(length=20), server_default=sa.text("''"), nullable=False),
        sa.Column("grade", sa.String(length=10), server_default=sa.text("'PL1'"), nullable=False),
        sa.Column("pl4_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("pl3_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("pl2_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("entity_count", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("type_distribution", models.types.AdjustedJSON(), nullable=True),
        sa.Column("report_no", sa.String(length=64), nullable=False),
        sa.Column("detected_at", sa.DateTime(), nullable=True),
        sa.Column("graded_at", sa.DateTime(), server_default=sa.text("CURRENT_TIMESTAMP"), nullable=False),
        sa.Column("created_at", sa.DateTime(), server_default=sa.text("CURRENT_TIMESTAMP"), nullable=False),
        sa.Column("updated_at", sa.DateTime(), server_default=sa.text("CURRENT_TIMESTAMP"), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("file_grading_record_pkey")),
        sa.UniqueConstraint("tenant_id", "dataset_id", "file_path", name="file_grading_record_file_key"),
    )
    with op.batch_alter_table("file_grading_records", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("file_grading_record_tenant_idx"), ["tenant_id"], unique=False)
        batch_op.create_index(batch_op.f("file_grading_record_dataset_idx"), ["dataset_id"], unique=False)
        batch_op.create_index(batch_op.f("file_grading_record_report_no_idx"), ["report_no"], unique=True)


def downgrade():
    op.drop_table("file_grading_records")
