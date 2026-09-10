"""Assemble the MemPrivacy detection prompt (``detect.txt``) from the DB.

The prompt used to be a single manually-edited file. Its three Privacy Level
sections (PL4/PL3/PL2) are now table-driven:

- ``memprivacy_prompt_levels`` — heading / definition / core-standard per
  level (see :class:`models.memprivacy_prompt_level.MemprivacyPromptLevel`);
- builtin rows of ``memprivacy_scope_types`` — the English fragments
  (``group_en`` / ``rule_en`` / ``rule_note_en`` / ``label_en``) rendered into
  the level's Classification Rules bullets and Standard Type Tags line.

Everything else (role, task, core principles, PL1 negatives, granularity
rules, output format, example, input anchor) stays in the static template
``prompts/detect.skeleton.txt``. Custom types are NOT part of this static
manual — they keep being taught via the runtime custom-definitions block in
``memprivacy_infer._build_instruction_block``.

With factory seeds the assembled output is byte-identical to the factory
``detect.txt`` (verified by ``dev/memprivacy_prompt_zero_diff.py``).
"""

import difflib
import logging
from collections import OrderedDict
from pathlib import Path

from sqlalchemy import select

from extensions.ext_database import db

_logger = logging.getLogger(__name__)

_PROMPT_DIR = Path(__file__).parent / "prompts"
_SKELETON_FILE = _PROMPT_DIR / "detect.skeleton.txt"

# Placeholder tokens replaced in the skeleton (str.replace, never
# str.format, consistent with the runtime placeholders).
_SECTION_TOKENS: "OrderedDict[str, str]" = OrderedDict(
    [
        ("PL4", "{{PL4_SECTION}}"),
        ("PL3", "{{PL3_SECTION}}"),
        ("PL2", "{{PL2_SECTION}}"),
    ]
)

_LEVEL_ORDER = ("PL4", "PL3", "PL2")

# Assembled output must keep the runtime contract intact.
_REQUIRED_MARKERS = ("{real_name}", "{input_dialogue_content}", "# Input")

# Read-only skeleton sections surfaced in the settings UI. Each entry is
# (key, start-marker, exclusive end-marker) matched against line prefixes in
# ``detect.skeleton.txt``; a ``None`` end marker runs to end of file. Together
# the sections cover every skeleton line except the three ``{{PLx_SECTION}}``
# tokens (those are the editable parts rendered as tables in the UI).
_STATIC_SECTION_MARKERS: "list[tuple[str, str, str | None]]" = [
    ("role_task", "You are a professional", "# Privacy Level Standards"),
    ("core_principles", "# Privacy Level Standards", "{{PL4_SECTION}}"),
    ("pl1_negatives", "### 【PL1:", "# Extraction Granularity"),
    ("granularity", "# Extraction Granularity", "# Output Format"),
    ("output_format", "# Output Format", "## Example (One-Shot)"),
    ("few_shot", "## Example (One-Shot)", "# Input"),
    ("input_anchor", "# Input", None),
]


def render_level_section(level_row, builtin_types: list) -> str:
    """Render one Privacy Level section (heading through Type Tags).

    Pure function: ``level_row`` is a MemprivacyPromptLevel-like object with
    ``level``/``heading_en``/``heading_tag_en``/``definition_en``/
    ``core_standard_en``/``bullet_sep``; ``builtin_types`` are the level's
    builtin scope-type rows ordered by ``sort_order`` (objects or dicts).
    """

    def _get(row, name: str):
        return row[name] if isinstance(row, dict) else getattr(row, name)

    members = [t for t in builtin_types if _get(t, "privacy_level") == _get(level_row, "level")]
    members.sort(key=lambda t: _get(t, "sort_order"))

    # Group by theme group, preserving first-appearance (sort) order.
    groups: OrderedDict[str, dict] = OrderedDict()
    for t in members:
        key = _get(t, "group_name") or ""
        group = groups.setdefault(
            key,
            {"group_en": _get(t, "group_en") or "", "members": [], "note": None},
        )
        group["members"].append(t)
        if group["note"] is None and _get(t, "rule_note_en"):
            group["note"] = _get(t, "rule_note_en")

    lines = [
        f"### 【{_get(level_row, 'level')}: {_get(level_row, 'heading_en')}】 {_get(level_row, 'heading_tag_en')}",
        f"  - Definition: {_get(level_row, 'definition_en')}",
        f"  - Core Standard: {_get(level_row, 'core_standard_en')}",
        "  - Classification Rules:",
    ]

    sep = _get(level_row, "bullet_sep") or ". "
    for idx, group in enumerate(groups.values(), start=1):
        # Prefer the Chinese rule (admin-facing, semantically richest for the
        # Chinese MemPrivacy model); fall back to rule_en when rule is empty.
        # This makes builtin and custom types behave identically — both feed
        # the model through the same field.
        fragment = ", ".join(_get(m, "rule") or _get(m, "rule_en") or "" for m in group["members"])
        # Append a trailing period for sentence closure. Existing trailing
        # punctuation (".", "等") is preserved to avoid double-termination.
        if fragment and fragment[-1] not in (".", "等", "。"):
            fragment += "."
        lines.append(f"    {idx}{sep}{group['group_en']}: {fragment}")
        if group["note"]:
            lines.append(f"        - *[Note]* {group['note']}")

    tags = ", ".join(_get(t, "label_en") for t in members)
    if not tags.endswith("."):
        tags += "."
    lines.append(f"  - Standard Type Tags: {tags}")
    return "\n".join(lines)


def read_static_sections(skeleton_text: str | None = None) -> dict[str, str]:
    """Extract the read-only skeleton sections for the settings UI.

    Returns ``{key: text}`` keyed by :data:`_STATIC_SECTION_MARKERS` order.
    Raises :class:`PromptAssemblyError` when a start/end marker is missing —
    that means the skeleton was edited inconsistently.
    """
    if skeleton_text is None:
        skeleton_text = _SKELETON_FILE.read_text(encoding="utf-8")
    lines = skeleton_text.splitlines()

    def _find(marker: str, after: int = -1) -> int:
        for idx in range(after + 1, len(lines)):
            if lines[idx].startswith(marker):
                return idx
        return -1

    sections: OrderedDict[str, str] = OrderedDict()
    for key, start_marker, end_marker in _STATIC_SECTION_MARKERS:
        start_idx = _find(start_marker)
        end_idx = _find(end_marker, start_idx) if start_idx >= 0 and end_marker else (
            len(lines) if start_idx >= 0 else -1
        )
        if start_idx < 0 or end_idx < 0:
            raise PromptAssemblyError(f"skeleton section not found: {key}")
        chunk = lines[start_idx:end_idx]
        # Trim trailing separators / blank lines so sections render cleanly.
        while chunk and chunk[-1].strip() in ("", "---"):
            chunk.pop()
        sections[key] = "\n".join(chunk)
    return dict(sections)


def assemble_prompt(skeleton_text: str, level_rows, builtin_types) -> str:
    """Pure assembly: replace the three section tokens in ``skeleton_text``."""
    levels = {r.level: r for r in level_rows}
    result = skeleton_text
    for level, token in _SECTION_TOKENS.items():
        row = levels.get(level)
        if row is None:
            raise PromptAssemblyError(f"missing prompt level row: {level}")
        result = result.replace(token, render_level_section(row, list(builtin_types)), 1)
    for marker in _REQUIRED_MARKERS:
        if marker not in result:
            raise PromptAssemblyError(f"assembled prompt is missing required marker: {marker}")
    return result


class PromptAssemblyError(RuntimeError):
    """Raised when the structured prompt cannot be assembled from the DB."""


def assemble_detection_prompt() -> str:
    """Render the full detection prompt from skeleton + DB rows."""
    from models.memprivacy_prompt_level import MemprivacyPromptLevel
    from models.memprivacy_scope_type import MemprivacyScopeType

    try:
        skeleton = _SKELETON_FILE.read_text(encoding="utf-8")
    except OSError as e:
        raise PromptAssemblyError(f"prompt skeleton unreadable: {_SKELETON_FILE}: {e}") from e

    level_rows = list(db.session.scalars(select(MemprivacyPromptLevel)).all())
    builtin_rows = list(
        db.session.scalars(
            select(MemprivacyScopeType)
            .where(
                MemprivacyScopeType.is_builtin.is_(True),
                MemprivacyScopeType.ui_disabled.is_(False),
            )
            .order_by(MemprivacyScopeType.sort_order)
        ).all()
    )
    return assemble_prompt(skeleton, level_rows, builtin_rows)


def rewrite_detection_prompt() -> str:
    """Assemble from the DB and overwrite ``detect.txt``.

    Returns the assembled text. Raises :class:`PromptAssemblyError` on
    failure (the on-disk file is left untouched). Callers invoke this after
    structured-section edits so the file and the settings table stay in sync;
    detection itself re-reads the file on every call, so no restart needed.
    """
    from .memprivacy_infer import save_detection_prompt_file

    assembled = assemble_detection_prompt()
    save_detection_prompt_file(assembled)
    return assembled


def diff_detection_prompt() -> dict:
    """Compare assembled (DB-driven) text vs the on-disk ``detect.txt``.

    Returns ``{identical, diff, assembled, current}`` where ``diff`` is a
    unified-diff string (empty when identical).
    """
    from .memprivacy_infer import _PROMPT_FILE

    assembled = assemble_detection_prompt()
    try:
        current = _PROMPT_FILE.read_text(encoding="utf-8")
    except OSError:
        current = ""

    identical = assembled == current
    diff_lines = difflib.unified_diff(
        current.splitlines(),
        assembled.splitlines(),
        fromfile="current detect.txt",
        tofile="assembled from settings",
        lineterm="",
    )
    return {
        "identical": identical,
        "diff": "\n".join(diff_lines),
        "assembled": assembled,
        "current": current,
    }
