"""add ALLOWED_EXTS row to uploadcfg code_dictionary

Stores the admin-enabled subset of processable file extensions as a
comma-separated list in ``code_name``.  Upload paths (direct + chunked)
reject any extension not in this list.  Seeded with every processable
extension enabled so existing behaviour is unchanged until an admin
unchecks types in 知识库设置 → 存储管理参数.

Revision ID: d9e5f7a8b9c0
Revises: c8d4e5f6a7b8
Create Date: 2026-10-22 02:00:00.000000

"""
import sqlalchemy as sa
from alembic import op

revision = 'd9e5f7a8b9c0'
down_revision = 'c8d4e5f6a7b8'
branch_labels = None
depends_on = None


# Default: every processable extension enabled (mirrors
# PROCESSABLE_EXTENSION_GROUPS in services/file_manager_service.py).
_DEFAULT_EXTS = (
    "aac,amr,avi,bmp,csv,doc,docx,flac,flv,htm,html,jpeg,jpg,m4a,m4v,"
    "mkv,mov,mp3,mp4,mpeg,mpg,ogg,opus,pdf,png,pptx,ts,txt,tif,tiff,"
    "wav,webm,webp,wmv,xls,xlsx"
)


def upgrade():
    conn = op.get_bind()
    dialect = conn.dialect.name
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
                     'ALLOWED_EXTS', NULL, :code_name, NULL, true,
                     6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                ON CONFLICT (code_type, code_level1, code_level2)
                DO NOTHING
                """
            ),
            {"code_name": _DEFAULT_EXTS},
        )
    else:
        exists = conn.execute(
            sa.text(
                "SELECT 1 FROM code_dictionary WHERE code_type='uploadcfg' "
                "AND code_level1='ALLOWED_EXTS' AND code_level2 IS NULL LIMIT 1"
            )
        ).scalar()
        if not exists:
            conn.execute(
                sa.text(
                    """
                    INSERT INTO code_dictionary
                        (id, code_type, type_name, code_level1, code_level2,
                         code_name, code_content, enabled, sort_order,
                         created_at, updated_at)
                    VALUES
                        (:id, 'uploadcfg', '上传管理参数', 'ALLOWED_EXTS', NULL,
                         :code_name, NULL, 1, 6,
                         CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                    """
                ),
                {"id": "allowed_exts", "code_name": _DEFAULT_EXTS},
            )


def downgrade():
    op.execute(
        sa.text(
            "DELETE FROM code_dictionary WHERE code_type='uploadcfg' "
            "AND code_level1='ALLOWED_EXTS'"
        )
    )
