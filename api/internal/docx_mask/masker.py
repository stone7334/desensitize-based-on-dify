"""Core docx masking logic (批量文档脱敏).

Rewrites a ``.docx`` file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified:

- Text (body paragraphs + tables, nested tables included): every text
  span detected by the same underlying engines used by sensitive
  detection (``internal.raner_local.raner_infer.get_all_sensitive_info``,
  which dispatches RaNER+regex / MemPrivacy by mode) is replaced with an
  equal-length star mask — one star per original character, full-width
  ``＊`` for CJK/full-width characters and half-width ``*`` otherwise.
  Each type's configurable ``mask_char_rule`` (settings UI → type edit
  modal) is honoured: when set, only the configured sub-range of each
  entity is masked; no rule → mask the whole entity (historical default).
- Embedded images: each image part of the document body is analysed with
  the same image-detection engines used by sensitive detection
  (Qwen2-VL / PP-OCR fallback), then burned with the configured mask
  mode (black blocks or colored highlight frames) via the shared
  ``internal.image_mask.burn_in.burn_masked_image`` and replaced inside
  the document package.  The same ``mask_char_rule`` is honoured here
  (char-level rectangles within the entity bbox).

This module contains ONLY docx-specific logic; all detection and
mask-burning capabilities are reused from the project's internal
low-level modules.
"""

import logging
import os
import tempfile
import unicodedata
from collections.abc import Callable
from typing import Any

from docx import Document as DocxDocument
from docx.oxml.ns import qn
from docx.text.paragraph import Paragraph
from docx.text.run import Run

from core.rag.extractor.doc_converter import convert_doc_to_docx
from internal.image_mask.burn_in import (
    get_mask_mode,
    load_mask_char_rules,
    parse_mask_char_rule,
)
from internal.masking_common import MaskingInterruptedError, ModelUnavailableError
from internal.qwen_vl.qwen_vl_infer import detect_image_sensitive_entities
from internal.raner_local.raner_infer import get_all_sensitive_info
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

# Mask characters: the full-width star keeps the visual width of CJK /
# full-width characters; the half-width star is used for ASCII and other
# narrow characters.
_FULLWIDTH_MASK_CHAR = "＊"
_HALFWIDTH_MASK_CHAR = "*"

# code_dictionary keys for Word/PDF batch settings
_CODE_TYPE_BATCH_SPLIT = "wpdfbatch"
_CODE_TYPE_BATCH_MAX_CHARS = "wpdfmaxchars"
# 段内切分送检：单个段落超过单批最大字符数时按软边界切片
_CODE_TYPE_PARA_SPLIT = "wpdfparasplit"


def _load_batch_split() -> bool:
    """从 code_dictionary 读取段落合并开关，默认 True（开启）。"""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == _CODE_TYPE_BATCH_SPLIT)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def _load_para_split() -> bool:
    """从 code_dictionary 读取段内切分开关，默认 True（开启）。"""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == _CODE_TYPE_PARA_SPLIT)
        )
        if not entry:
            return True
        return entry.code_name.strip().lower() in ("1", "true", "yes", "on")
    except Exception:
        return True


def _load_batch_max_chars() -> int:
    """从 code_dictionary 读取单批最大字符数，默认 4100，范围 100~200000。"""
    try:
        from sqlalchemy import select

        from extensions.ext_database import db
        from models.code_dictionary import CodeDictionary

        entry = db.session.scalar(
            select(CodeDictionary).where(CodeDictionary.code_type == _CODE_TYPE_BATCH_MAX_CHARS)
        )
        if not entry:
            return 4100
        n = int(entry.code_name)
        return max(100, min(200000, n))
    except Exception:
        return 4100


def _mask_for(original: str) -> str:
    """Build the equal-length mask written over ``original``.

    Each character is replaced by one star: full-width ``＊`` for
    East-Asian wide/full-width characters (CJK ideographs, CJK
    punctuation, full-width letters/digits, …) so the masked text keeps
    roughly the original visual width, half-width ``*`` for everything
    else. The result is always exactly ``len(original)`` characters, so
    the masked document layout and the recorded char offsets stay stable.
    """
    return "".join(
        _FULLWIDTH_MASK_CHAR
        if unicodedata.east_asian_width(ch) in ("W", "F")
        else _HALFWIDTH_MASK_CHAR
        for ch in original
    )


# ---------------------------------------------------------------------------
# Text masking
# ---------------------------------------------------------------------------


def _iter_table_paragraphs(table, table_path: list[int], out: list[tuple]) -> None:
    """Append ``(paragraph, table_location)`` for a table, recursing nested.

    Iteration order is identical to the original flattening: rows in order,
    each row's grid cells in column order, the cell's own paragraphs first,
    then any nested tables inside that cell.

    ``table_path`` is the 0-based ordinal path from the outermost table —
    e.g. ``[0]`` for the first top-level table, ``[0, 1]`` for the second
    nested table inside a cell of the first. ``table_index`` is always
    ``table_path[0]`` (the top-level table ordinal). Merged cells are
    reported per grid column (python-docx repeats the same cell object),
    which preserves the pre-existing paragraph iteration exactly.
    """
    for row_index, row in enumerate(table.rows):
        for col_index, cell in enumerate(row.cells):
            for cell_paragraph_index, para in enumerate(cell.paragraphs):
                location = {
                    "in_table": True,
                    "table_index": table_path[0],
                    "table_path": list(table_path),
                    "row_index": row_index,
                    "col_index": col_index,
                    "cell_paragraph_index": cell_paragraph_index,
                }
                out.append((para, location))
            for nested_index, nested in enumerate(cell.tables):
                _iter_table_paragraphs(nested, [*table_path, nested_index], out)


def _iter_annotated_paragraphs(doc) -> list[tuple[Paragraph, int, dict]]:
    """All body paragraphs as ``(paragraph, paragraph_index, location)``.

    Covers top-level paragraphs plus every table cell's paragraphs (nested
    tables included). ``paragraph_index`` is the global 0-based ordinal in
    traversal order (top-level paragraphs first, then tables), matching the
    order masking runs in. Headers/footers are out of scope.
    """
    items: list[tuple[Paragraph, dict]] = []
    for para in doc.paragraphs:
        items.append((para, {"in_table": False}))
    for table_index, table in enumerate(doc.tables):
        _iter_table_paragraphs(table, [table_index], items)
    return [(para, index, location) for index, (para, location) in enumerate(items)]


def _run_offsets(runs: list[Run]) -> list[tuple[int, int]]:
    """Char span [start, end) of each run inside the concatenated text."""
    spans: list[tuple[int, int]] = []
    offset = 0
    for run in runs:
        length = len(run.text)
        spans.append((offset, offset + length))
        offset += length
    return spans


def _merge_spans_from_offsets(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Merge a list of ``[start, end)`` offsets into non-overlapping spans.

    Skips malformed entries (end <= start / negative / etc.).  Sorts first
    so the merge is deterministic regardless of input order.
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
    """Compute the absolute char span [start, end) to actually mask for one entity.

    Resolves the type's ``mask_char_rule`` (settings-configurable char-range,
    same source as image masking) via ``code`` first (rename-proof), then
    falls back to ``entity_type`` label match.  No rule → mask the whole
    entity (the historical default).  A rule that would mask nothing (e.g.
    ``"1,1"`` on a 1-char entity masks char 0..1 but is fine; out-of-range
    start → full fallback) is treated as a bad config and falls back to
    masking everything so the entity never leaks.

    Returns ``None`` when the entity is structurally invalid (missing
    start/end / malformed offsets).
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
            # Negative start / end count from the end, same as image path.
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


def _get_paragraph_text(para: Paragraph) -> str | None:
    """拼接段落的 run 文本，空白或无 run 时返回 None。"""
    runs = list(para.runs)
    if not runs:
        return None
    text = "".join(run.text for run in runs)
    if not text.strip():
        return None
    return text


def _resolve_and_apply_mask(
    para: Paragraph,
    entities: list[dict],
    char_rules: dict[str, str | None] | None,
    text: str,
) -> list[dict]:
    """对预检测实体解析 mask 范围并重写 run 文本。

    接受 ``start``/``end`` 相对于 ``text``（段落拼接文本）的实体列表，
    逐个解析 ``mask_char_rule``、校验 ``entity_text``，然后将不重叠的
    mask 范围按降序写入段落的 run。校验失败的实体不会被赋值
    ``mask_start``/``mask_end``，但仍保留在返回列表中供审计。

    与批量检测路径配合：先合并多个段落做一次模型调用，再把实体分发
    回各段落，对每个段落调用本函数完成打码。
    """
    runs = list(para.runs)

    for ent in entities:
        try:
            start, end = int(ent["start"]), int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if start < 0 or end <= start or end > len(text):
            continue
        if text[start:end] != ent.get("entity_text"):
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
        return entities

    run_spans = _run_offsets(runs)
    for span_start, span_end in sorted(spans, reverse=True):
        mask_text = _mask_for(text[span_start:span_end])
        marker_written = False
        for run, (run_start, run_end) in zip(runs, run_spans):
            if run_end <= span_start or run_start >= span_end:
                continue
            local_start = max(span_start, run_start) - run_start
            local_end = min(span_end, run_end) - run_start
            original = run.text
            if not marker_written:
                run.text = original[:local_start] + mask_text + original[local_end:]
                marker_written = True
            else:
                run.text = original[:local_start] + original[local_end:]

    return entities


_BATCH_SEPARATOR = "\n"

# Intra-paragraph splitting (段内切分送检) soft-boundary classes, in priority
# order: sentence endings > newlines > clause endings > whitespace.
_SENTENCE_END_CHARS = "。！？!?…；;"
# Closing quotes/brackets directly after a sentence ending stay attached
# to the preceding piece.
_CLOSING_AFTER_SENTENCE = "\"”’」』）)】》"
_CLAUSE_END_CHARS = "，、,"
_WHITESPACE_CHARS = " \t"


def _find_soft_cut_offset(window: str) -> int | None:
    """Return the exclusive cut offset inside ``window`` at a soft boundary.

    Tries boundary classes in priority order (sentence ending → newline →
    clause ending → whitespace), each time choosing the **last** occurrence
    of that class within the window — a sentence break is preferred even
    when a clause break sits closer to the window edge.  Closing
    quotes/brackets directly after a sentence ending are kept with the
    preceding piece.  Returns ``None`` when the window has no usable
    boundary (caller hard-cuts at the cap).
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


def _split_paragraph_text(text: str, max_chars: int) -> list[tuple[int, int]]:
    """Split one paragraph into contiguous ``[start, end)`` spans.

    Used when 段内切分送检 is enabled and a single paragraph is longer than
    the per-batch character cap: every returned span is at most
    ``max_chars`` long, spans are contiguous and cover ``text`` exactly,
    so callers can map detected entity offsets back to absolute
    paragraph-local offsets and mask runs as usual.

    A paragraph at or under the cap is returned untouched (one span — zero
    behavioural change for normal paragraphs).  Longer paragraphs are
    greedily filled; inside each capped window the split prefers soft
    boundaries (sentence punctuation → newline → clause punctuation →
    whitespace) and keeps the boundary character with the preceding piece.
    Windows without any soft boundary (e.g. one long unpunctuated token)
    are hard-cut at exactly ``max_chars`` so splitting always terminates.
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
        window = text[pos:pos + max_chars]
        cut = _find_soft_cut_offset(window) or max_chars
        # Defensive: never emit an empty or over-long piece.
        cut = max(1, min(cut, max_chars))
        spans.append((pos, pos + cut))
        pos += cut
    return spans


def _process_text_batch(
    batch_items: list[tuple[Paragraph, int, dict, int, str]],
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None,
    text_details: list[dict],
) -> None:
    """一次模型调用处理一批段落切片，检测后将实体映射回原段落打码。

    ``batch_items`` 为 ``(paragraph, paragraph_index, location,
    slice_start, slice_text)`` 列表；同一段落可能出现多次——段内切分
    送检会把超长段落切成多个连续切片，切片按 ``\\n`` 拼接后发给模型。
    完全落在某一切片内的实体会加上该切片的段落内起始偏移，换算为段落内
    绝对偏移，然后按段落分组调用 run 级打码（实体的 start/end 始终是
    段落全文坐标）。同一段落的切片可能分散在多个批次（多次模型调用），
    打码前直接读取段落 run 当前文本即可——打码是等长改写，绝对偏移在
    各批次间保持稳定。跨切片实体——包括同一段落跨切分边界和跨段落的
    实体——仅记录审计，不打码。
    """
    merged_text = _BATCH_SEPARATOR.join(item[4] for item in batch_items)
    try:
        entities = get_all_sensitive_info(
            merged_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx
        )
    except ModelUnavailableError:
        raise
    except Exception:
        logger.exception("Failed to detect batch of %d paragraph slices", len(batch_items))
        return
    if not entities:
        return

    # 各切片在合并文本中的 [start, end) 边界
    offset = 0
    boundaries: list[tuple[int, int, Paragraph, int, dict, int, str]] = []
    for para, idx, loc, slice_start, slice_text in batch_items:
        end = offset + len(slice_text)
        boundaries.append((offset, end, para, idx, loc, slice_start, slice_text))
        offset = end + len(_BATCH_SEPARATOR)

    # 按段落（paragraph_index）收集元数据以及换算成段落内绝对偏移的实体。
    para_meta: dict[int, tuple[Paragraph, dict]] = {}
    para_entities: dict[int, list[dict]] = {}
    cross_boundary: list[tuple[dict, int, dict]] = []

    for _b_start, _b_end, para, idx, loc, _slice_start, _slice_text in boundaries:
        para_meta.setdefault(idx, (para, loc))

    for ent in entities:
        try:
            ent_start = int(ent["start"])
            ent_end = int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        for b_start, b_end, _para, idx, _loc, slice_start, _slice_text in boundaries:
            if ent_start >= b_start and ent_end <= b_end:
                local_ent = dict(ent)
                local_ent["start"] = slice_start + (ent_start - b_start)
                local_ent["end"] = slice_start + (ent_end - b_start)
                para_entities.setdefault(idx, []).append(local_ent)
                break
        else:
            # 跨切片/跨段落实体：挂到起始切片所属段落，仅审计不打码。
            for _b_start, b_end, _para, idx, loc, _s, _t in boundaries:
                if ent_start < b_end:
                    cross_boundary.append((ent, idx, loc))
                    break

    # 逐段打码：读取段落 run 当前文本作为绝对偏移基准。打码为等长改写，
    # 本批次实体落在尚未处理的切片区间，先前批次的打码不影响这些偏移。
    for idx, (para, loc) in para_meta.items():
        ents = para_entities.get(idx)
        if not ents:
            continue
        para_text = _get_paragraph_text(para)
        if para_text is None:
            continue
        _resolve_and_apply_mask(para, ents, char_rules, para_text)
        for ent in ents:
            text_details.append({
                **ent,
                "kind": "text",
                "location": {**loc, "paragraph_index": idx},
            })

    # 跨边界实体仅审计
    for ent, idx, loc in cross_boundary:
        text_details.append({
            **ent,
            "kind": "text",
            "location": {**loc, "paragraph_index": idx},
        })


def _mask_paragraph(
    para: Paragraph,
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None = None,
) -> list[dict]:
    """单段落检测+打码（关闭合并时的向后兼容路径）。"""
    text = _get_paragraph_text(para)
    if text is None:
        return []
    entities = get_all_sensitive_info(text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    if not entities:
        return []
    return _resolve_and_apply_mask(para, entities, char_rules, text)


def _paragraph_has_content(para: Paragraph) -> bool:
    """True iff the paragraph carries any text or inline image content.

    Used as the single source of truth for deciding whether a paragraph
    counts toward the merged progress total.  One paragraph = one unit —
    even when it has both text and an embedded image, it must NOT be
    double-counted as two units.  Pure blank paragraphs (``.text`` empty
    *and* no ``<w:drawing>``) are the only ones filtered out.
    """
    if para.text.strip() != "":
        return True
    # Images, charts and other inline objects live under ``<w:drawing>`` /
    # legacy ``<w:pict>`` nodes — python-docx does not expose them via
    # ``.text`` so we have to check the element tree.
    part = para._element  # type: ignore[attr-defined]
    return bool(part.findall(".//" + qn("w:drawing")) or part.findall(".//" + qn("w:pict")))


def _paragraph_has_text(para: Paragraph) -> bool:
    """True iff the paragraph has non-whitespace text runs.

    Used only by the text-masking phase's internal work queue so we can
    skip expensive model inference on paragraphs that only carry images.
    Must NOT be used for progress counting — that always uses
    ``_paragraph_has_content`` so a paragraph that has images but no
    text still contributes exactly one unit to the merged total.
    """
    return para.text.strip() != ""


# XML attribute names (Clark notation) for the two ways docx embeds images.
# ``qn`` resolves modern prefixes through python-docx's own namespace
# table; legacy VML is not registered there so its namespace URI is
# written out literally.
_R_EMBED_ATTR = qn("r:embed")
_R_ID_ATTR = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
_A_BLIP_TAG = ".//" + qn("a:blip")
_V_IMAGEDATA_TAG = ".//{urn:schemas-microsoft-com:vml}imagedata"


def _paragraph_image_part_names(doc, para: Paragraph) -> list[str]:
    """Return image-part names referenced by one paragraph, in document order.

    Modern drawings embed images via ``<a:blip r:embed="rIdX">``; legacy
    VML uses ``<v:imagedata r:id="rIdX">``.  Both are resolved through the
    document part's relationships and filtered to image relationships.
    Duplicate references within the same paragraph are collapsed.
    """
    element = para._element  # type: ignore[attr-defined]
    rel_ids = [
        *(node.get(_R_EMBED_ATTR) for node in element.findall(_A_BLIP_TAG)),
        *(node.get(_R_ID_ATTR) for node in element.findall(_V_IMAGEDATA_TAG)),
    ]
    names: list[str] = []
    for rel_id in rel_ids:
        part = _resolve_image_part(doc, rel_id)
        if part is None:
            continue
        name = str(part.partname)
        if name not in names:
            names.append(name)
    return names


def _resolve_image_part(doc, rel_id: str | None):
    """Resolve an ``r:embed`` / ``r:id`` value to an image package part."""
    if not rel_id:
        return None
    rel = doc.part.rels.get(rel_id)
    if rel is None or rel.reltype not in _IMAGE_RELS:
        return None
    try:
        part = rel.target_part
    except (KeyError, AttributeError):
        return None
    if part is not None and part.blob:
        return part
    return None


# ---------------------------------------------------------------------------
# Image masking
# ---------------------------------------------------------------------------


_IMAGE_RELS = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
)


def _document_image_parts(doc) -> list:
    """Image parts referenced by the main document part (body scope)."""
    parts: list = []
    seen_ids: set[str] = set()
    for rel_id, rel in doc.part.rels.items():
        if rel_id in seen_ids or rel.reltype not in _IMAGE_RELS:
            continue
        seen_ids.add(rel_id)
        try:
            part = rel.target_part
        except (KeyError, AttributeError):
            continue
        if part is not None and part.blob:
            parts.append(part)
    return parts


# Element tags for the two image embed shapes (the constants near
# ``_paragraph_image_part_names`` are xpath strings, not bare tags).
_BLIP_TAG = qn("a:blip")
_VML_IMAGEDATA_TAG = "{urn:schemas-microsoft-com:vml}imagedata"
# Legacy VML copies inside <mc:Fallback> are never rendered by docx-preview
# (it renders the <mc:Choice> branch), so they must not consume an index.
_MC_FALLBACK_TAG = (
    "{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback"
)


def _document_image_part_order(doc) -> list[str]:
    """Body image part names in visual (XML document) order, deduped.

    This is the order the frontend ``image_index`` must index: docx-preview
    emits ``<img>`` nodes in document order, while the package relationship
    (.rels) order follows insertion history and can disagree.
    """
    names: list[str] = []
    seen: set[str] = set()
    for node in doc.element.body.iter():
        if node.tag == _BLIP_TAG:
            rel_id = node.get(_R_EMBED_ATTR)
        elif node.tag == _VML_IMAGEDATA_TAG:
            rel_id = node.get(_R_ID_ATTR)
        else:
            continue
        if not rel_id:
            continue
        if any(ancestor.tag == _MC_FALLBACK_TAG for ancestor in node.iterancestors()):
            continue
        part = _resolve_image_part(doc, rel_id)
        if part is None:
            continue
        name = str(part.partname)
        if name not in seen:
            seen.add(name)
            names.append(name)
    return names


def _detect_image_entities(img_bytes: bytes, image_url: str, engine: str, mode: str, tenant_id: str) -> Any:
    """Run the same engine selection as the detection pipeline.

    ``"ocr"`` (PP-OCR + text-mode pipeline) when configured and available,
    otherwise Qwen2-VL end-to-end.  Both return the project-wide entity
    schema with ``image_bbox`` coordinates as consumed by
    ``burn_masked_image``.
    """
    # Imported lazily so a missing optional paddleocr install never breaks
    # the module import (mirrors the detection pipeline behaviour).
    from internal.paddle_ocr.ocr_infer import (
        detect_image_sensitive_entities_via_ocr,
        is_ocr_available,
    )

    if engine == "ocr" and is_ocr_available():
        return detect_image_sensitive_entities_via_ocr(img_bytes, image_url, mode=mode, tenant_id=tenant_id)
    return detect_image_sensitive_entities(img_bytes, image_url)


def _get_image_engine() -> str | None:
    """Read the configured image detection engine (same source as detection)."""
    try:
        # Shared with the detection pipeline (controller-level helper).
        from controllers.console.raner.ner import get_image_detection_engine

        return get_image_detection_engine()
    except Exception:
        logger.warning("Failed to read image detection engine, falling back to Qwen2-VL")
        return None


def _process_image_part(
    part,
    image_index: int,
    engine: str | None,
    mode: str,
    tenant_id: str,
    mask_mode: str,
    char_rules,
) -> tuple[list[dict], bool]:
    """Detect entities in one image part and burn the mask back into it.

    Returns ``(entity_details, burned)``.  ``entity_details`` carries the
    ``kind:"image"`` / ``image_index`` / ``image_part`` augmentation used
    by persistence and the frontend sidebar; ``burned`` is True only when
    a rewritten image blob was actually written back.
    """
    from internal.image_mask.burn_in import burn_masked_image

    image_url = str(part.partname)
    try:
        entities = _detect_image_entities(part.blob, image_url, engine or "vl", mode, tenant_id)
    except ModelUnavailableError:
        raise  # Backend down — abort the file (task aborts too).
    except Exception:
        logger.exception("Image detection failed for %s, image left unchanged", image_url)
        return [], False
    if not entities:
        return [], False

    details = [
        {
            **ent,
            "kind": "image",
            "image_index": image_index,
            "image_part": image_url,
        }
        for ent in entities
    ]
    try:
        masked_bytes = burn_masked_image(part.blob, entities, mask_mode, char_rules)
    except Exception:
        logger.exception("Image mask burning failed for %s, image left unchanged", image_url)
        return details, False
    if masked_bytes:
        part._blob = masked_bytes
        return details, True
    return details, False


def mask_document(
    doc,
    mode: str,
    tenant_id: str,
    scope_ctx,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    batch_split: bool = False,
    batch_max_chars: int = 4100,
    para_split: bool = True,
) -> tuple[list[dict], list[dict], int]:
    """Mask text and images of an open python-docx document in place.

    当 ``batch_split=True`` 时，连续的纯文本段落（无图片）会按
    ``batch_max_chars`` 贪心合并，一次模型调用处理多个段落，显著减少
    模型调用次数。含图片的段落始终单独处理（图片需独立 OCR/VL）。

    当 ``para_split=True``（段内切分送检）时，单个纯文本段落本身超过
    ``batch_max_chars`` 会先按句号/换行等软边界切成多个连续切片
    （见 :func:`_split_paragraph_text`），再分别送检，避免超长段落超出
    模型上下文；切片实体偏移映射回段落 run 打码，跨切片实体仅审计。
    ``batch_split=False`` 时段落间不合并，但超长段落自身的切片仍逐片
    送检。两个开关都关闭时，每个段落一次送检（历史行为）。

    Progress 以**处理单元**为单位：合并时每个批次计 1 个单元，
    单独处理的含图片段落各计 1 个单元，孤儿图片各计 1 个单元。
    """
    annotated = [
        item for item in _iter_annotated_paragraphs(doc)
        if _paragraph_has_content(item[0])
    ]

    # Global ordering of image parts
    all_parts = _document_image_parts(doc)
    parts_by_name = {str(part.partname): part for part in all_parts}
    ordered_names = _document_image_part_order(doc)
    ordered = set(ordered_names)
    for part in all_parts:
        name = str(part.partname)
        if name not in ordered:
            ordered.add(name)
            ordered_names.append(name)
    part_order = {name: index for index, name in enumerate(ordered_names)}

    # Resolve every paragraph's referenced image parts up front
    paragraph_image_names: list[list[str]] = []
    referenced_names: set[str] = set()
    for para, _idx, _loc in annotated:
        names = _paragraph_image_part_names(doc, para)
        paragraph_image_names.append(names)
        referenced_names.update(names)
    orphan_names = [name for name in part_order if name not in referenced_names]

    # ------------------------------------------------------------------
    # 构建处理单元：纯文本段落先按段内切分开关切成切片，再按合并开关
    # 贪心跨段落累加为批次；含图片/无 run 文本的段落单独处理。
    # batch item = (paragraph, paragraph_index, location, 段落内切片起点, 切片文本)
    # ------------------------------------------------------------------
    units: list[tuple] = []
    batch: list[tuple[Paragraph, int, dict, int, str]] = []
    batch_chars = 0

    def _flush_batch():
        nonlocal batch, batch_chars
        if batch:
            units.append(("batch", batch))
            batch = []
            batch_chars = 0

    for (para, idx, loc), image_names in zip(annotated, paragraph_image_names):
        is_text_only = _paragraph_has_text(para) and not image_names
        text = _get_paragraph_text(para) if is_text_only else None

        if text is None:
            # 含图片段落或无 run 文本段落：图片需独立 OCR/VL，维持单单元路径；
            # 其中的文本仍在该路径内逐段检测打码。
            _flush_batch()
            units.append(("single", (para, idx, loc), image_names))
            continue

        # 段内切片：开启且超长时按软边界切成多片；关闭（或不超长）时一片，
        # 此时切片起点恒为 0、切片即段落全文，与历史行为完全一致。
        spans = (
            _split_paragraph_text(text, batch_max_chars)
            if para_split
            else [(0, len(text))]
        )

        for slice_start, slice_end in spans:
            slice_text = text[slice_start:slice_end]
            if not batch_split:
                # 不跨段落/切片合并：每片独占一个批次（普通段落恰好一批）。
                units.append(("batch", [(para, idx, loc, slice_start, slice_text)]))
                continue
            sep_len = len(_BATCH_SEPARATOR) if batch else 0
            if batch and batch_chars + sep_len + len(slice_text) > batch_max_chars:
                _flush_batch()
                sep_len = 0
            batch.append((para, idx, loc, slice_start, slice_text))
            batch_chars += sep_len + len(slice_text)

    _flush_batch()

    total_units = len(units) + len(orphan_names)
    if progress_cb is not None:
        progress_cb(0, total_units)

    engine = _get_image_engine()
    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()

    text_details: list[dict] = []
    image_details: list[dict] = []
    processed_parts: set[str] = set()
    images_masked = 0
    done = 0

    def _check_stop() -> None:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during docx masking")

    for unit in units:
        _check_stop()
        unit_type = unit[0]

        if unit_type == "batch":
            batch_items = unit[1]
            try:
                _process_text_batch(
                    batch_items, mode, tenant_id, scope_ctx,
                    char_rules, text_details,
                )
            except ModelUnavailableError:
                raise
            except Exception:
                logger.exception(
                    "Failed to process batch of %d paragraph slices", len(batch_items)
                )

        elif unit_type == "single":
            para, paragraph_index, base_location = unit[1]
            image_names = unit[2]

            # 文本检测（单段落，向后兼容路径）
            if _paragraph_has_text(para):
                try:
                    entities = _mask_paragraph(
                        para, mode, tenant_id, scope_ctx, char_rules
                    )
                except ModelUnavailableError:
                    raise
                except Exception:
                    logger.exception("Failed to mask paragraph, skipping it")
                    entities = []
                location = {**base_location, "paragraph_index": paragraph_index}
                for ent in entities:
                    text_details.append({**ent, "kind": "text", "location": location})

            # 图片处理
            for name in image_names:
                if name in processed_parts:
                    continue
                _check_stop()
                processed_parts.add(name)
                details, burned = _process_image_part(
                    parts_by_name[name],
                    part_order[name],
                    engine,
                    mode,
                    tenant_id,
                    mask_mode,
                    char_rules,
                )
                image_details.extend(details)
                if burned:
                    images_masked += 1

        done += 1
        if progress_cb is not None:
            progress_cb(done, total_units)

    # 孤儿图片
    for name in orphan_names:
        if name not in processed_parts:
            _check_stop()
            processed_parts.add(name)
            details, burned = _process_image_part(
                parts_by_name[name],
                part_order[name],
                engine,
                mode,
                tenant_id,
                mask_mode,
                char_rules,
            )
            image_details.extend(details)
            if burned:
                images_masked += 1
        done += 1
        if progress_cb is not None:
            progress_cb(done, total_units)

    return text_details, image_details, images_masked


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving its extension.

    ``<原名>_脱敏_<yyyyMMdd_HHmmss><原扩展名>`` — e.g. ``report.doc`` →
    ``report_脱敏_20260924_153000.doc``; ``report.docx`` →
    ``report_脱敏_20260924_153000.docx``.  For ``.doc`` sources the masked
    output is written back as ``.doc`` (see the save-site round-trip in
    ``tasks/doc_masking_task.py``).
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


def mask_docx_file(
    file_path: str,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: Callable[[int, int], None] | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
) -> tuple:
    """Mask one docx file **in memory**. Does NOT write to disk — the caller
    is responsible for ``doc.save(output_path)`` once DB state has been
    prepared, so file write and DB commit stay in the same transactional
    boundary (if DB update fails after mask succeeds, no orphan masked file
    is left on disk).

    Accepts both ``.docx`` and legacy ``.doc`` paths: a ``.doc`` is first
    converted to ``.docx`` in a temp dir via LibreOffice headless
    (``doc_converter.convert_doc_to_docx``), then the converted copy is
    masked.  The masked output is always a ``.docx`` (see
    :func:`build_masked_output_path`).

    Never modifies ``file_path``.  Raises :class:`MaskingInterruptedError`
    when ``should_stop_cb`` reports the task was halted mid-mask.  All other
    per-paragraph / per-image failures are logged and skipped.

    ``progress_cb(processed, total)`` (optional) reports progress in
    **paragraph units** — every ``<w:p>`` element that has text or an
    embedded image counts as exactly one unit, regardless of whether it
    carries text-only, image-only, or both.  Pure-blank paragraphs are
    filtered out and skipped entirely (no model call, no progress tick).

    ``should_stop_cb()`` (optional) is polled before every paragraph
    iteration and every orphan image.  When it returns True the function
    raises :class:`MaskingInterruptedError` BEFORE returning, so the caller
    never gets a half-masked document.

    Text detection and image detection/burning for a paragraph happen in
    the same loop iteration, so a tick is emitted only when that
    paragraph's real work is finished — image-only documents no longer
    jump straight to full at the start.

    Returns ``(masked_document, stats_dict)`` where the document is ready
    to be saved and ``stats_dict`` contains:
    ``{"text_entities_count", "image_entities_count", "images_masked_count",
    "text_entities", "image_entities"}``.
    """
    # ---- legacy .doc -> .docx conversion ---------------------------------
    # python-docx only understands OOXML (.docx).  Legacy binary (.doc) files
    # are converted on the fly via LibreOffice headless — the exact same
    # conversion the dataset upload pipeline (FileService.upload_file) and the
    # xlsx masker (.xls -> .xlsx) use.  The converted .docx lives inside a
    # per-call temp dir that Python cleans up on return, so nothing leaks.
    # The original .doc file is never modified; only this in-memory copy is.
    source_path = file_path
    temp_dir_for_doc = None
    if file_path.lower().endswith(".doc"):
        temp_dir_for_doc = tempfile.TemporaryDirectory(prefix="dify_mask_doc_")
        source_path = convert_doc_to_docx(file_path, output_dir=temp_dir_for_doc.name)
        logger.info("Legacy .doc converted: %s -> %s", file_path, source_path)

    try:
        doc = DocxDocument(source_path)
    finally:
        # Temp dir cleanup must happen AFTER python-docx has fully loaded the
        # document — we do NOT need it beyond DocxDocument() because the
        # document object holds all paragraph/run/image data in memory.
        if temp_dir_for_doc is not None:
            temp_dir_for_doc.cleanup()

    text_entity_details, image_entity_details, images_masked = mask_document(
        doc, mode, tenant_id, scope_ctx,
        progress_cb=progress_cb,
        should_stop_cb=should_stop_cb,
        batch_split=_load_batch_split(),
        batch_max_chars=_load_batch_max_chars(),
        para_split=_load_para_split(),
    )

    # NOTE: no doc.save() here — caller writes the file after DB bookkeeping.
    logger.info(
        "Masked docx in memory %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path,
        len(text_entity_details),
        len(image_entity_details),
        images_masked,
    )
    return doc, {
        "text_entities_count": len(text_entity_details),
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
