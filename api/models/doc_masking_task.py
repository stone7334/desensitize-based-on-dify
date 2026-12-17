"""Batch document (docx) masking task models.

Standalone masking pipeline (批量文档脱敏): for every selected local
``.docx`` file the worker writes a masked copy next to the original
(``<原名>_脱敏_<时间戳>.docx``) — detected text is replaced with an
equal-length star mask (one full/half-width star per original char) and
embedded images are burned with the configured mask mode (black blocks
or colored highlight frames, mirroring the image burn-in settings).
The original file is never modified.

Two tables:
- ``datasets_doc_masking_tasks``: one row per masking task, scoped by
  ``(tenant_id, dataset_id)``.
- ``datasets_doc_masking_task_files``: one row per file within a task,
  tracking per-file progress and the resulting masked-copy path.

Field ordering follows the same ``MappedAsDataclass`` constraint as
``models/detection_task.py``: fields without defaults come first.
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


class DocMaskingTaskStatus:
    PENDING = "pending"
    # Dispatched to celery but not yet claimed by a worker (waiting behind
    # the currently executing task). The worker flips QUEUED → RUNNING when
    # it actually starts, so queued tasks render as 排队中 instead of 脱敏中.
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    INTERRUPTED = "interrupted"


class DocMaskingTaskFileStatus:
    PENDING = "pending"
    MASKING = "masking"
    MASKED = "masked"
    FAILED = "failed"
    INTERRUPTED = "interrupted"


# --- Models --------------------------------------------------------------


class DocMaskingTask(TypeBase):
    """A batch docx masking task.

    Created from the "批量文档脱敏" page.  Executed asynchronously by the
    Celery task in ``tasks/doc_masking_task.py`` which updates the
    progress columns so the frontend can poll status.
    """

    __tablename__ = "datasets_doc_masking_tasks"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="doc_masking_task_pkey"),
        sa.Index("doc_masking_task_tenant_idx", "tenant_id"),
        sa.Index("doc_masking_task_dataset_idx", "dataset_id"),
        sa.Index("doc_masking_task_status_idx", "status"),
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
        default=DocMaskingTaskStatus.PENDING,
    )
    # Detection mode captured at creation time so masking matches the detection
    # result scope: "1" RaNER+regex, "2"/"3" fixed MemPrivacy models, or
    # "oc:<provider>:<model>" / "ol:<provider>:<model>" for configured models.
    mode: Mapped[str] = mapped_column(
        sa.String(256),
        nullable=False,
        server_default=sa.text("'1'"),
        default="1",
    )
    # RaNER 模式（mode="1"）下实际使用的模型槽位 key（"01"/"02"/"03"），由
    # worker 在任务真正开始执行时写入；其他模式为 NULL。mode 本身区分不了
    # base/large/简历 三个变体，这一列让任务列表与仪表盘能如实展示。
    raner_model_key: Mapped[str | None] = mapped_column(sa.String(8), nullable=True, default=None)
    total_files: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    completed_files: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    failed_files: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    current_file_index: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    current_file_name: Mapped[str | None] = mapped_column(sa.String(500), nullable=True, default=None)
    # Per-file paragraph masking progress of the CURRENT file (body + table
    # paragraphs, same enumeration as the masker). Unlike the detection
    # pipeline there is no upload/segment stage, so the third UI progress
    # bar is driven by these paragraph counters instead.
    current_paragraph_index: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    current_paragraph_total: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    # Current processing stage of the CURRENT file, driven by the audio masker
    # ("decode" / "vad" / "asr" / "detect" / "mask") so the second progress bar
    # can show a stage-specific label instead of the generic paragraph label.
    # NULL for non-audio formats and before the first stage reports.
    current_stage: Mapped[str | None] = mapped_column(sa.String(20), nullable=True, default=None)
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
    processing_started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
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


class DocMaskingTaskFile(TypeBase):
    """A single docx file within a :class:`DocMaskingTask`.

    ``output_path`` / ``output_file_name`` record the masked copy written
    next to the original file on local disk.  The original file is never
    touched.
    """

    __tablename__ = "datasets_doc_masking_task_files"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="doc_masking_task_file_pkey"),
        sa.Index("doc_masking_task_file_task_idx", "task_id"),
        sa.Index("doc_masking_task_file_tenant_idx", "tenant_id"),
        sa.Index("doc_masking_task_file_dataset_idx", "dataset_id"),
        sa.Index("doc_masking_task_file_status_idx", "status"),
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
    # Aggregated LLM usage of the detection calls made while masking THIS
    # file. Mirrors ``DetectionTaskFile`` so the task-file table can show
    # Tokens / 速率 / 生成速率 for masking tasks with the detection口径:
    # 速率 = total_tokens / 文件耗时, 生成速率 = completion_tokens / llm_latency.
    # Latency (not eval_duration) is used because it is the only per-call
    # wall clock the MemPrivacy client reports. Left at 0/NULL for rows
    # masked before these columns existed and for RaNER (mode "1"), which
    # calls no LLM — same as the detection pipeline.
    total_tokens: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    completion_tokens: Mapped[int | None] = mapped_column(sa.Integer, nullable=True, default=None)
    llm_latency: Mapped[float | None] = mapped_column(sa.Float, nullable=True, default=None)
    status: Mapped[str] = mapped_column(
        sa.String(50),
        nullable=False,
        server_default=sa.text("'pending'"),
        default=DocMaskingTaskFileStatus.PENDING,
    )
    # 该文件脱敏时实际使用的 RaNER 模型槽位 key（仅 mode="1" 时写入）。任务
    # 可以重跑且重跑前可能切换过槽位，所以按"文件"记录，橙色版本行才能显示
    # 每个版本真实的模型，而不是任务当前值。
    raner_model_key: Mapped[str | None] = mapped_column(sa.String(8), nullable=True, default=None)
    # 该文件脱敏时实际调用图像检测所使用的引擎值（"ocr" / "vl" / "ol:<provider>:<model>"
    # / "oc:<provider>:<model>"）。图像检测引擎是全局设置，管理员切换后历史版本
    # 不能漂移，因此按文件记录当时真实生效的引擎；未调用图像检测（txt/csv/audio
    # 等）与历史行为 NULL。
    image_engine: Mapped[str | None] = mapped_column(sa.String(256), nullable=True, default=None)
    # 该文件脱敏时实际使用的音频模型标识（当前仅 "SenseVoiceSmall"：本地
    # FunASR 转写 + fsmn-vad 链路，音频文件与带音轨视频会写入）；未走音频
    # 链路（txt/图片，或无音轨视频）与历史行为 NULL。
    audio_model: Mapped[str | None] = mapped_column(sa.String(128), nullable=True, default=None)
    # 该文件脱敏时实际调用人像检测模型（MediaPipe BlazeFace）时记录的标识；
    # 开关关闭、无图片可处理与历史行为 NULL。
    face_model: Mapped[str | None] = mapped_column(sa.String(128), nullable=True, default=None)
    # Masked copy written next to the original file
    # (``<原名>_脱敏_<yyyyMMdd_HHmmss>.docx``).
    output_path: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    output_file_name: Mapped[str | None] = mapped_column(sa.String(500), nullable=True, default=None)
    # Statistics: detected text entities replaced with an equal-length
    # star mask and embedded images burned with the configured mask mode.
    text_entities_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    image_entities_count: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    images_masked_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    # Detected sensitive-entity detail captured while masking, kept for the
    # future type sidebar. Same entity field names as the detection pipeline
    # (``document_segments.sensitive_entities*``) plus a docx ``location``.
    # Text entities: {entity_text, entity_type, start, end, prob, source,
    #   [privacy_level], kind:"text",
    #   location:{paragraph_index, in_table[, table_index, table_path,
    #   row_index, col_index, cell_paragraph_index]}}
    # Image entities: {entity_text, entity_type, prob, source, kind:"image",
    #   image_index, image_part(partname), image_bbox:[x1,y1,x2,y2] 0-1000}.
    masked_text_entities: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    masked_image_entities: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    # Audio masking only: VAD sentence segments
    # (``[{index, start_ms, end_ms, text}]``) captured while transcribing —
    # drives the preview page's playback highlight and the clickable
    # transcript list. NULL for non-audio files.
    transcript_segments: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    # Video masking only: the complete OCR text of every stable picture
    # (``[{index, start_ms, end_ms, text}]``), saved whether or not the
    # picture hit a sensitive entity — the preview page's 画面文字 tab renders
    # it as the full recognition report. NULL for other formats, for
    # videos masked with 画面检测 off, and for rows predating the migration.
    frame_ocr_segments: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    # Per-stage progress trail of THIS file, written once when the file
    # reaches a terminal state: ``[{stage, processed, total, status}]`` in
    # execution order (audio: decode…mask, video: v_decode…v_remux, other
    # formats: a single ``paragraph`` pseudo-stage). ``status`` is
    # ``completed`` / ``failed`` / ``interrupted``; only the stage that was
    # running when the file failed/was interrupted carries the non-completed
    # marker. Cleared back to NULL when a re-run resets the file to PENDING.
    progress_history: Mapped[Any] = mapped_column(AdjustedJSON, nullable=True, default=None)
    error_message: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    masked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, default=None)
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
