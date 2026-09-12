"""Assemble the MemPrivacy detection prompt (``detect.txt``) from the DB.

The prompt used to be a single manually-edited file. Its three Privacy Level
sections (PL4/PL3/PL2) are now table-driven:

- ``memprivacy_prompt_levels`` — heading / definition / core-standard per
  level (see :class:`models.memprivacy_prompt_level.MemprivacyPromptLevel`);
- builtin rows of ``memprivacy_scope_types`` — the English fragments
  (``group_en`` / ``rule_en`` / ``rule_note_en`` / ``label_en``) rendered into
  the level's Classification Rules bullets and Standard Type Tags line.

Everything else (role, task, core principles, PL1 negatives, granularity
rules, output format, example, input anchor) is stored as seven fixed
sections in ``code_dictionary`` (``code_type='mpstatic'``), seeded from the
shipped ``prompts/detect.skeleton.txt`` by Alembic migration
``c1d2e3f4a5b6``. Every scope-type row (builtin seed rows and rows created
from the settings UI) renders through the same per-type Classification
Rules bullets — there is no separate custom-type path.

Runtime assembly (:func:`assemble_detection_prompt`) reads only database
tables — the on-disk ``detect.txt`` is no longer consulted (the prompt
files stay on disk solely as migration seed / factory backup). Since the
Classification Rules flattening (one ``N<sep><English Tag>: <rule>``
bullet per type, replacing the factory per-theme-group merged bullets)
the assembled prompt intentionally differs in structure from the factory
``detect.txt``; ``dev/memprivacy_prompt_zero_diff.py`` therefore verifies
the section re-stitching glue and per-type bullet presence instead of
byte identity.
"""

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

    Classification Rules render one bullet per TYPE (flattened, per-type
    format): ``N<sep><English Tag>: <rule>``. The bullet label is exactly the
    ``label_en`` tag the model must output, so every rule is explicitly bound
    to its output token. All type rows — builtin seeds and admin-created rows
    alike — render through this single path; no per-theme-group merging and
    no separate custom-type handling.
    """

    def _get(row, name: str):
        return row[name] if isinstance(row, dict) else getattr(row, name)

    members = [t for t in builtin_types if _get(t, "privacy_level") == _get(level_row, "level")]
    members.sort(key=lambda t: _get(t, "sort_order"))

    lines = [
        f"### 【{_get(level_row, 'level')}: {_get(level_row, 'heading_en')}】 {_get(level_row, 'heading_tag_en')}",
        f"  - Definition: {_get(level_row, 'definition_en')}",
        f"  - Core Standard: {_get(level_row, 'core_standard_en')}",
        "  - Classification Rules:",
    ]

    sep = _get(level_row, "bullet_sep") or ". "
    for idx, t in enumerate(members, start=1):
        # Prefer the Chinese rule (admin-facing, semantically richest for the
        # Chinese MemPrivacy model); fall back to rule_en when rule is empty.
        # This makes builtin and custom types behave identically — both feed
        # the model through the same field.
        rule = _get(t, "rule") or _get(t, "rule_en") or ""
        # Append a trailing period for sentence closure. Existing trailing
        # punctuation (".", "等") is preserved to avoid double-termination.
        if rule and rule[-1] not in (".", "等", "。"):
            rule += "."
        lines.append(f"    {idx}{sep}{_get(t, 'label_en')}: {rule}")
        if _get(t, "rule_note_en"):
            lines.append(f"        - *[Note]* {_get(t, 'rule_note_en')}")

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
    """Pure assembly: replace the three section tokens in ``skeleton_text``.

    Retained for the dev structural check (``dev/
    memprivacy_prompt_zero_diff.py``): skeleton-token assembly must equal the
    ``assemble_from_sections`` re-stitching. Runtime assembly goes through
    :func:`assemble_from_sections` instead and no longer reads any on-disk
    prompt file.
    """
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


# --- DB-driven assembly (single runtime source) ---------------------------

# The seven fixed sections live in ``code_dictionary`` (code_type below),
# ordered for assembly. The PL4/PL3/PL2 blocks render between
# ``core_principles`` and ``pl1_negatives`` from the structured tables.
STATIC_SECTION_CODE_TYPE = "mpstatic"
_STATIC_SECTION_ORDER = (
    "role_task",
    "core_principles",
    "pl1_negatives",
    "granularity",
    "output_format",
    "few_shot",
    "input_anchor",
)

# The factory skeleton separates granularity/output-format and
# few-shot/input-anchor with a horizontal rule; all other sections are
# adjacent lines. The glue reproduces the factory file byte-for-byte.
_SECTION_SEPARATOR = "\n---\n"


class PromptAssemblyError(RuntimeError):
    """Raised when the structured prompt cannot be assembled from the DB."""


def load_static_sections() -> dict[str, str]:
    """Load the seven fixed prompt sections from ``code_dictionary``.

    Returns ``{key: text}`` keyed by :data:`_STATIC_SECTION_ORDER`. Raises
    :class:`PromptAssemblyError` when any section is missing or empty —
    callers surface this instead of silently assembling a partial prompt.
    """
    from models.code_dictionary import CodeDictionary

    rows = db.session.scalars(
        select(CodeDictionary)
        .where(
            CodeDictionary.code_type == STATIC_SECTION_CODE_TYPE,
            CodeDictionary.enabled.is_(True),
        )
        .order_by(CodeDictionary.sort_order)
    ).all()
    sections = {row.code_level1: (row.code_content or "") for row in rows}
    missing = [key for key in _STATIC_SECTION_ORDER if not sections.get(key)]
    if missing:
        raise PromptAssemblyError(
            f"missing static prompt sections in code_dictionary "
            f"({STATIC_SECTION_CODE_TYPE}): {', '.join(missing)}"
        )
    return sections


def assemble_from_sections(
    sections: dict[str, str],
    level_rows,
    builtin_types,
) -> str:
    """Assemble the full prompt template purely from DB-sourced parts.

    ``sections`` is the seven fixed sections; ``level_rows`` the three PL
    heading rows; ``builtin_types`` all non-ui-disabled scope-type rows
    (builtin and admin-created alike — one unified render path).
    """
    levels = {r.level: r for r in level_rows}
    rendered_levels = []
    for level in _LEVEL_ORDER:
        row = levels.get(level)
        if row is None:
            raise PromptAssemblyError(f"missing prompt level row: {level}")
        rendered_levels.append(render_level_section(row, list(builtin_types)))

    # role_task → core_principles → PL4/PL3/PL2 → PL1 → granularity are
    # adjacent lines; "---" rules precede output_format and input_anchor.
    adjacent = [
        sections["role_task"],
        sections["core_principles"],
        *rendered_levels,
        sections["pl1_negatives"],
        sections["granularity"],
    ]
    result = "\n".join(adjacent)
    result += _SECTION_SEPARATOR + sections["output_format"]
    result += "\n" + sections["few_shot"]
    result += _SECTION_SEPARATOR + sections["input_anchor"]
    # Match the factory file, which ends with a trailing newline.
    if not result.endswith("\n"):
        result += "\n"
    for marker in _REQUIRED_MARKERS:
        if marker not in result:
            raise PromptAssemblyError(f"assembled prompt is missing required marker: {marker}")
    return result


def assemble_detection_prompt() -> str:
    """Render the full detection prompt template from the DB tables.

    Static sections (``code_dictionary`` code_type='mpstatic'), PL heading
    rows (``memprivacy_prompt_levels``) and the checked (``enabled``),
    non-ui-disabled type rows (``memprivacy_scope_types`` — builtin and
    admin-created rows alike, one unified logic) are the single source — no
    on-disk prompt file is read at runtime. Unchecked types are simply absent
    from the manual; there is no separate whitelist block.
    """
    from models.memprivacy_prompt_level import MemprivacyPromptLevel
    from models.memprivacy_scope_type import MemprivacyScopeType

    sections = load_static_sections()
    level_rows = list(db.session.scalars(select(MemprivacyPromptLevel)).all())
    type_rows = list(
        db.session.scalars(
            select(MemprivacyScopeType)
            .where(
                MemprivacyScopeType.ui_disabled.is_(False),
                MemprivacyScopeType.enabled.is_(True),
            )
            .order_by(MemprivacyScopeType.sort_order)
        ).all()
    )
    return assemble_from_sections(sections, level_rows, type_rows)
