"""Mask ``.html`` / ``.htm`` files for the doc-masking pipeline.

This module is the HTML sibling of :mod:`internal.txt_mask.masker` and
deliberately follows the exact same detection / batching / masking
semantics so behaviour stays consistent across formats:

  * an HTML **visible text node** corresponds to a DOCX **paragraph** / TXT
    **line** — ``paragraph_index`` is the zero-based index over ALL visible
    text nodes in document order (blank nodes are kept for numbering but
    skipped for detection, just like TXT blank lines);
  * consecutive non-blank nodes are greedily merged into batches with the
    same ``wpdfbatch`` / ``wpdfmaxchars`` settings, joined by ``"\\n"``;
  * masking is an EQUAL-LENGTH in-place rewrite of each text node via the
    configured full-/half-width replacement characters, so the original
    DOM structure, element count and node offsets never change — the
    frontend's 1:1 dual-pane alignment is exact;
  * per-type char ranges (``mask_char_rule``) are honoured with the same
    code-first / zh-label-fallback lookup and fail-closed defaults as every
    other masker;
  * the sibling ``<stem>.files`` resource directory is detected: images are
    run through :mod:`internal.image_mask` (OCR / vision detection + burn-in)
    and written to ``<masked_stem>.files``; non-image assets are copied
    byte-for-byte; all ``src`` / ``href`` / ``srcset`` references in the
    masked HTML are rewritten to the new resource directory so the output
    package is self-contained and never leaks the original unmasked assets.

Like the other maskers this module never writes the masked copy itself: it
returns an :class:`HtmlMaskedOutput` whose :meth:`save` the worker calls
through the unified ``masked_obj.save(output_path)`` path.
"""

import io
import logging
import os
import pathlib
import re
import shutil
from collections.abc import Callable
from operator import itemgetter
from urllib.parse import parse_qs, unquote, urlparse

from lxml import html as lxml_html

from internal.image_mask.burn_in import load_mask_char_rules, parse_mask_char_rule
from internal.image_mask.masker import mask_image_file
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
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

_BATCH_SEPARATOR = "\n"
_SKIP_TAGS = {"script", "style", "noscript", "textarea"}
_IMAGE_EXTENSIONS = {"jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff", "gif"}


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving the ``.html`` ext.

    ``report.html`` → ``report_脱敏_20261018_153000.html`` (same naming rule
    as docx / pdf / txt / image maskers).  The sibling resource directory
    is derived from this stem at save time.
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


def _ensure_charset_meta(data: bytes, encoding: str) -> bytes:
    """Guarantee the serialized HTML carries a charset declaration.

    lxml's HTML serializer discards the source ``<meta http-equiv=Content-Type>``
    element when writing bytes, leaving files whose encoding cannot be
    determined by browsers or the preview parser.  When no ``charset=``
    declaration survived serialization, insert one matching the encoding the
    bytes were actually written in, right after ``<head>`` (or ``<html>``,
    or at the very start for head-less fragments).  The inserted tag is pure
    ASCII, so byte-level splicing is safe regardless of ``encoding``.
    """
    if re.search(rb"charset\s*=", data[:1024]):
        return data
    tag = f'<meta http-equiv="Content-Type" content="text/html; charset={encoding}">'.encode("ascii")
    head = re.search(rb"<head[^>]*>", data[:2048], re.IGNORECASE)
    if head:
        pos = head.end()
    else:
        html_open = re.search(rb"<html[^>]*>", data[:2048], re.IGNORECASE)
        pos = html_open.end() if html_open else 0
    return data[:pos] + tag + data[pos:]


class HtmlMaskedOutput:
    """In-memory masked HTML document + resource map, written via :meth:`save`."""

    def __init__(
        self,
        tree: lxml_html.HtmlElement,
        original_resource_dir: str | None,
        masked_resource_dir_name: str,
        resource_actions: list[tuple],
        original_encoding: str,
    ):
        self._tree = tree
        self._original_resource_dir = original_resource_dir
        # Basename of the original resource dir (e.g. "report.files"); the
        # actual masked dir name is derived from the output path at save
        # time so it always matches the masked HTML file name.
        self._original_resource_dir_name = masked_resource_dir_name
        self._resource_actions = resource_actions
        self._encoding = original_encoding

    def save(self, output_path: str) -> None:
        """Write the masked HTML next to its masked resource directory.

        ``output_path`` is the masked HTML path; the masked resource
        directory lives next to it as ``<stem>.files``.  The original
        source file and its ``.files`` directory are never modified.
        """
        out_dir = os.path.dirname(output_path)
        masked_stem = os.path.splitext(os.path.basename(output_path))[0]
        masked_resource_dir_name = f"{masked_stem}.files"
        masked_resource_dir = os.path.join(out_dir, masked_resource_dir_name)

        # Rewrite every resource reference from the original dir name to
        # the masked dir name, derived from the output path so they always
        # match regardless of which timestamp the worker computed.
        if self._original_resource_dir_name:
            _rewrite_tree_references(
                self._tree,
                self._original_resource_dir_name,
                masked_resource_dir_name,
            )

        # 1) Materialise the masked resource directory.
        os.makedirs(masked_resource_dir, exist_ok=True)
        for kind, rel_path, _is_image, payload in self._resource_actions:
            target = os.path.join(masked_resource_dir, rel_path)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if kind == "bytes":
                pathlib.Path(target).write_bytes(payload)
            else:
                shutil.copyfile(payload, target)

        # 2) Serialise the masked HTML tree.  lxml writes UTF-8 by default;
        #    we honour the source encoding so browsers that sniff <meta
        #    charset> keep working.  Errors replace so a single bad byte
        #    never aborts the whole file.
        out_bytes = lxml_html.tostring(
            self._tree,
            encoding=self._encoding or "utf-8",
            method="html",
        )
        # lxml's HTML serializer drops the source <meta http-equiv=Content-Type>
        # declaration during serialization (observed: gb2312 source ends up as
        # bare bytes with no charset hint at all).  Re-add a declaration that
        # matches the encoding actually written, or browsers and the preview
        # endpoint are left guessing.
        out_bytes = _ensure_charset_meta(out_bytes, self._encoding or "utf-8")
        pathlib.Path(output_path).write_bytes(out_bytes)
        logger.info(
            "Saved masked html %s (resource_dir=%s, resources=%d)",
            output_path,
            masked_resource_dir,
            len(self._resource_actions),
        )


# ---------------------------------------------------------------------------
# Entity / span helpers (faithful TXT copies — byte-identical behaviour).
# ---------------------------------------------------------------------------

def _merge_spans_from_offsets(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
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
            start, end = parsed
            lo = (start - 1) if start > 0 else (ent_len + start)
            hi = ent_len if end is None else (end if end > 0 else (ent_len + end + 1))
            lo = max(0, min(lo, ent_len))
            hi = max(0, min(hi, ent_len))
            span = (ent_start + lo, ent_start + hi) if lo < hi else (ent_start, ent_end)
    if span is None:
        span = (ent_start, ent_end)
    return span


def _apply_node_mask(
    content: str,
    entities: list[dict],
    char_rules: dict[str, str | None] | None,
    mask_chars: tuple[str, str],
) -> tuple[str, list[dict]]:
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
    node_contents: dict[int, str],
    text_details: list[dict],
) -> None:
    merged_text = _BATCH_SEPARATOR.join(item[2] for item in batch_items)
    try:
        entities = get_all_sensitive_info(merged_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    except Exception:
        logger.exception("Failed to detect batch of %d html text nodes", len(batch_items))
        raise
    if not entities:
        return

    offset = 0
    boundaries: list[tuple[int, int, int, int]] = []
    for node_idx, slice_start, slice_text in batch_items:
        end = offset + len(slice_text)
        boundaries.append((offset, end, node_idx, slice_start))
        offset = end + len(_BATCH_SEPARATOR)

    node_entities: dict[int, list[dict]] = {}
    cross_boundary: list[tuple[dict, int]] = []

    for ent in entities:
        try:
            ent_start = int(ent["start"])
            ent_end = int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        for b_start, b_end, node_idx, slice_start in boundaries:
            if ent_start >= b_start and ent_end <= b_end:
                local_ent = dict(ent)
                local_ent["start"] = slice_start + (ent_start - b_start)
                local_ent["end"] = slice_start + (ent_end - b_start)
                node_entities.setdefault(node_idx, []).append(local_ent)
                break
        else:
            for _b_start, b_end, node_idx, _slice_start in boundaries:
                if ent_start < b_end:
                    cross_boundary.append((ent, node_idx))
                    break

    for ent, _first_node_idx in cross_boundary:
        # Cross-boundary entities span nodes joined by the batch separator.
        # Split them into per-node slices: masking applies per node, and the
        # preview highlighter wraps by (node, start, end) — batch-level
        # offsets would fit neither.
        try:
            ent_start = int(ent["start"])
            ent_end = int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        for b_start, b_end, node_idx, slice_start in boundaries:
            lo = max(ent_start, b_start)
            hi = min(ent_end, b_end)
            if hi <= lo:
                continue
            node_entities.setdefault(node_idx, []).append({
                **ent,
                "start": slice_start + (lo - b_start),
                "end": slice_start + (hi - b_start),
            })

    for node_idx, ents in node_entities.items():
        current = node_contents.get(node_idx)
        if current is None:
            continue
        new_content, _ = _apply_node_mask(current, ents, char_rules, mask_chars)
        node_contents[node_idx] = new_content
        for ent in ents:
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {"in_table": False, "paragraph_index": node_idx},
                }
            )


# ---------------------------------------------------------------------------
# HTML tree helpers
# ---------------------------------------------------------------------------

def _iter_visible_text_nodes(tree: lxml_html.HtmlElement):
    """Yield ``(element, attr)`` for every visible text node in doc order.

    ``attr`` is either ``"text"`` (content directly inside the element) or
    ``"tail"`` (text following the element, before its next sibling).  Text
    inside ``<script>`` / ``<style>`` / ``<noscript>`` / ``<textarea>`` is
    skipped — it is not user-visible and must never be sent to the model.
    """
    for element in tree.iter():
        tag = element.tag
        if not isinstance(tag, str):
            continue
        if tag.lower() in _SKIP_TAGS:
            continue
        if element.text:
            yield element, "text"
        # Tail text is part of the *parent's* content stream, but lxml
        # attaches it to the child element.  Iteration order is document
        # order, so yielding (child, "tail") keeps the numbering correct.
        if element.tail and element.getparent() is not None:
            parent_tag = element.getparent().tag
            if isinstance(parent_tag, str) and parent_tag.lower() in _SKIP_TAGS:
                continue
            yield element, "tail"


def _read_html(src: str | bytes) -> tuple[lxml_html.HtmlElement, str]:
    """Parse an HTML file, returning the tree and its detected encoding.

    Accepts either a disk path or raw bytes so callers can feed us
    ``storage.load_once()`` output without a disk round-trip.
    """
    if isinstance(src, bytes):
        raw = src
    else:
        raw = pathlib.Path(src).read_bytes()
    parser = lxml_html.HTMLParser(encoding=None)
    tree = lxml_html.fromstring(raw, parser=parser)
    # lxml's HTMLParser exposes no .encoding attribute — the detected
    # charset lives on the parsed document's docinfo instead.
    encoding = tree.getroottree().docinfo.encoding or "utf-8"
    return tree, encoding


def _resource_dir_for(html_path: str) -> str | None:
    """Return the absolute path of the sibling resource dir or None.

    Browsers saving "complete webpage" use ``<stem>_files`` (underscore)
    while some tools use ``<stem>.files`` (dot) — both are accepted on the
    source side.  Masked output is always written as ``<masked_stem>.files``.
    """
    directory = os.path.dirname(html_path)
    stem = os.path.splitext(os.path.basename(html_path))[0]
    for suffix in (".files", "_files"):
        candidate = os.path.join(directory, f"{stem}{suffix}")
        if os.path.isdir(candidate):
            return candidate
    return None


def _is_resource_reference(value: str, resource_dir_name: str) -> bool:
    """True if an attribute value points into the sibling resource dir."""
    if not value:
        return False
    decoded = unquote(value)
    # Strip any leading ./ or .\
    norm = decoded.lstrip("./\\")
    # Compare path components case-insensitively (Windows + browsers).
    first_sep = -1
    for ch in ("/", "\\"):
        idx = norm.find(ch)
        if idx != -1 and (first_sep == -1 or idx < first_sep):
            first_sep = idx
    head = norm if first_sep == -1 else norm[:first_sep]
    return head.lower() == resource_dir_name.lower()


def _rewrite_reference(value: str, old_dir: str, new_dir: str) -> str:
    """Rewrite a single attribute value from the old to new resource dir."""
    if not _is_resource_reference(value, old_dir):
        return value
    decoded = unquote(value)
    # Replace only the leading directory component, preserving any leading
    # "./" and the rest of the path verbatim.
    prefix = ""
    work = decoded
    while work[:2] in ("./", ".\\"):
        prefix += work[:2]
        work = work[2:]
    for sep in ("/", "\\"):
        idx = work.find(sep)
        if idx != -1:
            rest = work[idx:]
            break
    else:
        rest = ""
    return f"{prefix}{new_dir}{rest}"


def _rewrite_tree_references(tree: lxml_html.HtmlElement, old_dir: str, new_dir: str) -> None:
    """Rewrite every resource-dir reference in the tree to the new dir name."""
    ref_attrs = ("src", "href", "data-src", "data-original", "poster")
    for element in tree.iter():
        for attr in ref_attrs:
            val = element.get(attr)
            if val:
                element.set(attr, _rewrite_reference(val, old_dir, new_dir))
        # srcset is a comma-separated list of "<url> <descriptor>" entries.
        srcset = element.get("srcset")
        if srcset:
            new_parts = []
            for part in srcset.split(","):
                tokens = part.strip().split()
                if not tokens:
                    new_parts.append(part)
                    continue
                tokens[0] = _rewrite_reference(tokens[0], old_dir, new_dir)
                new_parts.append(" ".join(tokens))
            element.set("srcset", ", ".join(new_parts))


# ---------------------------------------------------------------------------
# Resource masking
# ---------------------------------------------------------------------------

def _mask_resource_dir(
    original_resource_dir: str,
    masked_resource_dir_name: str,
    tenant_id: str,
    mode: str,
    scope_ctx,
    should_stop_cb: Callable[[], bool] | None,
) -> tuple[list[tuple], list[dict]]:
    """Walk the original resource dir, mask images, copy the rest.

    Returns ``(actions, image_entities)`` where each action is
    ``(kind, rel_path_in_masked_dir, is_image, payload)`` — image actions
    carry the masked image bytes directly (never touching the original
    resource dir); non-image actions carry the source absolute path for
    byte-for-byte copying at save time.
    """
    actions: list[tuple] = []
    image_entities: list[dict] = []
    original_root = pathlib.Path(original_resource_dir)

    for source in original_root.rglob("*"):
        if not source.is_file():
            continue
        rel_path = source.relative_to(original_root).as_posix()
        ext = source.suffix.lower().lstrip(".")
        if ext in _IMAGE_EXTENSIONS:
            if should_stop_cb is not None and should_stop_cb():
                raise MaskingInterruptedError("Task interrupted during html image masking")
            try:
                masked_obj, img_stats = mask_image_file(
                    file_path=str(source),
                    tenant_id=tenant_id,
                    mode=mode,
                    scope_ctx=scope_ctx,
                )
            except Exception:
                # An image mask failure must not abort the whole HTML file
                # (images are auxiliary); copy the original through so the
                # package stays whole and log for audit.
                logger.exception("Failed to mask html resource image %s — copying original", source)
                actions.append(("path", rel_path, False, str(source)))
                continue
            # ImageMaskedOutput keeps the burned (or original) bytes in
            # memory; we carry them directly so no staging file is ever
            # written into the original resource directory.
            masked_bytes = getattr(masked_obj, "_bytes", None)
            if masked_bytes is None:
                actions.append(("path", rel_path, False, str(source)))
            else:
                actions.append(("bytes", rel_path, True, masked_bytes))
            for ent in img_stats.get("image_entities", []):
                image_entities.append({**ent, "resource": rel_path})
        else:
            actions.append(("path", rel_path, False, str(source)))

    return actions, image_entities


# ---------------------------------------------------------------------------
# Public entry
# ---------------------------------------------------------------------------

def mask_html_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[HtmlMaskedOutput, dict]:
    """Mask one ``.html`` / ``.htm`` file in memory and return output + stats.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  When passed
    bytes/IO we also skip the sibling-resource-dir step (no disk layout
    to inspect) — image entities inside HTML are still detected against
    the text content; the only case we silently ignore is embedded
    ``<img src="file://...">`` that would normally be looked up next to
    the source file.  For document-library rows this never matters because
    uploaded HTML is always text-only.
    """
    if isinstance(file_path, io.IOBase):
        src: str | bytes = file_path.read()
    else:
        src = file_path

    # 取扩展名（bytes/IO 输入没有路径 → 默认为 ".html"）
    src_path = file_path if isinstance(file_path, str) else ""
    ext = os.path.splitext(src_path)[1].lower().lstrip(".")
    tree, encoding = _read_html(src)

    # 1) Collect visible text nodes in document order, assigning node_index.
    nodes: list[tuple[lxml_html.HtmlElement, str]] = []
    node_contents: dict[int, str] = {}
    for element, attr in _iter_visible_text_nodes(tree):
        node_idx = len(nodes)
        nodes.append((element, attr))
        raw_text = element.text if attr == "text" else element.tail
        if raw_text and raw_text.strip():
            node_contents[node_idx] = raw_text
        # blank / whitespace-only nodes keep their index but are not detected

    # 2) Build detection batches (mirrors TXT batching exactly).
    batch_split = load_batch_split()
    batch_max_chars = load_batch_max_chars()
    para_split = load_para_split()

    units: list[list[tuple[int, int, str]]] = []
    batch: list[tuple[int, int, str]] = []
    batch_chars = 0

    def _flush_batch() -> None:
        nonlocal batch, batch_chars
        if batch:
            units.append(batch)
            batch = []
            batch_chars = 0

    for node_idx, content in node_contents.items():
        spans = split_text_by_chars(content, batch_max_chars) if para_split else [(0, len(content))]
        for slice_start, slice_end in spans:
            slice_text = content[slice_start:slice_end]
            if not batch_split:
                units.append([(node_idx, slice_start, slice_text)])
                continue
            sep_len = len(_BATCH_SEPARATOR) if batch else 0
            if batch and batch_chars + sep_len + len(slice_text) > batch_max_chars:
                _flush_batch()
                sep_len = 0
            batch.append((node_idx, slice_start, slice_text))
            batch_chars += sep_len + len(slice_text)
    _flush_batch()

    total_units = len(units)
    report_progress = adapt_progress_cb(progress_cb)
    if report_progress is not None:
        report_progress(0, total_units, None)

    char_rules = load_mask_char_rules()
    mask_chars = load_text_mask_chars()

    text_details: list[dict] = []
    done = 0
    for batch_items in units:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during html masking")
        _process_text_batch(
            batch_items,
            mode,
            tenant_id,
            scope_ctx,
            char_rules,
            mask_chars,
            node_contents,
            text_details,
        )
        done += 1
        if report_progress is not None:
            node_ordinals = sorted({item[0] + 1 for item in batch_items})
            batch_chars = sum(len(item[2]) for item in batch_items)
            if len(batch_items) > 1:
                batch_chars += len(_BATCH_SEPARATOR) * (len(batch_items) - 1)
            detail: ProgressUnitDetail = {
                "unit_kind": "node",
                "chars": batch_chars,
                "unit_start": node_ordinals[0],
                "unit_end": node_ordinals[-1],
                "unit_count": len(node_ordinals),
            }
            report_progress(done, total_units, detail)

    # 3) Write masked text back into the tree (equal length → offsets stable).
    for node_idx, (element, attr) in enumerate(nodes):
        if node_idx in node_contents:
            if attr == "text":
                element.text = node_contents[node_idx]
            else:
                element.tail = node_contents[node_idx]

    # 4) Resource directory detection, image masking (reference rewriting
    #    happens at save() time so the masked dir name always matches the
    #    masked HTML file name the worker chose).
    # 注意：bytes/IOBase 输入没有磁盘布局，跳过资源目录检测（文档库上传
    # 的 HTML 也都是文本-only，没有同级 _files 目录）。
    resource_dir_candidate = file_path if isinstance(file_path, str) else None
    original_resource_dir = (
        _resource_dir_for(resource_dir_candidate) if resource_dir_candidate else None
    )
    original_resource_dir_name = (
        os.path.basename(original_resource_dir) if original_resource_dir else ""
    )
    resource_actions: list[tuple] = []
    image_entities: list[dict] = []
    if original_resource_dir:
        resource_actions, image_entities = _mask_resource_dir(
            original_resource_dir,
            original_resource_dir_name,
            tenant_id,
            mode,
            scope_ctx,
            should_stop_cb,
        )

    logger.info(
        "Masked html in memory %s (nodes=%d, batches=%d, text_entities=%d, images=%d)",
        "bytes-input" if not isinstance(file_path, str) else file_path,
        len(nodes),
        total_units,
        len(text_details),
        len(image_entities),
    )

    stats = {
        "text_entities_count": len(text_details),
        "image_entities_count": len(image_entities),
        "images_masked_count": sum(1 for a in resource_actions if a[2]),
        "text_entities": text_details,
        "image_entities": image_entities,
    }
    return (
        HtmlMaskedOutput(
            tree=tree,
            original_resource_dir=original_resource_dir,
            masked_resource_dir_name=original_resource_dir_name,
            resource_actions=resource_actions,
            original_encoding=encoding,
        ),
        stats,
    )


# ---------------------------------------------------------------------------
# Preview-only highlight injection (used by the html-preview endpoint).
# ---------------------------------------------------------------------------

def _entity_color(entity_type: str | None) -> str:
    """Deterministic pastel background colour for an entity type.

    The frontend sidebar uses ``resolveEntityConfig`` for its palette; for
    the in-iframe preview we use a stable HSL derived from the type hash so
    every occurrence of the same type shares one colour and types stay
    visually distinct.  Opacity is low enough that the underlying text
    (original or masked replacement glyphs) stays readable.
    """
    if not entity_type:
        return "rgba(41, 94, 255, 0.18)"
    h = 0
    for ch in entity_type:
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    hue = h % 360
    return f"hsla({hue}, 80%, 60%, 0.22)"


def _wrap_text_span(element: lxml_html.HtmlElement, attr: str, start: int, end: int, span_attrs: dict) -> None:
    """Replace ``element.text[start:end]`` or ``element.tail[start:end]`` with a span.

    ``attr`` is ``"text"`` or ``"tail"``.  The span carries ``span_attrs``
    (data + style) and keeps the surrounding text intact.
    """
    raw = element.text if attr == "text" else element.tail
    if not raw or start < 0 or end <= start or end > len(raw):
        return
    span = lxml_html.Element("span")
    for k, v in span_attrs.items():
        span.set(k, v)
    span.text = raw[start:end]
    before = raw[:start]
    after = raw[end:]
    if attr == "text":
        element.text = before
        span.tail = after
        element.insert(0, span)
    else:
        element.tail = before
        span.tail = after
        parent = element.getparent()
        if parent is not None:
            idx = parent.index(element)
            parent.insert(idx + 1, span)


# Jump-pulse styles injected into the previewed document: the iframe has no
# Dify stylesheet, so the ``masking-jump-highlight`` class the frontend toggles
# would be a no-op without these rules (mirrors web/app/styles/globals.css).
_JUMP_PULSE_STYLE_ID = "masking-jump-pulse-style"
_JUMP_PULSE_CSS = (
    "@keyframes masking-jump-pulse{"
    "0%,100%{box-shadow:0 0 0 0 rgba(41,94,255,.9);background-color:transparent}"
    "25%{box-shadow:0 0 0 6px rgba(41,94,255,.7);background-color:rgba(41,94,255,.35)}"
    "50%{box-shadow:0 0 0 10px rgba(41,94,255,.55);background-color:rgba(41,94,255,.5)}"
    "75%{box-shadow:0 0 0 6px rgba(41,94,255,.7);background-color:rgba(41,94,255,.35)}}"
    ".masking-jump-highlight{position:relative;border-radius:12px!important;"
    "animation:masking-jump-pulse 1.2s ease-in-out 2;transition:all .2s ease}"
)


def _ensure_jump_pulse_style(tree: lxml_html.HtmlElement) -> None:
    if tree.xpath(f"//style[@id='{_JUMP_PULSE_STYLE_ID}']"):
        return
    head = tree.find("head")
    if head is None:
        head = lxml_html.Element("head")
        tree.insert(0, head)
    style = lxml_html.Element("style")
    style.set("id", _JUMP_PULSE_STYLE_ID)
    style.text = _JUMP_PULSE_CSS
    head.append(style)


def highlight_html_entities(
    tree: lxml_html.HtmlElement,
    text_entities: list[dict],
    panel: str = "original",
) -> None:
    """Wrap every text-entity range in a ``data-html-uid`` span.

    Uses the **exact same** visible-text-node traversal as
    :func:`mask_html_file`, so ``paragraph_index`` always lines up.  The
    original panel paints a pastel background; the masked panel adds no
    background (the on-disk replacement glyphs speak for themselves) but
    still carries the uid hook so sidebar jumps and the connecting line
    keep working.

    ``text_entities`` is the ordered list returned by the entities
    endpoint; each entry's array index becomes its uid (``html-ent-{i}``).
    """
    _ensure_jump_pulse_style(tree)
    nodes = [(e, a) for e, a in _iter_visible_text_nodes(tree)]
    # Group entities per text node: wrapping shrinks the node's text
    # (element.text becomes the before-part), so same-node entities must be
    # wrapped right-to-left to keep their original-coordinate offsets valid.
    per_node: dict[int, list[tuple[int, int, int, dict]]] = {}
    for idx, ent in enumerate(text_entities or []):
        loc = ent.get("location") or {}
        node_idx = loc.get("paragraph_index")
        if not isinstance(node_idx, int) or node_idx < 0 or node_idx >= len(nodes):
            continue
        try:
            start = int(ent.get("start", 0))
            end = int(ent.get("end", 0))
        except (TypeError, ValueError):
            continue
        if end <= start:
            continue
        per_node.setdefault(node_idx, []).append((idx, start, end, ent))
    for node_idx, items in per_node.items():
        element, attr = nodes[node_idx]
        for idx, start, end, ent in sorted(items, key=itemgetter(1), reverse=True):
            uid = f"html-ent-{idx}"
            style = ""
            if panel != "masked":
                style = (
                    f"background:{_entity_color(ent.get('entity_type'))};"
                    "padding:0 4px;border-radius:3px;"
                )
            span_attrs = {"data-html-uid": uid, "data-html-node": str(node_idx)}
            if style:
                span_attrs["style"] = style
            _wrap_text_span(element, attr, start, end, span_attrs)


def _bbox_aabb(bbox: object) -> tuple[float, float, float, float] | None:
    """Normalise a 0–1000 image bbox to an axis-aligned (x1, y1, x2, y2).

    Accepts the flat ``[x1, y1, x2, y2]`` (Qwen2-VL) and the four-point
    polygon ``[[x, y] × 4]`` (PP-OCR) shapes; degenerate / malformed
    payloads return None (mirrors the frontend ``normalizeImageBbox``).
    """
    if not isinstance(bbox, list) or not bbox:
        return None
    try:
        if len(bbox) == 4 and all(isinstance(v, (int, float)) for v in bbox):
            x1, y1, x2, y2 = (float(v) for v in bbox)
        elif all(isinstance(p, (list, tuple)) and len(p) == 2 for p in bbox):
            xs = [float(p[0]) for p in bbox]
            ys = [float(p[1]) for p in bbox]
            x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
        else:
            return None
    except (TypeError, ValueError):
        return None
    if not (x2 > x1 and y2 > y1):
        return None
    return x1, y1, x2, y2


def tag_html_image_entities(
    tree: lxml_html.HtmlElement,
    image_entities: list[dict],
    panel: str = "original",
) -> None:
    """Overlay every image entity's bbox onto its ``<img>`` with a uid hook.

    Mirrors :func:`highlight_html_entities` for the image side and the docx
    compare view's overlay approach: each matched ``<img>`` is wrapped in a
    ``position:relative`` span and every entity gets an absolutely
    positioned overlay span carrying ``data-html-uid="html-img-{i}"``
    (uid ↔ sidebar key ``i-{i}``, matching the entities-endpoint order).
    One image usually carries several entities (one per OCR row), so the
    per-entity overlay — not the img itself — owns the uid: sidebar jumps
    land on the exact sub-region, the pulse flashes there, and the
    connecting line anchors to it.  The original panel paints a faint
    tint; the masked panel stays clean (the burned black bars speak for
    themselves) but keeps the uid hook.

    Match key: entities carry ``resource`` (path relative to the sibling
    resource dir); the preview endpoint has already rewritten resource
    references to ``…/html-resource?path=…&rel=<resource>``, so matching
    compares the ``rel`` query parameter, with a raw suffix fallback for
    references that were not rewritten.
    """
    _ensure_jump_pulse_style(tree)
    if not image_entities:
        return

    def _rel_of(value: str | None) -> str | None:
        if not value:
            return None
        if "html-resource" in value:
            query = parse_qs(urlparse(value).query)
            rel = query.get("rel", [None])[0]
            return unquote(rel).replace("\\", "/") if rel else None
        return unquote(value).replace("\\", "/")

    # Index imgs by their resource rel-path. src / data-src / data-original
    # all potentially reference the resource dir (lazy-load galleries).
    imgs_by_rel: dict[str, list[lxml_html.HtmlElement]] = {}
    for img in tree.iter("img"):
        for attr in ("src", "data-src", "data-original"):
            rel = _rel_of(img.get(attr))
            if rel:
                imgs_by_rel.setdefault(rel, []).append(img)
                break

    def _lookup(resource: str) -> list[lxml_html.HtmlElement]:
        norm = resource.replace("\\", "/")
        if norm in imgs_by_rel:
            return imgs_by_rel[norm]
        # Suffix fallback: some pages reference "./dir/file.png" or an
        # absolute-ish path whose tail equals the rel path.
        for rel, imgs in imgs_by_rel.items():
            if rel.endswith(norm) or norm.endswith(rel):
                return imgs
        return []

    per_resource: dict[str, list[tuple[int, dict]]] = {}
    for idx, ent in enumerate(image_entities):
        resource = ent.get("resource")
        if resource:
            per_resource.setdefault(str(resource).replace("\\", "/"), []).append((idx, ent))

    for resource, ents in per_resource.items():
        imgs = _lookup(resource)
        for img in imgs:
            parent = img.getparent()
            if parent is None:
                continue
            # Wrap once: position:relative inline-block so overlays anchor
            # to the image box (percentage geometry survives zoom/resize).
            wrapper = parent if parent.get("data-html-img-wrap") == "1" else None
            if wrapper is None:
                wrapper = lxml_html.Element("span")
                wrapper.set("data-html-img-wrap", "1")
                wrapper.set("style", "position:relative;display:inline-block;line-height:0;")
                tail = img.tail
                parent.replace(img, wrapper)
                wrapper.tail = tail
                img.tail = None
                wrapper.append(img)
            for idx, ent in ents:
                overlay = lxml_html.Element("span")
                overlay.set("data-html-uid", f"html-img-{idx}")
                aabb = _bbox_aabb(ent.get("image_bbox"))
                if aabb is not None:
                    x1, y1, x2, y2 = (v / 10 for v in aabb)  # 0–1000 → %
                    style = (
                        f"position:absolute;left:{x1:.2f}%;top:{y1:.2f}%;"
                        f"width:{x2 - x1:.2f}%;height:{y2 - y1:.2f}%;"
                    )
                else:
                    style = "position:absolute;left:0;top:0;width:100%;height:100%;"
                if panel != "masked":
                    style += (
                        "background:rgba(41,94,255,0.18);"
                        "border:1px solid rgba(41,94,255,0.45);"
                        "box-sizing:border-box;"
                    )
                overlay.set("style", style)
                wrapper.append(overlay)
