"""add delete_audit_logs table

Single-table audit trail for deletions (currently: 文档管理 file
deletions).  One row per deleted file; batch deletes share a batch_id.
Stores a snapshot of the deleted file plus per-table row counts and the
related rows intentionally left behind (no cascade).

Revision ID: e2f3a4b5c6d7
Revises: d9e5f7a8b9c0
Create Date: 2026-10-24 00:00:00.000000

"""
import sqlalchemy as sa
from alembic import op

import models as models

# revision identifiers, used by Alembic.
revision = "e2f3a4b5c6d7"
down_revision = "d9e5f7a8b9c0"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "delete_audit_logs",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("tenant_id", models.types.StringUUID(), nullable=False),
        sa.Column("dataset_id", models.types.StringUUID(), nullable=False),
        sa.Column("operator_id", models.types.StringUUID(), nullable=False),
        sa.Column("operator_name", sa.String(length=255), nullable=False),
        sa.Column("menu_code", sa.String(length=64), nullable=False),
        sa.Column("menu_name", sa.String(length=128), nullable=False),
        sa.Column("system_method", sa.String(length=255), nullable=False),
        sa.Column("table_name", sa.String(length=128), nullable=False),
        sa.Column("file_name", sa.String(length=500), nullable=False),
        sa.Column("batch_id", models.types.StringUUID(), nullable=True),
        sa.Column("operator_ip", sa.String(length=64), nullable=True),
        sa.Column("user_agent", sa.String(length=512), nullable=True),
        sa.Column("page_route", sa.String(length=255), nullable=True),
        sa.Column("delete_mode", sa.String(length=16), server_default=sa.text("'hard'"), nullable=False),
        sa.Column("operation_type", sa.String(length=16), server_default=sa.text("'single'"), nullable=False),
        sa.Column("api_method", sa.String(length=8), nullable=True),
        sa.Column("api_path", sa.String(length=255), nullable=True),
        sa.Column("file_id", models.types.StringUUID(), nullable=True),
        sa.Column("file_ext", sa.String(length=20), nullable=True),
        sa.Column("file_size_bytes", sa.BigInteger(), nullable=True),
        sa.Column("file_hash", sa.String(length=64), nullable=True),
        sa.Column("folder_id", models.types.StringUUID(), nullable=True),
        sa.Column("folder_path", sa.String(length=1000), nullable=True),
        sa.Column("storage_key", models.types.LongText(), nullable=True),
        sa.Column("deleted_rows", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("storage_deleted", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("affected_tables", models.types.AdjustedJSON(), nullable=True),
        sa.Column("related_leftover", models.types.AdjustedJSON(), nullable=True),
        sa.Column("result", sa.String(length=16), server_default=sa.text("'success'"), nullable=False),
        sa.Column("error_message", models.types.LongText(), nullable=True),
        sa.Column("request_id", sa.String(length=64), nullable=True),
        sa.Column("reason", sa.String(length=500), nullable=True),
        sa.Column("deleted_at", sa.DateTime(), server_default=sa.text("CURRENT_TIMESTAMP"), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("delete_audit_log_pkey")),
    )
    with op.batch_alter_table("delete_audit_logs", schema=None) as batch_op:
        batch_op.create_index(
            batch_op.f("delete_audit_log_tenant_time_idx"), ["tenant_id", "deleted_at"], unique=False
        )
        batch_op.create_index(
            batch_op.f("delete_audit_log_operator_time_idx"), ["operator_id", "deleted_at"], unique=False
        )
        batch_op.create_index(batch_op.f("delete_audit_log_file_idx"), ["file_id"], unique=False)
        batch_op.create_index(batch_op.f("delete_audit_log_batch_idx"), ["batch_id"], unique=False)
        batch_op.create_index(
            batch_op.f("delete_audit_log_menu_time_idx"), ["menu_code", "deleted_at"], unique=False
        )


def downgrade():
    op.drop_table("delete_audit_logs")
