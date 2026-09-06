"""Zero-diff verification for the structured MemPrivacy prompt assembly.

Assembles the detection prompt purely from the factory seed data
(``internal.memprivacy.prompt_factory_data`` + the taxonomy seed list in
migration ``e7b2c9d4f1a8``) and the ``detect.skeleton.txt`` template, then
compares the result byte-for-byte against the pre-structured factory file
backed up in ``prompts/backups/``.

Run:  uv run --project api python api/dev/memprivacy_prompt_zero_diff.py

Exit code 0 = the assembled prompt is identical to the factory detect.txt.
This script deliberately avoids the DB so it can run in any environment and
double-serves as the regression gate for seed/skeleton edits.
"""

import difflib
import importlib.util
import sys
from pathlib import Path
from types import SimpleNamespace

_API_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_API_DIR))

from internal.memprivacy.prompt_assembler import assemble_prompt
from internal.memprivacy.prompt_factory_data import FACTORY_LEVELS, FACTORY_TYPE_EN

_PROMPTS_DIR = _API_DIR / "internal" / "memprivacy" / "prompts"
_SKELETON = _PROMPTS_DIR / "detect.skeleton.txt"
_FACTORY_BACKUP = _PROMPTS_DIR / "backups" / "detect.txt.20260906-pre-structured"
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
    factory = _FACTORY_BACKUP.read_text(encoding="utf-8")

    if assembled == factory:
        print("[OK] assembled prompt is byte-identical to factory detect.txt")  # noqa: T201
        print(f"     {len(assembled)} chars, {assembled.count(chr(10)) + 1} lines")  # noqa: T201
        return 0

    print("[FAIL] assembled prompt differs from factory detect.txt:")  # noqa: T201
    diff = difflib.unified_diff(
        factory.splitlines(),
        assembled.splitlines(),
        fromfile="factory detect.txt",
        tofile="assembled",
        lineterm="",
    )
    for line in list(diff)[:80]:
        print(line)  # noqa: T201
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
