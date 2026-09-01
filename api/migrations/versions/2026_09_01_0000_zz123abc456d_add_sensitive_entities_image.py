"""add sensitive_entities_image to document_segments

Revision ID: zz123abc456d
Revises: f0a1b2c3d4e5
Create Date: 2026-09-01 00:00:00.000000

Adds a ``sensitive_entities_image`` JSON column to the
``document_segments`` table. This column stores sensitive-entity detection
results produced by the Qwen2-VL-2B vision-language model, which runs as an
optional second pass **in addition to** the active text-mode detector (RaNER /
MemPrivacy-4B / MemPrivacy-1.7B). Unlike the text-mode columns, this one is
populated whenever the segment content contains markdown image references
and the image-detection toggle is enabled — independent of which text-mode
PII mode is currently selected.

Entity schema is an extension of the text-mode schema, with ``image_url``
(required — which image the entity came from) and ``image_bbox`` (optional
bounding box, normalized to 0-1000):

    {
      "entity_text": "340824199509295619",
      "entity_type": "身份证号",
      "start": -1,           // no text offset; signals "image entity"
      "end": -1,
      "prob": 0.98,
      "source": "qwen2-vl",
      "image_url": "http://.../files/xxx/file-preview",
      "image_bbox": [120, 340, 680, 400]   // null if model didn't return coords
    }

Also seeds two ``code_dictionary`` rows so the toggle and Ollama config are
usable immediately after migration (no manual SQL):

    code_type = "imgdetect"     → code_name = "false" (opt-in)
    code_type = "qwen2vlmodel"  → code_name = model name
                                   (Ollama URL is hard-coded in
                                   qwen_vl_infer._DEFAULT_OLLAMA_URL —
                                   code_dictionary has no column long
                                   enough for a URL)

Cross-dialect notes:
- Column type is ``sa.JSON`` / postgresql JSONB (nullable).
- Existing rows are unaffected; segments without images remain NULL.
"""
import uuid

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision = 'zz123abc456d'
down_revision = 'f0a1b2c3d4e5'
branch_labels = None
depends_on = None


def _json_type(conn):
    if conn.dialect.name == "postgresql":
        return postgresql.JSONB(astext_type=sa.Text())
    return sa.JSON()


def upgrade():
    conn = op.get_bind()

    # ---- 1. Add sensitive_entities_image column ------------------------------
    with op.batch_alter_table('document_segments', schema=None) as batch_op:
        batch_op.add_column(sa.Column('sensitive_entities_image', _json_type(conn), nullable=True))

    # ---- 2. Seed code_dictionary rows (idempotent) ---------------------------
    # NOTE: code_dictionary has strict length limits:
    #   code_type / code_level1 / code_level2 = varchar(20)
    #   type_name = varchar(30), code_name = varchar(256)
    # Long values (Ollama URL) are NOT seeded here — they default to
    # localhost:11434 in qwen_vl_infer._DEFAULT_OLLAMA_URL and can be
    # overridden via ``code_name`` field of the qwen2vlmodel row
    # (model name is short enough).
    seed_rows = [
        # Image detection toggle — OFF by default so existing deployments
        # behave identically until an admin opts in via the frontend switch.
        {
            "id": str(uuid.uuid4()),
            "code_type": "imgdetect",
            "type_name": "图片检测开关",
            "code_level1": "0",
            "code_name": "false",
            "code_level2": None,
            "enabled": True,
            "sort_order": 0,
        },
        # Qwen2-VL Ollama connection — model name is stored here; Ollama
        # URL defaults to localhost:11434 in the Python module.
        {
            "id": str(uuid.uuid4()),
            "code_type": "qwen2vlmodel",
            "type_name": "Qwen2-VL模型",
            "code_level1": "0",
            "code_name": "qwen2-vl-2b-f16",
            "code_level2": None,
            "enabled": True,
            "sort_order": 0,
        },
    ]

    table = sa.Table("code_dictionary", sa.MetaData(), autoload_with=conn)
    for row in seed_rows:
        existing = conn.execute(
            sa.select(table).where(table.c.code_type == row["code_type"])
        ).first()
        if not existing:
            conn.execute(sa.insert(table).values(row))


def downgrade():
    conn = op.get_bind()

    with op.batch_alter_table('document_segments', schema=None) as batch_op:
        batch_op.drop_column('sensitive_entities_image')

    # Remove seeded code_dictionary rows.
    table = sa.Table("code_dictionary", sa.MetaData(), autoload_with=conn)
    conn.execute(
        sa.delete(table).where(table.c.code_type.in_(["imgdetect", "qwen2vlmodel"]))
    )
