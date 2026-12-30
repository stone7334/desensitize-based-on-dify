"""Per-task parameter snapshot for batch document masking tasks.

One row per task at most (``task_id`` UNIQUE). ``source`` records where the
snapshot came from: ``custom`` (chosen in the create-task drawer) or ``global``
(base parameters, captured from the live system settings on first dispatch).
Both store a full snapshot of every masking parameter (tabs 2–9 of the dataset
settings page) plus the assembled MemPrivacy prompt template.

The snapshot is frozen on the first execution (``frozen_at`` set by the run
endpoint) and never edited afterwards; re-runs keep using the frozen snapshot.
Base-parameter tasks that have not been dispatched yet have NO row here.
"""

from datetime import datetime
from typing import Any

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import AdjustedJSON, LongText, StringUUID


class DocMaskingTaskParamsSource:
    GLOBAL = "global"
    CUSTOM = "custom"


class DocMaskingTaskParams(TypeBase):
    """Parameter snapshot of one :class:`DocMaskingTask` (custom or base-parameter)."""

    __tablename__ = "datasets_doc_masking_task_params"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="doc_masking_task_params_pkey"),
        sa.ForeignKeyConstraint(
            ["task_id"],
            ["datasets_doc_masking_tasks.id"],
            name="doc_masking_task_params_task_fk",
            ondelete="CASCADE",
        ),
        sa.UniqueConstraint("task_id", name="doc_masking_task_params_task_unique"),
        sa.Index("doc_masking_task_params_tenant_idx", "tenant_id"),
    )

    # Non-default fields first (required by MappedAsDataclass)
    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    task_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    tenant_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    created_by: Mapped[str] = mapped_column(StringUUID, nullable=False)
    params: Mapped[dict[str, Any]] = mapped_column(AdjustedJSON, nullable=False)
    params_hash: Mapped[str] = mapped_column(sa.String(64), nullable=False)

    # Default-initialised fields follow
    source: Mapped[str] = mapped_column(
        sa.String(16),
        nullable=False,
        server_default=sa.text("'custom'"),
        default=DocMaskingTaskParamsSource.CUSTOM,
    )
    schema_version: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("1"), default=1)
    prompt_snapshot: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    # Set once when the task is first dispatched for execution; editable only
    # while this is NULL and the task is not running/queued.
    frozen_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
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
