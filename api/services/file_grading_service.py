"""File-grading aggregation over locally-detected sensitive entities.

Purpose
-------
Powers the 文件定级 (file grading) overview page.  After 本地脱敏检测
(offline batch detection) each file row in ``datasets_detection_task_files``
carries the detected entities as JSON (``sensitive_text_entities`` /
``sensitive_image_entities``).  This service aggregates those rows into:

- a per-file privacy grade (PL4 / PL3-3 / PL3-2 / PL3-1 / PL2 / PL1), and
- dataset-level summary statistics (grade counts, entity totals, type
  distribution).

Grading rule ("higher rather than lower", mirroring the MemPrivacy prompt
standards):

- any PL4-level entity           → ``PL4``
- else PL3 entity count >= 20    → ``PL3-3``
- else PL3 entity count 5..19    → ``PL3-2``
- else PL3 entity count 1..4     → ``PL3-1``
- else only PL2 entities (> 0)   → ``PL2``
- else (file detected, 0 hits)   → ``PL1`` (nothing sensitive found)

Entity level resolution order: ``privacy_level`` field (MemPrivacy output)
→ ``code`` prefix (P2xx/P3xx/P4xx) → Chinese ``entity_type`` lookup
(RaNER / regex / historical rows) → default PL2.

Dedup: the same ``file_path`` may have been detected by several tasks;
only the latest detection (max ``detected_at``) is graded so the page
reflects the current state of each file.
"""

import logging
from collections import Counter
from datetime import datetime, timedelta
from typing import Any, TypedDict

from sqlalchemy import select

from extensions.ext_database import db
from libs.datetime_utils import beijing_now
from models.detection_task import DetectionTaskFile, TaskFileStatus

logger = logging.getLogger(__name__)

# Grade keys returned to the frontend / used as filter values.
GRADE_PL4 = "PL4"
GRADE_PL3_3 = "PL3-3"
GRADE_PL3_2 = "PL3-2"
GRADE_PL3_1 = "PL3-1"
GRADE_PL2 = "PL2"
GRADE_PL1 = "PL1"
ALL_GRADES = (GRADE_PL4, GRADE_PL3_3, GRADE_PL3_2, GRADE_PL3_1, GRADE_PL2, GRADE_PL1)

# PL3 sub-grade thresholds (confirmed with the user: 20+ / 5-19 / 1-4).
PL3_COUNT_HIGH = 20
PL3_COUNT_MID_MIN = 5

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


class FileGradeInfo(TypedDict):
    grade: str
    pl4_count: int
    pl3_count: int
    pl2_count: int
    entity_count: int


class GradedFileRow(TypedDict):
    id: str
    task_id: str
    file_name: str
    file_path: str
    ext: str
    file_size: int | None
    grade: str
    entity_count: int
    pl4_count: int
    pl3_count: int
    pl2_count: int
    top_types: list[dict[str, Any]]
    detected_at: str | None


class TopRiskFile(TypedDict):
    id: str
    file_name: str
    file_path: str
    ext: str
    grade: str
    entity_count: int
    pl4_count: int
    pl3_count: int
    pl2_count: int
    top_types: list[dict[str, Any]]


# Per-extension grade composition row for the stacked-bar chart. Grade keys
# contain "-" (not valid in class-based TypedDict syntax), so the functional
# form is required.
ExtGradeRow = TypedDict(
    "ExtGradeRow",
    {
        "ext": str,
        "PL4": int,
        "PL3-3": int,
        "PL3-2": int,
        "PL3-1": int,
        "PL2": int,
    },
)


class TrendDayRow(TypedDict):
    """One day of the 14-day grading trend (PL3 sub-grades merged)."""

    date: str  # MM-DD
    PL4: int
    PL3: int
    PL2: int


class FileGradingSummary(TypedDict):
    total_files: int
    grade_counts: dict[str, int]
    total_entities: int
    high_risk_ratio: int  # PL3 及以上文件占比（百分比整数）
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


def compute_file_grade(entities: list[dict[str, Any]]) -> FileGradeInfo:
    """Compute the grade of one file from its detected-entity dicts."""
    pl4 = pl3 = pl2 = 0
    for entity in entities:
        level = resolve_entity_level(entity)
        if level == "PL4":
            pl4 += 1
        elif level == "PL3":
            pl3 += 1
        else:
            pl2 += 1

    if pl4 > 0:
        grade = GRADE_PL4
    elif pl3 >= PL3_COUNT_HIGH:
        grade = GRADE_PL3_3
    elif pl3 >= PL3_COUNT_MID_MIN:
        grade = GRADE_PL3_2
    elif pl3 > 0:
        grade = GRADE_PL3_1
    elif pl2 > 0:
        grade = GRADE_PL2
    else:
        grade = GRADE_PL1

    return FileGradeInfo(
        grade=grade,
        pl4_count=pl4,
        pl3_count=pl3,
        pl2_count=pl2,
        entity_count=pl4 + pl3 + pl2,
    )


def _entity_type_key(entity: dict[str, Any]) -> str:
    """Stable display key for an entity: Chinese type, code, or unknown."""
    entity_type = str(entity.get("entity_type") or "").strip()
    if entity_type:
        return entity_type
    code = str(entity.get("code") or "").strip()
    return code or "unknown"


def _load_latest_detections(tenant_id: str, dataset_id: str) -> dict[str, DetectionTaskFile]:
    """Return the latest detected task-file row per ``file_path``.

    Only rows that actually carry persisted entities are considered —
    kind-1/2 tasks keep their detection results on documents instead, so
    their file rows are naturally excluded here.
    """
    stmt = select(DetectionTaskFile).where(
        DetectionTaskFile.tenant_id == tenant_id,
        DetectionTaskFile.dataset_id == dataset_id,
        DetectionTaskFile.status == TaskFileStatus.DETECTED,
    )
    rows = db.session.scalars(stmt).all()

    latest: dict[str, DetectionTaskFile] = {}
    for row in rows:
        if not (row.sensitive_text_entities or row.sensitive_image_entities):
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


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _file_ext(file_name: str) -> str:
    """Lowercase extension without the dot, e.g. ``xlsx``; ``other`` if none."""
    name, _, ext = file_name.rpartition(".")
    return ext.lower() if name and ext else "other"


def get_file_grading_summary(tenant_id: str, dataset_id: str) -> FileGradingSummary:
    """Aggregate the dataset-wide grading summary for the overview page."""
    latest = _load_latest_detections(tenant_id, dataset_id)

    grade_counts = dict.fromkeys(ALL_GRADES, 0)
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
        info = compute_file_grade(entities)
        grade_counts[info["grade"]] += 1
        total_entities += info["entity_count"]
        file_types = Counter(_entity_type_key(entity) for entity in entities)
        type_counter.update(file_types)
        ext = _file_ext(row.file_name)
        if info["grade"] != GRADE_PL1:
            ext_grade_counts.setdefault(ext, Counter())[info["grade"]] += 1
        if row.detected_at is not None:
            trend_by_day.setdefault(row.detected_at.date(), Counter())[info["grade"]] += 1
        graded_rows.append(
            TopRiskFile(
                id=row.id,
                file_name=row.file_name,
                file_path=row.file_path,
                ext=ext,
                grade=info["grade"],
                entity_count=info["entity_count"],
                pl4_count=info["pl4_count"],
                pl3_count=info["pl3_count"],
                pl2_count=info["pl2_count"],
                top_types=[
                    {"entity_type": name, "count": count}
                    for name, count in file_types.most_common(5)
                ],
            )
        )

    graded_total = sum(grade_counts[g] for g in ALL_GRADES if g != GRADE_PL1)
    high_risk = sum(grade_counts[g] for g in (GRADE_PL4, GRADE_PL3_3, GRADE_PL3_2, GRADE_PL3_1))
    high_risk_ratio = round(high_risk / graded_total * 100) if graded_total else 0

    distribution = [
        {"entity_type": name, "count": count}
        for name, count in type_counter.most_common(10)
    ]

    # Rank by grade severity first, then by entity amount.
    grade_rank = {grade: index for index, grade in enumerate(ALL_GRADES)}
    top_risk = sorted(
        (r for r in graded_rows if r["grade"] != GRADE_PL1),
        key=lambda r: (grade_rank.get(r["grade"], len(ALL_GRADES)), -r["entity_count"]),
    )[:8]

    # Stacked-bar rows: busiest extensions first (total count desc, then ext).
    ext_grade_distribution: list[ExtGradeRow] = sorted(
        (
            {
                "ext": ext,
                "PL4": counter.get(GRADE_PL4, 0),
                "PL3-3": counter.get(GRADE_PL3_3, 0),
                "PL3-2": counter.get(GRADE_PL3_2, 0),
                "PL3-1": counter.get(GRADE_PL3_1, 0),
                "PL2": counter.get(GRADE_PL2, 0),
            }
            for ext, counter in ext_grade_counts.items()
        ),
        key=lambda r: -(r["PL4"] + r["PL3-3"] + r["PL3-2"] + r["PL3-1"] + r["PL2"]),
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
                PL4=counter.get(GRADE_PL4, 0) if counter else 0,
                PL3=sum(counter.get(g, 0) for g in (GRADE_PL3_3, GRADE_PL3_2, GRADE_PL3_1)) if counter else 0,
                PL2=counter.get(GRADE_PL2, 0) if counter else 0,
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
    grade: str | None = None,
    search: str = "",
) -> dict[str, Any]:
    """Return one graded row per file (latest detection wins), paginated.

    ``grade`` filters by one of :data:`ALL_GRADES`; ``search`` does a
    case-insensitive substring match on file name / path.
    """
    latest = _load_latest_detections(tenant_id, dataset_id)

    rows: list[GradedFileRow] = []
    for row in latest.values():
        entities = _collect_entities(row)
        info = compute_file_grade(entities)
        if grade and info["grade"] != grade:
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
                grade=info["grade"],
                entity_count=info["entity_count"],
                pl4_count=info["pl4_count"],
                pl3_count=info["pl3_count"],
                pl2_count=info["pl2_count"],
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
