"""File grading record model (定级结果快照).

One row per graded file, keyed by ``(tenant_id, dataset_id, file_path)`` —
re-grading upserts over the existing row so the table always reflects the
latest grading pass.  ``report_no`` is generated once on insert and kept
across re-grades so a previously downloaded report keeps its number.
"""

from datetime import datetime
from typing import Any

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import AdjustedJSON, StringUUID


class FileGradingRecord(TypeBase):
    """Persisted grading snapshot for one file."""

    __tablename__ = "file_grading_records"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="file_grading_record_pkey"),
        sa.UniqueConstraint(
            "tenant_id", "dataset_id", "file_path", name="file_grading_record_file_key"
        ),
        sa.Index("file_grading_record_tenant_idx", "tenant_id"),
        sa.Index("file_grading_record_dataset_idx", "dataset_id"),
    )

    # Non-default fields first (required by MappedAsDataclass)
    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    tenant_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    dataset_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    file_path: Mapped[str] = mapped_column(sa.String(1024), nullable=False)
    file_name: Mapped[str] = mapped_column(sa.String(500), nullable=False)

    # Default-initialised fields follow
    ext: Mapped[str] = mapped_column(sa.String(20), nullable=False, server_default=sa.text("''"), default="")
    grade: Mapped[str] = mapped_column(sa.String(10), nullable=False, server_default=sa.text("'PL1'"), default="PL1")
    # GB/T 42460-2023 等级（1级最高风险 ~ 4级无标识符）；NULL 表示历史行未按 GB/T 口径计算。
    gb_level: Mapped[int | None] = mapped_column(sa.SmallInteger, nullable=True, default=None)
    pl4_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    pl3_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    pl2_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    entity_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Aggregated sensitive-type histogram: [{"type": "身份证号", "level": "PL3", "count": 12}, ...]
    type_distribution: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    report_no: Mapped[str] = mapped_column(sa.String(64), nullable=False, unique=True, default="")
    # Source of the grading numbers: "masking" (脱敏优先, via collect_entities_with_source)
    # or "detection" (检测 only). NULL for legacy rows produced by the old
    # 一键全库定级 that did not persist a source tag.
    data_source: Mapped[str | None] = mapped_column(sa.String(20), nullable=True, default=None)
    detected_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    graded_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), default=func.current_timestamp()
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        server_default=func.current_timestamp(),
        onupdate=func.current_timestamp(),
        init=False,
    )
