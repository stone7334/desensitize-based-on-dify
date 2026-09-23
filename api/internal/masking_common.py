"""Shared exceptions and helpers for document masking modules (xlsx / docx)."""


class MaskingInterruptedError(Exception):
    """Raised when the caller's ``should_stop_cb`` reports the task was
    interrupted mid-mask.  Task code catches this to mark the current
    file as INTERRUPTED rather than FAILED."""
