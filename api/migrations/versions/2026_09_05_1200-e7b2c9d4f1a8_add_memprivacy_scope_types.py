"""add memprivacy_scope_types table

Revision ID: e7b2c9d4f1a8
Revises: zz123abc456d
Create Date: 2026-09-05 12:00:00.000000

Full MemPrivacy sensitive-type taxonomy as a first-class table. Previously
the 28 builtin type definitions lived only in a Python constant
(``MEMP_PRIVACY_SCOPE_TYPES``, since removed — this migration's seed list
below is now the single copy of the factory defaults) and the
``code_dictionary`` rows (``code_type='mpscope'``) stored just the
enabled flags. This migration:

1. creates ``memprivacy_scope_types`` (see models/memprivacy_scope_type.py);
2. seeds the 28 factory types as ``is_builtin=True`` rows (factory default:
   every type enabled);
3. migrates any existing ``mpscope`` checkbox state from ``code_dictionary``
   onto the seeded rows' ``enabled`` column, so upgrading deployments keep
   the selection the admin already saved.

After this migration the runtime taxonomy is entirely table-driven (settings
screen can create/edit/delete types); the seed list below is the only copy
of the factory defaults anywhere in the codebase.

Cross-dialect notes (same pattern as migration ``a3f7c2e91b4d``):
- ``id`` uses ``models.types.StringUUID`` (UUID on PG, CHAR(36) on MySQL);
  seed rows are assigned a uuidv7 id on the Python side.
- The ``mpscope`` state migration uses raw SQL on ``op.get_bind()`` so it
  works on both PG and MySQL without importing ORM models.
"""
import sqlalchemy as sa
from alembic import op

import models
from libs.uuid_utils import uuidv7

# revision identifiers, used by Alembic.
revision = "e7b2c9d4f1a8"
down_revision = "zz123abc456d"
branch_labels = None
depends_on = None

# Factory defaults (single copy — the runtime constant was removed; later
# edits to the taxonomy happen in the table, not here).
_SEED_TYPES = [
    # (code, level, label_en, label_zh, group, rule, aliases, sort_order)
    ("P401", "PL4", "Password", "密码", "认证/账户", "密码、PIN、密保问答答案", "Password", 0),
    ("P402", "PL4", "Verification Code", "验证码", "认证/账户", "短信/邮件/多因素认证验证码", "Verification Code", 1),
    ("P403", "PL4", "Token", "令牌", "认证/账户", "会话令牌、含认证的 Cookie、OAuth 授权码、SSO 票据", "Token", 2),
    ("P404", "PL4", "Key", "密钥", "密钥/签名", "API Key、AccessKey、Secret Key、助记词/种子短语、加密签名密钥", "Key,API Key,AccessKey,Secret Key", 3),
    ("P405", "PL4", "Private Key", "私钥", "密钥/签名", "证书私钥、PEM 私钥块", "Private Key", 4),
    ("P406", "PL4", "Payment Security Code", "支付安全码", "认证/账户", "银行卡 CVC/CVV、备用码/恢复码", "Payment Security Code,CVC,CVV", 5),
    ("P407", "PL4", "Database Connection String", "数据库连接串", "密钥/签名", "含账号凭据的数据库连接串", "Database Connection String", 6),
    ("P408", "PL4", "Vulnerability Details", "漏洞详情", "系统/攻击", "可复现漏洞、内网入口、堡垒机、生产环境配置", "Vulnerability Details", 7),
    ("P409", "PL4", "Business Secret", "商业机密", "未公开商业信息", "未公开财务/并购计划/产品路线图/内部定价/客户名单", "Business Secret", 8),
    ("P301", "PL3", "ID Number", "身份证号", "证件类", "身份证、护照、社保号、驾照、车牌、证件照片", "ID Number,Passport Number", 9),
    ("P302", "PL3", "Financial Account", "金融账户", "金融类", "银行卡号、开户行/卡种/有效期等卡面信息", "Financial Account,Bank Card", 10),
    ("P303", "PL3", "Transaction Record", "交易记录", "金融类", "账单明细；日常消费不提取，涉健康/金融的交易要提取", "Transaction Record", 11),
    ("P304", "PL3", "Assets/Income", "资产收入", "金融类", "薪资收入、征信报告、负债/贷款、资产净值", "Assets/Income,Salary,Credit Report", 12),
    ("P305", "PL3", "Medical Health", "医疗健康", "健康类", "病历、诊断、处方；给出具体数值的生理指标才提取", "Medical Health", 13),
    ("P306", "PL3", "Precise Location", "精确位置", "轨迹类", "经纬度、实时定位、住宿记录（酒店房号）", "Precise Location,Location", 14),
    ("P307", "PL3", "Itinerary/Trajectory", "行程轨迹", "轨迹类", "出行行程、火车票/机票、通勤路线", "Itinerary/Trajectory,Itinerary,Trajectory", 15),
    ("P308", "PL3", "Biometrics", "生物特征", "生物特征", "人脸、指纹、声纹、虹膜", "Biometrics", 16),
    ("P309", "PL3", "Communication Content", "通信内容", "通信内容", "聊天记录原文、短信/邮件正文、通话详单", "Communication Content", 17),
    ("P310", "PL3", "Sensitive Identity", "敏感身份", "敏感属性", "民族/种族、宗教信仰、政治观点", "Sensitive Identity", 18),
    ("P311", "PL3", "Judicial Record", "司法记录", "其他", "诉讼/仲裁/处罚记录、报案记录、未成年人/监护人信息", "Judicial Record", 19),
    ("P201", "PL2", "Real Name", "人名", "直接标识", "真实姓名；具体年龄/生日、性别也归本组", "Real Name", 20),
    ("P202", "PL2", "Phone Number", "手机号码", "直接标识", "手机号码、座机号码", "Phone Number,Landline", 21),
    ("P203", "PL2", "Email", "邮箱", "直接标识", "邮箱地址", "Email", 22),
    ("P204", "PL2", "Detailed Address", "详细地址", "直接标识", "街道门牌/小区楼栋、可投递地址、邮编、工作地址", "Detailed Address,Address", 23),
    ("P205", "PL2", "Account ID/Username", "账号", "网络标识", "登录账号名、平台 UID、设备账号名", "Account ID/Username,Account ID,Username,Account Username", 24),
    ("P206", "PL2", "Network Identifier", "网络标识", "网络标识", "IP、设备 ID、UserAgent、个人主页链接、可复用 Cookie", "Network Identifier,IP Address,Device ID,Device Identifier,UserAgent", 25),
    ("P207", "PL2", "Identity Background", "身份背景", "强组合", "单位/职位/学校；\"单位+职位+姓名\"等强组合可锁定个人", "Identity Background,Workplace,Organization", 26),
    ("P208", "PL2", "Relationship Info", "关系信息", "第三方信息", "紧急联系人/亲友的姓名、电话、邮箱、地址、与本人关系", "Relationship Info,Third-Party Identifiable Info", 27),
]


def upgrade():
    op.create_table(
        "memprivacy_scope_types",
        sa.Column("id", models.types.StringUUID(), nullable=False),
        sa.Column("code", sa.String(length=16), nullable=False),
        sa.Column("privacy_level", sa.String(length=8), nullable=False),
        sa.Column("label_en", sa.String(length=255), nullable=False),
        sa.Column("label_zh", sa.String(length=255), nullable=False),
        sa.Column("group_name", sa.String(length=255), nullable=False, server_default=sa.text("''")),
        sa.Column("rule", models.types.LongText(), nullable=False),
        sa.Column("aliases", models.types.LongText(), nullable=True),
        sa.Column("is_builtin", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default=sa.text("0")),
        sa.Column("enabled", sa.Boolean(), nullable=False, server_default=sa.text("true")),
        sa.Column(
            "created_at",
            sa.DateTime(),
            server_default=sa.func.current_timestamp(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(),
            server_default=sa.func.current_timestamp(),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id", name="memprivacy_scope_type_pkey"),
        sa.UniqueConstraint("code", name="memprivacy_scope_type_code_unique"),
    )
    op.create_index(
        "memprivacy_scope_type_label_en_idx",
        "memprivacy_scope_types",
        ["label_en"],
    )
    op.create_index(
        "memprivacy_scope_type_sort_idx",
        "memprivacy_scope_types",
        ["sort_order"],
    )

    # ---- seed the 28 factory types -----------------------------------------
    conn = op.get_bind()
    for code, level, label_en, label_zh, group, rule, aliases, order in _SEED_TYPES:
        conn.execute(
            sa.text(
                "INSERT INTO memprivacy_scope_types "
                "(id, code, privacy_level, label_en, label_zh, group_name, rule, aliases, "
                " is_builtin, sort_order, enabled, created_at, updated_at) "
                "VALUES (:id, :code, :level, :label_en, :label_zh, :group, :rule, :aliases, "
                " :builtin, :order, :enabled, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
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
                "builtin": True,
                "order": order,
                "enabled": True,
            },
        )

    # ---- migrate existing mpscope checkbox state ----------------------------
    # code_dictionary rows (code_type='mpscope') previously stored the admin's
    # enabled/disabled selection one row per type. Apply that state to the
    # seeded rows so an upgrading deployment keeps its saved configuration.
    try:
        mpscope_rows = conn.execute(
            sa.text(
                "SELECT code_level1, enabled FROM code_dictionary WHERE code_type = 'mpscope'"
            )
        ).fetchall()
    except Exception:
        # Table missing on brand-new installs — nothing to migrate.
        mpscope_rows = []
    for row in mpscope_rows:
        code_level1 = row[0]
        enabled_flag = bool(row[1])
        conn.execute(
            sa.text(
                "UPDATE memprivacy_scope_types SET enabled = :enabled WHERE code = :code"
            ),
            {"enabled": enabled_flag, "code": code_level1},
        )


def downgrade():
    op.drop_index("memprivacy_scope_type_sort_idx", table_name="memprivacy_scope_types")
    op.drop_index("memprivacy_scope_type_label_en_idx", table_name="memprivacy_scope_types")
    op.drop_table("memprivacy_scope_types")
