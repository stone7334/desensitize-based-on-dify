"""Detection task models for batch sensitive-information detection.

These tables persist detection task state so that long-running batch
operations can be tracked across page refreshes and resumed later.

Two tables:
- ``datasets_detection_tasks``: one row per batch detection task,
  scoped by ``(tenant_id, dataset_id)``.
- ``datasets_detection_task_files``: one row per file within a task,
  tracking per-file progress (upload → index → detect → done).

The Celery task in ``tasks/detection_task.py`` iterates over the task
files, updates both tables' progress columns, and marks the task as
``completed`` or ``failed`` on finish.

Note on field ordering: Python dataclasses require that fields without
defaults precede fields with defaults.  ``MappedAsDataclass`` (used
via ``TypeBase``) enforces this rule on the ORM-mapped fields, so the
non-default fields (``tenant_id``, ``dataset_id``, ``name``,
``created_by``) are listed first and every subsequent column supplies
either a ``default`` or is marked ``init=False``.
"""

from datetime import datetime
from typing import Any

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import AdjustedJSON, LongText, StringUUID

# --- Status constants ---------------------------------------------------


class TaskStatus:
    # NOT_STARTED: created but never dispatched — 开始检测后进入 PENDING
    # （真正排队等待串行领取门），与 PENDING 的语义区分开。
    NOT_STARTED = "not_started"
    PENDING = "pending"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    INTERRUPTED = "interrupted"


class TaskKind:
    """What kind of detection a task runs.

    - ``DOCUMENT`` (1): re-detection of a single already-indexed document
      (triggered from the document detail page).  No upload/index pipeline;
      the single :class:`DetectionTaskFile` row only links the task to the
      existing document (``file_path`` is empty).
    - ``BATCH`` (2): local-file batch task (upload → index → detect), the
      original behaviour.  Historical rows default to this value.
    - ``OFFLINE_BATCH`` (3): 文档禁传检测（批量任务） — local files are
      detected directly via the doc-masking pipelines (no upload/index
      stage, no documents created, no masked copies written to disk);
      detected entities are persisted on the file rows
      (``sensitive_text_entities`` / ``sensitive_image_entities``).
      Executed by ``tasks/offline_detection_task.py``.
    """

    DOCUMENT = 1
    BATCH = 2
    OFFLINE_BATCH = 3


class TaskFileStatus:
    # NOT_STARTED: 批量任务创建后、点击开始检测前，文件尚未进入排队；
    # 开始检测/领取任务时的重置逻辑会把它归位为 PENDING。
    NOT_STARTED = "not_started"
    PENDING = "pending"
    UPLOADING = "uploading"
    INDEXING = "indexing"
    DETECTING = "detecting"
    DETECTED = "detected"
    FAILED = "failed"


# --- Models --------------------------------------------------------------


class DetectionTask(TypeBase):
    """A batch sensitive-information detection task.

    Created when the user clicks "建立检测任务" on the local-file
    browse page.  Files are attached via :class:`DetectionTaskFile`.
    The task is executed asynchronously by a Celery task which
    updates progress columns (``current_file_index``,
    ``current_chunk_index``, etc.) so the frontend can poll status.
    """

    __tablename__ = "datasets_detection_tasks"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="detection_task_pkey"),
        sa.Index("detection_task_tenant_idx", "tenant_id"),
        sa.Index("detection_task_dataset_idx", "dataset_id"),
        sa.Index("detection_task_status_idx", "status"),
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
    name: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    created_by: Mapped[str] = mapped_column(StringUUID, nullable=False)

    # Default-initialised fields follow
    description: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    status: Mapped[str] = mapped_column(
        sa.String(50),
        nullable=False,
        server_default=sa.text("'pending'"),
        default=TaskStatus.PENDING,
    )
    # "1" RaNER+regex, "2"/"3" fixed MemPrivacy models, or
    # "oc:<provider>:<model>" / "ol:<provider>:<model>" for configured models.
    mode: Mapped[str] = mapped_column(
        sa.String(256),
        nullable=False,
        server_default=sa.text("'1'"),
        default="1",
    )
    # RaNER 模式（mode="1"）下实际使用的模型槽位 key（"01"/"02"/"03"），由
    # worker 在任务真正开始执行时写入；其他模式为 NULL。mode 只记 "1"，区分
    # 不了 base/large/简历 三个变体，这一列让任务列表与仪表盘能如实展示。
    raner_model_key: Mapped[str | None] = mapped_column(sa.String(8), nullable=True, default=None)
    # 1 = single-document re-detection (kind=DOCUMENT), 2 = local-file batch
    # (kind=BATCH).  See TaskKind.  Historical rows are all batch tasks.
    kind: Mapped[int] = mapped_column(
        sa.Integer,
        nullable=False,
        server_default=sa.text("2"),
        default=TaskKind.BATCH,
    )
    total_files: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    completed_files: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    failed_files: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    current_file_index: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    current_file_name: Mapped[str | None] = mapped_column(sa.String(500), nullable=True, default=None)
    current_chunk_index: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    current_chunk_total: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Audio/video detection only: the masker stage currently running
    # (audio: decode/vad/asr/detect; video: v_decode/v_vad/v_asr/v_adetect/
    # v_frame/v_ocr/v_detect).  Mirrors ``DocMaskingTask.current_stage``;
    # masking-only stages (mask/v_mask/v_paint/v_remux) are never reported
    # here — the detection task discards the masked output, so the frontend
    # renders only the detection stage bars.  NULL for other formats.
    current_stage: Mapped[str | None] = mapped_column(sa.String(20), nullable=True, default=None)
    current_file_indexing_status: Mapped[str | None] = mapped_column(sa.String(50), nullable=True, default=None)
    current_file_completed_segments: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    current_file_total_segments: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    total_tokens: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Aggregated output-token / per-call-latency totals across all completed
    # files. Used to compute the task-level "generation rate"
    # (completion_tokens / llm_latency, tok/s) which is the conservative lower
    # bound of true eval_rate (latency includes prefill + network).
    total_completion_tokens: Mapped[int | None] = mapped_column(sa.Integer, nullable=True, default=None)
    total_llm_latency: Mapped[float | None] = mapped_column(sa.Float, nullable=True, default=None)
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    processing_started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    last_snapshot_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    live_total_tokens: Mapped[int] = mapped_column(
        sa.BigInteger, nullable=False, server_default=sa.text("0"), default=0
    )
    # Live (per-call) completion token / latency snapshots updated after every
    # segment inference call. Used by the frontend sliding window to compute
    # an instant generation rate for running tasks.
    live_completion_tokens: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    live_llm_latency: Mapped[float] = mapped_column(sa.Float, nullable=False, server_default=sa.text("0"), default=0)
    # MemPrivacy modes (2/3) only: the fully-assembled prompt template of
    # this task (static sections + level manuals + runtime scope/custom-type
    # blocks), captured once when the task starts. Deliberately stores the
    # TEMPLATE — placeholders {real_name}/{input_dialogue_content} are left
    # intact, so no dialogue content is ever persisted here. NULL for RaNER
    # tasks and tasks created before this column existed.
    prompt_snapshot: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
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


class DetectionTaskFile(TypeBase):
    """A single file within a :class:`DetectionTask`.

    Tracks per-file status from upload through detection.  When
    detection completes successfully the ``document_id`` column is
    populated so the frontend can jump to the document detail page.
    """

    __tablename__ = "datasets_detection_task_files"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="detection_task_file_pkey"),
        sa.Index("detection_task_file_task_idx", "task_id"),
        sa.Index("detection_task_file_tenant_idx", "tenant_id"),
        sa.Index("detection_task_file_dataset_idx", "dataset_id"),
        sa.Index("detection_task_file_status_idx", "status"),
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
    dataset_id: Mapped[str] = mapped_column(StringUUID, nullable=False)
    file_path: Mapped[str] = mapped_column(LongText, nullable=False)
    file_name: Mapped[str] = mapped_column(sa.String(500), nullable=False)

    # Default-initialised fields follow
    file_size: Mapped[int | None] = mapped_column(sa.Integer, nullable=True, default=None)
    char_count: Mapped[int | None] = mapped_column(sa.Integer, nullable=True, default=None)
    status: Mapped[str] = mapped_column(
        sa.String(50),
        nullable=False,
        server_default=sa.text("'pending'"),
        default=TaskFileStatus.PENDING,
    )
    document_id: Mapped[str | None] = mapped_column(StringUUID, nullable=True, default=None)
    error_message: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    # 文档禁传检测（kind=OFFLINE_BATCH）only: detected-entity detail from the
    # doc-masking pipelines. Empty lists are stored as NULL (same convention
    # as the doc-masking ``masked_text_entities*`` columns). Always NULL for
    # kind 1/2 tasks.
    sensitive_text_entities: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    sensitive_image_entities: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    # Audio/video detection only: mirrors the columns on
    # ``DocMaskingTaskFile`` (same maskers, same JSON shape):
    # - ``transcript_segments``: VAD sentence segments from the audio masker
    #   (``[{index, start_ms, end_ms, text}]``).
    # - ``frame_ocr_segments``: complete OCR text of every stable video
    #   picture (``[{index, start_ms, end_ms, text}]``).
    # - ``images_masked_count``: integer, 0 for audio / non-image pipelines.
    # Detection-only mode never writes masked copies, so images_masked_count
    # stays 0; the masker output just records how many frame entities
    # were actually paint-ready. NULL/default 0 for rows predating the
    # migration and for non-audio/video formats.
    transcript_segments: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    frame_ocr_segments: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    images_masked_count: Mapped[int] = mapped_column(
        sa.Integer,
        nullable=False,
        server_default=sa.text("0"),
        default=0,
    )
    # Audio/video detection only: per-stage progress trail consumed by the
    # read-only history modal — ``[{stage, processed, total, status}]``, same
    # JSON shape as ``DocMaskingTaskFile.progress_history``.  The detection
    # task records only its detection stages (masking-only masker stages are
    # filtered out); NULL when nothing was ever reported.
    progress_history: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    uploaded_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    detected_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    total_tokens: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Accumulated completion (output) tokens across all segment LLM calls in
    # this file. Sourced from ``usage.completion_tokens`` (= Ollama's
    # ``eval_count``) which litellm does pass through.
    completion_tokens: Mapped[int | None] = mapped_column(sa.Integer, nullable=True, default=None)
    # Sum of per-call ``usage.latency`` (seconds, client-measured wall clock
    # of each ``invoke_llm`` round-trip). NOTE: this is NOT Ollama's
    # ``eval_duration`` -- litellm discards Ollama's native phase timings, so
    # ``usage.time_to_generate`` is always None in the non-stream path. We
    # settle for the full per-call wall clock as a conservative lower bound
    # for the generation-rate metric.
    llm_latency: Mapped[float | None] = mapped_column(sa.Float, nullable=True, default=None)
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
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
