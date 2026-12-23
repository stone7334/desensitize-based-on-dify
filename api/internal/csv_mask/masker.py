"""Mask CSV (.csv) files for the doc-masking pipeline.

CSV is delimited plain text, so this masker is the tabular sibling of
:mod:`internal.txt_mask.masker` and reuses the same detection / masking
semantics:

  * the file is decoded with the shared encoding detector and written back
    with the source codec (:mod:`internal.txt_mask.text_encoding`), so
    UTF-8 BOM / GBK / UTF-16 sources round-trip exactly like ``.txt``;
  * the delimiter is sniffed once (``,`` ``;`` ``\\t`` ``|``; comma on
    failure) and the file is parsed by a strict RFC 4180 scanner that records
    each field's unescaped value plus the raw source span of every value
    character;
  * detection runs at **row granularity**: all non-empty cells of a row are
    joined with ``"\\n"`` and sent to the model once (the same row-level
    contract as xlsx); entities straddling a cell/row boundary are audit
    only, exactly like cross-paragraph entities in TXT;
  * only characters inside a masked entity are rewritten — in place and
    equal-length — with the configured replacement characters, so
    delimiters, quoting, escaped ``""`` pairs and line endings stay
    byte-identical before/after masking;
  * consecutive rows are greedily merged into ``wpdfmaxchars`` batches
    (``wpdfbatch`` toggle), mirroring TXT batching so one model call can
    cover several short rows.

Like every masker this module never writes the masked copy itself: it
returns a :class:`CsvMaskedOutput` whose ``save()`` the worker calls through
the unified ``masked_obj.save(output_path)`` path.  The ``_text`` / ``_codec``
pair it exposes also lets ``_masked_obj_to_bytes`` upload the masked text
without a disk round-trip.
"""

import csv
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
    load_text_mask_chars,
)
from internal.raner_local.raner_infer import get_all_sensitive_info
from internal.txt_mask.text_encoding import encode_text, read_text_file
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

_BATCH_SEPARATOR = "\n"
_QUOTE_CHAR = '"'
_SNIFF_DELIMITERS = ",;\t|"


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving the ``.csv`` extension.

    ``report.csv`` → ``report_脱敏_20260924_153000.csv`` (same naming rule as
    the txt / docx / pdf / image maskers).
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


class CsvMaskedOutput:
    """In-memory masked CSV document, written via :meth:`save`.

    Mirrors ``TxtMaskedOutput`` so the worker's unified
    ``masked_obj.save(output_path)`` / bytes-upload path needs no CSV-specific
    branch.
    """

    _text: str
    _codec: str

    def __init__(self, text: str, codec: str) -> None:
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


class _Field:
    """One parsed CSV field: unescaped value + raw span of each value char.

    ``char_spans[i]`` is the ``[start, end)`` source slice that produced the
    i-th value character.  For escaped quotes (``""``) one value character
    maps to a two-character raw slice; for every other character the slice is
    exactly one character.  This mapping keeps masking byte-stable: the raw
    slice is replaced with an equal-length mask, never the unescaped value.
    """

    value: str
    char_spans: list[tuple[int, int]]

    def __init__(self, value: str, char_spans: list[tuple[int, int]]) -> None:
        self.value = value
        self.char_spans = char_spans


def _entity_mask_span(
    entity: dict,
    char_rules: dict[str, str | None] | None = None,
) -> tuple[int, int] | None:
    """Compute the char span ``[start, end)`` to mask for one entity.

    Faithful copy of ``internal.txt_mask.masker._entity_mask_span``: resolve
    the type's ``mask_char_rule`` via ``code`` first (rename-proof), then
    fall back to the ``entity_type`` Chinese label.  No rule / bad rule →
    mask the whole entity (fail closed so nothing leaks).  Returns ``None``
    only for a structurally invalid entity (missing / malformed offsets).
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


def _detect_delimiter(text: str) -> str:
    """Sniff the field delimiter from the first KB; comma when unsure."""
    sample = text[:4096]
    if not sample.strip():
        return ","
    try:
        return csv.Sniffer().sniff(sample, delimiters=_SNIFF_DELIMITERS).delimiter
    except csv.Error:
        return ","


def _scan_rows(text: str, delimiter: str) -> list[list[_Field]]:
    """Parse the whole file into rows of :class:`_Field` with raw offsets.

    RFC 4180 quoting is honoured (``""`` escapes, delimiters and newlines
    inside quotes).  Line endings are consumed as row terminators here and
    never become part of a value, so the reconstruct step can splice the
    masked spans straight back into ``text`` without touching them.
    """
    rows: list[list[_Field]] = []
    row: list[_Field] = []
    i = 0
    n = len(text)
    while i < n:
        chars: list[str] = []
        char_spans: list[tuple[int, int]] = []
        if text[i] == _QUOTE_CHAR:
            i += 1
            while i < n:
                ch = text[i]
                if ch == _QUOTE_CHAR:
                    if i + 1 < n and text[i + 1] == _QUOTE_CHAR:
                        chars.append(_QUOTE_CHAR)
                        char_spans.append((i, i + 2))
                        i += 2
                        continue
                    i += 1
                    break
                chars.append(ch)
                char_spans.append((i, i + 1))
                i += 1
            # Lenient tail after the closing quote, same as Python's csv reader.
            while i < n and text[i] not in (delimiter, "\r", "\n"):
                chars.append(text[i])
                char_spans.append((i, i + 1))
                i += 1
        else:
            while i < n and text[i] not in (delimiter, "\r", "\n"):
                chars.append(text[i])
                char_spans.append((i, i + 1))
                i += 1
        row.append(_Field("".join(chars), char_spans))
        if i < n and text[i] == delimiter:
            i += 1
            continue
        if text.startswith("\r\n", i):
            i += 2
        elif i < n:
            i += 1
        rows.append(row)
        row = []
    if row:
        rows.append(row)
    return rows


def _row_text(cells: list[_Field]) -> tuple[str, list[tuple[int, int, int]]]:
    """Join a row's non-empty values; return text + ``(col, start, end)`` spans."""
    parts: list[str] = []
    cell_spans: list[tuple[int, int, int]] = []
    cursor = 0
    for col, field in enumerate(cells):
        value = field.value
        if not value.strip():
            # Whitespace-only cells are preserved byte-for-byte and never
            # sent to the model (same rule as blank TXT lines).
            continue
        if parts:
            cursor += len(_BATCH_SEPARATOR)
        start = cursor
        end = start + len(value)
        parts.append(value)
        cell_spans.append((col, start, end))
        cursor = end
    return _BATCH_SEPARATOR.join(parts), cell_spans


def _merge_spans(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Sort and merge overlapping ``[start, end)`` raw spans."""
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


def _process_row_batch(
    batch_rows: list[tuple[int, str, list[_Field], list[tuple[int, int, int]]]],
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None,
    text_details: list[dict],
    masked_spans: list[tuple[int, int]],
) -> None:
    """One model call over a batch of rows; map entities back to raw spans.

    ``batch_rows`` entries are ``(row_index, row_text, fields, cell_spans)``.
    Entities fully inside one cell are masked (their raw span is appended to
    ``masked_spans``); entities crossing a cell/row boundary are appended to
    ``text_details`` for audit only — never masked, exactly like the TXT
    cross-line contract.
    """
    merged_text = _BATCH_SEPARATOR.join(item[1] for item in batch_rows)
    try:
        entities = get_all_sensitive_info(merged_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    except Exception:
        # Never swallow: a failed detection call would otherwise leave every
        # row in the batch unmasked while the file is reported as MASKED.
        logger.exception("Failed to detect batch of %d csv rows", len(batch_rows))
        raise
    if not entities:
        return

    boundaries: list[tuple[int, int, int, str, list[_Field], list[tuple[int, int, int]]]] = []
    offset = 0
    for row_index, row_text, fields, cell_spans in batch_rows:
        end = offset + len(row_text)
        boundaries.append((offset, end, row_index, row_text, fields, cell_spans))
        offset = end + len(_BATCH_SEPARATOR)

    for ent in entities:
        try:
            ent_start = int(ent["start"])
            ent_end = int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if ent_end <= ent_start:
            continue
        target = None
        for b_start, b_end, row_index, row_text, fields, cell_spans in boundaries:
            if ent_start >= b_start and ent_end <= b_end:
                target = (b_start, row_index, row_text, fields, cell_spans)
                break
        if target is None:
            # Cross-row entity: audit only, attach it to the row where it starts.
            for b_start, b_end, row_index, _row_text, _fields, _cell_spans in boundaries:
                if ent_start < b_end:
                    text_details.append(
                        {
                            **ent,
                            "kind": "text",
                            "location": {"in_table": True, "row": row_index},
                        }
                    )
                    break
            continue

        b_start, row_index, row_text, fields, cell_spans = target
        local_start = ent_start - b_start
        local_end = ent_end - b_start
        if row_text[local_start:local_end] != ent.get("entity_text"):
            # Stale / mismatched offsets → audit only, never write.
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {"in_table": True, "row": row_index},
                }
            )
            continue

        for col, cell_start, cell_end in cell_spans:
            if local_start >= cell_start and local_end <= cell_end:
                break
        else:
            # Entity straddles two cells (the "\n" separator) → audit only.
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {"in_table": True, "row": row_index},
                }
            )
            continue

        local_ent = dict(ent)
        local_ent["start"] = local_start
        local_ent["end"] = local_end
        mask_span = _entity_mask_span(local_ent, char_rules)
        if mask_span is None:
            continue
        mask_start, mask_end = mask_span
        value_start = mask_start - cell_start
        value_end = mask_end - cell_start
        field = fields[col]
        if value_start < 0 or value_end > len(field.char_spans) or value_end <= value_start:
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {"in_table": True, "row": row_index},
                }
            )
            continue

        raw_start = field.char_spans[value_start][0]
        raw_end = field.char_spans[value_end - 1][1]
        masked_spans.append((raw_start, raw_end))
        text_details.append(
            {
                **ent,
                "kind": "text",
                "location": {
                    "in_table": True,
                    "row": row_index,
                    "col": col,
                    "in_cell_start": value_start,
                    "in_cell_end": value_end,
                    "mask_start": raw_start,
                    "mask_end": raw_end,
                },
            }
        )


def mask_csv_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[CsvMaskedOutput, dict]:
    """Mask one ``.csv`` file in memory and return its output object + stats.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  Never writes to
    disk — the worker calls ``CsvMaskedOutput.save(output_path)`` after DB
    bookkeeping, exactly like the TXT / DOCX paths.

    Progress unit = one detection batch (one model call).  Raises
    :class:`MaskingInterruptedError` before any model call when
    ``should_stop_cb`` reports a stop; detection/config failures propagate
    (file marked FAILED) instead of producing a zero-entity "fake success".

    Returns ``(CsvMaskedOutput, stats_dict)`` with the same stats keys as the
    other text maskers: ``text_entities_count`` / ``image_entities_count`` /
    ``images_masked_count`` / ``text_entities`` / ``image_entities`` (image
    fields are always 0 / [] for CSV).
    """
    if isinstance(file_path, io.IOBase):
        _src: str | bytes = file_path.read()
    else:
        _src = file_path

    text, codec = read_text_file(_src)
    delimiter = _detect_delimiter(text)
    rows = _scan_rows(text, delimiter)

    batch_split = load_batch_split()
    batch_max_chars = load_batch_max_chars()

    # Rows that carry at least one non-empty cell.  Fully blank rows are kept
    # byte-for-byte (the reconstruct step only rewrites detected spans).
    prepared: list[tuple[int, str, list[_Field], list[tuple[int, int, int]]]] = []
    for row_index, fields in enumerate(rows):
        row_text, cell_spans = _row_text(fields)
        if row_text:
            prepared.append((row_index, row_text, fields, cell_spans))

    units: list[list[tuple[int, str, list[_Field], list[tuple[int, int, int]]]]] = []
    batch: list[tuple[int, str, list[_Field], list[tuple[int, int, int]]]] = []
    batch_chars = 0
    for item in prepared:
        if not batch_split:
            units.append([item])
            continue
        sep_len = len(_BATCH_SEPARATOR) if batch else 0
        if batch and batch_chars + sep_len + len(item[1]) > batch_max_chars:
            units.append(batch)
            batch = []
            batch_chars = 0
            sep_len = 0
        batch.append(item)
        batch_chars += sep_len + len(item[1])
    if batch:
        units.append(batch)

    total_units = len(units)
    report_progress = adapt_progress_cb(progress_cb)
    if report_progress is not None:
        report_progress(0, total_units, None)

    char_rules = load_mask_char_rules()
    # Strictly configured replacement characters; TextMaskConfigError when
    # missing/invalid → file FAILED (same as the DOCX / TXT maskers).
    mask_chars = load_text_mask_chars()

    text_details: list[dict] = []
    masked_spans: list[tuple[int, int]] = []
    done = 0

    for batch_rows in units:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during csv masking")
        _process_row_batch(
            batch_rows,
            mode,
            tenant_id,
            scope_ctx,
            char_rules,
            text_details,
            masked_spans,
        )
        done += 1
        if report_progress is not None:
            row_ordinals = sorted({item[0] + 1 for item in batch_rows})
            batch_chars = sum(len(item[1]) for item in batch_rows)
            if len(batch_rows) > 1:
                batch_chars += len(_BATCH_SEPARATOR) * (len(batch_rows) - 1)
            detail: ProgressUnitDetail = {
                "unit_kind": "row",
                "chars": batch_chars,
                "unit_start": row_ordinals[0],
                "unit_end": row_ordinals[-1],
                "unit_count": len(row_ordinals),
            }
            report_progress(done, total_units, detail)

    # Rebuild once: replace the merged raw spans (descending not needed —
    # equal-length masks never shift later offsets) with width-aware mask chars.
    masked_text = text
    spans = _merge_spans(masked_spans)
    if spans:
        parts: list[str] = []
        last = 0
        for span_start, span_end in spans:
            parts.append(text[last:span_start])
            parts.append(build_mask_text(text[span_start:span_end], mask_chars[0], mask_chars[1]))
            last = span_end
        parts.append(text[last:])
        masked_text = "".join(parts)

    logger.info(
        "Masked csv in memory %s (rows=%d, batches=%d, text_entities=%d)",
        file_path if isinstance(file_path, str) else "bytes-input",
        len(rows),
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
    return CsvMaskedOutput(masked_text, codec), stats
