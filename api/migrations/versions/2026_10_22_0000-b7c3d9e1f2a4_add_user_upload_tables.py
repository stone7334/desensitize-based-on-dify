"""add user upload manager tables + uploadcfg code_dictionary rows

Revision ID: b7c3d9e1f2a4
Revises: f6a7b8c9d0e1
Create Date: 2026-10-22 00:00:00.000000

Creates four tables for the "文档上传管理" (document upload management)
feature and seeds five runtime-tunable limits into ``code_dictionary``
under ``code_type='uploadcfg'``:

- ``user_upload_folders``: per-user folder tree under a dataset.
- ``user_upload_files``: uploaded files, one row per object in storage.
- ``user_upload_sessions``: upload attempts (direct + chunked) powering
  the 上传清单 list page; failed sessions resume via the chunk endpoint.
- ``user_upload_chunks``: per-session uploaded piece bookkeeping.

Seeded ``code_dictionary`` rows (all ``type_name='上传管理参数'``):

| code_level1      | code_name | meaning                        |
|------------------|-----------|--------------------------------|
| DOC_SIZE         | 10        | document size cap (MB)         |
| VIDEO_SIZE       | 100       | video size cap (MB)            |
| AUDIO_SIZE       | 50        | audio size cap (MB)            |
| USER_QUOTA       | 5120      | per-user total quota (MB=5GB)  |
| CHUNK_THRESHOLD  | 16        | chunking threshold (MB)        |

Idempotency: the seed ``INSERT`` uses ``ON CONFLICT DO NOTHING`` on
PostgreSQL and a SELECT-guard elsewhere, so re-running the migration on a
database that already has the rows is safe.  Downgrade removes the rows
by ``code_type='uploadcfg'`` only — other tenants' rows are untouched.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'b7c3d9e1f2a4'
down_revision = 'f6a7b8c9d0e1'
branch_labels = None
depends_on = None


# (code_level1, code_name, sort_order)
_UPLOADCFG_ROWS = [
    ("DOC_SIZE", "10", 1),
    ("VIDEO_SIZE", "100", 2),
    ("AUDIO_SIZE", "50", 3),
    ("USER_QUOTA", "5120", 4),
    ("CHUNK_THRESHOLD", "16", 5),
]


def _seed_uploadcfg(conn):
    """Insert the five uploadcfg code_dictionary rows (idempotent)."""
    dialect = conn.dialect.name
    for code_level1, code_name, sort_order in _UPLOADCFG_ROWS:
        if dialect == "postgresql":
            conn.execute(
                sa.text(
                    """
                    INSERT INTO code_dictionary
                        (id, code_type, type_name, code_level1, code_level2,
                         code_name, code_content, enabled, sort_order,
                         created_at, updated_at)
                    VALUES
                        (uuid_generate_v4(), 'uploadcfg', '上传管理参数',
                         :code_level1, NULL, :code_name, NULL, true,
                         :sort_order, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                    ON CONFLICT (code_type, code_level1, code_level2)
                    DO NOTHING
                    """
                ),
                {"code_level1": code_level1, "code_name": code_name, "sort_order": sort_order},
            )
        else:
            # Portable fallback for dialects without ON CONFLICT: only
            # insert when no matching row exists.  NULL code_level2 must be
            # matched with IS NULL (not `= NULL`).
            exists = conn.execute(
                sa.text(
                    "SELECT 1 FROM code_dictionary WHERE code_type='uploadcfg' "
                    "AND code_level1=:code_level1 AND code_level2 IS NULL LIMIT 1"
                ),
                {"code_level1": code_level1},
            ).scalar()
            if exists:
                continue
            conn.execute(
                sa.text(
                    """
                    INSERT INTO code_dictionary
                        (id, code_type, type_name, code_level1, code_level2,
                         code_name, code_content, enabled, sort_order,
                         created_at, updated_at)
                    VALUES
                        (:id, 'uploadcfg', '上传管理参数', :code_level1, NULL,
                         :code_name, NULL, 1, :sort_order,
                         CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                    """
                ),
                {
                    "id": str(sa.func.uuid()) if dialect == "mysql" else code_level1.lower(),
                    "code_level1": code_level1,
                    "code_name": code_name,
                    "sort_order": sort_order,
                },
            )


def upgrade():
    # --- user_upload_folders ------------------------------------------------
    op.create_table(
        'user_upload_folders',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('dataset_id', postgresql.UUID(), nullable=False),
        sa.Column('owner_id', postgresql.UUID(), nullable=False),
        sa.Column('name', sa.String(length=255), nullable=False),
        sa.Column('parent_id', postgresql.UUID(), nullable=True),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='user_upload_folder_pkey'),
    )
    op.create_index('user_upload_folder_tenant_idx', 'user_upload_folders', ['tenant_id'])
    op.create_index('user_upload_folder_dataset_idx', 'user_upload_folders', ['dataset_id'])
    op.create_index('user_upload_folder_owner_idx', 'user_upload_folders', ['owner_id'])
    op.create_index('user_upload_folder_parent_idx', 'user_upload_folders', ['parent_id'])

    # --- user_upload_files --------------------------------------------------
    op.create_table(
        'user_upload_files',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('dataset_id', postgresql.UUID(), nullable=False),
        sa.Column('owner_id', postgresql.UUID(), nullable=False),
        sa.Column('original_name', sa.String(length=500), nullable=False),
        sa.Column('ext', sa.String(length=20), nullable=False),
        sa.Column('size_bytes', sa.BigInteger(), nullable=False),
        sa.Column('storage_key', sa.Text(), nullable=False),
        sa.Column('folder_id', postgresql.UUID(), nullable=True),
        sa.Column('file_hash', sa.String(length=64), nullable=True),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='user_upload_file_pkey'),
    )
    op.create_index('user_upload_file_tenant_idx', 'user_upload_files', ['tenant_id'])
    op.create_index('user_upload_file_dataset_idx', 'user_upload_files', ['dataset_id'])
    op.create_index('user_upload_file_owner_idx', 'user_upload_files', ['owner_id'])
    op.create_index('user_upload_file_folder_idx', 'user_upload_files', ['folder_id'])

    # --- user_upload_sessions -----------------------------------------------
    op.create_table(
        'user_upload_sessions',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('tenant_id', postgresql.UUID(), nullable=False),
        sa.Column('dataset_id', postgresql.UUID(), nullable=False),
        sa.Column('owner_id', postgresql.UUID(), nullable=False),
        sa.Column('original_name', sa.String(length=500), nullable=False),
        sa.Column('ext', sa.String(length=20), nullable=False),
        sa.Column('size_bytes', sa.BigInteger(), nullable=False),
        sa.Column('file_hash', sa.String(length=64), nullable=False),
        sa.Column('total_chunks', sa.Integer(), nullable=False),
        sa.Column('folder_id', postgresql.UUID(), nullable=True),
        sa.Column('status', sa.String(length=20), server_default=sa.text("'pending'"), nullable=False),
        sa.Column('uploaded_count', sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column('storage_key', sa.Text(), nullable=True),
        sa.Column('error_message', sa.Text(), nullable=True),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='user_upload_session_pkey'),
    )
    op.create_index('user_upload_session_tenant_idx', 'user_upload_sessions', ['tenant_id'])
    op.create_index('user_upload_session_dataset_idx', 'user_upload_sessions', ['dataset_id'])
    op.create_index('user_upload_session_owner_idx', 'user_upload_sessions', ['owner_id'])
    op.create_index('user_upload_session_status_idx', 'user_upload_sessions', ['status'])
    op.create_index('user_upload_session_hash_idx', 'user_upload_sessions', ['file_hash'])

    # --- user_upload_chunks -------------------------------------------------
    op.create_table(
        'user_upload_chunks',
        sa.Column('id', postgresql.UUID(), server_default=sa.text('uuid_generate_v4()'), nullable=False),
        sa.Column('session_id', postgresql.UUID(), nullable=False),
        sa.Column('chunk_index', sa.Integer(), nullable=False),
        sa.Column('chunk_size', sa.Integer(), nullable=False),
        sa.Column('chunk_key', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(), server_default=sa.func.current_timestamp(), nullable=False),
        sa.PrimaryKeyConstraint('id', name='user_upload_chunk_pkey'),
        sa.UniqueConstraint('session_id', 'chunk_index', name='uq_user_upload_chunk_session_index'),
    )
    op.create_index('user_upload_chunk_session_idx', 'user_upload_chunks', ['session_id'])

    # --- code_dictionary seed ------------------------------------------------
    _seed_uploadcfg(op.get_bind())


def downgrade():
    op.execute(sa.text("DELETE FROM code_dictionary WHERE code_type='uploadcfg'"))

    op.drop_index('user_upload_chunk_session_idx', table_name='user_upload_chunks')
    op.drop_table('user_upload_chunks')

    op.drop_index('user_upload_session_hash_idx', table_name='user_upload_sessions')
    op.drop_index('user_upload_session_status_idx', table_name='user_upload_sessions')
    op.drop_index('user_upload_session_owner_idx', table_name='user_upload_sessions')
    op.drop_index('user_upload_session_dataset_idx', table_name='user_upload_sessions')
    op.drop_index('user_upload_session_tenant_idx', table_name='user_upload_sessions')
    op.drop_table('user_upload_sessions')

    op.drop_index('user_upload_file_folder_idx', table_name='user_upload_files')
    op.drop_index('user_upload_file_owner_idx', table_name='user_upload_files')
    op.drop_index('user_upload_file_dataset_idx', table_name='user_upload_files')
    op.drop_index('user_upload_file_tenant_idx', table_name='user_upload_files')
    op.drop_table('user_upload_files')

    op.drop_index('user_upload_folder_parent_idx', table_name='user_upload_folders')
    op.drop_index('user_upload_folder_owner_idx', table_name='user_upload_folders')
    op.drop_index('user_upload_folder_dataset_idx', table_name='user_upload_folders')
    op.drop_index('user_upload_folder_tenant_idx', table_name='user_upload_folders')
    op.drop_table('user_upload_folders')
