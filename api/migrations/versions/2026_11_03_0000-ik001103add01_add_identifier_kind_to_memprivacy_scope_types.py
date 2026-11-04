"""add identifier_kind to memprivacy_scope_types

Revision ID: ik001103add01
Revises: a7b8c9d0e1f2
Create Date: 2026-11-03 00:00:00.000000

Adds an ``identifier_kind`` column to ``memprivacy_scope_types`` so the
GB/T 42460 de-identification grading feature knows which sensitive types
are direct identifiers (附录 A), which are quasi identifiers (附录 B),
and which are not identifiers at all (NULL — e.g. security credentials,
communication content).

Backfills the 28 factory types from the GB/T 42460 mapping defined in the
add-gbt-deidentification-grading spec. Custom (C0xx) rows keep NULL; the
settings UI lets admins set it per row.

Cross-dialect: uses ``op.add_column`` + a per-code UPDATE, works on both
PostgreSQL and MySQL without importing ORM models.
"""
import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "ik001103add01"
down_revision = "a7b8c9d0e1f2"
branch_labels = None
depends_on = None

# GB/T 42460 identifier-category mapping for the 28 factory types.
# Codes not listed here (custom C0xx) keep NULL = not an identifier.
# Reference: spec add-gbt-deidentification-grading section 2.1 +
#   GBT-42460-2023 个人信息去标识化效果评估指南.docx 附录 A/B.
_IDENTIFIER_KIND = {
    # 直接标识符（附录 A）
    "P201": "direct",  # 人名 — 附录 A a) 姓名
    "P202": "direct",  # 手机号码 — 附录 A g) 电话号码
    "P203": "direct",  # 邮箱 — 附录 A f) 电子邮件地址
    "P204": "direct",  # 详细地址 — 附录 A e) 详细住址
    "P205": "direct",  # 账号 — 附录 A q) 账号、证书号或许可证号
    "P206": "direct",  # 网络标识 — 附录 A n)/r) 设备标识符、IP 地址
    "P301": "direct",  # 身份证号 — 附录 A b) 公民身份号码
    "P302": "direct",  # 金融账户 — 附录 A i) 银行账户
    "P306": "direct",  # 精确位置 — 附录 A e) 详细住址（坐标从严处理）
    "P308": "direct",  # 生物特征 — 附录 A o) p) 生物识别码、全脸图像
    "P310": "direct",  # 敏感身份 — 附录 A b) k) l) 证件类身份标识
    # 准标识符（附录 B）
    "P207": "quasi",  # 身份背景 — 附录 B a) b) e) f) j) k) l) m) o)
    "P208": "quasi",  # 关系信息 — 附录 B + 附录 D.1.4 b)2) 熟人概率
    "P303": "quasi",  # 交易记录 — 附录 B c) 事件日期、n) 总收入
    "P304": "quasi",  # 资产收入 — 附录 B n) 总收入
    "P305": "quasi",  # 医疗健康 — 附录 B c) 事件日期、l) 健康卡号码
    "P307": "quasi",  # 行程轨迹 — 附录 B c) 事件日期、d) 地理范围
    "P311": "quasi",  # 司法记录 — 附录 B c) 事件日期
    # 非标识符（NULL）：P309 通信内容、P401–P409 安全凭证类
    # 不参与 GB/T 标识度评估，保持 NULL。
}


def upgrade() -> None:
    op.add_column(
        "memprivacy_scope_types",
        sa.Column(
            "identifier_kind",
            sa.String(length=16),
            nullable=True,
            comment="GB/T 42460 identifier category: direct / quasi / NULL (not an identifier)",
        ),
    )

    # Backfill factory types by code. NULL stays NULL for everything else.
    bind = op.get_bind()
    for code, kind in _IDENTIFIER_KIND.items():
        bind.execute(
            sa.text(
                "UPDATE memprivacy_scope_types SET identifier_kind = :kind WHERE code = :code"
            ),
            {"kind": kind, "code": code},
        )


def downgrade() -> None:
    op.drop_column("memprivacy_scope_types", "identifier_kind")
