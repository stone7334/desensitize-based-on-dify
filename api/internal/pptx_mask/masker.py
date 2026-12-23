"""Core pptx masking logic (批量文档脱敏 — PowerPoint).

Rewrites a ``.pptx`` file into a masked copy stored NEXT TO the original
file on local disk — the original file is never modified.  The masked copy
keeps the ``.pptx`` extension and the full presentation structure (slides,
layouts, masters, animations, SmartArt, charts) because every change is an
in-place OOXML edit through python-pptx / lxml, never a format conversion
(LibreOffice is only used by the preview/download path to render pptx→PDF,
never for masking).

Coverage
--------
- **Slide text**: every shape text frame on every slide — plain shapes,
  placeholders, group shapes (recursive), and table cells — is scanned by
  the same engines used by sensitive detection
  (``internal.raner_local.raner_infer.get_all_sensitive_info``, dispatching
  RaNER+regex / MemPrivacy by mode) and replaced with an equal-length mask:
  one configured replacement character per original character.  The two
  replacement characters (full-width / half-width) are read strictly from
  ``code_dictionary`` (settings UI → 文本检测模型设置 → 文本类脱敏后样式)
  via ``internal.masking_common.load_text_mask_chars``; missing/invalid
  config fails the file.  Each type's ``mask_char_rule`` (settings UI →
  type edit modal) is honoured — a configured sub-range masks only that
  range, no rule masks the whole entity.
- **Slide layout / master text**: shapes of every slide layout and slide
  master are processed with the same paragraph algorithm (footers and
  confidentiality banners live there).
- **Notes slides**: the notes text of every slide that has one
  (``slide.has_notes_slide``) is masked the same way.
- **SmartArt**: text nodes of every ``ppt/diagrams/data*.xml`` part
  (``<a:p>`` paragraphs of the diagram data model) are detected and
  replaced in the part XML.
- **Charts**: rich text (``<a:p>`` under ``c:tx``/titles) and non-numeric
  cached values (``<c:v>`` — series names, category labels) of every
  ``ppt/charts/chart*.xml`` part are masked.  Embedded chart workbooks
  (``ppt/embeddings/*.xlsx``) are recursively masked via the xlsx masker
  so the chart's data sheet matches its cached labels.
- **Comments**: text paragraphs of every comment part
  (``ppt/comments/`` / ``ppt/threadedComments/``) are masked.
- **Document properties**: ``dc:title`` / ``dc:subject`` / ``dc:creator`` /
  ``cp:keywords`` / ``dc:description`` / ``cp:lastModifiedBy`` /
  ``cp:category`` of ``docProps/core.xml`` and ``Company`` / ``Manager``
  of ``docProps/app.xml``.
- **Embedded OLE documents**: ``ppt/embeddings/*.xlsx`` / ``*.docx``
  (modern PowerPoint embeds raw OOXML for "insert object from file") are
  recursively masked with the xlsx / docx maskers and their part blobs are
  replaced.  Legacy OLE compound containers (``oleObject*.bin``) cannot be
  edited without a compound-file writer and are skipped with a warning.
- **Images**: every image referenced by a slide / layout / master / notes
  part via ``<a:blip r:embed>`` is analysed with the same image-detection
  engines used by sensitive detection (Qwen2-VL / PP-OCR fallback), burned
  with the configured mask mode via
  ``internal.image_mask.burn_in.burn_masked_image`` and the image part's
  ``_blob`` is replaced in place (one physical image part may be referenced
  by several slides — masking it once masks every occurrence, which is the
  desired behaviour).  Entity details additionally carry the first
  occurrence's slide index and the entity bbox re-projected into
  slide-page 0-1000 coordinates, so the pptx→PDF preview overlay lands on
  the right page (LibreOffice renders slide N as PDF page N).

Failure semantics mirror the docx/xlsx maskers: any detection or burning
failure propagates (image failures wrapped in
:class:`MaskingDetectionError` with a location-aware message), so the task
marks the file FAILED instead of silently producing an unmasked copy.
"""

import io
import logging
import os
import pathlib
import re
import tempfile
from collections.abc import Callable

from lxml import etree
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE
from pptx.opc.constants import RELATIONSHIP_TYPE as RT
from pptx.oxml.ns import qn

from internal.face_mask.processor import (
    apply_face_mask_to_part as _apply_face_mask,
)
from internal.face_mask.processor import is_face_mask_enabled
from internal.image_detect import (
    detect_image_entities as _detect_image_entities,
)
from internal.image_detect import (
    get_image_engine as _get_image_engine,
)
from internal.image_mask.burn_in import (
    get_mask_mode,
    load_mask_char_rules,
    parse_mask_char_rule,
)
from internal.masking_common import (
    MaskingDetectionError,
    MaskingInterruptedError,
    ModelUnavailableError,
    ProgressCallbackInput,
    ProgressUnitDetail,
    adapt_progress_cb,
    build_mask_text,
    find_soft_cut_offset,
    load_batch_max_chars,
    load_batch_split,
    load_para_split,
    load_text_mask_chars,
    split_text_by_chars,
)
from internal.raner_local.raner_infer import get_all_sensitive_info
from libs.datetime_utils import beijing_now

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Settings (same code_dictionary keys as the docx masker)
# ---------------------------------------------------------------------------
#
# Backward-compatible aliases for the batch settings (sourced from
# masking_common so docx / pdf / pptx share the same code).
_CODE_TYPE_BATCH_SPLIT = "wpdfbatch"
_CODE_TYPE_BATCH_MAX_CHARS = "wpdfmaxchars"
_CODE_TYPE_PARA_SPLIT = "wpdfparasplit"
_load_batch_split = load_batch_split
_load_batch_max_chars = load_batch_max_chars
_load_para_split = load_para_split


# ---------------------------------------------------------------------------
# Generic text-node paragraphs
# ---------------------------------------------------------------------------
#
# A "paragraph target" is one logical paragraph whose visible text is spread
# over a list of editable text nodes — python-pptx ``Run`` objects for
# slide shapes, or lxml ``<a:t>`` / ``<c:v>`` elements for SmartArt / chart /
# comment / docProps XML.  All of them expose get/set of a text string via
# accessor closures, so the masking algorithm (offset resolution → span
# merge → descending equal-length rewrite) works uniformly.


class _TextNodes:
    """Accessor pair list for one logical paragraph's editable text nodes."""

    __slots__ = ("getters", "setters")

    def __init__(self, getters: list, setters: list) -> None:
        self.getters = getters
        self.setters = setters

    @classmethod
    def from_pptx_runs(cls, runs: list) -> "_TextNodes":
        getters = [lambda r=r: r.text for r in runs]
        setters = [lambda v, r=r: setattr(r, "text", v) for r in runs]
        return cls(getters, setters)

    @classmethod
    def from_lxml_elements(cls, elements: list) -> "_TextNodes":
        getters = [lambda e=e: (e.text or "") for e in elements]
        setters = [lambda v, e=e: setattr(e, "text", v) for e in elements]
        return cls(getters, setters)

    def text(self) -> str:
        return "".join(g() for g in self.getters)

    def node_offsets(self) -> list[tuple[int, int]]:
        """Char span [start, end) of each node inside the concatenated text."""
        spans: list[tuple[int, int]] = []
        offset = 0
        for g in self.getters:
            length = len(g())
            spans.append((offset, offset + length))
            offset += length
        return spans

    def apply_spans(self, spans: list[tuple[int, int]], mask_chars: tuple[str, str]) -> None:
        """Rewrite merged non-overlapping ``[start, end)`` spans with masks.

        Spans are applied in descending order so earlier offsets stay valid.
        The replacement string is written entirely into the FIRST node a span
        overlaps; subsequent overlapped nodes keep their leading/trailing
        text only.  Replacement is equal-length per original character, so
        every other span's absolute offsets stay valid.
        """
        text = self.text()
        node_spans = self.node_offsets()
        for span_start, span_end in sorted(spans, reverse=True):
            mask_text = build_mask_text(text[span_start:span_end], mask_chars[0], mask_chars[1])
            marker_written = False
            for idx, (node_start, node_end) in enumerate(node_spans):
                if node_end <= span_start or node_start >= span_end:
                    continue
                local_start = max(span_start, node_start) - node_start
                local_end = min(span_end, node_end) - node_start
                original = self.getters[idx]()
                if not marker_written:
                    self.setters[idx](original[:local_start] + mask_text + original[local_end:])
                    marker_written = True
                else:
                    self.setters[idx](original[:local_start] + original[local_end:])


class _ParagraphTarget:
    """One logical paragraph: editable nodes + a location dict for details."""

    __slots__ = ("nodes", "location")

    def __init__(self, nodes: _TextNodes, location: dict) -> None:
        self.nodes = nodes
        self.location = location


def _merge_spans_from_offsets(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """Merge ``[start, end)`` offsets into non-overlapping spans (sorted)."""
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
    """Absolute char span [start, end) to actually mask for one entity.

    Same semantics as the docx/xlsx maskers: resolve the type's
    ``mask_char_rule`` via ``code`` first (rename-proof), then by
    ``entity_type`` label; no rule → whole entity; a rule that would mask
    nothing falls back to masking everything (fail closed).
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
                span = (ent_start, ent_end)

    if span is None:
        span = (ent_start, ent_end)
    return span


def _resolve_and_apply_mask(
    target: _ParagraphTarget,
    entities: list[dict],
    char_rules: dict[str, str | None] | None,
    text: str,
    mask_chars: tuple[str, str],
) -> list[dict]:
    """Validate pre-detected entities against ``text`` and mask the nodes.

    Same contract as the docx masker: entities whose offsets do not match
    ``entity_text`` inside ``text`` are kept for audit but never masked.
    """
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
        (int(ent["mask_start"]), int(ent["mask_end"])) for ent in entities if "mask_start" in ent and "mask_end" in ent
    ]
    spans = _merge_spans_from_offsets(raw_spans)
    if spans:
        target.nodes.apply_spans(spans, mask_chars)
    return entities


# ---------------------------------------------------------------------------
# Paragraph slicing / batching (same rules as the docx masker)
# ---------------------------------------------------------------------------

_BATCH_SEPARATOR = "\n"

# Shared with docx/pdf via masking_common; keep the private names so existing
# call sites and tests stay unchanged.
_find_soft_cut_offset = find_soft_cut_offset
_split_paragraph_text = split_text_by_chars


def _process_text_batch(
    batch_items: list[tuple[_ParagraphTarget, int, int, str]],
    mode: str,
    tenant_id: str,
    scope_ctx,
    char_rules: dict[str, str | None] | None,
    mask_chars: tuple[str, str],
    text_details: list[dict],
) -> None:
    """One model call for a batch of paragraph slices, then mask each target.

    ``batch_items`` are ``(target, paragraph_index, slice_start,
    slice_text)``; slices are joined with ``\\n`` for one detection call and
    entities fully inside one slice are mapped back to target-absolute
    offsets.  Cross-slice entities are kept for audit only (never masked).
    """
    merged_text = _BATCH_SEPARATOR.join(item[3] for item in batch_items)
    try:
        entities = get_all_sensitive_info(merged_text, mode=mode, tenant_id=tenant_id, scope_ctx=scope_ctx)
    except Exception:
        logger.exception("Failed to detect batch of %d pptx paragraph slices", len(batch_items))
        raise
    if not entities:
        return

    offset = 0
    boundaries: list[tuple[int, int, _ParagraphTarget, int, int]] = []
    for target, idx, slice_start, slice_text in batch_items:
        end = offset + len(slice_text)
        boundaries.append((offset, end, target, idx, slice_start))
        offset = end + len(_BATCH_SEPARATOR)

    target_meta: dict[int, _ParagraphTarget] = {}
    target_entities: dict[int, list[dict]] = {}
    cross_boundary: list[tuple[dict, int, _ParagraphTarget]] = []

    for _b_start, _b_end, target, idx, _slice_start in boundaries:
        target_meta.setdefault(idx, target)

    for ent in entities:
        try:
            ent_start = int(ent["start"])
            ent_end = int(ent["end"])
        except (KeyError, TypeError, ValueError):
            continue
        for b_start, b_end, target, idx, slice_start in boundaries:
            if ent_start >= b_start and ent_end <= b_end:
                local_ent = dict(ent)
                local_ent["start"] = slice_start + (ent_start - b_start)
                local_ent["end"] = slice_start + (ent_end - b_start)
                target_entities.setdefault(idx, []).append(local_ent)
                break
        else:
            for _b_start, b_end, target, idx, _s in boundaries:
                if ent_start < b_end:
                    cross_boundary.append((ent, idx, target))
                    break

    for idx, target in target_meta.items():
        ents = target_entities.get(idx)
        if not ents:
            continue
        para_text = target.nodes.text()
        if not para_text.strip():
            continue
        _resolve_and_apply_mask(target, ents, char_rules, para_text, mask_chars)
        for ent in ents:
            text_details.append(
                {
                    **ent,
                    "kind": "text",
                    "location": {**target.location, "paragraph_index": idx},
                }
            )

    for ent, idx, target in cross_boundary:
        text_details.append(
            {
                **ent,
                "kind": "text",
                "location": {**target.location, "paragraph_index": idx},
            }
        )


# ---------------------------------------------------------------------------
# Paragraph target enumeration
# ---------------------------------------------------------------------------


def _iter_shape_paragraph_targets(shapes, location: dict, out: list[_ParagraphTarget]) -> None:
    """Append paragraph targets for a shape collection (group-recursive).

    Covers plain shapes / placeholders (``has_text_frame``), table cells
    (graphic frames with ``has_table``) and group shapes.  Chart / SmartArt
    graphic frames carry no slide-level text — their text lives in the
    related chart / diagram parts handled separately.
    """
    for shape_index, shape in enumerate(shapes):
        shape_location = {**location, "shape_index": shape_index, "shape_name": getattr(shape, "name", None)}
        try:
            shape_type = shape.shape_type
        except Exception:
            shape_type = None
        if shape_type == MSO_SHAPE_TYPE.GROUP:
            _iter_shape_paragraph_targets(shape.shapes, shape_location, out)
            continue
        try:
            if getattr(shape, "has_text_frame", False):
                text_frame = shape.text_frame
                for para_index, para in enumerate(text_frame.paragraphs):
                    runs = list(para.runs)
                    if not runs:
                        continue
                    out.append(
                        _ParagraphTarget(
                            _TextNodes.from_pptx_runs(runs),
                            {**shape_location, "paragraph_index_in_shape": para_index},
                        )
                    )
        except Exception:
            logger.exception("pptx: failed to enumerate text frame (location=%s)", shape_location)
        try:
            if getattr(shape, "has_table", False):
                table = shape.table
                for row_index, row in enumerate(table.rows):
                    for col_index, cell in enumerate(row.cells):
                        for para_index, para in enumerate(cell.text_frame.paragraphs):
                            runs = list(para.runs)
                            if not runs:
                                continue
                            out.append(
                                _ParagraphTarget(
                                    _TextNodes.from_pptx_runs(runs),
                                    {
                                        **shape_location,
                                        "in_table": True,
                                        "row_index": row_index,
                                        "col_index": col_index,
                                        "paragraph_index_in_shape": para_index,
                                    },
                                )
                            )
        except Exception:
            logger.exception("pptx: failed to enumerate table (location=%s)", shape_location)


_A_P_TAG = qn("a:p")
_A_T_TAG = qn("a:t")


def _iter_xml_paragraph_targets(
    root,
    location: dict,
    out: list[_ParagraphTarget],
) -> None:
    """Append paragraph targets for every ``<a:p>`` under ``root``.

    Each paragraph's editable nodes are its descendant ``<a:t>`` elements
    (runs + field text).  Paragraphs without any text node are skipped.
    """
    for para_index, para_el in enumerate(root.iter(_A_P_TAG)):
        text_nodes = list(para_el.iter(_A_T_TAG))
        if not text_nodes:
            continue
        out.append(
            _ParagraphTarget(
                _TextNodes.from_lxml_elements(text_nodes),
                {**location, "xml_paragraph_index": para_index},
            )
        )


# Chart cached string values (series names, category labels).
_C_V_TAG = "{http://schemas.openxmlformats.org/drawingml/2006/chart}v"
_NUMERIC_VALUE_RE = re.compile(r"[-+]?\d+(\.\d+)?([eE][-+]?\d+)?")


def _iter_chart_value_targets(root, location: dict, out: list[_ParagraphTarget]) -> None:
    """Append one single-node target per non-numeric ``<c:v>`` cached value.

    Numeric cached values (data points, date serials) are skipped — the
    detector has nothing to find in a bare number, and rewriting one would
    corrupt the chart.
    """
    for value_index, v_el in enumerate(root.iter(_C_V_TAG)):
        text = v_el.text or ""
        if not text.strip():
            continue
        if _NUMERIC_VALUE_RE.fullmatch(text.strip()):
            continue
        out.append(
            _ParagraphTarget(
                _TextNodes.from_lxml_elements([v_el]),
                {**location, "chart_value_index": value_index},
            )
        )


# ---------------------------------------------------------------------------
# Package-level XML parts (SmartArt / charts / comments / app.xml)
# ---------------------------------------------------------------------------

_DIAGRAM_DATA_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml"
_CHART_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.drawingml.chart+xml"
_XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_DOCX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def _part_xml_root(part):
    """Return ``(root_element, needs_writeback)`` for an XML package part.

    python-pptx materialises known XML parts (charts, core properties, …) as
    ``XmlPart`` objects whose ``_element`` tree is serialised on save — those
    are mutated in place.  Unregistered parts (diagram data, comments) come
    through as opaque :class:`Part` blobs, so we parse the blob and the
    caller must write the serialised tree back to ``part._blob``.
    """
    element = getattr(part, "_element", None)
    if element is not None:
        return element, False
    return etree.fromstring(part.blob), True


def _commit_part_xml(part, root, needs_writeback: bool) -> None:
    if needs_writeback:
        part._blob = etree.tostring(
            root,
            xml_declaration=True,
            encoding="UTF-8",
            standalone=True,
        )


def _collect_special_xml_parts(prs) -> dict[str, list]:
    """Classify package parts we mask at raw-XML level."""
    found: dict[str, list] = {"diagram": [], "chart": [], "comment": [], "embedded_xlsx": [], "embedded_docx": []}
    for part in prs.part.package.iter_parts():
        partname = str(part.partname)
        content_type = part.content_type or ""
        if content_type == _DIAGRAM_DATA_CONTENT_TYPE:
            found["diagram"].append(part)
        elif content_type == _CHART_CONTENT_TYPE:
            found["chart"].append(part)
        elif partname.startswith("/ppt/comments/") or partname.startswith("/ppt/threadedComments/"):
            found["comment"].append(part)
        elif partname.startswith("/ppt/embeddings/") and content_type == _XLSX_CONTENT_TYPE:
            found["embedded_xlsx"].append(part)
        elif partname.startswith("/ppt/embeddings/") and content_type == _DOCX_CONTENT_TYPE:
            found["embedded_docx"].append(part)
    return found


# ---------------------------------------------------------------------------
# Image enumeration + masking
# ---------------------------------------------------------------------------

_A_BLIP_TAG = qn("a:blip")
_R_EMBED_ATTR = qn("r:embed")


def _iter_shape_picture_parts(shapes) -> list:
    """Return ``(image_part, picture_shape, group_chain)`` for every PICTURE.

    Group-recursive.  ``group_chain`` lists the enclosing group shapes from
    the innermost parent outwards (empty for top-level pictures); it lets
    the bbox projection map the picture's child-space geometry back onto
    slide coordinates via each group's ``chOff/chExt → off/ext`` mapping.
    """
    out: list = []
    for shape in shapes:
        try:
            shape_type = shape.shape_type
        except Exception:
            shape_type = None
        if shape_type == MSO_SHAPE_TYPE.GROUP:
            out.extend(_walk_group_pictures(shape, ()))
            continue
        if shape_type != MSO_SHAPE_TYPE.PICTURE:
            continue
        part = _picture_shape_image_part(shape)
        if part is not None:
            out.append((part, shape, ()))
    return out


def _walk_group_pictures(group_shape, group_chain: tuple) -> list:
    """``(image_part, picture_shape, chain)`` for every PICTURE in a group.

    Recurses through nested groups, extending the chain. Group children
    live in the parent group's child coordinate space (``chOff/chExt``),
    not on the slide — the chain is what makes their geometry projectable.
    """
    found: list = []
    chain = group_chain + (group_shape,)
    for shape in group_shape.shapes:
        try:
            shape_type = shape.shape_type
        except Exception:
            shape_type = None
        if shape_type == MSO_SHAPE_TYPE.GROUP:
            found.extend(_walk_group_pictures(shape, chain))
            continue
        if shape_type != MSO_SHAPE_TYPE.PICTURE:
            continue
        part = _picture_shape_image_part(shape)
        if part is not None:
            found.append((part, shape, chain))
    return found


def _picture_shape_image_part(shape):
    """Resolve a PICTURE shape's underlying package image part via its rels."""
    try:
        blip = shape._element.find(".//" + qn("a:blip"))
        if blip is None:
            return None
        rid = blip.get(_R_EMBED_ATTR)
        if not rid:
            return None
        rel = shape.part.rels.get(rid)
        if rel is None or rel.reltype != RT.IMAGE:
            return None
        part = rel.target_part
    except (KeyError, AttributeError):
        return None
    if part is not None and part.blob:
        return part
    return None


def _iter_part_blip_image_parts(part) -> list:
    """Image parts referenced by ``<a:blip r:embed>`` in one part's XML.

    Catches non-PICTURE references python-pptx does not surface as picture
    shapes: shape fills, background images, placeholder images, …
    """
    element = getattr(part, "_element", None)
    if element is None:
        try:
            element = etree.fromstring(part.blob)
        except Exception:
            return []
    found: list = []
    for node in element.iter(_A_BLIP_TAG):
        rid = node.get(_R_EMBED_ATTR)
        if not rid:
            continue
        rel = part.rels.get(rid)
        if rel is None or rel.reltype != RT.IMAGE:
            continue
        try:
            image_part = rel.target_part
        except (KeyError, AttributeError):
            continue
        if image_part is not None and image_part.blob:
            found.append(image_part)
    return found


def _axis_align_entity_bbox(bbox) -> tuple[float, float, float, float] | None:
    """Collapse an engine bbox to an axis-aligned ``(x1, y1, x2, y2)`` box.

    Accepts both detector shapes:
    - Qwen-VL: flat ``[x1, y1, x2, y2]`` in image-normalised 0-1000 space;
    - PaddleOCR: a four-point row polygon ``[[x, y], ... × 4]`` (each
      vertex already normalised to 0-1000).
    """
    if not isinstance(bbox, list) or not bbox:
        return None
    if all(isinstance(p, (int, float)) for p in bbox):
        if len(bbox) != 4:
            return None
        return float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])
    points: list[tuple[float, float]] = []
    for point in bbox:
        if (
            not isinstance(point, list)
            or len(point) != 2
            or not all(isinstance(p, (int, float)) for p in point)
        ):
            return None
        points.append((float(point[0]), float(point[1])))
    if not points:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def _group_chain_transforms(group_chain: tuple) -> list[tuple] | None:
    """Extract child→parent affine parameters of every enclosing group.

    Each entry is ``(off_x, off_y, ext_cx, ext_cy, choff_x, choff_y,
    chext_cx, chext_cy)`` in EMU: a point in the group's child coordinate
    space maps to the parent space via
    ``parent = off + (child - chOff) * ext / chExt``. Chains are applied
    innermost-first. Returns ``None`` when any group uses rotation/flips
    (rare for pasted certificate/logo groups; affine translation+scale
    alone cannot express those) or carries degenerate/missing transforms
    — callers then skip the overlay as before.
    """
    transforms: list[tuple] = []
    for grp in group_chain:
        xfrm = grp._element.find(qn("p:grpSpPr") + "/" + qn("a:xfrm"))
        if xfrm is None:
            return None
        if (
            xfrm.get("rot") not in (None, "0")
            or xfrm.get("flipH") in ("1", "true")
            or xfrm.get("flipV") in ("1", "true")
        ):
            return None
        off = xfrm.find(qn("a:off"))
        ext = xfrm.find(qn("a:ext"))
        choff = xfrm.find(qn("a:chOff"))
        chext = xfrm.find(qn("a:chExt"))
        if off is None or ext is None or choff is None or chext is None:
            return None
        try:
            t = (
                int(off.get("x")),
                int(off.get("y")),
                int(ext.get("cx")),
                int(ext.get("cy")),
                int(choff.get("x")),
                int(choff.get("y")),
                int(chext.get("cx")),
                int(chext.get("cy")),
            )
        except (TypeError, ValueError):
            return None
        if t[2] <= 0 or t[3] <= 0 or t[6] <= 0 or t[7] <= 0:
            return None
        transforms.append(t)
    return transforms


def _project_bbox_to_page(
    entity: dict,
    shape,
    slide_width: int,
    slide_height: int,
    group_chain: tuple = (),
) -> list | None:
    """Re-project an image-relative 0-1000 bbox into slide-page 0-1000 coords.

    The pptx preview renders slides as PDF pages (slide N → page N), so the
    frontend overlay expects entity bboxes in page space.  Honours the
    picture's crop window (``<a:srcRect>``) so cropped placements still land
    correctly.  Both the Qwen-VL flat box and the PaddleOCR four-point row
    polygon are accepted (polygon vertices are projected individually and
    the result collapses to an axis-aligned box — the preview overlay is a
    rectangle anyway).  Pictures nested in groups are supported: their
    child-space geometry is mapped outwards through every enclosing
    group's ``chOff/chExt → off/ext`` transform.  Returns ``None`` when
    projection is impossible (rotated/flipped groups, degenerate geometry)
    — the entity is still listed in the sidebar, just without a highlight
    overlay.
    """
    axis = _axis_align_entity_bbox(entity.get("image_bbox"))
    if axis is None:
        return None
    x1, y1, x2, y2 = axis
    # Polygon path: re-project every vertex (not just the AABB corners) so
    # slanted OCR rows keep a tight envelope after crop/placement mapping.
    raw_bbox = entity.get("image_bbox")
    polygon_points: list[tuple[float, float]] | None = None
    if not all(isinstance(p, (int, float)) for p in raw_bbox):
        polygon_points = [(float(p[0]), float(p[1])) for p in raw_bbox]
    try:
        left, top = int(shape.left), int(shape.top)
        width, height = int(shape.width), int(shape.height)
    except Exception:
        return None
    if width <= 0 or height <= 0 or slide_width <= 0 or slide_height <= 0:
        return None
    # Empty chain for top-level pictures; None when a group cannot be
    # mapped (rotation/flips/degenerate) — drop the overlay in that case.
    group_transforms = _group_chain_transforms(group_chain)
    if group_transforms is None:
        return None
    try:
        crop_left = float(getattr(shape, "crop_left", 0.0) or 0.0)
        crop_right = float(getattr(shape, "crop_right", 0.0) or 0.0)
        crop_top = float(getattr(shape, "crop_top", 0.0) or 0.0)
        crop_bottom = float(getattr(shape, "crop_bottom", 0.0) or 0.0)
    except Exception:
        crop_left = crop_right = crop_top = crop_bottom = 0.0
    visible_w = max(0.0, 1.0 - crop_left - crop_right)
    visible_h = max(0.0, 1.0 - crop_top - crop_bottom)
    if visible_w <= 0 or visible_h <= 0:
        return None

    def _project_point(px: float, py: float) -> tuple[float, float]:
        # Point in the picture's own coordinate space (slide space for a
        # top-level picture; the direct parent group's child space for a
        # grouped picture).
        emu_x = left + (crop_left + px / 1000.0 * visible_w) * width
        emu_y = top + (crop_top + py / 1000.0 * visible_h) * height
        # Walk the enclosing groups innermost-first: child → parent → …
        # → slide.
        for off_x, off_y, ext_cx, ext_cy, ch_x, ch_y, ch_cx, ch_cy in group_transforms:
            emu_x = off_x + (emu_x - ch_x) * ext_cx / ch_cx
            emu_y = off_y + (emu_y - ch_y) * ext_cy / ch_cy
        return emu_x / slide_width * 1000.0, emu_y / slide_height * 1000.0

    if polygon_points is not None:
        projected: list[tuple[float, float]] = []
        for px, py in polygon_points:
            projected.append(_project_point(px, py))
        pxs = [p[0] for p in projected]
        pys = [p[1] for p in projected]
        return [round(min(pxs), 2), round(min(pys), 2), round(max(pxs), 2), round(max(pys), 2)]

    page_x1, page_y1 = _project_point(x1, y1)
    page_x2, page_y2 = _project_point(x2, y2)
    return [round(page_x1, 2), round(page_y1, 2), round(page_x2, 2), round(page_y2, 2)]


def _process_image_part(
    part,
    first_shape,
    slide_index: int | None,
    slide_width: int,
    slide_height: int,
    engine: str | None,
    mode: str,
    tenant_id: str,
    mask_mode: str,
    char_rules,
    group_chain: tuple = (),
) -> tuple[list[dict], bool]:
    """Detect entities in one image part and burn the mask back into it.

    Returns ``(entity_details, burned)`` — same contract as the docx masker.

    Preview-page contract: the pptx→PDF preview emits exactly one PDF page
    per slide in order, so the entity ``image_index`` MUST be the slide
    ordinal (slide N → PDF page N), NOT the global image-part enumeration
    ordinal — the frontend renders ``getPage(image_index + 1)`` and an
    ordinal beyond the page count aborts the whole highlight build ("Invalid
    page request").  Top-level PICTURE shapes and (non-rotated) pictures
    nested in groups provide projectable geometry; entities reachable only
    via blip fills or on slide master/layout parts carry no page-referenced
    bbox (their detection-native, image-relative bbox would be misplaced)
    and are therefore omitted from the overlay but still listed as
    detected/masked.
    """
    from internal.image_mask.burn_in import burn_masked_image
    from internal.paddle_ocr.ocr_infer import UnsupportedImageFormatError

    image_url = str(part.partname)
    try:
        entities = _detect_image_entities(part.blob, image_url, engine or "vl", mode, tenant_id)
    except ModelUnavailableError:
        raise  # Backend down — abort the file (task aborts too).
    except UnsupportedImageFormatError:
        # EMF/WMF/GIF/ICO embeds (and corrupt bytes) cannot be decoded by
        # the OCR reader — leave this image untouched and keep masking the
        # rest of the file.
        logger.warning("Skipping image %s: format not decodable by OCR", image_url)
        return [], False
    except Exception as e:
        logger.exception("Image detection failed for %s", image_url)
        raise MaskingDetectionError(f"图片检测失败（{image_url}）：{e}") from e
    if not entities:
        return [], False

    details: list[dict] = []
    for ent in entities:
        detail = {
            **ent,
            "kind": "image",
            "image_part": image_url,
        }
        projected: list | None = None
        if slide_index is not None:
            # Preview PDF page ordinal (1:1 with slide order).
            detail["image_index"] = slide_index
            if first_shape is not None:
                projected = _project_bbox_to_page(ent, first_shape, slide_width, slide_height, group_chain)
        if projected is not None:
            detail["image_bbox"] = projected
        else:
            # No page geometry (group shape / master / layout / projection
            # failure): drop detection-native image-relative boxes so the
            # preview overlay cannot paint them at the wrong place.
            detail.pop("image_bbox", None)
            detail.pop("image_char_bboxes", None)
        details.append(detail)

    try:
        masked_bytes = burn_masked_image(part.blob, entities, mask_mode, char_rules)
    except Exception as e:
        logger.exception("Image mask burning failed for %s", image_url)
        raise MaskingDetectionError(f"图片打码失败（{image_url}）：{e}") from e
    if masked_bytes:
        part._blob = masked_bytes
        return details, True
    return details, False


# ---------------------------------------------------------------------------
# Embedded OLE documents (xlsx / docx recursion)
# ---------------------------------------------------------------------------


def _mask_embedded_part(
    part,
    kind: str,
    mode: str,
    tenant_id: str,
    scope_ctx,
    should_stop_cb: Callable[[], bool] | None,
) -> dict | None:
    """Recursively mask one embedded xlsx/docx part and swap its blob.

    ``kind`` is ``"xlsx"`` or ``"docx"``.  The embedded document goes through
    its own full masker (text + images) so a chart data sheet or an embedded
    report leaks nothing.  Returns a small audit dict on success, ``None``
    when the embedded document produced no entities — in that case the blob
    is left untouched so a clean embed is never re-serialised.
    """
    partname = str(part.partname)
    suffix = ".xlsx" if kind == "xlsx" else ".docx"
    with tempfile.TemporaryDirectory(prefix="dify_mask_embed_") as tmp_dir:
        src = os.path.join(tmp_dir, f"embedded{suffix}")
        pathlib.Path(src).write_bytes(part.blob)
        if kind == "xlsx":
            from internal.xlsx_mask.masker import mask_xlsx_file

            masked_obj, stats = mask_xlsx_file(
                src,
                tenant_id=tenant_id,
                mode=mode,
                scope_ctx=scope_ctx,
                progress_cb=None,
                should_stop_cb=should_stop_cb,
            )
            out = os.path.join(tmp_dir, "masked.xlsx")
            masked_obj.save(out)
        else:
            from internal.docx_mask.masker import mask_docx_file

            masked_obj, stats = mask_docx_file(
                src,
                tenant_id=tenant_id,
                mode=mode,
                scope_ctx=scope_ctx,
                progress_cb=None,
                should_stop_cb=should_stop_cb,
            )
            out = os.path.join(tmp_dir, "masked.docx")
            masked_obj.save(out)
        total = stats.get("text_entities_count", 0) + stats.get("image_entities_count", 0)
        if not total:
            return None
        masked_bytes = pathlib.Path(out).read_bytes()
    part._blob = masked_bytes
    return {
        "embedded_part": partname,
        "embedded_kind": kind,
        "text_entities_count": stats.get("text_entities_count", 0),
        "image_entities_count": stats.get("image_entities_count", 0),
    }


# ---------------------------------------------------------------------------
# Document properties
# ---------------------------------------------------------------------------

_CORE_PROPERTY_FIELDS = ("title", "subject", "author", "keywords", "comments", "last_modified_by", "category")

# docProps/app.xml elements worth scanning (Company / Manager can carry PII).
_APP_PROPS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
_APP_PROPERTY_ELEMENTS = ("Company", "Manager")


def _iter_docprops_targets(prs, out: list[_ParagraphTarget]) -> list:
    """Append docProps targets; returns parts needing XML write-back.

    Core properties go through python-pptx (single-node accessors over the
    ``CoreProperties`` getters/setters); app.xml Company/Manager go through
    raw XML.
    """
    writeback_parts: list = []
    core = prs.core_properties
    for field in _CORE_PROPERTY_FIELDS:
        try:
            value = getattr(core, field)
        except Exception:
            continue
        if not value or not str(value).strip():
            continue
        out.append(
            _ParagraphTarget(
                _TextNodes([lambda f=field: str(getattr(core, f) or "")], [lambda v, f=field: setattr(core, f, v)]),
                {"part": "docProps/core.xml", "property": field},
            )
        )

    # app.xml — python-pptx does not expose it, edit the part XML directly.
    for part in prs.part.package.iter_parts():
        if str(part.partname) != "/docProps/app.xml":
            continue
        try:
            root, needs_writeback = _part_xml_root(part)
        except Exception:
            logger.exception("pptx: failed to parse docProps/app.xml")
            break
        before = len(out)
        for element_name in _APP_PROPERTY_ELEMENTS:
            for el in root.iter(f"{{{_APP_PROPS_NS}}}{element_name}"):
                text = el.text or ""
                if not text.strip():
                    continue
                out.append(
                    _ParagraphTarget(
                        _TextNodes.from_lxml_elements([el]),
                        {"part": "docProps/app.xml", "property": element_name},
                    )
                )
        if needs_writeback and len(out) > before:
            part._pptx_mask_needs_writeback = True  # type: ignore[attr-defined]
            part._pptx_mask_root = root  # type: ignore[attr-defined]
            writeback_parts.append(part)
        break
    return writeback_parts


# ---------------------------------------------------------------------------
# Main pipeline
# ---------------------------------------------------------------------------


def _collect_paragraph_targets(prs) -> tuple[list[_ParagraphTarget], dict[str, list], list]:
    """Enumerate every paragraph target of the presentation.

    Returns ``(targets, special_parts, docprops_writeback_parts)`` where
    ``special_parts`` classifies the SmartArt / chart / comment / embedded
    parts (see :func:`_collect_special_xml_parts`).
    """
    targets: list[_ParagraphTarget] = []

    # 1) Slides (in slide order) + their notes slides.
    for slide_index, slide in enumerate(prs.slides):
        _iter_shape_paragraph_targets(slide.shapes, {"part": "slide", "slide_index": slide_index}, targets)
        try:
            has_notes = slide.has_notes_slide
        except Exception:
            has_notes = False
        if has_notes:
            try:
                notes_slide = slide.notes_slide
                _iter_shape_paragraph_targets(
                    notes_slide.shapes,
                    {"part": "notes", "slide_index": slide_index},
                    targets,
                )
            except Exception:
                logger.exception("pptx: failed to enumerate notes slide %d", slide_index)

    # 2) Slide masters + layouts (deduped by partname — several masters are
    #    rare but legal).
    seen_parts: set[str] = set()
    for master_index, master in enumerate(prs.slide_masters):
        key = str(master.part.partname)
        if key not in seen_parts:
            seen_parts.add(key)
            _iter_shape_paragraph_targets(master.shapes, {"part": "master", "master_index": master_index}, targets)
        for layout_index, layout in enumerate(master.slide_layouts):
            layout_key = str(layout.part.partname)
            if layout_key in seen_parts:
                continue
            seen_parts.add(layout_key)
            _iter_shape_paragraph_targets(
                layout.shapes,
                {"part": "layout", "master_index": master_index, "layout_index": layout_index},
                targets,
            )

    # 3) SmartArt / charts / comments at the package-part level.
    special_parts = _collect_special_xml_parts(prs)

    for part in special_parts["diagram"]:
        partname = str(part.partname)
        try:
            root, needs_writeback = _part_xml_root(part)
        except Exception:
            logger.exception("pptx: failed to parse diagram part %s", partname)
            continue
        before = len(targets)
        _iter_xml_paragraph_targets(root, {"part": partname, "part_kind": "diagram"}, targets)
        # SmartArt parts are usually unregistered (opaque blobs) — mark the
        # part for write-back only when it actually carries paragraphs, and
        # keep the live root reference (the targets mutate this tree in
        # place; re-parsing the blob at commit time would lose the edits).
        if needs_writeback and len(targets) > before:
            part._pptx_mask_needs_writeback = True  # type: ignore[attr-defined]
            part._pptx_mask_root = root  # type: ignore[attr-defined]

    for part in special_parts["chart"]:
        partname = str(part.partname)
        try:
            root, needs_writeback = _part_xml_root(part)
        except Exception:
            logger.exception("pptx: failed to parse chart part %s", partname)
            continue
        before = len(targets)
        _iter_xml_paragraph_targets(root, {"part": partname, "part_kind": "chart"}, targets)
        _iter_chart_value_targets(root, {"part": partname, "part_kind": "chart"}, targets)
        if needs_writeback and len(targets) > before:
            part._pptx_mask_needs_writeback = True  # type: ignore[attr-defined]
            part._pptx_mask_root = root  # type: ignore[attr-defined]

    for part in special_parts["comment"]:
        partname = str(part.partname)
        try:
            root, needs_writeback = _part_xml_root(part)
        except Exception:
            logger.exception("pptx: failed to parse comment part %s", partname)
            continue
        before = len(targets)
        _iter_xml_paragraph_targets(root, {"part": partname, "part_kind": "comment"}, targets)
        if needs_writeback and len(targets) > before:
            part._pptx_mask_needs_writeback = True  # type: ignore[attr-defined]
            part._pptx_mask_root = root  # type: ignore[attr-defined]

    # 4) Document properties.
    docprops_writeback = _iter_docprops_targets(prs, targets)

    return targets, special_parts, docprops_writeback


def mask_presentation(
    prs,
    mode: str,
    tenant_id: str,
    scope_ctx,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    batch_split: bool = True,
    batch_max_chars: int = 4100,
    para_split: bool = True,
) -> tuple[list[dict], list[dict], int]:
    """Mask text and images of an open python-pptx presentation in place.

    Progress is emitted in **detection units**: one unit per text batch
    (paragraphs are batch-merged exactly like the docx masker), one per
    image part, one per embedded xlsx/docx part.  Any detection/burning
    failure propagates — the caller marks the file FAILED.

    Returns ``(text_entity_details, image_entity_details, images_masked)``.
    """
    # Keep the parsed roots of opaque XML parts alive for write-back: the
    # paragraph targets mutate those trees in place, and they must be
    # serialised back into their part blobs before save.
    targets, special_parts, docprops_writeback = _collect_paragraph_targets(prs)

    engine = _get_image_engine()
    mask_mode = get_mask_mode()
    char_rules = load_mask_char_rules()
    mask_chars = load_text_mask_chars()
    # 人像检测开关（默认关闭）：开启时在每张图片涂抹黑块后追加人脸马赛克
    face_mask_enabled = is_face_mask_enabled()

    slide_width = int(prs.slide_width) if prs.slide_width is not None else 0
    slide_height = int(prs.slide_height) if prs.slide_height is not None else 0

    # ------------------------------------------------------------------
    # Build text work units (batch merge, same semantics as docx masker).
    # batch item = (target, paragraph_index, slice_start, slice_text)
    # ------------------------------------------------------------------
    units: list[tuple] = []
    batch: list[tuple[_ParagraphTarget, int, int, str]] = []
    batch_chars = 0

    def _flush_batch():
        nonlocal batch, batch_chars
        if batch:
            units.append(("batch", batch))
            batch = []
            batch_chars = 0

    for idx, target in enumerate(targets):
        text = target.nodes.text()
        if not text.strip():
            continue
        spans = _split_paragraph_text(text, batch_max_chars) if para_split else [(0, len(text))]
        for slice_start, slice_end in spans:
            slice_text = text[slice_start:slice_end]
            if not batch_split:
                units.append(("batch", [(target, idx, slice_start, slice_text)]))
                continue
            sep_len = len(_BATCH_SEPARATOR) if batch else 0
            if batch and batch_chars + sep_len + len(slice_text) > batch_max_chars:
                _flush_batch()
                sep_len = 0
            batch.append((target, idx, slice_start, slice_text))
            batch_chars += sep_len + len(slice_text)
    _flush_batch()

    # ------------------------------------------------------------------
    # Enumerate image parts (deduped by partname; a projectable
    # occurrence always wins over one without usable geometry).
    # ------------------------------------------------------------------
    image_entries: dict[str, dict] = {}
    image_order: list[str] = []

    def _register_image(part, shape, slide_index: int | None, chain: tuple = ()) -> None:
        name = str(part.partname)
        projectable = shape is not None and (
            not chain or _group_chain_transforms(chain) is not None
        )
        if name in image_entries:
            # A later projectable occurrence (e.g. the same image pasted
            # inside a rotated group first and placed top-level later) wins
            # over an earlier occurrence whose group chain cannot project;
            # already-projectable entries are never replaced.
            entry = image_entries[name]
            entry_projectable = entry["shape"] is not None and (
                not entry["chain"] or _group_chain_transforms(entry["chain"]) is not None
            )
            if projectable and not entry_projectable:
                entry["shape"] = shape
                entry["slide_index"] = slide_index
                entry["chain"] = chain
            return
        image_entries[name] = {"part": part, "shape": shape, "slide_index": slide_index, "chain": chain}
        image_order.append(name)

    for slide_index, slide in enumerate(prs.slides):
        for part, shape, chain in _iter_shape_picture_parts(slide.shapes):
            _register_image(part, shape, slide_index, chain)
        # Non-picture-shape references (fills, backgrounds) on the slide part.
        for part in _iter_part_blip_image_parts(slide.part):
            _register_image(part, None, slide_index)
        try:
            has_notes = slide.has_notes_slide
        except Exception:
            has_notes = False
        if has_notes:
            try:
                notes_part = slide.notes_slide.part
                for part in _iter_part_blip_image_parts(notes_part):
                    _register_image(part, None, slide_index)
            except Exception:
                logger.exception("pptx: failed to enumerate notes images (slide %d)", slide_index)

    seen_container_parts: set[str] = set()
    for master in prs.slide_masters:
        master_key = str(master.part.partname)
        if master_key not in seen_container_parts:
            seen_container_parts.add(master_key)
            for part in _iter_part_blip_image_parts(master.part):
                _register_image(part, None, None)
        for layout in master.slide_layouts:
            layout_key = str(layout.part.partname)
            if layout_key in seen_container_parts:
                continue
            seen_container_parts.add(layout_key)
            for part in _iter_part_blip_image_parts(layout.part):
                _register_image(part, None, None)

    embedded_parts = [("xlsx", p) for p in special_parts["embedded_xlsx"]] + [
        ("docx", p) for p in special_parts["embedded_docx"]
    ]

    total_units = len(units) + len(image_order) + len(embedded_parts)
    report_progress = adapt_progress_cb(progress_cb)
    if report_progress is not None:
        report_progress(0, total_units, None)

    text_details: list[dict] = []
    image_details: list[dict] = []
    images_masked = 0
    done = 0

    def _check_stop() -> None:
        if should_stop_cb is not None and should_stop_cb():
            raise MaskingInterruptedError("Task interrupted during pptx masking")

    # 1) Text batches
    for unit in units:
        _check_stop()
        _process_text_batch(
            unit[1],
            mode,
            tenant_id,
            scope_ctx,
            char_rules,
            mask_chars,
            text_details,
        )
        done += 1
        if report_progress is not None:
            batch_items = unit[1]
            para_ordinals = sorted({item[1] + 1 for item in batch_items})
            batch_chars = sum(len(item[3]) for item in batch_items)
            if len(batch_items) > 1:
                batch_chars += len(_BATCH_SEPARATOR) * (len(batch_items) - 1)
            detail: ProgressUnitDetail = {
                "unit_kind": "paragraph",
                "chars": batch_chars,
                "unit_start": para_ordinals[0],
                "unit_end": para_ordinals[-1],
                "unit_count": len(para_ordinals),
            }
            report_progress(done, total_units, detail)

    # Opaque XML parts mutated by paragraph targets → serialise back.
    for group in ("diagram", "chart", "comment"):
        for part in special_parts[group]:
            if not getattr(part, "_pptx_mask_needs_writeback", False):
                continue
            root = getattr(part, "_pptx_mask_root", None)
            if root is None:
                continue
            try:
                _commit_part_xml(part, root, True)
            except Exception:
                logger.exception("pptx: failed to write back part %s", str(part.partname))
                raise MaskingDetectionError(f"PPTX 部件写回失败（{part.partname}）")
    for part in docprops_writeback:
        root = getattr(part, "_pptx_mask_root", None)
        if root is None:
            continue
        try:
            _commit_part_xml(part, root, True)
        except Exception:
            logger.exception("pptx: failed to write back part %s", str(part.partname))
            raise MaskingDetectionError(f"PPTX 部件写回失败（{part.partname}）")

    # 2) Images
    for name in image_order:
        _check_stop()
        entry = image_entries[name]
        details, burned = _process_image_part(
            entry["part"],
            entry["shape"],
            entry["slide_index"],
            slide_width,
            slide_height,
            engine,
            mode,
            tenant_id,
            mask_mode,
            char_rules,
            entry.get("chain", ()),
        )
        image_details.extend(details)
        if burned:
            images_masked += 1
        # 涂抹黑块后紧跟人脸检测+马赛克（可选，默认关闭）
        _apply_face_mask(entry["part"], face_mask_enabled)
        done += 1
        if report_progress is not None:
            report_progress(done, total_units, {"unit_kind": "image"})

    # 3) Embedded xlsx/docx documents (recursive masking)
    for kind, part in embedded_parts:
        _check_stop()
        try:
            _mask_embedded_part(part, kind, mode, tenant_id, scope_ctx, should_stop_cb)
        except (MaskingInterruptedError, ModelUnavailableError):
            raise
        except Exception as e:
            logger.exception("Embedded %s masking failed for %s", kind, str(part.partname))
            raise MaskingDetectionError(f"内嵌{kind}文档脱敏失败（{part.partname}）：{e}") from e
        done += 1
        if report_progress is not None:
            report_progress(done, total_units, {"unit_kind": "embedded"})

    return text_details, image_details, images_masked


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def build_masked_output_path(file_path: str) -> str:
    """Masked copy path next to the original, preserving the .pptx extension.

    ``<原名>_脱敏_<yyyyMMdd_HHmmss>.pptx`` — same naming rule as the
    docx/xlsx maskers.
    """
    directory = os.path.dirname(file_path)
    stem, ext = os.path.splitext(os.path.basename(file_path))
    timestamp = beijing_now().strftime("%Y%m%d_%H%M%S")
    return os.path.join(directory, f"{stem}_脱敏_{timestamp}{ext}")


def mask_pptx_file(
    file_path: str | bytes | io.IOBase,
    tenant_id: str,
    mode: str,
    scope_ctx=None,
    progress_cb: ProgressCallbackInput | None = None,
    should_stop_cb: Callable[[], bool] | None = None,
    file_ext: str | None = None,
) -> tuple[Presentation, dict]:
    """Mask one pptx file **in memory**. Does NOT write to disk — the caller
    saves ``prs.save(output_path)`` after DB bookkeeping, keeping file write
    and DB commit in the same transactional boundary.

    Accepts a disk path, raw ``bytes``, or any ``IO[bytes]``.  ``.ppt``
    (legacy binary) is still rejected at the controller whitelist — we
    do NOT do on-the-fly conversion here; the convertor entry-point is
    :func:`_convert_pptx_path_for_mask` in the caller.

    Never modifies ``file_path``.  Raises :class:`MaskingInterruptedError`
    when ``should_stop_cb`` reports the task was halted mid-mask; any
    other detection failure propagates so the file is marked FAILED with
    a persisted error message.

    Returns ``(masked_presentation, stats_dict)`` with
    ``{"text_entities_count", "image_entities_count", "images_masked_count",
    "text_entities", "image_entities"}``.
    """
    if isinstance(file_path, bytes):
        prs = Presentation(io.BytesIO(file_path))
    else:
        prs = Presentation(file_path)

    text_entity_details, image_entity_details, images_masked = mask_presentation(
        prs,
        mode,
        tenant_id,
        scope_ctx,
        progress_cb=progress_cb,
        should_stop_cb=should_stop_cb,
        batch_split=_load_batch_split(),
        batch_max_chars=_load_batch_max_chars(),
        para_split=_load_para_split(),
    )

    # NOTE: no prs.save() here — caller writes the file after DB bookkeeping.
    logger.info(
        "Masked pptx in memory %s (text_entities=%d, image_entities=%d, images_masked=%d)",
        file_path if isinstance(file_path, str) else "bytes-input",
        len(text_entity_details),
        len(image_entity_details),
        images_masked,
    )
    return prs, {
        "text_entities_count": len(text_entity_details),
        "image_entities_count": len(image_entity_details),
        "images_masked_count": images_masked,
        "text_entities": text_entity_details,
        "image_entities": image_entity_details,
    }
