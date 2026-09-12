"""db-driven memprivacy prompt: static sections + per-task prompt snapshot

Revision ID: c1d2e3f4a5b6
Revises: 2026_09_09_2100
Create Date: 2026-09-12 12:00:00.000000

The MemPrivacy detection prompt used to be assembled into an on-disk
``detect.txt`` which the model re-read on every call. This migration makes
the database the single runtime source:

1. adds ``code_dictionary.code_content`` (TEXT) — ``code_name`` is only
   String(256), too short for the fixed prompt sections (longest ~3k chars);
2. seeds seven ``code_type='mpstatic'`` rows holding the read-only fixed
   sections parsed from the shipped ``detect.skeleton.txt`` (the file stays
   on disk only as the seed/backup);
3. adds ``datasets_detection_tasks.prompt_snapshot`` (TEXT) — one assembled
   prompt TEMPLATE per MemPrivacy task (modes 2/3), captured at task start;
   placeholders are left intact so no dialogue content is stored.
"""

import sqlalchemy as sa
from alembic import op

from libs.uuid_utils import uuidv7

# revision identifiers, used by Alembic.
revision = "c1d2e3f4a5b6"
down_revision = "2026_09_09_2100"
branch_labels = None
depends_on = None

# (code_level1 key, Chinese display title, sort_order). The content is parsed
# from detect.skeleton.txt at migration time, so the seed is byte-identical
# to the previously shipped file.
_STATIC_SECTION_META = [
    ("role_task", "角色与任务", 10),
    ("core_principles", "核心原则", 20),
    ("pl1_negatives", "PL1 负例（不提取示例）", 60),
    ("granularity", "提取粒度原则", 70),
    ("output_format", "输出格式（JSON 契约）", 80),
    ("few_shot", "Few-shot 示例", 90),
    ("input_anchor", "输入锚点（运行时占位符）", 100),
]


def upgrade():
    # 1. Long-form payload column on the code dictionary (existing short
    #    entries leave it NULL).
    op.add_column(
        "code_dictionary",
        sa.Column("code_content", sa.Text(), nullable=True),
    )

    # 2. Seed the seven fixed prompt sections (idempotent: re-runs after a
    #    partial failure skip keys that already exist).
    from internal.memprivacy.prompt_assembler import read_static_sections

    sections = read_static_sections()

    code_dict_table = sa.table(
        "code_dictionary",
        sa.column("id", sa.String),
        sa.column("code_type", sa.String),
        sa.column("type_name", sa.String),
        sa.column("code_level1", sa.String),
        sa.column("code_name", sa.String),
        sa.column("code_content", sa.Text),
        sa.column("enabled", sa.Boolean),
        sa.column("sort_order", sa.Integer),
        # created_at/updated_at are intentionally omitted: the table's
        # server_default CURRENT_TIMESTAMP fills them (a sa.func expression
        # cannot be bound as a bulk_insert parameter value).
    )
    bind = op.get_bind()
    existing = {
        row[0]
        for row in bind.execute(
            sa.text("SELECT code_level1 FROM code_dictionary WHERE code_type = 'mpstatic'")
        ).fetchall()
    }
    rows = []
    for key, title, sort_order in _STATIC_SECTION_META:
        if key in existing:
            continue
        rows.append(
            {
                "id": str(uuidv7()),
                "code_type": "mpstatic",
                "type_name": "MemPrivacy固定段落",
                "code_level1": key,
                "code_name": title,
                "code_content": sections[key],
                "enabled": True,
                "sort_order": sort_order,
            }
        )
    if rows:
        op.bulk_insert(code_dict_table, rows)

    # 3. Per-task prompt template snapshot (NULL for RaNER / historical tasks).
    op.add_column(
        "datasets_detection_tasks",
        sa.Column("prompt_snapshot", sa.Text(), nullable=True),
    )


def downgrade():
    op.drop_column("datasets_detection_tasks", "prompt_snapshot")
    op.execute(sa.text("DELETE FROM code_dictionary WHERE code_type = 'mpstatic'"))
    op.drop_column("code_dictionary", "code_content")
