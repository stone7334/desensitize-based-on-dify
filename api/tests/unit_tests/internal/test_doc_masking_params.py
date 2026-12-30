"""Unit tests for per-task custom parameter snapshots of doc masking tasks.

Covers schema normalization/merge round-trips, validation errors, prompt
snapshot assembly and the external interception context (shadow SQLite +
prompt/VL loader patches) used by the custom Celery task entry.
"""

from __future__ import annotations

import copy

import pytest
import sqlalchemy as sa
from sqlalchemy.orm import Session

from internal.doc_masking_params import schema
from internal.doc_masking_params.override import custom_params_override


def _base_raw() -> dict:
    code_rows: list[dict] = []

    def add(code_type: str, name: str, level1: str = "default", level2: str = "", sort: int = 0, content=None):
        code_rows.append(
            {
                "id": schema._new_id(),
                "code_type": code_type,
                "type_name": "t",
                "code_level1": level1,
                "code_level2": level2,
                "code_name": name,
                "code_content": content,
                "enabled": True,
                "sort_order": sort,
                "created_at": "2026-01-01T00:00:00",
                "updated_at": "2026-01-01T00:00:00",
            }
        )

    add("piimodeselect", "1")
    add("textmaskfullchar", "＊")
    add("textmaskhalfchar", " ")
    add("pdfblackboxfill", "1")
    add("ranermodelselect", "01")
    for key, label, path in schema.DEFAULT_RANER_MODELS:
        add("ranermodel", path, level1=key, level2=label, sort=int(key))
    for key in schema.STATIC_SECTION_KEYS:
        content = f"section {key}"
        if key == "few_shot":
            content += " {real_name}"
        if key == "input_anchor":
            content += " {input_dialogue_content} # Input"
        add("mpstatic", key[:20], level1=key, sort=schema.DEFAULT_STATIC_SECTION_SORT[key], content=content)

    return {
        "schema_version": 1,
        "code_dictionary": code_rows,
        "memprivacy_scope_types": [
            {
                "id": "33333333-3333-3333-3333-333333333333",
                "code": "NAME",
                "privacy_level": "PL3",
                "label_en": "Name",
                "label_zh": "姓名",
                "group_name": "PERSON",
                "group_en": "Person",
                "rule": "rule",
                "rule_en": "rule en",
                "rule_note_en": "note",
                "aliases": "full_name,real_name",
                "mask_char_rule": "2,",
                "identifier_kind": "direct",
                "is_builtin": True,
                "sort_order": 1,
                "enabled": True,
                "ui_disabled": False,
                "created_at": "2026-01-01T00:00:00",
                "updated_at": "2026-01-01T00:00:00",
            }
        ],
        "memprivacy_prompt_levels": [
            {
                "level": level,
                "heading_en": f"HEAD {level}",
                "definition_en": "def",
                "core_standard_en": "core",
                "heading_tag_en": "tag",
                "bullet_sep": ". ",
                "is_customized": False,
                "created_at": "2026-01-01T00:00:00",
                "updated_at": "2026-01-01T00:00:00",
            }
            for level in ("PL4", "PL3", "PL2")
        ],
        "sensitive_regex_rules": [
            {
                "id": "44444444-4444-4444-4444-444444444444",
                "name": "手机号",
                "entity_type": "PHONE",
                "pattern": r"1\d{10}",
                "priority": 1,
                "enabled": True,
                "description": None,
                "created_at": "2026-01-01T00:00:00",
                "updated_at": "2026-01-01T00:00:00",
            }
        ],
        "vl_prompt": "VL PROMPT",
        "ollama_timeout": 123,
    }


def test_raw_to_settings_preserves_full_fields():
    raw = _base_raw()
    settings = schema.raw_to_settings(raw)
    assert settings["text"]["pii_mode"] == "1"
    assert settings["text"]["full_char"] == "＊"
    assert [m["key"] for m in settings["text"]["raner_models"]] == ["01", "02", "03"]
    assert settings["text"]["ollama_timeout"] == 123
    assert settings["scope"]["types"][0]["aliases"] == ["full_name", "real_name"]
    assert settings["scope"]["types"][0]["group"] == "PERSON"
    assert settings["image"]["vl_prompt"] == "VL PROMPT"
    assert settings["xlsx"]["delimiter"] == "\n"
    assert [lvl["level"] for lvl in settings["scope"]["levels"]] == ["PL4", "PL3", "PL2"]


def test_settings_merge_roundtrip_and_hash():
    raw = _base_raw()
    settings = schema.raw_to_settings(raw)
    settings["text"]["full_char"] = "★"
    settings["text"]["pii_mode"] = "ol:langgenius/ollama/ollama:qwen2.5:7b"
    settings["text"]["raner_selected"] = "02"
    settings["text"]["regex_rules"].append(
        {
            "id": "",
            "name": "身份证",
            "entity_type": "ID",
            "pattern": r"\d{18}",
            "priority": 2,
            "enabled": False,
            "description": "备注",
        }
    )
    settings["scope"]["static_sections"]["role_task"] = "自定义角色与任务"
    settings["scope"]["types"][0]["rule"] = "自定义规则"
    settings["scope"]["types"][0]["enabled"] = False
    settings["xlsx"]["delimiter"] = "\t"
    settings["audio"]["asr_opts"]["language"] = "zh"
    settings["video"]["refine_fps"] = 8
    settings["image"]["vl_prompt"] = "NEW VL PROMPT"

    normalized = schema.normalize_settings(settings, settings)
    new_raw = schema.apply_settings_to_raw(normalized, raw)
    rebuilt = schema.raw_to_settings(new_raw)

    assert rebuilt["text"]["full_char"] == "★"
    assert rebuilt["text"]["pii_mode"] == "ol:langgenius/ollama/ollama:qwen2.5:7b"
    assert rebuilt["text"]["raner_selected"] == "02"
    assert len(rebuilt["text"]["regex_rules"]) == 2
    assert rebuilt["scope"]["static_sections"]["role_task"] == "自定义角色与任务"
    assert rebuilt["scope"]["types"][0]["rule"] == "自定义规则"
    assert rebuilt["scope"]["types"][0]["enabled"] is False
    assert rebuilt["xlsx"]["delimiter"] == "\t"
    assert rebuilt["audio"]["asr_opts"]["language"] == "zh"
    assert rebuilt["video"]["refine_fps"] == 8
    assert rebuilt["image"]["vl_prompt"] == "NEW VL PROMPT"
    # raw layer still carries full row fields / hidden code types
    raw_types = {row["code_type"]: row for row in new_raw["code_dictionary"]}
    assert raw_types["piimodeselect"]["type_name"] == "t"
    # 缺失的受管 code_type 会按归一化设置生成合成行，保证快照自洽
    assert raw_types["imgdetectengine"]["code_name"] == normalized["image"]["engine"]

    # No-op re-normalization keeps the content hash stable
    again = schema.normalize_settings(copy.deepcopy(normalized), normalized)
    assert schema.compute_params_hash(normalized) == schema.compute_params_hash(again)


def test_normalize_settings_rejects_invalid_values():
    raw = _base_raw()
    settings = schema.raw_to_settings(raw)

    bad_mode = copy.deepcopy(settings)
    bad_mode["text"]["pii_mode"] = "invalid-mode"
    with pytest.raises(ValueError):
        schema.normalize_settings(bad_mode, settings)

    bad_chars = copy.deepcopy(settings)
    bad_chars["text"]["full_char"] = "ab"
    with pytest.raises(ValueError):
        schema.normalize_settings(bad_chars, settings)

    bad_regex = copy.deepcopy(settings)
    bad_regex["text"]["regex_rules"][0]["pattern"] = "(unclosed"
    with pytest.raises(ValueError):
        schema.normalize_settings(bad_regex, settings)

    bad_prompt = copy.deepcopy(settings)
    bad_prompt["image"]["vl_prompt"] = ""
    with pytest.raises(ValueError):
        schema.normalize_settings(bad_prompt, settings)

    bad_levels = copy.deepcopy(settings)
    bad_levels["scope"]["levels"] = bad_levels["scope"]["levels"][:2]
    with pytest.raises(ValueError):
        schema.normalize_settings(bad_levels, settings)


def test_prompt_snapshot_assembly_uses_snapshot_parts():
    settings = schema.raw_to_settings(_base_raw())
    settings["scope"]["static_sections"]["role_task"] = "SNAPSHOT ROLE TASK"
    settings["scope"]["types"][0]["label_en"] = "SnapshotName"
    prompt = schema.assemble_prompt_from_settings(settings)
    assert "SNAPSHOT ROLE TASK" in prompt
    assert "SnapshotName" in prompt


def test_scope_validations_align_with_settings_page():
    raw = _base_raw()
    settings = schema.raw_to_settings(raw)

    bad_level = copy.deepcopy(settings)
    bad_level["scope"]["types"][0]["privacy_level"] = "PL1"
    with pytest.raises(ValueError, match="PL2、PL3 或 PL4"):
        schema.normalize_settings(bad_level, settings)

    dup_label = copy.deepcopy(settings)
    dup_label["scope"]["types"].append({**dup_label["scope"]["types"][0], "id": "", "code": "C001"})
    with pytest.raises(ValueError, match="英文标签已存在"):
        schema.normalize_settings(dup_label, settings)

    neg_sort = copy.deepcopy(settings)
    neg_sort["scope"]["types"][0]["sort_order"] = -1
    with pytest.raises(ValueError, match="sort_order|排序"):
        schema.normalize_settings(neg_sort, settings)

    bad_mask = copy.deepcopy(settings)
    bad_mask["scope"]["types"][0]["mask_char_rule"] = "abc"
    with pytest.raises(ValueError, match="mask_char_rule"):
        schema.normalize_settings(bad_mask, settings)

    empty_tag = copy.deepcopy(settings)
    empty_tag["scope"]["levels"][0]["heading_tag_en"] = "   "
    with pytest.raises(ValueError, match="heading_tag_en"):
        schema.normalize_settings(empty_tag, settings)

    # static_sections / static_tips 保存时 trim（与设置页一致）
    trimmed = copy.deepcopy(settings)
    trimmed["scope"]["static_sections"]["role_task"] = "  ROLE  \n"
    trimmed["scope"]["static_tips"]["role_task"] = "  TIP  "
    normalized = schema.normalize_settings(trimmed, settings)
    assert normalized["scope"]["static_sections"]["role_task"] == "ROLE"
    assert normalized["scope"]["static_tips"]["role_task"] == "TIP"

    # ui_disabled 类型只读：改任何字段都拒绝
    raw_locked = _base_raw()
    for row in raw_locked["memprivacy_scope_types"]:
        if row["code"] == "NAME":
            row["ui_disabled"] = True
    locked_settings = schema.raw_to_settings(raw_locked)
    edited_locked = copy.deepcopy(locked_settings)
    edited_locked["scope"]["types"][0]["label_zh"] = "改名"
    with pytest.raises(ValueError, match="已停用，不可编辑"):
        schema.normalize_settings(edited_locked, locked_settings)


def test_face_default_dir_video_width_xlsx_delimiter_and_bool_encoding():
    raw = _base_raw()
    settings = schema.raw_to_settings(raw)
    # 未配置 imgfacemodeldir 时回退内置模型目录（与设置页 face-model 接口一致）
    assert settings["face"]["model_dir"]
    assert settings["face"]["model_dir"].endswith("models")

    settings["video"]["frame_max_width"] = 100
    long_delimiter = "||".join(["x"] * 10)  # 20 字符，超过旧上限 16
    settings["xlsx"]["delimiter"] = long_delimiter
    settings["xlsx"]["batch_split"] = True
    settings["word_pdf"]["batch_split"] = True
    normalized = schema.normalize_settings(settings, settings)
    assert normalized["video"]["frame_max_width"] == 640
    assert normalized["xlsx"]["delimiter"] == long_delimiter
    new_raw = schema.apply_settings_to_raw(normalized, raw)
    rows = {row["code_type"]: row for row in new_raw["code_dictionary"]}
    assert rows["xlsxbatchsplit"]["code_name"] == "true"
    assert rows["xlsxcellfallback"]["code_name"] == "true"
    assert rows["wpdfbatch"]["code_name"] == "true"
    assert rows["wpdfparasplit"]["code_name"] == "true"


def test_build_custom_snapshot_wraps_prompt_marker_error():
    from internal.doc_masking_params.loader import build_custom_snapshot

    raw = _base_raw()
    settings = schema.raw_to_settings(raw)
    settings["scope"]["static_sections"]["input_anchor"] = "# 缺少占位符"
    with pytest.raises(ValueError, match="提示词组装失败"):
        build_custom_snapshot(settings, raw)


def test_raner_selected_path_existence_checked_only_when_changed():
    raw = _base_raw()
    settings = schema.raw_to_settings(raw)
    # 未变更 RaNER 模型配置时不检查本机目录是否存在
    schema.normalize_settings(settings, settings)

    changed = copy.deepcopy(settings)
    changed["text"]["raner_models"][0]["path"] = "Z:/__missing_raner_model__"
    changed["text"]["raner_selected"] = "01"
    with pytest.raises(ValueError, match="选中的 RaNER 模型目录不存在"):
        schema.normalize_settings(changed, settings)


def test_override_serves_config_from_shadow_database():
    from models.code_dictionary import CodeDictionary
    from models.memprivacy_prompt_level import MemprivacyPromptLevel
    from models.memprivacy_scope_type import MemprivacyScopeType
    from models.sensitive_regex_rule import SensitiveRegexRule

    raw = _base_raw()
    settings = schema.raw_to_settings(raw)
    settings["text"]["pii_mode"] = "oc:provider:custom-model"
    normalized = schema.normalize_settings(settings, settings)
    snapshot_raw = schema.apply_settings_to_raw(normalized, raw)

    main_engine = sa.create_engine("sqlite://", connect_args={"check_same_thread": False})
    for table in (
        CodeDictionary.__table__,
        MemprivacyScopeType.__table__,
        MemprivacyPromptLevel.__table__,
        SensitiveRegexRule.__table__,
    ):
        table.create(main_engine)
    with main_engine.begin() as conn:
        conn.execute(
            CodeDictionary.__table__.insert(),
            [
                {
                    "id": "99999999-9999-9999-9999-999999999999",
                    "code_type": "piimodeselect",
                    "type_name": "t",
                    "code_level1": "default",
                    "code_level2": "",
                    "code_name": "GLOBAL",
                    "code_content": None,
                    "enabled": True,
                    "sort_order": 0,
                }
            ],
        )

    with custom_params_override(snapshot_raw, "PROMPT SNAPSHOT"):
        with Session(main_engine) as session:
            row = session.scalar(
                sa.select(CodeDictionary).where(CodeDictionary.code_type == "piimodeselect")
            )
            assert row is not None
            assert row.code_name == "oc:provider:custom-model"
            full = session.scalar(
                sa.select(CodeDictionary).where(CodeDictionary.code_type == "textmaskfullchar")
            )
            assert full is not None
            assert full.code_name == "＊"
            types = session.scalars(sa.select(MemprivacyScopeType)).all()
            assert [(t.code, t.privacy_level) for t in types] == [("NAME", "PL3")]
            levels = session.scalars(sa.select(MemprivacyPromptLevel)).all()
            assert sorted(level.level for level in levels) == ["PL2", "PL3", "PL4"]
            rules = session.scalars(
                sa.select(SensitiveRegexRule).where(SensitiveRegexRule.enabled.is_(True))
            ).all()
            assert [(rule.name, rule.pattern) for rule in rules] == [("手机号", r"1\d{10}")]
            max_updated = session.scalar(sa.select(sa.func.max(SensitiveRegexRule.updated_at)))
            assert max_updated is not None

        from internal.memprivacy import memprivacy_infer

        assert memprivacy_infer.render_prompt_template() == "PROMPT SNAPSHOT"
        from internal.qwen_vl import qwen_vl_infer

        assert qwen_vl_infer._load_prompt() == "VL PROMPT"

    # Outside the context the real (global) table is visible again and patches are restored.
    with Session(main_engine) as session:
        row = session.scalar(sa.select(CodeDictionary).where(CodeDictionary.code_type == "piimodeselect"))
        assert row is not None
        assert row.code_name == "GLOBAL"
    from internal.memprivacy import memprivacy_infer

    assert memprivacy_infer.render_prompt_template != (lambda: "PROMPT SNAPSHOT")


def test_runtime_snapshot_accepts_custom_and_frozen_global(monkeypatch):
    from types import SimpleNamespace

    from internal.doc_masking_params import loader

    raw = _base_raw()

    def _row(source: str, frozen_at):
        return SimpleNamespace(source=source, frozen_at=frozen_at, params={"raw": raw}, prompt_snapshot="P")

    monkeypatch.setattr(loader, "get_task_params_row", lambda task_id, tenant_id=None: None)
    assert loader.load_task_snapshot_for_runtime("missing") is None

    monkeypatch.setattr(loader, "get_task_params_row", lambda task_id, tenant_id=None: _row("custom", None))
    assert loader.load_task_snapshot_for_runtime("t-custom") == (raw, "P")

    monkeypatch.setattr(
        loader, "get_task_params_row", lambda task_id, tenant_id=None: _row("global", "2026-01-01T00:00:00")
    )
    assert loader.load_task_snapshot_for_runtime("t-global-frozen") == (raw, "P")

    monkeypatch.setattr(loader, "get_task_params_row", lambda task_id, tenant_id=None: _row("global", None))
    assert loader.load_task_snapshot_for_runtime("t-global-unfrozen") is None
