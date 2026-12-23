"""Mask plain-text (.txt) files for the doc-masking pipeline.

The TXT masker is the plain-string sibling of the DOCX masker
(:mod:`internal.docx_mask.masker`) and deliberately follows the exact same
detection / batching / masking semantics so behaviour stays consistent across
formats:

  * a TXT **line** corresponds to a DOCX **paragraph** (``paragraph_index``
    is the zero-based index over ALL lines, blank ones included — blank
    lines are skipped for detection but keep their index, which keeps the
    frontend's line-number ↔ entity mapping arithmetic-free);
  * consecutive non-blank lines are greedily merged into batches with the
    same ``wpdfbatch`` / ``wpdfmaxchars`` settings, joined by ``"\\n"``;
  * an over-long single line is split into contiguous slices via the same
    soft-boundary splitter (``wpdfparasplit``) and slice entities are mapped
    back to line-local offsets;
  * entities spanning a slice/line boundary are recorded for audit only and
    are NOT masked (identical to DOCX cross-paragraph entities);
  * masking is an EQUAL-LENGTH in-place rewrite via the configured
    full-/half-width replacement characters (``code_dictionary``
    ``textmaskfullchar`` / ``textmaskhalfchar``), so line counts, line
    lengths and line endings never change — the frontend's 1:1 dual-pane
    alignment is exact;
  * per-type char ranges (``mask_char_rule``) are honoured with the same
    code-first / zh-label-fallback lookup and fail-closed defaults as DOCX
    and image masking;
  * TXT has no embedded images, so image stats are always zero and no OCR /
    vision model is ever invoked.

Source encoding is handled entirely in :mod:`internal.txt_mask.text_encoding`
(automatic detection on read; source-encoding write-back with UTF-8
fallback).  Like the other maskers this module never writes the masked copy
itself: it returns a :class:`TxtMaskedOutput` whose ``save()`` the worker
calls through the same unified ``masked_obj.save(output_path)`` path.
"""

import io
import logging
import os
import pathlib
from collections.abc import Callable

from internal.image_mask.burn_in import load_mask_char_rules, parse_mask_char_rule
from internal.masking_common import (
    MaskingInterruptedError,
    ProgressCallbackInput,
    ProgressUnitDetail,
    adapt_progress_cb,
    build_mask_text,
    load_batch_max_chars,
    load_batch_split,
    load_para_split,
    load_text_mask_chars,
    split_text_by_chars,
)
from internal.raner_local.raner_infer import get_all_sensitive_info
from internal.txt_mask.text_encoding import encode_text, read_text_file, split_line_ending
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

_BATCH_SEPARATOR = "\n"


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving the ``.txt`` extension.

    ``report.txt`` → ``report_脱敏_20260924_153000.txt`` (same naming rule as
    docx / pdf / image maskers).
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


class TxtMaskedOutput:
    """In-memory masked TXT document, written via :meth:`save`.

    Mirrors the output objects of the PDF / image maskers so the worker's
    unified ``masked_obj.save(output_path)`` call site needs no
    TXT-specific branch.
    """

    def __init__(self, text: str, codec: str):
        self._text = text
        self._codec = codec

    @property
    def text(self) -> str:
        return self._text

    @property
    def codec(self) -> str:
        return self._codec

    def save(self, output_path: str) -> None:
        """Write the masked text using the source codec (UTF-8 fallback)."""
        pathlib.Path(output_path).write_bytes(encode_text(self._text, self._codec))


def _merge_spans_from_offsets(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Merge ``[start, end)`` offsets into non-overlapping spans.

    Local copy of DOCX's helper (kept private there); behaviour must stay
    byte-identical: malformed entries dropped, sorted, then merged.
    """
    clean = sorted((s, e) for s, e in spans if 0 <= s < e)
    if not clean:
        return []
    merged: list[tuple[int, int]] = [clean[0]]
    for start, end in clean[1:]:
        last_start, last_end = merged[-1]
        if start <= last_end:
            merged[-1] = (last_start, max(last_end, end))
        else:
            merged.append((start, end))
    return merged


def _entity_mask_span(
    entity: dict,
    char_rules: dict[str, str | None] | None = None,
) -> tuple[int, int] | None:
    """Compute the char span ``[start, end)`` to mask for one line entity.

    Faithful TXT copy of DOCX's ``_entity_mask_span``: resolve the type's
    ``mask_char_rule`` via ``code`` first (rename-proof), then fall back to
    the ``entity_type`` Chinese label.  No rule / bad rule → mask the whole
    entity (fail closed so nothing leaks).  Returns ``None`` only for a
    structurally invalid entity (missing / malformed offsets).
    """
    try:
        ent_start = int(entity["start"])
        ent_end = int(entity["end"])
    except (KeyError, TypeError, ValueError):
        return None
    if ent_end <= ent_start:
        return None
    ent_len = ent_end - ent_start

    span: tuple[int, int] | None = None
    if char_rules:
        code = entity.get("code")
        etype = entity.get("entity_type")
        rule = char_rules.get(f"code:{code}") if code else None
        if rule is None and etype:
            rule = char_rules.get(f"zh:{etype}")
        parsed = parse_mask_char_rule(rule)
        if parsed is not None:
            start, end = parsed  # 1-based inclusive
            lo = (start - 1) if start > 0 else (ent_len + start)
            if end is None:
                hi = ent_len
            else:
                hi = end if end > 0 else (ent_len + end + 1)
            lo = max(0, min(lo, ent_len))
            hi = max(0, min(hi, ent_len))
            if lo < hi:
                span = (ent_start + lo, ent_start + hi)
            else:
                # Bad config → mask whole entity (fail closed).
                span = (ent_start, ent_end)

    if span is None:
        span = (ent_start, ent_end)

    return span


def _apply_line_mask(
    content: str,
    entities: list[dict],
    char_rules: dict[str, str | None] | None,
    mask_chars: tuple[str, str],
) -> tuple[str, list[dict]]:
    """Validate entities, resolve mask ranges and rewrite one line's text.

    ``start`` / ``end`` are offsets inside ``content``.  Entities that fail
    validation (malformed offsets, or ``content[start:end]`` not matching the
    recorded ``entity_text`` — a sign of stale offsets) are returned without
    ``mask_start`` / ``mask_end`` for audit and are never written.

    Returns the (equal-length) masked content and the same entity list, with
    ``mask_start`` / ``mask_end`` stamped on the entities that were masked.
    """
    for ent in entities:
        try:
            start, end = int(ent["start"]), int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if start < 0 or end <= start or end > len(content):
            continue
        if content[start:end] != ent.get("entity_text"):
            continue
        ms = _entity_mask_span(ent, char_rules)
        if ms is not None:
            ent["mask_start"] = ms[0]
            ent["mask_end"] = ms[1]

    raw_spans = [
        (int(ent["mask_start"]), int(ent["mask_end"]))
        for ent in entities
        if "mask_start" in ent and "mask_end" in ent
    ]
    spans = _merge_spans_from_offsets(raw_spans)
    if not spans:
        return content, entities

    # Equal-length in-place rewrite, descending so earlier offsets stay valid.
    masked = content
    for span_start, span_end in sorted(spans, reverse=True):
        replacement = build_mask_text(masked[span_start:span_end], mask_chars[0], mask_chars[1])
        masked = masked[:span_start] + replacement + masked[span_end:]
    return masked, entities


def _process_text_batch(
    batch_items: list[tuple[int, int, str]],
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None,
    mask_chars: tuple[str, str],
    line_contents: dict[int, str],
    text_details: list[dict],
) -> None:
    """One model call over a batch of line slices; map entities back to lines.

    ``batch_items`` are ``(line_index, slice_start, slice_text)`` tuples; the
    same line may appear multiple times when it was intra-line split.
    Slices are joined with ``"\\n"``; entities fully inside one slice get that
    slice's start offset added and are masked on the line; entities crossing
    a slice/line boundary are appended for audit only and never masked —
    exactly the DOCX batch contract.
    """
    merged_text = _BATCH_SEPARATOR.join(item[2] for item in batch_items)
    try:
        entities = get_all_sensitive_info(merged_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    except Exception:
        # Never swallow: a failed detection call would otherwise leave every
        # line in the batch unmasked while the file is reported as MASKED.
        logger.exception("Failed to detect batch of %d text-line slices", len(batch_items))
        raise
    if not entities:
        return

    # [start, end) boundaries of each slice inside the merged text.
    offset = 0
    boundaries: list[tuple[int, int, int, int]] = []
    for line_idx, slice_start, slice_text in batch_items:
        end = offset + len(slice_text)
        boundaries.append((offset, end, line_idx, slice_start))
        offset = end + len(_BATCH_SEPARATOR)

    line_entities: dict[int, list[dict]] = {}
    cross_boundary: list[tuple[dict, int]] = []

    for ent in entities:
        try:
            ent_start = int(ent["start"])
            ent_end = int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        for b_start, b_end, line_idx, slice_start in boundaries:
            if ent_start >= b_start and ent_end <= b_end:
                local_ent = dict(ent)
                local_ent["start"] = slice_start + (ent_start - b_start)
                local_ent["end"] = slice_start + (ent_end - b_start)
                line_entities.setdefault(line_idx, []).append(local_ent)
                break
        else:
            # Cross-slice / cross-line entity: attach to the line where it
            # starts; audit only.
            for _b_start, b_end, line_idx, _slice_start in boundaries:
                if ent_start < b_end:
                    cross_boundary.append((ent, line_idx))
                    break

    # Mask each line against its CURRENT content. Masking is equal-length, so
    # absolute offsets remain stable across batches/slices.
    for line_idx, ents in line_entities.items():
        current = line_contents.get(line_idx)
        if current is None:
            continue
        new_content, _ = _apply_line_mask(current, ents, char_rules, mask_chars)
        line_contents[line_idx] = new_content
        for ent in ents:
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {"in_table": False, "paragraph_index": line_idx},
                }
            )

    for ent, line_idx in cross_boundary:
        text_details.append(
            {
                **ent,
                "kind": "text",
                "location": {"in_table": False, "paragraph_index": line_idx},
            }
        )


def mask_txt_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[TxtMaskedOutput, dict]:
    """Mask one ``.txt`` file in memory and return its output object + stats.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  Never writes
    to disk — the worker calls ``TxtMaskedOutput.save(output_path)`` after
    DB bookkeeping, exactly like the DOCX/PDF paths.

    Progress unit = one detection batch (one model call).  Raises
    :class:`MaskingInterruptedError` before any model call when
    ``should_stop_cb`` reports a stop; detection/config failures propagate
    (file marked FAILED) instead of producing a zero-entity "fake success".

    Returns ``(TxtMaskedOutput, stats_dict)`` with the same stats keys as the
    DOCX masker: ``text_entities_count`` / ``image_entities_count`` /
    ``images_masked_count`` / ``text_entities`` / ``image_entities`` (the
    image fields are always 0 / [] for TXT).
    """
    import io as _io
    if isinstance(file_path, _io.IOBase):
        _src: str | bytes = file_path.read()
    else:
        _src = file_path

    text, codec = read_text_file(_src)
    raw_lines = text.splitlines(keepends=True)

    # Mutable, non-blank line contents keyed by line index (index over ALL
    # lines, so blank lines keep their numbering). Endings are kept separate
    # and never participate in detection or masking.
    line_contents: dict[int, str] = {}
    line_endings: dict[int, str] = {}

    batch_split = load_batch_split()
    batch_max_chars = load_batch_max_chars()
    para_split = load_para_split()

    # Each unit is one batch: a list of (line_idx, slice_start, slice_text).
    units: list[list[tuple[int, int, str]]] = []
    batch: list[tuple[int, int, str]] = []
    batch_chars = 0

    def _flush_batch() -> None:
        nonlocal batch, batch_chars
        if batch:
            units.append(batch)
            batch = []
            batch_chars = 0

    for line_idx, raw_line in enumerate(raw_lines):
        content, ending = split_line_ending(raw_line)
        line_endings[line_idx] = ending
        if not content.strip():
            # Pure blank / whitespace line: preserved byte-for-byte, never
            # sent to the model (same rule as DOCX blank paragraphs).
            continue
        line_contents[line_idx] = content

        spans = split_text_by_chars(content, batch_max_chars) if para_split else [(0, len(content))]
        for slice_start, slice_end in spans:
            slice_text = content[slice_start:slice_end]
            if not batch_split:
                # Each slice gets its own model call; a normal line is one.
                units.append([(line_idx, slice_start, slice_text)])
                continue
            # Strictly greater-than, separator counted when the batch already
            # holds content — mirrors the DOCX batching math.
            sep_len = len(_BATCH_SEPARATOR) if batch else 0
            if batch and batch_chars + sep_len + len(slice_text) > batch_max_chars:
                _flush_batch()
                sep_len = 0
            batch.append((line_idx, slice_start, slice_text))
            batch_chars += sep_len + len(slice_text)

    _flush_batch()

    total_units = len(units)
    report_progress = adapt_progress_cb(progress_cb)
    if report_progress is not None:
        report_progress(0, total_units, None)

    char_rules = load_mask_char_rules()
    # Strictly configured replacement characters; TextMaskConfigError when
    # missing/invalid → file FAILED (same as DOCX / text-PDF).
    mask_chars = load_text_mask_chars()

    text_details: list[dict] = []
    done = 0

    for batch_items in units:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during txt masking")
        _process_text_batch(
            batch_items,
            mode,
            tenant_id,
            scope_ctx,
            char_rules,
            mask_chars,
            line_contents,
            text_details,
        )
        done += 1
        if report_progress is not None:
            line_ordinals = sorted({item[0] + 1 for item in batch_items})
            batch_chars = sum(len(item[2]) for item in batch_items)
            if len(batch_items) > 1:
                batch_chars += len(_BATCH_SEPARATOR) * (len(batch_items) - 1)
            detail: ProgressUnitDetail = {
                "unit_kind": "line",
                "chars": batch_chars,
                "unit_start": line_ordinals[0],
                "unit_end": line_ordinals[-1],
                "unit_count": len(line_ordinals),
            }
            report_progress(done, total_units, detail)

    # Reconstruct: masked (or untouched non-blank) lines + their original
    # endings, blank lines verbatim. Equal-length rewrites guarantee the
    # result has exactly the same line count and ending layout.
    out_parts: list[str] = []
    for line_idx, raw_line in enumerate(raw_lines):
        content = line_contents.get(line_idx)
        if content is None:
            out_parts.append(raw_line)
        else:
            out_parts.append(content + line_endings[line_idx])
    masked_text = "".join(out_parts)

    logger.info(
        "Masked txt in memory %s (lines=%d, batches=%d, text_entities=%d)",
        file_path if isinstance(file_path, str) else "bytes-input",
        len(raw_lines),
        total_units,
        len(text_details),
    )

    stats = {
        "text_entities_count": len(text_details),
        "image_entities_count": 0,
        "images_masked_count": 0,
        "text_entities": text_details,
        "image_entities": [],
    }
    return TxtMaskedOutput(masked_text, codec), stats
