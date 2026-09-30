"""Shared exceptions and helpers for document masking modules (xlsx / docx)."""


class MaskingInterruptedError(Exception):
    """Raised when the caller's ``should_stop_cb`` reports the task was
    interrupted mid-mask.  Task code catches this to mark the current
    file as INTERRUPTED rather than FAILED."""


class ModelUnavailableError(Exception):
    """Raised when the detection model backend is unreachable or
    unauthorized (e.g. Ollama is down).  Maskers must never swallow it:
    a fully-unavailable model would otherwise produce a masked copy with
    ZERO detected entities — a fake "already masked" file.  Task code
    catches this to mark the file FAILED and abort the task."""


class MaskingDetectionError(Exception):
    """Raised when a detection call (text or image) fails terminally
    during masking and the affected content cannot be masked — after any
    batch-split / per-cell degradation has been exhausted or disabled.

    Maskers must raise this (with a location-aware message) instead of
    logging and silently skipping: the exception message is persisted to
    ``DocMaskingTaskFile.error_message`` and shown in the UI's error
    column, and the file/task are marked FAILED rather than MASKED."""
