"""Shared exceptions and helpers for document masking modules (xlsx / docx / pdf)."""

import unicodedata

# code_dictionary ``code_type`` values for the text-mask replacement
# characters (settings UI: 文本检测模型设置 → 文本类脱敏后样式).
# Each row's ``code_name`` holds exactly one Unicode code point; whitespace
# values (U+3000 / U+0020) are stored verbatim.
TEXT_MASK_FULL_CHAR_CODE_TYPE = "textmaskfullchar"
TEXT_MASK_HALF_CHAR_CODE_TYPE = "textmaskhalfchar"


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


class TextMaskConfigError(Exception):
    """Raised when the text-mask replacement characters are missing or
    malformed in ``code_dictionary``.

    There is deliberately NO in-memory default character: the replacement
    character is a user-controlled setting and masking must fail loudly
    (file marked FAILED with this message) instead of silently emitting a
    masked copy built with an arbitrary character."""


def load_text_mask_chars() -> tuple[str, str]:
    """Load ``(full_width_char, half_width_char)`` strictly from ``code_dictionary``.

    Both rows (``textmaskfullchar`` / ``textmaskhalfchar``) must exist and
    each ``code_name`` must contain exactly one Unicode code point.
    Whitespace is preserved verbatim — U+3000 / U+0020 are legitimate
    configured values and must not be stripped.

    Raises :class:`TextMaskConfigError` on a missing row or an invalid
    (non-single-code-point) value. The task layer treats this as a terminal
    failure (file FAILED); callers never substitute a hard-coded character.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    def _read_one(code_type: str) -> str:
        entry = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == code_type))
        if entry is None:
            raise TextMaskConfigError(
                f"文本替换符未配置：code_dictionary 缺少 code_type='{code_type}' 的记录，"
                "请在知识库设置「文本检测模型设置 → 文本类脱敏后样式」中保存替换符后重试"
            )
        # Do NOT strip: full-width/half-width spaces are valid values.
        value = entry.code_name
        # Python 3 ``str`` is a sequence of Unicode code points, so len()
        # matches the frontend's single-code-point (Array.from) validation.
        if len(value) != 1:
            raise TextMaskConfigError(
                f"文本替换符配置非法：code_type='{code_type}' 的值必须是单个字符，当前为 {len(value)} 个字符"
            )
        return value

    return (
        _read_one(TEXT_MASK_FULL_CHAR_CODE_TYPE),
        _read_one(TEXT_MASK_HALF_CHAR_CODE_TYPE),
    )


def pick_mask_char(ch: str, full_char: str, half_char: str) -> str:
    """Pick the configured replacement char for one original character.

    East-Asian wide/full-width characters (``unicodedata`` width class
    ``W``/``F`` — CJK ideographs, CJK punctuation, full-width
    letters/digits, …) map to ``full_char`` so the masked text keeps the
    original visual width; everything else maps to ``half_char``. This is
    the single authoritative width classification shared by the docx,
    xlsx and text-PDF maskers.
    """
    return full_char if unicodedata.east_asian_width(ch) in ("W", "F") else half_char


def build_mask_text(original: str, full_char: str, half_char: str) -> str:
    """Build the equal-length mask written over ``original``.

    Each original character is replaced by exactly one configured
    replacement character (width-class aware), so the result is always
    ``len(original)`` code points and recorded char offsets stay stable.
    """
    return "".join(pick_mask_char(ch, full_char, half_char) for ch in original)
