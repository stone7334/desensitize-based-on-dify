"""File-grading aggregation over locally-detected sensitive entities.

Purpose
-------
Powers the 文件定级 (file grading) pages.  After 本地脱敏检测
(offline batch detection) each file row in ``datasets_detection_task_files``
carries the detected entities as JSON (``sensitive_text_entities`` /
``sensitive_image_entities``).  This service aggregates those rows into:

- a per-file GB/T 42460-2023 grade (1级 highest risk … 4级 no identifier), and
- dataset-level summary statistics (grade counts, entity totals, type
  distribution).

Grading 口径
------------
As of 2026-11 the file grade uses the GB/T 42460-2023 pipeline exclusively
(:func:`services.gbt_grading_service.compute_gb_level_for_entities`, default
environment parameters):

- no identifiers at all      → ``4级``
- any direct identifier      → ``1级``
- quasi-identifiers only     → quantitative: ``R < 可接受阈值`` → ``3级`` else ``2级``

The legacy PL pipeline (PL4 / PL3-3 / PL3-2 / PL3-1 / PL2 / PL1,
``compute_file_grade``) is commented out below for reference; the database
PL columns keep their historical values and are no longer updated.

Dedup: the same ``file_path`` may have been detected by several tasks;
only the latest detection (max ``detected_at``) is graded so the page
reflects the current state of each file.

Folder scoping: the persisted-record list accepts an optional
``folder_id``; uploaded files are matched through their
``filemanager://<file_id>/<name>`` path, and files that have never been
graded are still listed (see :func:`_list_folder_rows`).
"""

import logging
import uuid
from collections import Counter
from datetime import datetime, timedelta
from typing import Any, TypedDict

from sqlalchemy import func, or_, select

from extensions.ext_database import db
from libs.datetime_utils import beijing_now
from models.detection_task import DetectionTask, DetectionTaskFile, TaskFileStatus
from models.doc_masking_task import DocMaskingTaskFile, DocMaskingTaskFileStatus
from models.file_grading import FileGradingRecord
from models.user_upload import UserUploadFile, UserUploadFolder

logger = logging.getLogger(__name__)

# --- PL 口径（已停用，仅保留注释备查；界面与快照统一使用 GB/T 1级~4级） ---
# GRADE_PL4 = "PL4"
# GRADE_PL3_3 = "PL3-3"
# GRADE_PL3_2 = "PL3-2"
# GRADE_PL3_1 = "PL3-1"
# GRADE_PL2 = "PL2"
# GRADE_PL1 = "PL1"
# ALL_GRADES = (GRADE_PL4, GRADE_PL3_3, GRADE_PL3_2, GRADE_PL3_1, GRADE_PL2, GRADE_PL1)

# GB/T 42460-2023 等级（1级最高风险 ~ 4级无标识符），用作筛选值与统计键。
GB_LEVELS = (1, 2, 3, 4)

# 文档库文件标识：``filemanager://<file_id>/<original_name>``。定级记录沿用
# 该标识保存文档库文件，因此「按目录过滤」用文件 id 前缀匹配即可。
LIBRARY_FILE_PREFIX = "filemanager://"

# --- PL3 sub-grade thresholds (PL 口径，已停用) ---
# PL3_COUNT_HIGH = 20
# PL3_COUNT_MID_MIN = 5

# Chinese entity-type fallbacks for rows without ``privacy_level``/``code``
# (RaNER / regex engines and historical data).  Mirrors
# web/.../sensitive-entity-configs.ts PL groupings.
_PL4_TYPES = {
    "密码",
    "验证码",
    "令牌",
    "密钥",
    "私钥",
    "支付安全码",
    "数据库连接串",
    "漏洞详情",
    "商业机密",
}
_PL3_TYPES = {
    "身份证号",
    "银行卡号",
    "金融账户",
    "交易记录",
    "资产收入",
    "医疗健康",
    "精确位置",
    "行程轨迹",
    "生物特征",
    "通信内容",
    "敏感身份",
    "司法记录",
}


# --- PL 口径文件定级（已停用，仅保留注释备查） ---
# class FileGradeInfo(TypedDict):
#     grade: str
#     pl4_count: int
#     pl3_count: int
#     pl2_count: int
#     entity_count: int


class GradedFileRow(TypedDict):
    id: str
    task_id: str
    file_name: str
    file_path: str
    ext: str
    file_size: int | None
    gb_level: int
    entity_count: int
    top_types: list[dict[str, Any]]
    detected_at: str | None


class TopRiskFile(TypedDict):
    id: str
    file_name: str
    file_path: str
    ext: str
    gb_level: int
    entity_count: int
    top_types: list[dict[str, Any]]


# Per-extension grade composition row for the stacked-bar chart. Level keys
# are numeric strings ("1"~"4", not valid in class-based TypedDict syntax),
# so the functional form is required.
ExtGradeRow = TypedDict(
    "ExtGradeRow",
    {
        "ext": str,
        "1": int,
        "2": int,
        "3": int,
        "4": int,
    },
)


class TrendDayRow(TypedDict):
    """One day of the 14-day grading trend, keyed by GB/T level."""

    date: str  # MM-DD
    L1: int
    L2: int
    L3: int
    L4: int


class FileGradingSummary(TypedDict):
    total_files: int
    grade_counts: dict[str, int]  # GB/T 等级 "1"~"4" → 文件数
    total_entities: int
    high_risk_ratio: int  # 1级文件占比（百分比整数）
    entity_type_distribution: list[dict[str, Any]]
    top_risk_files: list[TopRiskFile]
    ext_grade_distribution: list[ExtGradeRow]
    trend_14d: list[TrendDayRow]


def resolve_entity_level(entity: dict[str, Any]) -> str:
    """Resolve one detected entity to its privacy level (PL2/PL3/PL4).

    Resolution order: ``privacy_level`` → ``code`` prefix → Chinese type
    lookup → ``PL2`` (conservative floor: an unmapped type is treated as
    directly-identifiable rather than inflating the file's risk).
    """
    level = str(entity.get("privacy_level") or "").strip().upper()
    if level in ("PL2", "PL3", "PL4"):
        return level
    code = str(entity.get("code") or "").strip().upper()
    if code.startswith("P4"):
        return "PL4"
    if code.startswith("P3"):
        return "PL3"
    if code.startswith("P2"):
        return "PL2"
    entity_type = str(entity.get("entity_type") or "").strip()
    if entity_type in _PL4_TYPES:
        return "PL4"
    if entity_type in _PL3_TYPES:
        return "PL3"
    return "PL2"


# --- PL 口径文件定级（已停用，仅保留注释备查） ---
# 规则（"就高不就低"）：任意 PL4 → PL4；PL3 ≥ 20 → PL3-3；PL3 5~19 → PL3-2；
# PL3 1~4 → PL3-1；仅 PL2 → PL2；无命中 → PL1。
# def compute_file_grade(entities: list[dict[str, Any]]) -> FileGradeInfo:
#     """Compute the grade of one file from its detected-entity dicts."""
#     pl4 = pl3 = pl2 = 0
#     for entity in entities:
#         level = resolve_entity_level(entity)
#         if level == "PL4":
#             pl4 += 1
#         elif level == "PL3":
#             pl3 += 1
#         else:
#             pl2 += 1
#
#     if pl4 > 0:
#         grade = GRADE_PL4
#     elif pl3 >= PL3_COUNT_HIGH:
#         grade = GRADE_PL3_3
#     elif pl3 >= PL3_COUNT_MID_MIN:
#         grade = GRADE_PL3_2
#     elif pl3 > 0:
#         grade = GRADE_PL3_1
#     elif pl2 > 0:
#         grade = GRADE_PL2
#     else:
#         grade = GRADE_PL1
#
#     return FileGradeInfo(
#         grade=grade,
#         pl4_count=pl4,
#         pl3_count=pl3,
#         pl2_count=pl2,
#         entity_count=pl4 + pl3 + pl2,
#     )


def _load_scope_types() -> list[dict[str, Any]]:
    """Load the MemPrivacy scope taxonomy once for a batch GB/T grading pass."""
    from internal.memprivacy.memprivacy_infer import load_memprivacy_scope_context

    return list(load_memprivacy_scope_context().types)


def _compute_gb_level(entities: list[dict[str, Any]], scope_types: list[dict[str, Any]]) -> int:
    """GB/T 42460-2023 等级（默认环境参数）。延迟导入避免循环依赖。"""
    from services.gbt_grading_service import compute_gb_level_for_entities

    return compute_gb_level_for_entities(entities, scope_types=scope_types)


def _entity_type_key(entity: dict[str, Any]) -> str:
    """Stable display key for an entity: Chinese type, code, or unknown."""
    entity_type = str(entity.get("entity_type") or "").strip()
    if entity_type:
        return entity_type
    code = str(entity.get("code") or "").strip()
    return code or "unknown"


def _load_latest_detections(
    tenant_id: str, dataset_id: str, include_zero_hit: bool = False
) -> dict[str, DetectionTaskFile]:
    """Return the latest detected task-file row per ``file_path``.

    Only rows that actually carry persisted entities are considered —
    kind-1/2 tasks keep their detection results on documents instead, so
    their file rows are naturally excluded here.  With
    ``include_zero_hit=True``, kind-3 (离线批次检测) rows without entities
    are kept too: they are genuine zero-hit files and grade to ``PL1``.
    """
    stmt = select(DetectionTaskFile).where(
        DetectionTaskFile.tenant_id == tenant_id,
        DetectionTaskFile.dataset_id == dataset_id,
        DetectionTaskFile.status == TaskFileStatus.DETECTED,
    )
    rows = db.session.scalars(stmt).all()

    # Lazily resolve task kind per task_id only when zero-hit rows matter.
    zero_hit_task_ok: dict[str, bool] = {}

    def keep_zero_hit(row: DetectionTaskFile) -> bool:
        task_id = str(row.task_id)
        if task_id not in zero_hit_task_ok:
            kind = db.session.scalar(select(DetectionTask.kind).where(DetectionTask.id == row.task_id))
            zero_hit_task_ok[task_id] = kind == 3
        return zero_hit_task_ok[task_id]

    latest: dict[str, DetectionTaskFile] = {}
    for row in rows:
        if not (row.sensitive_text_entities or row.sensitive_image_entities):
            if not (include_zero_hit and keep_zero_hit(row)):
                continue
        key = row.file_path or row.file_name
        current = latest.get(key)
        if current is None or _later(row.detected_at, current.detected_at):
            latest[key] = row
    return latest


def _later(a: datetime | None, b: datetime | None) -> bool:
    if a is None:
        return False
    if b is None:
        return True
    return a > b


def _collect_entities(row: DetectionTaskFile) -> list[dict[str, Any]]:
    entities: list[dict[str, Any]] = []
    for field in (row.sensitive_text_entities, row.sensitive_image_entities):
        if isinstance(field, list):
            entities.extend(ent for ent in field if isinstance(ent, dict))
    return entities


def _collect_masking_entities(row: DocMaskingTaskFile) -> list[dict[str, Any]]:
    """Collect entities from a completed masking row (same schema as detection)."""
    entities: list[dict[str, Any]] = []
    for field in (row.masked_text_entities, row.masked_image_entities):
        if isinstance(field, list):
            entities.extend(ent for ent in field if isinstance(ent, dict))
    return entities


def _load_latest_maskings(
    tenant_id: str, dataset_id: str
) -> dict[str, DocMaskingTaskFile]:
    """Return the latest COMPLETED masking row per ``file_path``.

    Only rows that actually carry persisted entities are considered.
    """
    stmt = select(DocMaskingTaskFile).where(
        DocMaskingTaskFile.tenant_id == tenant_id,
        DocMaskingTaskFile.dataset_id == dataset_id,
        DocMaskingTaskFile.status == DocMaskingTaskFileStatus.MASKED,
    )
    rows = db.session.scalars(stmt).all()
    latest: dict[str, DocMaskingTaskFile] = {}
    for row in rows:
        if not (row.masked_text_entities or row.masked_image_entities):
            continue
        key = row.file_path or row.file_name
        current = latest.get(key)
        if current is None or _later(row.masked_at, current.masked_at):
            latest[key] = row
    return latest


# Data-source tag returned alongside grading results so the UI can show
# "数据来源于：敏感信息脱敏 / 敏感信息检测".
SOURCE_MASKING = "masking"
SOURCE_DETECTION = "detection"


def collect_entities_with_source(
    tenant_id: str, dataset_id: str, file_path: str
) -> tuple[list[dict[str, Any]], str, datetime | None]:
    """Collect entities for one file with source priority: masking → detection.

    Returns ``(entities, source_tag, timestamp)``.  ``timestamp`` is the
    ``masked_at`` / ``detected_at`` of whichever row the entities came from,
    so the caller can show a single "数据时间" that matches the source.
    """
    maskings = _load_latest_maskings(tenant_id, dataset_id)
    masking_row = maskings.get(file_path)
    if masking_row is not None:
        ents = _collect_masking_entities(masking_row)
        if ents:
            return ents, SOURCE_MASKING, masking_row.masked_at

    detections = _load_latest_detections(tenant_id, dataset_id)
    det_row = detections.get(file_path)
    if det_row is not None:
        return _collect_entities(det_row), SOURCE_DETECTION, det_row.detected_at

    return [], SOURCE_DETECTION, None


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _file_ext(file_name: str) -> str:
    """Lowercase extension without the dot, e.g. ``xlsx``; ``other`` if none."""
    name, _, ext = file_name.rpartition(".")
    return ext.lower() if name and ext else "other"


def get_file_grading_summary(tenant_id: str, dataset_id: str) -> FileGradingSummary:
    """Aggregate the dataset-wide grading summary for the overview page.

    Per-file grade uses the GB/T 42460-2023 pipeline (default environment);
    ``high_risk_ratio`` is the share of 1级 files among all graded files.
    """
    latest = _load_latest_detections(tenant_id, dataset_id)
    scope_types = _load_scope_types()

    grade_counts = {str(level): 0 for level in GB_LEVELS}
    total_entities = 0
    type_counter: Counter[str] = Counter()
    graded_rows: list[TopRiskFile] = []
    # Per-extension grade composition (ext chart) and per-day detection
    # bucketing (14-day trend) — both aggregate from the same loop; the
    # trend reflects each file's latest detection date (the only history
    # kept by ``_load_latest_detections``), not per-day activity.
    ext_grade_counts: dict[str, Counter[str]] = {}
    trend_by_day: dict[datetime.date, Counter[str]] = {}

    for row in latest.values():
        entities = _collect_entities(row)
        gb_level = _compute_gb_level(entities, scope_types)
        level_key = str(gb_level)
        grade_counts[level_key] += 1
        total_entities += len(entities)
        file_types = Counter(_entity_type_key(entity) for entity in entities)
        type_counter.update(file_types)
        ext = _file_ext(row.file_name)
        ext_grade_counts.setdefault(ext, Counter())[level_key] += 1
        if row.detected_at is not None:
            trend_by_day.setdefault(row.detected_at.date(), Counter())[level_key] += 1
        graded_rows.append(
            TopRiskFile(
                id=row.id,
                file_name=row.file_name,
                file_path=row.file_path,
                ext=ext,
                gb_level=gb_level,
                entity_count=len(entities),
                top_types=[
                    {"entity_type": name, "count": count}
                    for name, count in file_types.most_common(5)
                ],
            )
        )

    graded_total = sum(grade_counts.values())
    high_risk_ratio = round(grade_counts["1"] / graded_total * 100) if graded_total else 0

    distribution = [
        {"entity_type": name, "count": count}
        for name, count in type_counter.most_common(10)
    ]

    # Rank by GB/T level (1级 highest risk first), then by entity amount.
    top_risk = sorted(
        graded_rows,
        key=lambda r: (r["gb_level"], -r["entity_count"]),
    )[:8]

    # Stacked-bar rows: busiest extensions first (total count desc, then ext).
    ext_grade_distribution: list[ExtGradeRow] = sorted(
        (
            {
                "ext": ext,
                "1": counter.get("1", 0),
                "2": counter.get("2", 0),
                "3": counter.get("3", 0),
                "4": counter.get("4", 0),
            }
            for ext, counter in ext_grade_counts.items()
        ),
        key=lambda r: -(r["1"] + r["2"] + r["3"] + r["4"]),
    )

    # 14-day trend: fixed window ending today (Beijing), zero-filled so the
    # line chart shows the full two weeks even for quiet days.
    today = beijing_now().date()
    trend_14d: list[TrendDayRow] = []
    for offset in range(13, -1, -1):
        day = today - timedelta(days=offset)
        counter = trend_by_day.get(day)
        trend_14d.append(
            TrendDayRow(
                date=day.strftime("%m-%d"),
                L1=counter.get("1", 0) if counter else 0,
                L2=counter.get("2", 0) if counter else 0,
                L3=counter.get("3", 0) if counter else 0,
                L4=counter.get("4", 0) if counter else 0,
            )
        )

    return FileGradingSummary(
        total_files=graded_total,
        grade_counts=grade_counts,
        total_entities=total_entities,
        high_risk_ratio=high_risk_ratio,
        entity_type_distribution=distribution,
        top_risk_files=top_risk,
        ext_grade_distribution=ext_grade_distribution,
        trend_14d=trend_14d,
    )


def list_graded_files(
    tenant_id: str,
    dataset_id: str,
    page: int = 1,
    limit: int = 50,
    gb_level: int | None = None,
    search: str = "",
) -> dict[str, Any]:
    """Return one graded row per file (latest detection wins), paginated.

    ``gb_level`` filters by one of :data:`GB_LEVELS`; ``search`` does a
    case-insensitive substring match on file name / path.
    """
    latest = _load_latest_detections(tenant_id, dataset_id)
    scope_types = _load_scope_types()

    rows: list[GradedFileRow] = []
    for row in latest.values():
        entities = _collect_entities(row)
        level = _compute_gb_level(entities, scope_types)
        if gb_level in GB_LEVELS and level != gb_level:
            continue
        if search:
            haystack = f"{row.file_name}\n{row.file_path}".lower()
            if search.lower() not in haystack:
                continue

        type_counter = Counter(_entity_type_key(entity) for entity in entities)
        rows.append(
            GradedFileRow(
                id=row.id,
                task_id=row.task_id,
                file_name=row.file_name,
                file_path=row.file_path,
                ext=_file_ext(row.file_name),
                file_size=row.file_size,
                gb_level=level,
                entity_count=len(entities),
                top_types=[
                    {"entity_type": name, "count": count}
                    for name, count in type_counter.most_common(3)
                ],
                detected_at=_iso(row.detected_at),
            )
        )

    rows.sort(key=lambda item: (item["detected_at"] or ""), reverse=True)

    total = len(rows)
    start = (max(page, 1) - 1) * limit
    return {
        "data": rows[start : start + limit],
        "total": total,
        "page": max(page, 1),
        "limit": limit,
    }


# --- Grading-record persistence (snapshot) --------------------------------

# --- PL 报告（已下线，仅保留注释备查；单文件报告由 GB/T trace 页承载） ---
# GRADE_SUGGESTIONS = {
#     GRADE_PL4: "立即进行脱敏或加密处理，限制访问权限，并评估泄露风险",
#     GRADE_PL3_3: "尽快进行脱敏处理，严格限制文件传播范围",
#     GRADE_PL3_2: "建议进行脱敏处理，控制访问与共享范围",
#     GRADE_PL3_1: "建议按需脱敏，避免对外共享原文",
#     GRADE_PL2: "注意内部使用规范，对外提供前进行人工复核",
#     GRADE_PL1: "未检出敏感信息，可按常规流程管理",
# }
#
#
# def _grading_rules() -> list[dict[str, str]]:
#     """Static grading-rule explanations (thresholds reference the constants)."""
#     return [
#         {"grade": GRADE_PL4, "description": "含任意 PL4 级敏感信息"},
#         {"grade": GRADE_PL3_3, "description": f"无 PL4 级信息，且 PL3 级信息 ≥ {PL3_COUNT_HIGH} 项"},
#         {
#             "grade": GRADE_PL3_2,
#             "description": f"无 PL4 级信息，且 PL3 级信息 {PL3_COUNT_MID_MIN}–{PL3_COUNT_HIGH - 1} 项",
#         },
#         {"grade": GRADE_PL3_1, "description": f"无 PL4 级信息，且 PL3 级信息 1–{PL3_COUNT_MID_MIN - 1} 项"},
#         {"grade": GRADE_PL2, "description": "仅含 PL2 级敏感信息（≥ 1 项）"},
#         {"grade": GRADE_PL1, "description": "已检测但未检出敏感信息"},
#     ]


def _new_report_no() -> str:
    """``GD-<yyyyMMdd>-<8 upper hex>`` — generated once per graded file."""
    return f"GD-{beijing_now().strftime('%Y%m%d')}-{uuid.uuid4().hex[:8].upper()}"


def _mask_sample(text: str) -> str:
    """Mask a hit sample: len ≤ 2 → all ``*``; else keep first/last char."""
    text = text.strip()
    if not text:
        return "*"
    if len(text) <= 2:
        return "*" * len(text)
    return text[0] + "*" * (len(text) - 2) + text[-1]


def _entity_sample_text(entity: dict[str, Any]) -> str:
    """Raw hit text of an entity — ``entity_text`` is the canonical key,
    ``text``/``word``/``content`` are tolerated fallbacks."""
    for key in ("entity_text", "text", "word", "content"):
        value = entity.get(key)
        if value:
            return str(value)
    return ""


def _type_distribution(entities: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Aggregate entities into [{type, level, count}] sorted by count desc."""
    agg: dict[str, dict[str, Any]] = {}
    for entity in entities:
        key = _entity_type_key(entity)
        entry = agg.setdefault(key, {"type": key, "level": resolve_entity_level(entity), "count": 0})
        entry["count"] += 1
    return sorted(agg.values(), key=lambda item: -item["count"])


def grade_all_files(tenant_id: str, dataset_id: str) -> dict[str, int]:
    """Grade every detected file of the dataset and upsert snapshot rows.

    Per-file grade uses the GB/T 42460-2023 pipeline (default environment)
    and is persisted to ``gb_level``.  Re-grading keeps the existing
    ``report_no`` and refreshes ``graded_at``.  Zero-hit kind-3 files are
    included and grade to ``4级`` (无标识符).  The legacy PL columns keep
    their historical values and are no longer updated.
    """
    latest = _load_latest_detections(tenant_id, dataset_id, include_zero_hit=True)
    scope_types = _load_scope_types()

    existing = {
        record.file_path: record
        for record in db.session.scalars(
            select(FileGradingRecord).where(
                FileGradingRecord.tenant_id == tenant_id,
                FileGradingRecord.dataset_id == dataset_id,
            )
        ).all()
    }

    now = beijing_now()
    for row in latest.values():
        entities = _collect_entities(row)
        gb_level = _compute_gb_level(entities, scope_types)
        file_path = row.file_path or row.file_name

        record = existing.get(file_path)
        if record is None:
            record = FileGradingRecord(
                tenant_id=tenant_id,
                dataset_id=dataset_id,
                file_path=file_path,
                file_name=row.file_name,
                report_no=_new_report_no(),
            )
            db.session.add(record)

        record.file_name = row.file_name
        record.ext = _file_ext(row.file_name)
        record.gb_level = gb_level
        record.entity_count = len(entities)
        record.type_distribution = _type_distribution(entities)
        # grade-all uses the detection-snapshot pipeline so the source is
        # always "detection"; rows re-graded via the 选中定级 button use
        # collect_entities_with_source and may flip to "masking".
        record.data_source = SOURCE_DETECTION
        record.detected_at = row.detected_at
        record.graded_at = now

    db.session.commit()
    return {"graded": len(latest), "total": len(latest)}


MAX_REGRADE_RECORDS = 100


def regrade_records(
    tenant_id: str, dataset_id: str, record_ids: list[str]
) -> dict[str, int]:
    """Re-grade selected records using the 报告实时口径.

    Reuses :func:`collect_entities_with_source` (脱敏优先 → 检测 data
    source, whichever is newer) so the row numbers stay consistent with
    the GB/T trace page.  The per-file grade is computed with the GB/T
    42460-2023 pipeline (default environment) and persisted to
    ``gb_level``; the legacy PL columns keep their historical values and
    are no longer updated.  ``report_no`` is preserved across re-grades.

    Caps at :data:`MAX_REGRADE_RECORDS` per call to keep the request bounded.
    Records that are not found for the given (tenant, dataset, id) are
    skipped silently — the returned count reflects rows that were actually
    re-graded.
    """
    if not record_ids:
        return {"graded": 0, "total": 0}

    ids = list(dict.fromkeys(record_ids))[:MAX_REGRADE_RECORDS]

    records = db.session.scalars(
        select(FileGradingRecord).where(
            FileGradingRecord.tenant_id == tenant_id,
            FileGradingRecord.dataset_id == dataset_id,
            FileGradingRecord.id.in_(ids),
        )
    ).all()

    scope_types = _load_scope_types()
    now = beijing_now()
    for record in records:
        entities, source_tag, data_ts = collect_entities_with_source(
            tenant_id, dataset_id, record.file_path
        )

        record.gb_level = _compute_gb_level(entities, scope_types)
        record.entity_count = len(entities)
        record.type_distribution = _type_distribution(entities)
        record.data_source = source_tag
        record.detected_at = data_ts
        record.graded_at = now

    db.session.commit()
    return {"graded": len(records), "total": len(ids)}


def grade_files(
    tenant_id: str,
    dataset_id: str,
    file_ids: list[str],
) -> dict[str, int]:
    """Grade selected uploaded files, creating records when missing.

    Used by the 选中定级 action so not-yet-graded files can be graded too.
    Entities come from the masking/detection pipeline; files without any
    entities grade to ``4级`` (无标识符), matching 一键全库定级 semantics.
    Caps at :data:`MAX_REGRADE_RECORDS` per call.
    """
    if not file_ids:
        return {"graded": 0, "total": 0}

    ids = list(dict.fromkeys(file_ids))[:MAX_REGRADE_RECORDS]
    files = db.session.scalars(
        select(UserUploadFile).where(
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.id.in_(ids),
        )
    ).all()
    if not files:
        return {"graded": 0, "total": len(ids)}

    paths = {f"{LIBRARY_FILE_PREFIX}{file.id}/{file.original_name}": file for file in files}
    existing = {
        record.file_path: record
        for record in db.session.scalars(
            select(FileGradingRecord).where(
                FileGradingRecord.tenant_id == tenant_id,
                FileGradingRecord.dataset_id == dataset_id,
                FileGradingRecord.file_path.in_(list(paths)),
            )
        ).all()
    }

    scope_types = _load_scope_types()
    now = beijing_now()
    for path, file in paths.items():
        entities, source_tag, data_ts = collect_entities_with_source(tenant_id, dataset_id, path)
        record = existing.get(path)
        if record is None:
            record = FileGradingRecord(
                tenant_id=tenant_id,
                dataset_id=dataset_id,
                file_path=path,
                file_name=file.original_name,
                report_no=_new_report_no(),
            )
            db.session.add(record)

        record.file_name = file.original_name
        record.ext = _file_ext(file.original_name)
        record.gb_level = _compute_gb_level(entities, scope_types)
        record.entity_count = len(entities)
        record.type_distribution = _type_distribution(entities)
        record.data_source = source_tag
        record.detected_at = data_ts
        record.graded_at = now

    db.session.commit()
    return {"graded": len(paths), "total": len(ids)}


def _serialize_record(record: FileGradingRecord) -> dict[str, Any]:
    return {
        "id": record.id,
        "file_name": record.file_name,
        "file_path": record.file_path,
        "ext": record.ext,
        "gb_level": record.gb_level,
        "entity_count": record.entity_count,
        "type_distribution": record.type_distribution or [],
        "report_no": record.report_no,
        "data_source": record.data_source,
        "detected_at": _iso(record.detected_at),
        "graded_at": _iso(record.graded_at),
        "graded": True,
    }


def _list_folder_rows(
    tenant_id: str,
    dataset_id: str,
    folder_id: str,
    *,
    keyword: str | None,
    gb_level: int | None,
) -> list[dict[str, Any]]:
    """Files in one folder, merged with their latest grading record.

    Every uploaded file is returned even when it has never been graded; those
    rows carry ``graded: false`` and a null ``gb_level``. Records graded from
    local absolute paths have no library folder and therefore never appear here.
    """
    folder = db.session.scalar(
        select(UserUploadFolder.id).where(
            UserUploadFolder.id == folder_id,
            UserUploadFolder.tenant_id == tenant_id,
            UserUploadFolder.dataset_id == dataset_id,
        )
    )
    if folder is None:
        return []

    files = db.session.scalars(
        select(UserUploadFile)
        .where(
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.folder_id == folder_id,
        )
        .order_by(UserUploadFile.created_at.desc(), UserUploadFile.original_name.asc())
    ).all()
    if not files:
        return []

    paths = {f"{LIBRARY_FILE_PREFIX}{file.id}/{file.original_name}": file for file in files}
    records = db.session.scalars(
        select(FileGradingRecord).where(
            FileGradingRecord.tenant_id == tenant_id,
            FileGradingRecord.dataset_id == dataset_id,
            FileGradingRecord.file_path.in_(list(paths)),
        )
    ).all()
    latest: dict[str, FileGradingRecord] = {}
    for record in records:
        current = latest.get(record.file_path)
        if current is None or (record.graded_at or datetime.min) > (current.graded_at or datetime.min):
            latest[record.file_path] = record

    kw = keyword.strip().lower() if keyword else ""
    rows: list[dict[str, Any]] = []
    for path, file in paths.items():
        if kw and kw not in file.original_name.lower():
            continue
        record = latest.get(path)
        if record is None:
            if gb_level in GB_LEVELS:
                continue
            rows.append({
                "id": f"file:{file.id}",
                "file_id": file.id,
                "file_name": file.original_name,
                "file_path": path,
                "ext": file.ext,
                "gb_level": None,
                "entity_count": 0,
                "type_distribution": [],
                "report_no": None,
                "data_source": None,
                "detected_at": None,
                "graded_at": None,
                "graded": False,
            })
            continue
        if gb_level in GB_LEVELS and record.gb_level != gb_level:
            continue
        row = _serialize_record(record)
        row["file_id"] = file.id
        rows.append(row)
    return rows


def list_file_grading_records(
    tenant_id: str,
    dataset_id: str,
    keyword: str | None = None,
    gb_level: int | None = None,
    folder_id: str | None = None,
    page: int = 1,
    limit: int = 20,
) -> dict[str, Any]:
    """Paginated grading-record list with keyword / GB/T level / folder filters.

    ``gb_level`` filters by one of :data:`GB_LEVELS`. ``folder_id`` scopes the
    list to the files uploaded directly into that document-library folder
    (sub-folders are excluded) and merges in not-yet-graded files. Records
    graded from local absolute paths have no library folder, so they drop out
    whenever a folder is selected.
    """
    page = max(page, 1)
    limit = min(max(limit, 1), 100)

    if folder_id:
        rows = _list_folder_rows(
            tenant_id, dataset_id, folder_id, keyword=keyword, gb_level=gb_level
        )
        total = len(rows)
        start = (page - 1) * limit
        return {
            "data": rows[start:start + limit],
            "total": total,
            "page": page,
            "limit": limit,
            "has_more": page * limit < total,
        }

    stmt = select(FileGradingRecord).where(
        FileGradingRecord.tenant_id == tenant_id,
        FileGradingRecord.dataset_id == dataset_id,
    )
    if gb_level in GB_LEVELS:
        stmt = stmt.where(FileGradingRecord.gb_level == gb_level)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            or_(FileGradingRecord.file_name.ilike(like), FileGradingRecord.file_path.ilike(like))
        )

    total = db.session.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    rows = db.session.scalars(
        stmt.order_by(FileGradingRecord.graded_at.desc()).offset((page - 1) * limit).limit(limit)
    ).all()

    return {
        "data": [_serialize_record(record) for record in rows],
        "total": total,
        "page": page,
        "limit": limit,
        "has_more": page * limit < total,
    }


def get_file_grading_record(tenant_id: str, dataset_id: str, record_id: str) -> dict[str, Any] | None:
    """Single persisted grading record (serialized), or ``None`` if missing.

    Used by the GB/T trace page to resolve file name / path / report_no for
    the iframe header; the trace itself is computed separately via
    :func:`services.gbt_grading_service.build_gbt_trace`.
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
    return _serialize_record(record)


# --- PL 单文件报告（已下线，仅保留注释备查；由 GB/T trace 页替代） ---
# def get_grading_report(tenant_id: str, dataset_id: str, record_id: str) -> dict[str, Any] | None:
#     """Full report payload for one grading record — real-time calculation.
#
#     Unlike the old snapshot-based implementation this function recomputes
#     every number (grade, PL counts, type distribution, hit detail) from
#     live masking rows first, falling back to detection rows when no
#     masking exists for the file.  The persisted ``FileGradingRecord``
#     is only used as a lookup key to resolve ``file_path`` / ``file_name``
#     / ``report_no``; its historical grade/pl2/pl3/pl4 columns are ignored
#     so the report always reflects the current source of truth.
#     """
#     record = db.session.scalar(
#         select(FileGradingRecord).where(
#             FileGradingRecord.id == record_id,
#             FileGradingRecord.tenant_id == tenant_id,
#             FileGradingRecord.dataset_id == dataset_id,
#         )
#     )
#     if record is None:
#         return None
#
#     # --- real-time entity resolution with source priority ---
#     entities, data_source, data_timestamp = collect_entities_with_source(
#         tenant_id, dataset_id, record.file_path
#     )
#     info = compute_file_grade(entities)
#
#     # --- rebuild hit detail grouped by entity type ---
#     grouped: dict[str, dict[str, Any]] = {}
#     for entity in entities:
#         key = _entity_type_key(entity)
#         item = grouped.setdefault(
#             key,
#             {"type": key, "level": resolve_entity_level(entity), "count": 0, "sample": ""},
#         )
#         item["count"] += 1
#         if not item["sample"]:
#             raw = _entity_sample_text(entity)
#             if raw:
#                 item["sample"] = _mask_sample(raw)
#     detail = sorted(grouped.values(), key=lambda item: -item["count"])
#
#     return {
#         "report_no": record.report_no,
#         "file_name": record.file_name,
#         "file_path": record.file_path,
#         "ext": record.ext,
#         "grade": info["grade"],
#         "entity_count": info["entity_count"],
#         "pl4_count": info["pl4_count"],
#         "pl3_count": info["pl3_count"],
#         "pl2_count": info["pl2_count"],
#         "type_distribution": _type_distribution(entities),
#         "detail": detail,
#         "detected_at": _iso(data_timestamp),
#         "graded_at": _iso(beijing_now()),
#         "data_source": data_source,
#         "rules": _grading_rules(),
#         "suggestion": GRADE_SUGGESTIONS.get(info["grade"], ""),
#     }
