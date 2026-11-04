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

Folder scoping: the persisted-record list accepts an optional
``folder_id``; library files are matched through the
``filemanager://<file_id>/`` prefix of the file ids stored under that
folder's subtree (see :func:`_folder_file_path_prefixes`).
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

# Grade keys returned to the frontend / used as filter values.
GRADE_PL4 = "PL4"
GRADE_PL3_3 = "PL3-3"
GRADE_PL3_2 = "PL3-2"
GRADE_PL3_1 = "PL3-1"
GRADE_PL2 = "PL2"
GRADE_PL1 = "PL1"
ALL_GRADES = (GRADE_PL4, GRADE_PL3_3, GRADE_PL3_2, GRADE_PL3_1, GRADE_PL2, GRADE_PL1)

# 文档库文件标识：``filemanager://<file_id>/<original_name>``。定级记录沿用
# 该标识保存文档库文件，因此「按目录过滤」用文件 id 前缀匹配即可。
LIBRARY_FILE_PREFIX = "filemanager://"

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


# --- Grading-record persistence (snapshot + report) ----------------------

# One-line Chinese disposal suggestion per grade, surfaced on the report.
GRADE_SUGGESTIONS = {
    GRADE_PL4: "立即进行脱敏或加密处理，限制访问权限，并评估泄露风险",
    GRADE_PL3_3: "尽快进行脱敏处理，严格限制文件传播范围",
    GRADE_PL3_2: "建议进行脱敏处理，控制访问与共享范围",
    GRADE_PL3_1: "建议按需脱敏，避免对外共享原文",
    GRADE_PL2: "注意内部使用规范，对外提供前进行人工复核",
    GRADE_PL1: "未检出敏感信息，可按常规流程管理",
}


def _grading_rules() -> list[dict[str, str]]:
    """Static grading-rule explanations (thresholds reference the constants)."""
    return [
        {"grade": GRADE_PL4, "description": "含任意 PL4 级敏感信息"},
        {"grade": GRADE_PL3_3, "description": f"无 PL4 级信息，且 PL3 级信息 ≥ {PL3_COUNT_HIGH} 项"},
        {
            "grade": GRADE_PL3_2,
            "description": f"无 PL4 级信息，且 PL3 级信息 {PL3_COUNT_MID_MIN}–{PL3_COUNT_HIGH - 1} 项",
        },
        {"grade": GRADE_PL3_1, "description": f"无 PL4 级信息，且 PL3 级信息 1–{PL3_COUNT_MID_MIN - 1} 项"},
        {"grade": GRADE_PL2, "description": "仅含 PL2 级敏感信息（≥ 1 项）"},
        {"grade": GRADE_PL1, "description": "已检测但未检出敏感信息"},
    ]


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

    Re-grading keeps the existing ``report_no`` (so already-downloaded
    reports stay valid) and refreshes ``graded_at``.  Zero-hit kind-3
    files are included and grade to ``PL1``.
    """
    latest = _load_latest_detections(tenant_id, dataset_id, include_zero_hit=True)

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
        info = compute_file_grade(entities)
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
        record.grade = info["grade"]
        record.pl4_count = info["pl4_count"]
        record.pl3_count = info["pl3_count"]
        record.pl2_count = info["pl2_count"]
        record.entity_count = info["entity_count"]
        record.type_distribution = _type_distribution(entities)
        record.detected_at = row.detected_at
        record.graded_at = now

    db.session.commit()
    return {"graded": len(latest), "total": len(latest)}


def _serialize_record(record: FileGradingRecord) -> dict[str, Any]:
    return {
        "id": record.id,
        "file_name": record.file_name,
        "file_path": record.file_path,
        "ext": record.ext,
        "grade": record.grade,
        "entity_count": record.entity_count,
        "pl4_count": record.pl4_count,
        "pl3_count": record.pl3_count,
        "pl2_count": record.pl2_count,
        "type_distribution": record.type_distribution or [],
        "report_no": record.report_no,
        "detected_at": _iso(record.detected_at),
        "graded_at": _iso(record.graded_at),
    }


def _folder_file_path_prefixes(tenant_id: str, dataset_id: str, folder_id: str) -> list[str]:
    """Resolve a folder (plus descendants) to ``filemanager://<file_id>/`` prefixes.

    Grading records keep library files as ``filemanager://<file_id>/<name>``,
    so folder-scoped listing is a prefix match over the file ids stored in
    the selected folder subtree. Scoping mirrors the records themselves
    (tenant + dataset); ``owner_id`` is intentionally omitted so files
    collaborators uploaded into the same folder are included.

    Returns ``[]`` when the folder is not part of this dataset or holds no
    uploaded files — callers treat that as "no matching records".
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

    # BFS down the folder tree; ``parent_id`` is indexed and this app's
    # trees are shallow, so one query per level is enough.
    visited: set[str] = {folder_id}
    frontier: list[str] = [folder_id]
    while frontier:
        children = db.session.scalars(
            select(UserUploadFolder.id).where(
                UserUploadFolder.tenant_id == tenant_id,
                UserUploadFolder.dataset_id == dataset_id,
                UserUploadFolder.parent_id.in_(frontier),
            )
        ).all()
        frontier = [child_id for child_id in children if child_id not in visited]
        visited.update(frontier)

    file_ids = db.session.scalars(
        select(UserUploadFile.id).where(
            UserUploadFile.tenant_id == tenant_id,
            UserUploadFile.dataset_id == dataset_id,
            UserUploadFile.folder_id.in_(visited),
        )
    ).all()
    return [f"{LIBRARY_FILE_PREFIX}{file_id}/" for file_id in file_ids]


def list_file_grading_records(
    tenant_id: str,
    dataset_id: str,
    keyword: str | None = None,
    grade: str | None = None,
    folder_id: str | None = None,
    page: int = 1,
    limit: int = 20,
) -> dict[str, Any]:
    """Paginated grading-record list with keyword / grade / folder filters.

    ``folder_id`` scopes the list to files under that document-library folder
    (including sub-folders). Records graded from local absolute paths have no
    library folder, so they drop out whenever a folder is selected.
    """
    stmt = select(FileGradingRecord).where(
        FileGradingRecord.tenant_id == tenant_id,
        FileGradingRecord.dataset_id == dataset_id,
    )
    if grade and grade in ALL_GRADES:
        stmt = stmt.where(FileGradingRecord.grade == grade)
    if keyword:
        like = f"%{keyword}%"
        stmt = stmt.where(
            or_(FileGradingRecord.file_name.ilike(like), FileGradingRecord.file_path.ilike(like))
        )

    page = max(page, 1)
    limit = min(max(limit, 1), 100)
    if folder_id:
        prefixes = _folder_file_path_prefixes(tenant_id, dataset_id, folder_id)
        if not prefixes:
            return {"data": [], "total": 0, "page": page, "limit": limit, "has_more": False}
        stmt = stmt.where(
            or_(*(FileGradingRecord.file_path.startswith(prefix) for prefix in prefixes))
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


def get_grading_report(tenant_id: str, dataset_id: str, record_id: str) -> dict[str, Any] | None:
    """Full report payload for one grading record — real-time calculation.

    Unlike the old snapshot-based implementation this function recomputes
    every number (grade, PL counts, type distribution, hit detail) from
    live masking rows first, falling back to detection rows when no
    masking exists for the file.  The persisted ``FileGradingRecord``
    is only used as a lookup key to resolve ``file_path`` / ``file_name``
    / ``report_no``; its historical grade/pl2/pl3/pl4 columns are ignored
    so the report always reflects the current source of truth.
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

    # --- real-time entity resolution with source priority ---
    entities, data_source, data_timestamp = collect_entities_with_source(
        tenant_id, dataset_id, record.file_path
    )
    info = compute_file_grade(entities)

    # --- rebuild hit detail grouped by entity type ---
    grouped: dict[str, dict[str, Any]] = {}
    for entity in entities:
        key = _entity_type_key(entity)
        item = grouped.setdefault(
            key,
            {"type": key, "level": resolve_entity_level(entity), "count": 0, "sample": ""},
        )
        item["count"] += 1
        if not item["sample"]:
            raw = _entity_sample_text(entity)
            if raw:
                item["sample"] = _mask_sample(raw)
    detail = sorted(grouped.values(), key=lambda item: -item["count"])

    return {
        "report_no": record.report_no,
        "file_name": record.file_name,
        "file_path": record.file_path,
        "ext": record.ext,
        "grade": info["grade"],
        "entity_count": info["entity_count"],
        "pl4_count": info["pl4_count"],
        "pl3_count": info["pl3_count"],
        "pl2_count": info["pl2_count"],
        "type_distribution": _type_distribution(entities),
        "detail": detail,
        "detected_at": _iso(data_timestamp),
        "graded_at": _iso(beijing_now()),
        "data_source": data_source,
        "rules": _grading_rules(),
        "suggestion": GRADE_SUGGESTIONS.get(info["grade"], ""),
    }
