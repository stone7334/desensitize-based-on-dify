"""GB/T 42460-2023 去标识化效果评估 — 查表常量。

数值均来自官方原文 ``GBT-42460-2023-个人信息去标识化效果评估指南.docx``：

* 表 D.1 —— 内部故意重标识攻击概率（风险减缓控制水平 × 动机和能力）
* 数据泄露概率（高/中/低）
* 等价类门限 τ（按数据共享类型）

若标准后续更新，以官方原文为准并同步修改本文件。
"""
from __future__ import annotations

# 表 D.1：内部故意重标识攻击概率
# 行 = 风险减缓控制水平（risk_control），列 = 攻击动机与能力（motivation_ability）
# 取值来源：GB/T 42460-2023 附录 D 表 D.1
INTERNAL_ATTACK_PROBABILITY: dict[str, dict[str, float]] = {
    "high": {"low": 0.05, "mid": 0.10, "high": 0.20},
    "mid":  {"low": 0.20, "mid": 0.30, "high": 0.40},
    "low":  {"low": 0.40, "mid": 0.50, "high": 0.60},
}

# 数据泄露概率，按数据安全与隐私控制能力（breach_capability）
# 取值来源：GB/T 42460-2023 附录 D.1.4
BREACH_PROBABILITY: dict[str, float] = {
    "high": 0.14,
    "mid": 0.27,
    "low": 0.55,
}

# 等价类门限 τ，按数据共享类型（sharing_type）
# 取值来源：GB/T 42460-2023 附录 D.1.5
TAU_BY_SHARING_TYPE: dict[str, float] = {
    "public": 1 / 20,    # 完全公开共享
    "controlled": 1 / 5,  # 受控公开共享
    "enclave": 1 / 3,     # 领地公开共享
}
