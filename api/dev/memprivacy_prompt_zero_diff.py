"""Structural verification for the structured MemPrivacy prompt assembly.

Assembles the detection prompt purely from the factory seed data
(``internal.memprivacy.prompt_factory_data`` + the taxonomy seed list in
migration ``e7b2c9d4f1a8``) and the ``detect.skeleton.txt`` template, then:

1. Glue check: skeleton-token assembly (``assemble_prompt``) must equal the
   DB-style re-stitching (``assemble_from_sections`` over the fixed sections
   sliced by ``read_static_sections`` — at migration time exactly the rows
   seeded into ``code_dictionary``). This proves the seven fixed sections
   survive slicing + re-stitching byte-for-byte.
2. Per-type bullet check: with the flattened Classification Rules format
   (one ``N<sep><English Tag>: <rule>`` bullet per type, adopted 2026-09-12
   in place of the factory per-theme-group merged bullets), every seeded
   type's English tag must appear as a bullet label.

The historical byte-identity with the factory ``detect.default.txt`` no
longer holds by design (flattened format) and is not asserted anymore.

Run:  uv run --project api python api/dev/memprivacy_prompt_zero_diff.py

Exit code 0 = both checks pass. This script deliberately avoids the DB so it
can run in any environment and double-serves as the regression gate for
seed/skeleton edits.
"""

import importlib.util
import sys
from pathlib import Path
from types import SimpleNamespace

_API_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_API_DIR))

from internal.memprivacy.prompt_assembler import (
    assemble_from_sections,
    assemble_prompt,
    read_static_sections,
)
from internal.memprivacy.prompt_factory_data import FACTORY_LEVELS, FACTORY_TYPE_EN

_PROMPTS_DIR = _API_DIR / "internal" / "memprivacy" / "prompts"
_SKELETON = _PROMPTS_DIR / "detect.skeleton.txt"
_SEED_MIGRATION = (
    _API_DIR
    / "migrations"
    / "versions"
    / "2026_09_05_1200-e7b2c9d4f1a8_add_memprivacy_scope_types.py"
)


def _load_seed_types():
    spec = importlib.util.spec_from_file_location("seed_migration", _SEED_MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module._SEED_TYPES


def main() -> int:
    skeleton = _SKELETON.read_text(encoding="utf-8")

    level_rows = [SimpleNamespace(**row) for row in FACTORY_LEVELS]

    type_rows = []
    for code, level, label_en, label_zh, group_zh, _rule_zh, _aliases, order in _load_seed_types():
        en = FACTORY_TYPE_EN.get(code)
        if en is None:
            print(f"[FAIL] no English factory fragment for {code}")  # noqa: T201
            return 1
        type_rows.append(
            SimpleNamespace(
                code=code,
                privacy_level=level,
                label_en=label_en,
                label_zh=label_zh,
                group_name=group_zh,
                group_en=en["group_en"],
                rule=en["rule_en"],
                rule_en=en["rule_en"],
                rule_note_en=en["rule_note_en"],
                sort_order=order,
                is_builtin=True,
            )
        )

    assembled = assemble_prompt(skeleton, level_rows, type_rows)

    # Check 1: the runtime glue — the seven fixed sections are sliced from
    # the skeleton (at migration time they are the rows seeded into
    # code_dictionary) and re-stitched by ``assemble_from_sections``. The
    # glue must reproduce the skeleton-based assembly byte-for-byte.
    assembled_from_sections = assemble_from_sections(
        read_static_sections(), level_rows, type_rows
    )
    if assembled_from_sections != assembled:
        print("[FAIL] DB-style assembly (assemble_from_sections) differs from skeleton assembly:")  # noqa: T201
        import difflib

        diff = difflib.unified_diff(
            assembled.splitlines(),
            assembled_from_sections.splitlines(),
            fromfile="skeleton assembly",
            tofile="sections assembly",
            lineterm="",
        )
        for line in list(diff)[:80]:
            print(line)  # noqa: T201
        return 1

    # Check 2: flattened per-type Classification Rules — every type's
    # English tag must appear as a bullet label ("...<Tag>: <rule>").
    for t in type_rows:
        if f"{t.label_en}: " not in assembled:
            print(f"[FAIL] no per-type Classification Rules bullet for {t.code} ({t.label_en})")  # noqa: T201
            return 1

    print("[OK] skeleton assembly and fixed-section re-stitching are byte-identical")  # noqa: T201
    print("[OK] every seeded type renders as its own Classification Rules bullet")  # noqa: T201
    print(f"     {len(type_rows)} types, {len(assembled)} chars, {assembled.count(chr(10)) + 1} lines")  # noqa: T201
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
