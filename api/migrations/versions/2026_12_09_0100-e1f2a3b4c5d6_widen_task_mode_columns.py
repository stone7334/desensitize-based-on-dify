"""widen detection/masking task ``mode`` columns

Revision ID: e1f2a3b4c5d6
Revises: d0e1f2a3b4c5
Create Date: 2026-12-09 01:00:00.000000

PII mode values can now carry a provider id and model name, e.g.
``ol:langgenius/ollama/ollama:MemPrivacy-4B-RL`` (47 chars) or
``oc:langgenius/openai_api_compatible/openai_api_compatible:<model>``, which
overflowed the original ``varchar(20)`` columns when a detection or masking
task was created. Widening to 256 matches ``code_dictionary.code_name``.

``batch_alter_table`` keeps this portable across PostgreSQL, MySQL and SQLite
(test databases). Existing rows are unaffected.
"""
import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "e1f2a3b4c5d6"
down_revision = "d0e1f2a3b4c5"
branch_labels = None
depends_on = None

_TABLES = ("datasets_detection_tasks", "datasets_doc_masking_tasks")


def upgrade():
    for table in _TABLES:
        with op.batch_alter_table(table, schema=None) as batch_op:
            batch_op.alter_column(
                "mode",
                existing_type=sa.String(length=20),
                type_=sa.String(length=256),
                existing_nullable=False,
            )


def downgrade():
    # Rows holding provider-qualified modes would not fit after shrinking; they
    # must be truncated/removed manually before running this downgrade.
    for table in _TABLES:
        with op.batch_alter_table(table, schema=None) as batch_op:
            batch_op.alter_column(
                "mode",
                existing_type=sa.String(length=256),
                type_=sa.String(length=20),
                existing_nullable=False,
            )
