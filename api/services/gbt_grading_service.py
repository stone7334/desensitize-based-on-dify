"""GB/T 42460-2023 个人信息去标识化效果评估 — 核心计算服务。

实现标准 6.2（定性）与 6.3 + 附录 D（定量）的完整计算链路，输出可供前端
渲染的 trace。所有查表常量见 :mod:`services.gbt_constants`；术语与公式以
官方原文 ``GBT-42460-2023-个人信息去标识化效果评估指南.docx`` 为准。

本模块只读，不写库；实体来源复用 :mod:`services.file_grading_service`。
"""
from __future__ import annotations

import operator
from collections.abc import Iterable
from datetime import datetime
from typing import Any, TypedDict

from sqlalchemy import select

from extensions.ext_database import db
from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context
from models.file_grading import FileGradingRecord
from services.file_grading_service import (
    _entity_sample_text,
    _mask_sample,
    collect_entities_with_source,
)
from services.gbt_constants import (
    BREACH_PROBABILITY,
    INTERNAL_ATTACK_PROBABILITY,
    TAU_BY_SHARING_TYPE,
)

# ---------------------------------------------------------------------------
# 数据契约（TypedDict，与 spec 4.2 响应字段对应）
# ---------------------------------------------------------------------------


class GbtEnvironment(TypedDict):
    """页面可调的 8 个环境参数，默认值取标准示例。"""

    sharing_type: str          # public / controlled / enclave
    risk_control: str          # high / mid / low
    motivation_ability: str    # high / mid / low
    breach_capability: str     # high / mid / low
    population_ratio: float    # p，熟人概率公式输入
    acquaintance_count: int    # m，熟人概率公式输入
    acceptable_threshold: float  # 可接受风险阈值
    age_band: int              # 年龄泛化区间（暂未启用年龄归一化）


# 环境参数默认值（取标准附录 D.2 示例）。定级快照（一键全库定级 / 选中定级）
# 与实时列表的 GB/T 等级均按该默认环境计算；trace 页面允许用户调整后实时重算。
DEFAULT_GBT_ENV: GbtEnvironment = {
    "sharing_type": "enclave",
    "risk_control": "high",
    "motivation_ability": "mid",
    "breach_capability": "high",
    "population_ratio": 0.00108,
    "acquaintance_count": 150,
    "acceptable_threshold": 0.05,
    "age_band": 5,
}


class GbtInventoryItem(TypedDict):
    code: str
    label: str
    group: str
    count: int
    sample: str
    kind: str          # direct / quasi / non_identifier


class GbtRecord(TypedDict):
    record_id: str
    label: str
    quasi_values: dict[str, str]


class GbtClass(TypedDict):
    quasi_signature: dict[str, str]
    size: int
    theta: float
    record_ids: list[str]


class GbtTraceStep(TypedDict):
    clause: str
    input: str
    formula: str
    output: str
    status: str        # done / skipped / branch


# ---------------------------------------------------------------------------
# 内部辅助
# ---------------------------------------------------------------------------

def _round4(value: float) -> float:
    """四舍五入到 4 位小数，与 spec 字段约束一致。"""
    return round(float(value), 4)


def _entity_code(entity: dict[str, Any]) -> str:
    return str(entity.get("code") or "").strip().upper()


def _grade_suggestion(gb_level: int) -> str:
    """按 GB/T 等级给出处置建议（简短提示）。"""
    return {
        1: "存在直接标识符，重标识风险极高，需在共享前消除直接标识符后重新评估。",
        2: "准标识符重标识风险不低于可接受阈值，建议增强去标识化措施（泛化、抑制、加密等）。",
        3: "准标识符重标识风险低于可接受阈值，可在受控环境下共享，仍需监控。",
        4: "不含标识符，可直接共享。",
    }.get(gb_level, "")


# ---------------------------------------------------------------------------
# 6.2 定性评估 — 标识符清单
# ---------------------------------------------------------------------------


def build_scope_inventory(
    entities: list[dict[str, Any]],
    scope_types: list[dict[str, Any]],
) -> dict[str, Any]:
    """按 ``identifier_kind`` 将实体归类为直接 / 准 / 非标识符三组。

    ``excluded_disabled`` 始终为空：MemPrivacy 检测阶段已按 ``enabled_codes``
    过滤，存库实体均为已启用检测项，不存在"未选中但命中"的情况。

    Returns:
        ``total_entities``、``used_entities``（直接+准）、``direct``、``quasi``、
        ``non_identifier``、``excluded_disabled``、``has_any_identifier``、
        ``has_direct_identifier``。
    """
    scope_by_code: dict[str, dict[str, Any]] = {
        str(t.get("code") or "").upper(): t for t in scope_types
    }

    buckets: dict[str, list[dict[str, Any]]] = {
        "direct": [],
        "quasi": [],
        "non_identifier": [],
    }

    for entity in entities:
        code = _entity_code(entity)
        scope = scope_by_code.get(code)
        kind = str(scope.get("identifier_kind") or "") if scope else ""
        if scope:
            label = str(scope.get("label_zh") or entity.get("entity_type") or code)
        else:
            label = str(entity.get("entity_type") or code)
        group = str(scope.get("group") or "") if scope else ""
        raw = _entity_sample_text(entity)
        sample = _mask_sample(raw) if raw else ""

        bucket_kind = kind if kind in ("direct", "quasi") else "non_identifier"
        buckets[bucket_kind].append(
            {
                "code": code,
                "label": label,
                "group": group,
                "sample": sample,
                "kind": bucket_kind,
            }
        )

    def _aggregate(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        grouped: dict[str, dict[str, Any]] = {}
        for it in items:
            key = it["code"] or it["label"]
            if key not in grouped:
                grouped[key] = {**it, "count": 0}
            grouped[key]["count"] += 1
            if not grouped[key]["sample"] and it["sample"]:
                grouped[key]["sample"] = it["sample"]
        return list(grouped.values())

    direct = _aggregate(buckets["direct"])
    quasi = _aggregate(buckets["quasi"])
    non_identifier = _aggregate(buckets["non_identifier"])

    used = sum(d["count"] for d in direct) + sum(q["count"] for q in quasi)

    return {
        "total_entities": len(entities),
        "used_entities": used,
        "direct": direct,
        "quasi": quasi,
        "non_identifier": non_identifier,
        "excluded_disabled": [],
        "has_any_identifier": bool(direct or quasi),
        "has_direct_identifier": bool(direct),
    }


# ---------------------------------------------------------------------------
# 6.3 定量评估 — 记录、等价类、数据集风险
# ---------------------------------------------------------------------------


def build_records(
    entities: list[dict[str, Any]],
    quasi_codes: set[str],
) -> list[GbtRecord]:
    """按 ``location`` 将准标识符实体聚合成记录行。

    分组键：
    * 表格文件（xlsx/csv）：``(sheet_index, row)`` → 一行记录
    * 段落文件（txt/docx/pptx/html）：``paragraph_index`` → 一段记录
    * 无位置信息：全部归入"整文件"单条记录

    每条记录收集其准标识符取值（code → 原始值，供等价类分组使用）。
    """
    records: dict[str, GbtRecord] = {}

    for entity in entities:
        code = _entity_code(entity)
        if code not in quasi_codes:
            continue
        loc = entity.get("location") or {}
        if isinstance(loc, dict) and "sheet_index" in loc and "row" in loc:
            key = f"sheet{loc['sheet_index']}_row{loc['row']}"
            label = f"Sheet {loc['sheet_index']} · 行 {loc['row']}"
        elif isinstance(loc, dict) and "paragraph_index" in loc:
            key = f"para_{loc['paragraph_index']}"
            label = f"段落 {loc['paragraph_index']}"
        else:
            key = "__whole_file__"
            label = "整文件"

        if key not in records:
            records[key] = {"record_id": key, "label": label, "quasi_values": {}}
        raw = _entity_sample_text(entity)
        if raw:
            records[key]["quasi_values"][code] = raw

    return list(records.values())


def build_equivalence_classes(
    records: list[GbtRecord],
    age_band: int = 5,
) -> list[GbtClass]:
    """按准标识符取值组合划分等价类，计算 ``θ_j = 1 / f_j``。

    注：年龄类数值按 N 岁区间泛化的逻辑暂未实现（需求搁置），当前准标识符
    取值直接用于分组。
    """
    del age_band  # 年龄归一化暂未启用

    groups: dict[tuple[tuple[str, str], ...], GbtClass] = {}
    for rec in records:
        sig = tuple(sorted(rec["quasi_values"].items()))
        if sig not in groups:
            groups[sig] = {
                "quasi_signature": dict(sig),
                "size": 0,
                "theta": 0.0,
                "record_ids": [],
            }
        groups[sig]["size"] += 1
        groups[sig]["record_ids"].append(rec["record_id"])

    classes: list[GbtClass] = []
    for cls in groups.values():
        f = cls["size"]
        cls["theta"] = _round4(1.0 / f) if f > 0 else 0.0
        classes.append(cls)
    return classes


def compute_dataset_risk(classes: list[GbtClass]) -> dict[str, float]:
    """``R_b = max(θ_j)``，``R_c = (1/|J|) Σ θ_j``。"""
    if not classes:
        return {"rb": 0.0, "rc": 0.0}
    thetas = [c["theta"] for c in classes]
    return {
        "rb": _round4(max(thetas)),
        "rc": _round4(sum(thetas) / len(thetas)),
    }


# ---------------------------------------------------------------------------
# 附录 D.1.4 — 环境攻击概率
# ---------------------------------------------------------------------------


def compute_environment_probability(env: GbtEnvironment) -> dict[str, Any]:
    """计算内部攻击 / 熟人 / 泄露三种概率，取最大值为 ``pr(context)``。

    * 内部故意攻击：查表 D.1（风险减缓水平 × 动机与能力）
    * 熟人概率：``p_r = 1 - (1 - p)^m``
    * 数据泄露：高 0.14 / 中 0.27 / 低 0.55
    * 完全公开共享：``pr(context) = 1``
    """
    sharing = env.get("sharing_type", "enclave")
    risk_control = env.get("risk_control", "high")
    motivation = env.get("motivation_ability", "mid")
    breach_cap = env.get("breach_capability", "high")
    p = float(env.get("population_ratio", 0.00108))
    m = int(env.get("acquaintance_count", 150))

    internal = INTERNAL_ATTACK_PROBABILITY.get(risk_control, {}).get(motivation, 0.0)
    acquaintance = 1.0 - (1.0 - p) ** m
    breach = BREACH_PROBABILITY.get(breach_cap, 0.27)

    if sharing == "public":
        pr_context = 1.0
        pr_source = "完全公开共享"
    else:
        candidates = [
            ("内部故意攻击", internal),
            ("熟人概率", acquaintance),
            ("数据泄露", breach),
        ]
        pr_source, pr_context = max(candidates, key=operator.itemgetter(1))

    return {
        "internal_attack_probability": _round4(internal),
        "acquaintance_probability": _round4(acquaintance),
        "breach_probability": _round4(breach),
        "pr_context": _round4(pr_context),
        "pr_source": pr_source,
    }


# ---------------------------------------------------------------------------
# 附录 D.1.5 — 总体风险与等级
# ---------------------------------------------------------------------------


def compute_total_risk(
    classes: list[GbtClass],
    dataset_risk: dict[str, float],
    env_prob: dict[str, Any],
    env: GbtEnvironment,
) -> dict[str, float]:
    """计算 ``R_a``（门限风险）与总体风险 ``R``。

    * ``τ``：完全公开 1/20、受控公开 1/5、领地公开 1/3
    * ``R_a = (1/|J|) Σ I(θ_j > τ)``
    * ``R_a ≠ 0 → R = 1``
    * ``R_a = 0`` 且完全公开 → ``R = R_b × pr(context)``
    * ``R_a = 0`` 且受控/领地 → ``R = R_c × pr(context)``
    """
    sharing = env.get("sharing_type", "enclave")
    tau = TAU_BY_SHARING_TYPE.get(sharing, 1 / 3)

    j = len(classes)
    if j == 0:
        ra = 0.0
    else:
        ra = sum(1 for c in classes if c["theta"] > tau) / j

    pr = env_prob.get("pr_context", 0.0)
    rb = dataset_risk.get("rb", 0.0)
    rc = dataset_risk.get("rc", 0.0)

    if ra != 0:
        r = 1.0
    elif sharing == "public":
        r = rb * pr
    else:
        r = rc * pr

    return {
        "ra": _round4(ra),
        "r": _round4(r),
        "tau": _round4(tau),
    }


# ---------------------------------------------------------------------------
# 轻量等级计算（供定级快照 / 实时列表复用）
# ---------------------------------------------------------------------------


def compute_gb_level_for_entities(
    entities: list[dict[str, Any]],
    scope_types: list[dict[str, Any]] | None = None,
    env: GbtEnvironment | None = None,
) -> int:
    """按 GB/T 42460-2023 对一组实体定级，返回 1~4 级。

    * 无标识符 → 4级
    * 含直接标识符 → 1级
    * 仅准标识符 → 定量评估，``R < 可接受阈值`` → 3级，否则 2级

    ``scope_types`` 可传入缓存的分类快照，避免批量定级时逐文件查库；
    缺省时实时调用 :func:`load_memprivacy_scope_context`。``env`` 缺省
    使用 :data:`DEFAULT_GBT_ENV`。
    """
    if scope_types is None:
        scope_ctx = load_memprivacy_scope_context()
        scope_types = list(scope_ctx.types)
    env = env or DEFAULT_GBT_ENV

    inventory = build_scope_inventory(entities, scope_types)
    if not inventory["has_any_identifier"]:
        return 4
    if inventory["has_direct_identifier"]:
        return 1

    quasi_codes = {q["code"] for q in inventory["quasi"]}
    records = build_records(entities, quasi_codes)
    classes = build_equivalence_classes(records, env.get("age_band", 5)) if records else []
    dataset_risk = compute_dataset_risk(classes)
    env_prob = compute_environment_probability(env)
    total = compute_total_risk(classes, dataset_risk, env_prob, env)

    threshold = float(env.get("acceptable_threshold", 0.05))
    return 3 if total["r"] < threshold else 2


# ---------------------------------------------------------------------------
# 组装完整 trace
# ---------------------------------------------------------------------------


def build_gbt_trace(
    tenant_id: str,
    dataset_id: str,
    record_id: str,
    environment: GbtEnvironment,
) -> dict[str, Any] | None:
    """组装完整评估 trace；记录不存在时返回 ``None``。

    计算链路：
    1. 取 FileGradingRecord → file_path
    2. collect_entities_with_source（masking → detection）
    3. load_memprivacy_scope_context → scope_types
    4. build_scope_inventory（定性）
    5. 定性分支：无标识符→4级；含直接→1级；仅准→继续定量
    6. build_records → build_equivalence_classes → compute_dataset_risk
    7. compute_environment_probability → compute_total_risk
    8. R < 阈值 → 3级，否则 2级
    """
    record = db.session.scalar(
        select(FileGradingRecord).where(
            FileGradingRecord.id == record_id,
            FileGradingRecord.tenant_id == tenant_id,
            FileGradingRecord.dataset_id == dataset_id,
        )
    )
    if record is None:
        return None

    # --- 实体 + scope ---
    entities, data_source, data_timestamp = collect_entities_with_source(
        tenant_id, dataset_id, record.file_path
    )
    scope_ctx = load_memprivacy_scope_context()
    scope_types: list[dict[str, Any]] = scope_ctx.types

    # --- 6.2 定性评估 ---
    inventory = build_scope_inventory(entities, scope_types)

    if not inventory["has_any_identifier"]:
        qualitative = {"decision": "level4", "reason": "数据集中不含任何标识符（附录 A/B 均无命中）"}
        gb_level = 4
    elif inventory["has_direct_identifier"]:
        qualitative = {"decision": "level1", "reason": "数据集中包含直接标识符（附录 A 命中）"}
        gb_level = 1
    else:
        qualitative = {"decision": "continue", "reason": "仅含准标识符（附录 B 命中），进入定量评估"}
        gb_level = None

    # --- 6.3 定量评估（仅准标识符时需要） ---
    quasi_codes = {q["code"] for q in inventory["quasi"]}
    records = build_records(entities, quasi_codes) if quasi_codes else []
    classes = build_equivalence_classes(records, environment.get("age_band", 5)) if records else []
    dataset_risk = compute_dataset_risk(classes)
    env_prob = compute_environment_probability(environment)
    total = compute_total_risk(classes, dataset_risk, env_prob, environment)

    if gb_level is None:
        threshold = float(environment.get("acceptable_threshold", 0.05))
        if total["r"] < threshold:
            gb_level = 3
        else:
            gb_level = 2

    # --- 计算过程时间轴 ---
    steps = _build_steps(inventory, qualitative, classes, dataset_risk, env_prob, total, gb_level, environment)

    # --- 结论 ---
    if gb_level in (1, 4):
        level_reason = qualitative["reason"]
    else:
        threshold = float(environment.get("acceptable_threshold", 0.05))
        cmp_op = "<" if gb_level == 3 else "≥"
        level_reason = (
            f"准标识符重标识风险 R={total['r']} {cmp_op} 可接受阈值 {threshold}"
        )

    conclusion = {
        "gb_level": gb_level,
        "level_reason": level_reason,
        "suggestion": _grade_suggestion(gb_level),
        "standard_refs": ["GB/T 42460-2023", "GB/T 35273", "GB/T 37964"],
    }

    return {
        "file": {
            "record_id": str(record.id),
            "file_name": record.file_name,
            "file_path": record.file_path,
            "ext": record.ext,
            "detected_at": data_timestamp.isoformat() if data_timestamp else None,
            "graded_at": datetime.now().isoformat(),
            "report_no": record.report_no,
            "entity_count": len(entities),
        },
        "scope": {
            "total_selected": len(scope_ctx.enabled_codes),
            "selected": [
                {
                    "code": t["code"],
                    "label": t["label_zh"],
                    "group": t.get("group") or "",
                    "privacy_level": t["privacy_level"],
                    "identifier_kind": t.get("identifier_kind"),
                    "enabled": t.get("enabled", True),
                }
                for t in scope_types
                if t.get("enabled")
            ],
            "unselected_hit_types": [],
        },
        "preparation": {
            "dataset_id": dataset_id,
            "evaluated_at": datetime.now().isoformat(),
            "basis": ["GB/T 42460-2023", "GB/T 35273", "GB/T 37964"],
            "environment": environment,
            "internal_attack_probability": env_prob["internal_attack_probability"],
            "acquaintance_probability": env_prob["acquaintance_probability"],
            "breach_probability": env_prob["breach_probability"],
            "pr_context": env_prob["pr_context"],
            "pr_source": env_prob["pr_source"],
            "tau": total["tau"],
        },
        "inventory": inventory,
        "qualitative": qualitative,
        "records": records,
        "classes": classes,
        "quantitative": {
            "rb": dataset_risk["rb"],
            "rc": dataset_risk["rc"],
            "ra": total["ra"],
            "r": total["r"],
            "tau": total["tau"],
        } if inventory["has_any_identifier"] and not inventory["has_direct_identifier"] else None,
        "conclusion": conclusion,
        "steps": steps,
    }


def _build_steps(
    inventory: dict[str, Any],
    qualitative: dict[str, str],
    classes: list[GbtClass],
    dataset_risk: dict[str, float],
    env_prob: dict[str, Any],
    total: dict[str, float],
    gb_level: int,
    env: GbtEnvironment,
) -> list[GbtTraceStep]:
    """构造 9 步计算时间轴，供审计与复现。"""
    direct_cnt = len(inventory["direct"])
    quasi_cnt = len(inventory["quasi"])
    steps: list[GbtTraceStep] = [
        {
            "clause": "6.2 a)",
            "input": f"实体 {inventory['total_entities']} 个",
            "formula": "按 identifier_kind 归类",
            "output": f"直接 {direct_cnt} 项，准 {quasi_cnt} 项",
            "status": "done",
        },
    ]

    # 定性分支
    if not inventory["has_any_identifier"]:
        steps.append({
            "clause": "6.2 b/c",
            "input": "无标识符",
            "formula": "不含任何标识符 → 4 级",
            "output": "4 级",
            "status": "branch",
        })
        return steps

    if inventory["has_direct_identifier"]:
        steps.append({
            "clause": "6.2 b/c",
            "input": f"含直接标识符 {direct_cnt} 项",
            "formula": "含直接标识符 → 1 级",
            "output": "1 级",
            "status": "branch",
        })
        return steps

    # 仅准标识符 → 定量
    steps.append({
        "clause": "6.2 b/c",
        "input": f"仅准标识符 {quasi_cnt} 项",
        "formula": "仅准标识符 → 进入定量评估",
        "output": "继续",
        "status": "branch",
    })
    steps.append({
        "clause": "D.1.2",
        "input": f"{len(inventory['quasi'])} 个准标识符",
        "formula": "按 location 聚合记录行",
        "output": f"{len(classes)} 个等价类（{_record_count(classes)} 条记录）",
        "status": "done",
    })
    thetas = ", ".join(f"{c['theta']}" for c in classes) or "0"
    steps.append({
        "clause": "D.1.3",
        "input": f"等价类 {len(classes)} 个",
        "formula": f"Rb=max(θ), Rc=Σθ/|J|, θ=[{thetas}]",
        "output": f"Rb={dataset_risk['rb']}, Rc={dataset_risk['rc']}",
        "status": "done",
    })
    steps.append({
        "clause": "D.1.4",
        "input": f"sharing={env.get('sharing_type')}, risk_control={env.get('risk_control')}, "
                 f"motivation={env.get('motivation_ability')}, breach={env.get('breach_capability')}",
        "formula": "查表D.1 / 1-(1-p)^m / 泄露概率，取最大",
        "output": f"pr(context)={env_prob['pr_context']}（{env_prob['pr_source']}）",
        "status": "done",
    })
    steps.append({
        "clause": "D.1.5",
        "input": f"τ={total['tau']}, |J|={len(classes)}",
        "formula": "Ra=(1/|J|)ΣI(θ>τ); Ra≠0→R=1; 否则 R=Rb/Rc×pr",
        "output": f"Ra={total['ra']}, R={total['r']}",
        "status": "done",
    })
    steps.append({
        "clause": "6.4",
        "input": f"R={total['r']}, 阈值={env.get('acceptable_threshold')}",
        "formula": "R<阈值→3级，否则2级",
        "output": f"{gb_level} 级",
        "status": "done",
    })
    return steps


def _record_count(classes: Iterable[GbtClass]) -> int:
    return sum(c["size"] for c in classes)
