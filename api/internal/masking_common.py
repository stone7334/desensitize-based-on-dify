"""Shared exceptions and helpers for document masking modules (xlsx / docx / pdf)."""

import inspect
import unicodedata
from collections.abc import Callable
from typing import NotRequired, TypedDict, cast


class ProgressUnitDetail(TypedDict):
    """One processing unit's metadata reported with a progress tick.

    The paragraph-stage callback receives one detail per completed unit
    (batch / page / row / image / embedded part). ``unit_kind`` drives the
    locator shown in the 历史进度 dialog: ``paragraph`` (docx/pptx),
    ``line`` (txt), ``node`` (html), ``row`` (csv/xlsx), ``page`` (pdf),
    ``image`` or ``embedded``. Range fields are 1-based for display and
    omitted when the unit has no textual locator (e.g. an image).
    """

    unit_kind: str
    chars: NotRequired[int]
    unit_start: NotRequired[int]
    unit_end: NotRequired[int]
    unit_count: NotRequired[int]
    sheet_name: NotRequired[str]


ProgressCallback = Callable[[int, int, ProgressUnitDetail | None], None]
ProgressCallbackInput = ProgressCallback | Callable[[int, int], None]


def adapt_progress_cb(
    progress_cb: ProgressCallbackInput | None,
) -> ProgressCallback | None:
    """Return a ``(processed, total, detail)`` callback for any caller.

    Maskers always report the optional per-unit detail; legacy 2-argument
    callbacks (detection task, unit tests) simply ignore it. The accepted
    arity is inspected once per file so the per-unit hot path has no
    try/except or signature overhead.
    """
    if progress_cb is None:
        return None
    try:
        parameters = list(inspect.signature(progress_cb).parameters.values())
    except (TypeError, ValueError):
        return lambda processed, total, detail=None: progress_cb(processed, total)
    positional = [
        p for p in parameters
        if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in parameters)
    if has_varargs or len(positional) >= 3:
        return cast(ProgressCallback, progress_cb)

    def _legacy_cb(processed: int, total: int, detail: ProgressUnitDetail | None = None) -> None:
        progress_cb(processed, total)

    return _legacy_cb


# code_dictionary ``code_type`` values for the text-mask replacement
# characters (settings UI: 文本检测模型设置 → 文本类脱敏后样式).
# Each row's ``code_name`` holds exactly one Unicode code point; whitespace
# values (U+3000 / U+0020) are stored verbatim.
TEXT_MASK_FULL_CHAR_CODE_TYPE = "textmaskfullchar"
TEXT_MASK_HALF_CHAR_CODE_TYPE = "textmaskhalfchar"
# Boolean toggle ("1"/"0") for PDF text pages: when enabled, sensitive
# spans are removed from the text layer AND covered by a black rectangle
# (settings UI: 文本检测模型设置 → 文本类脱敏后样式 → PDF文件使用黑框填充);
# when disabled, spans are overwritten in place with the configured
# full/half-width replacement characters above.
TEXT_MASK_PDF_BLACKBOX_CODE_TYPE = "pdfblackboxfill"
# Boolean toggle ("1"/"0") for detection uploads: when enabled, documents
# uploaded through the sensitive-detection pipelines still run the standard
# extract -> clean -> split -> document_segments stages, but the final index
# load (embedding vectors for high_quality / keyword table for economy) is
# skipped and segments/documents are marked COMPLETED directly. The document
# is therefore detectable/maskable but invisible to knowledge retrieval.
# Stored per-document as doc_metadata["segment_only_index"]; this row is the
# global default applied when detection pipelines create the document.
SEGMENT_ONLY_INDEX_CODE_TYPE = "segmentonlyindex"
# doc_metadata key stamped on documents created with segment-only indexing.
# Read by the indexing runner (skip load) and the post-indexing summary task
# (skip summary generation).
SEGMENT_ONLY_METADATA_KEY = "segment_only_index"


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


def load_pdf_blackbox_enabled() -> bool:
    """Load the PDF text-page black-box toggle from ``code_dictionary``.

    The ``pdfblackboxfill`` row stores ``"1"`` (enabled) or ``"0"``
    (disabled). Truthy spellings (``true``/``yes``/``on``) are accepted.
    A missing row defaults to **enabled**: black-box redaction is the
    factory behaviour and must stay in effect on deployments whose code
    table predates the setting.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == TEXT_MASK_PDF_BLACKBOX_CODE_TYPE)
    )
    if entry is None:
        return True
    return entry.code_name.strip().lower() in ("1", "true", "yes", "on")


def load_segment_only_enabled() -> bool:
    """Load the detection-upload "segment only, no vector/keyword index" toggle.

    The ``segmentonlyindex`` row stores ``"1"`` (enabled) or ``"0"``
    (disabled). Truthy spellings (``true``/``yes``/``on``) are accepted.
    A missing row defaults to **disabled**: detection uploads keep using the
    dataset's normal indexing technique unless an operator explicitly opts in.
    """
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary

    entry = db.session.scalar(
        select(CodeDictionary).where(CodeDictionary.code_type == SEGMENT_ONLY_INDEX_CODE_TYPE)
    )
    if entry is None:
        return False
    return entry.code_name.strip().lower() in ("1", "true", "yes", "on")


def is_segment_only_document(doc_metadata: dict | None) -> bool:
    """Return True when a document carries the segment-only marker."""
    return bool(doc_metadata) and doc_metadata.get(SEGMENT_ONLY_METADATA_KEY) is True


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


# ---------------------------------------------------------------------------
# Batch splitting (shared by docx and text-PDF maskers)
# ---------------------------------------------------------------------------

# code_dictionary keys for the batch settings (settings UI: 文本检测模型设置
# → 段落分批送检). Originally designed for Word/PDF ("wpdf" prefix).
BATCH_SPLIT_CODE_TYPE = "wpdfbatch"
BATCH_MAX_CHARS_CODE_TYPE = "wpdfmaxchars"
PARA_SPLIT_CODE_TYPE = "wpdfparasplit"

# code_dictionary keys for OCR-text batch settings (settings UI: 视频模型参数
# → 多个段落合并送检). Deliberately separate from the "wpdf" rows above: only
# OCR-derived text (video frame OCR) follows these values, while document text
# extracted without OCR keeps using the wpdf rows.
OCR_BATCH_SPLIT_CODE_TYPE = "ocrbatch"
OCR_BATCH_MAX_CHARS_CODE_TYPE = "ocrmaxchars"
OCR_PARA_SPLIT_CODE_TYPE = "ocrparasplit"

# code_dictionary keys for image OCR-text batch settings (settings UI: 图像检测
# 模型设置 → 多个段落合并送检). Deliberately separate from the "ocr" rows above
# so image OCR and video frame OCR are tuned independently.
IMG_OCR_BATCH_SPLIT_CODE_TYPE = "imgocrbatch"
IMG_OCR_BATCH_MAX_CHARS_CODE_TYPE = "imgocrmaxchars"
IMG_OCR_PARA_SPLIT_CODE_TYPE = "imgocrparasplit"

# Soft-boundary character classes used when splitting long text into batches.
_SENTENCE_END_CHARS = "。！？!?…；;"
_CLAUSE_END_CHARS = "，、,"
_CLOSING_AFTER_SENTENCE = '"”’」』）)】》'
_WHITESPACE_CHARS = " \t"


def find_soft_cut_offset(window: str) -> int | None:
    """Return the exclusive cut offset inside ``window`` at a soft boundary.

    Tries boundary classes in priority order (sentence ending → newline →
    clause ending → whitespace), each time choosing the **last** occurrence
    of that class within the window. Returns ``None`` when the window has
    no usable boundary (caller hard-cuts at the cap).
    """
    n = len(window)
    for i in range(n - 1, -1, -1):
        if window[i] in _SENTENCE_END_CHARS:
            cut = i + 1
            while cut < n and window[cut] in _CLOSING_AFTER_SENTENCE:
                cut += 1
            return cut
    for i in range(n - 1, -1, -1):
        if window[i] == "\n":
            return i + 1
    for i in range(n - 1, -1, -1):
        if window[i] in _CLAUSE_END_CHARS:
            return i + 1
    for i in range(n - 1, -1, -1):
        if window[i] in _WHITESPACE_CHARS:
            return i + 1
    return None


def split_text_by_chars(text: str, max_chars: int) -> list[tuple[int, int]]:
    """Split ``text`` into contiguous ``[start, end)`` spans ≤ ``max_chars``.

    Spans are contiguous and cover ``text`` exactly, so callers can map
    detected entity offsets back to absolute text offsets. Text at or under
    the cap is returned as one span. Longer text is greedily filled; inside
    each capped window the split prefers soft boundaries (sentence → newline
    → clause → whitespace) and keeps the boundary char with the preceding
    piece. Windows without any soft boundary are hard-cut at ``max_chars``.
    """
    n = len(text)
    if n <= max_chars:
        return [(0, n)]
    spans: list[tuple[int, int]] = []
    pos = 0
    while pos < n:
        if n - pos <= max_chars:
            spans.append((pos, n))
            break
        window = text[pos : pos + max_chars]
        cut = find_soft_cut_offset(window) or max_chars
        cut = max(1, min(cut, max_chars))
        spans.append((pos, pos + cut))
        pos += cut
    return spans


def load_batch_split() -> bool:
    """Load the paragraph-merging / batch-split toggle (default True)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == BATCH_SPLIT_CODE_TYPE)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def load_para_split() -> bool:
    """Load the within-paragraph split toggle (default True)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == PARA_SPLIT_CODE_TYPE)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def load_batch_max_chars() -> int:
    """Load the per-batch max character count (default 4100, range 100~200000)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == BATCH_MAX_CHARS_CODE_TYPE)
        )
        if not entry:
            return 4100
        n = int(entry.code_name)
        return max(100, min(200000, n))
    except Exception:
        return 4100


# ---------------------------------------------------------------------------
# OCR-text batch splitting (视频模型参数 → 多个段落合并送检)
#
# Same toggle/limit semantics as the wpdf loaders above, but backed by their
# own code_dictionary rows so OCR-derived text (video frame OCR) can be tuned
# independently of the Word/PDF tab. Missing rows fall back to the same
# defaults as the wpdf settings (merge ON, 4100 chars, para split ON).
# ---------------------------------------------------------------------------


def load_ocr_batch_split() -> bool:
    """Load the OCR-text paragraph-merging / batch-split toggle (default True)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == OCR_BATCH_SPLIT_CODE_TYPE)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def load_ocr_para_split() -> bool:
    """Load the OCR-text within-paragraph split toggle (default True)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == OCR_PARA_SPLIT_CODE_TYPE)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def load_ocr_batch_max_chars() -> int:
    """Load the OCR-text per-batch max character count (default 4100, range 100~200000)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == OCR_BATCH_MAX_CHARS_CODE_TYPE)
        )
        if not entry:
            return 4100
        n = int(entry.code_name)
        return max(100, min(200000, n))
    except Exception:
        return 4100


def load_img_ocr_batch_split() -> bool:
    """Load the image OCR-text batch-split toggle (default True)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == IMG_OCR_BATCH_SPLIT_CODE_TYPE)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def load_img_ocr_para_split() -> bool:
    """Load the image OCR-text within-paragraph split toggle (default True)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == IMG_OCR_PARA_SPLIT_CODE_TYPE)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def load_img_ocr_batch_max_chars() -> int:
    """Load the image OCR-text per-batch max character count (default 4100, range 100~200000)."""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == IMG_OCR_BATCH_MAX_CHARS_CODE_TYPE)
        )
        if not entry:
            return 4100
        n = int(entry.code_name)
        return max(100, min(200000, n))
    except Exception:
        return 4100
