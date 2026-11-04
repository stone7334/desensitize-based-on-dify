"""insert missing memprivacy_scope_types seed rows

Revision ID: ik001103add02
Revises: ik001103add01
Create Date: 2026-11-03 00:10:00.000000

The factory seed list in ``e7b2c9d4f1a8_add_memprivacy_scope_types.py``
grew to 28 rows over time, but databases initialised from an earlier
revision are missing four of them (P205, P206, P302, P308). This
migration inserts those rows (idempotently, only when absent) with the
same factory values and their GB/T 42460 identifier_kind.

Reference: the seed list + GB/T 42460 mapping in
add-gbt-deidentification-grading spec section 2.1.
"""
import sqlalchemy as sa
from alembic import op
from libs.uuid_utils import uuidv7

# revision identifiers, used by Alembic.
revision = "ik001103add02"
down_revision = "ik001103add01"
branch_labels = None
depends_on = None

# (code, level, label_en, label_zh, group, rule, aliases, sort_order, identifier_kind)
_MISSING_TYPES = [
    ("P302", "PL3", "Financial Account", "金融账户", "金融类",
     "银行卡号、开户行/卡种/有效期等卡面信息", "Financial Account,Bank Card", 10, "direct"),
    ("P308", "PL3", "Biometrics", "生物特征", "生物特征",
     "人脸、指纹、声纹、虹膜", "Biometrics", 16, "direct"),
    ("P205", "PL2", "Account ID/Username", "账号", "网络标识",
     "登录账号名、平台 UID、设备账号名",
     "Account ID/Username,Account ID,Username,Account Username", 24, "direct"),
    ("P206", "PL2", "Network Identifier", "网络标识", "网络标识",
     "IP、设备 ID、UserAgent、个人主页链接、可复用 Cookie",
     "Network Identifier,IP Address,Device ID,Device Identifier,UserAgent", 25, "direct"),
]


def upgrade() -> None:
    conn = op.get_bind()
    for code, level, label_en, label_zh, group, rule, aliases, order, kind in _MISSING_TYPES:
        conn.execute(
            sa.text(
                "INSERT INTO memprivacy_scope_types "
                "(id, code, privacy_level, label_en, label_zh, group_name, rule, aliases, "
                " identifier_kind, is_builtin, sort_order, enabled, created_at, updated_at) "
                "SELECT :id, :code, :level, :label_en, :label_zh, :group, :rule, :aliases, "
                " :kind, :builtin, :order, :enabled, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP "
                "WHERE NOT EXISTS (SELECT 1 FROM memprivacy_scope_types WHERE code = :code)"
            ),
            {
                "id": str(uuidv7()),
                "code": code,
                "level": level,
                "label_en": label_en,
                "label_zh": label_zh,
                "group": group,
                "rule": rule,
                "aliases": aliases,
                "kind": kind,
                "builtin": True,
                "order": order,
                "enabled": True,
            },
        )


def downgrade() -> None:
    # Only delete the rows we inserted; leave any pre-existing rows alone.
    conn = op.get_bind()
    for code, *_ in _MISSING_TYPES:
        conn.execute(
            sa.text(
                "DELETE FROM memprivacy_scope_types WHERE code = :code AND is_builtin = true"
            ),
            {"code": code},
        )
