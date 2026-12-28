"""Normalized parameter schema + raw snapshot helpers for custom masking tasks.

A custom-parameter task snapshot holds two layers:

- ``settings`` — normalized, fully editable copy of tabs 2–9 of the dataset
  settings page (text / image / memprivacy scope / xlsx / word-pdf / face /
  audio / video). Returned to and submitted by the frontend drawer.
- ``raw`` — full-row snapshot of every underlying table the masking pipeline
  reads (``code_dictionary`` rows for every managed ``code_type``,
  ``memprivacy_scope_types``, ``memprivacy_prompt_levels``,
  ``sensitive_regex_rules``, the VL prompt file text and the Ollama timeout).
  Runtime shadow-DB interception serves reads from this layer, so no
  settings/row/column is lost when a task customizes parameters.

The snapshot never contains model-provider credentials — those remain global.
"""

from __future__ import annotations

import copy
import hashlib
import json
import operator
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

# ---------------------------------------------------------------------------
# Managed code_dictionary ``code_type`` values (settings tabs 2–9)
# ---------------------------------------------------------------------------

TEXT_CODE_TYPES: tuple[str, ...] = (
    "piimodeselect",
    "ranermodel",
    "ranermodelselect",
    "textmaskfullchar",
    "textmaskhalfchar",
    "pdfblackboxfill",
    "ollamatimeout",
)

IMAGE_CODE_TYPES: tuple[str, ...] = (
    "imgdetect",
    "imgdetectengine",
    "qwen2vlmodel",
    "qwenvlopts",
    "imgmaskmode",
    "ocrpdxroot",
    "ocrdevice",
    "imgocrbatch",
    "imgocrmaxchars",
    "imgocrparasplit",
)

SCOPE_CODE_TYPES: tuple[str, ...] = ("mpstatic", "mptip")

XLSX_CODE_TYPES: tuple[str, ...] = (
    "xlsxrowlimit",
    "xlsxheaderrows",
    "xlsxmergedcell",
    "xlsxdelimiter",
    "xlsxcellfallback",
    "xsltonlytext",
    "xlsxskipblank",
    "xlsxskipformula",
    "xlsxmaskrulesrc",
    "xlsxformulacell",
    "xlsxmultihead",
    "xlsxcolph",
    "xlsxbatchsplit",
    "xlsxmaxchars",
    "xlsxsegment",
)

WORD_PDF_CODE_TYPES: tuple[str, ...] = ("wpdfbatch", "wpdfmaxchars", "wpdfparasplit")

FACE_CODE_TYPES: tuple[str, ...] = (
    "imgfacemask",
    "imgfaceconf",
    "imgfacetiledconf",
    "imgfacemodeldir",
)

AUDIO_CODE_TYPES: tuple[str, ...] = (
    "audiodetect",
    "audioasropts",
    "audiomaskmode",
    "audiomasksound",
    "audiomaskbeepamp",
    "audiomaskfadems",
    "audiomaskpadms",
    "audiomodelroot",
)

VIDEO_CODE_TYPES: tuple[str, ...] = (
    "videoframedetect",
    "videoframeinterval",
    "videomaxkeyframes",
    "videoframemaxwidth",
    "videoframededup",
    "videodedupthreshold",
    "videodedupalgorithm",
    "videodeduppixdiff",
    "videoframemask",
    "videomaskpad",
    "videoframerefine",
    "videorefinefps",
    "videorefinewidth",
    "videorefinediff",
    "videoframeroundup",
    "videominrowratio",
    "ocrbatch",
    "ocrmaxchars",
    "ocrparasplit",
)

MANAGED_CODE_TYPES: tuple[str, ...] = (
    *TEXT_CODE_TYPES,
    *IMAGE_CODE_TYPES,
    *SCOPE_CODE_TYPES,
    *XLSX_CODE_TYPES,
    *WORD_PDF_CODE_TYPES,
    *FACE_CODE_TYPES,
    *AUDIO_CODE_TYPES,
    *VIDEO_CODE_TYPES,
)

# ---------------------------------------------------------------------------
# Defaults (kept in sync with the settings UI and the masker loaders)
# ---------------------------------------------------------------------------

DEFAULT_PII_MODE = "1"

DEFAULT_RANER_MODELS: tuple[tuple[str, str, str], ...] = (
    (
        "01",
        "中文通用领域base",
        "D:/models/raner_ner/raner_named-entity-recognition_chinese-base-generic",
    ),
    (
        "02",
        "中文通用领域large",
        "D:/models/raner_ner/raner_named-entity-recognition_chinese-large-generic",
    ),
    (
        "03",
        "中文通用领域简历",
        "D:/models/raner_ner/raner_named-entity-recognition_chinese-base-resume",
    ),
)
DEFAULT_RANER_SELECTED = "01"
RANER_SLOT_KEYS = frozenset(item[0] for item in DEFAULT_RANER_MODELS)

DEFAULT_FULL_CHAR = "\u3000"
DEFAULT_HALF_CHAR = " "
DEFAULT_PDF_BLACKBOX = True
DEFAULT_OLLAMA_TIMEOUT = 300
OLLAMA_TIMEOUT_MIN, OLLAMA_TIMEOUT_MAX = 30, 3600

DEFAULT_VL_OPTS: dict[str, Any] = {"temperature": 0, "top_p": 0.1, "seed": 42, "num_ctx": 8192}
DEFAULT_VL_MODEL = "qwen2-vl-2b-f16"
DEFAULT_IMAGE_ENGINE = "vl"
DEFAULT_IMAGE_MASK_MODE = "highlight"
DEFAULT_OCR_MODEL_DIR = "D:/models/paddleocr_models"
DEFAULT_OCR_BATCH_SPLIT = True
DEFAULT_OCR_BATCH_MAX_CHARS = 4100
DEFAULT_OCR_PARA_SPLIT = True
OCR_BATCH_MAX_CHARS_MIN, OCR_BATCH_MAX_CHARS_MAX = 100, 200000
IMAGE_MASK_MODES = frozenset({"highlight", "blackout"})
VL_PROMPT_MAX_LENGTH = 20000

XLSX_DEFAULTS: dict[str, Any] = {
    "row_render_limit": 5000,
    "header_rows": 1,
    "merged_cell": "top_left",
    "delimiter": "\n",
    "cell_fallback_enable": True,
    "text_only": True,
    "skip_blank": True,
    "skip_formula_number": True,
    "mask_rule_source": "reuse",
    "formula_cell": "to_stellar",
    "multilevel_header": "join",
    "col_name_placeholder": True,
    "batch_split": False,
    "batch_max_chars": 4000,
}
XLSX_ROW_LIMIT_MIN, XLSX_ROW_LIMIT_MAX = 100, 50000
XLSX_MERGED_CELL_CHOICES = frozenset({"top_left", "all"})
XLSX_MASK_RULE_SOURCE_CHOICES = frozenset({"reuse", "full_stellar"})
XLSX_FORMULA_CELL_CHOICES = frozenset({"to_stellar", "keep_formula", "skip"})
XLSX_MULTILEVEL_HEADER_CHOICES = frozenset({"join", "last", "first"})

DEFAULT_WPDF_BATCH_SPLIT = True
DEFAULT_WPDF_BATCH_MAX_CHARS = 4100
DEFAULT_WPDF_PARA_SPLIT = True
WPDF_BATCH_MAX_CHARS_MIN, WPDF_BATCH_MAX_CHARS_MAX = 100, 200000

DEFAULT_FACE_MIN_CONFIDENCE = 0.3
DEFAULT_FACE_TILED_MIN_SCORE = 0.6

DEFAULT_AUDIO_MODEL_ROOT = "D:/models/funasr"
AUDIO_LANGUAGE_CHOICES = frozenset({"auto", "zh", "en", "yue", "ja", "ko"})
AUDIO_DEVICE_CHOICES = frozenset({"auto", "cpu"})
DEFAULT_AUDIO_ASR_OPTS: dict[str, Any] = {
    "language": "auto",
    "use_itn": True,
    "device": "auto",
    "vad_max_single_segment_time": 60000,
}
AUDIO_VAD_MIN, AUDIO_VAD_MAX = 5000, 120000
DEFAULT_AUDIO_BEEP_AMPLITUDE = 0.5
AUDIO_BEEP_AMP_MIN, AUDIO_BEEP_AMP_MAX = 0.05, 1.0
DEFAULT_AUDIO_BEEP_FADE_MS = 2
AUDIO_BEEP_FADE_MIN, AUDIO_BEEP_FADE_MAX = 0, 50
DEFAULT_AUDIO_ENTITY_MASK_PAD_MS = 60
AUDIO_ENTITY_MASK_PAD_MIN, AUDIO_ENTITY_MASK_PAD_MAX = 0, 3000

VIDEO_DEFAULTS: dict[str, Any] = {
    "frame_detect_enabled": True,
    "frame_interval": 1.0,
    "max_keyframes": 7200,
    "frame_max_width": 0,
    "frame_roundup": True,
    "dedup_mode": "byte_exact",
    "dedup_threshold": 3,
    "dedup_pixdiff": 1.0,
    "refine_enabled": True,
    "refine_fps": 5,
    "refine_width": 160,
    "refine_diff": 6.0,
    "min_row_ratio": 3.0,
    "frame_mask": False,
    "mask_pad": 2,
    "ocr_batch_split": DEFAULT_OCR_BATCH_SPLIT,
    "ocr_batch_max_chars": DEFAULT_OCR_BATCH_MAX_CHARS,
    "ocr_para_split": DEFAULT_OCR_PARA_SPLIT,
}
VIDEO_DEDUP_MODES = frozenset({"byte_exact", "phash"})

STATIC_SECTION_KEYS: tuple[str, ...] = (
    "role_task",
    "core_principles",
    "pl1_negatives",
    "granularity",
    "output_format",
    "few_shot",
    "input_anchor",
)
DEFAULT_STATIC_SECTION_TITLES: dict[str, str] = {
    "role_task": "角色与任务",
    "core_principles": "核心原则",
    "pl1_negatives": "PL1 负例（不提取示例）",
    "granularity": "提取粒度原则",
    "output_format": "输出格式（JSON 契约）",
    "few_shot": "Few-shot 示例",
    "input_anchor": "输入锚点（运行时占位符）",
}
DEFAULT_STATIC_SECTION_SORT: dict[str, int] = {
    "role_task": 10,
    "core_principles": 20,
    "pl1_negatives": 60,
    "granularity": 70,
    "output_format": 80,
    "few_shot": 90,
    "input_anchor": 100,
}
PROMPT_LEVELS: tuple[str, ...] = ("PL4", "PL3", "PL2")
PRIVACY_LEVEL_CHOICES = frozenset({"PL2", "PL3", "PL4"})
IDENTIFIER_KIND_CHOICES = frozenset({"", "direct", "quasi"})


def _now_iso() -> str:
    return datetime.now(UTC).replace(tzinfo=None).isoformat()


def _new_id() -> str:
    return str(uuid.uuid4())


# ---------------------------------------------------------------------------
# Raw value parsers
# ---------------------------------------------------------------------------


def _serialize_row(row: Any, columns: Any) -> dict[str, Any]:
    data: dict[str, Any] = {}
    for col in columns:
        value = getattr(row, col.key)
        if isinstance(value, datetime):
            value = value.replace(tzinfo=None).isoformat() if value.tzinfo else value.isoformat()
        data[col.key] = value
    return data


def _read_vl_prompt_file() -> str:
    try:
        from internal.qwen_vl.qwen_vl_infer import _PROMPT_FILE

        return _PROMPT_FILE.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def _resolve_ollama_timeout(code_rows: list[dict[str, Any]]) -> int:
    timeout: Any = None
    try:
        from internal.ollama_plugin_config import read_plugin_timeout

        timeout = read_plugin_timeout()
    except Exception:
        timeout = None
    if timeout is None:
        for row in code_rows:
            if row.get("code_type") == "ollamatimeout":
                timeout = row.get("code_name")
                break
    try:
        value = int(float(timeout))
    except (TypeError, ValueError):
        value = DEFAULT_OLLAMA_TIMEOUT
    return max(OLLAMA_TIMEOUT_MIN, min(OLLAMA_TIMEOUT_MAX, value))


def load_global_raw_snapshot() -> dict[str, Any]:
    """Read the live global settings as a full raw snapshot."""
    from sqlalchemy import select

    from extensions.ext_database import db
    from models.code_dictionary import CodeDictionary
    from models.memprivacy_prompt_level import MemprivacyPromptLevel
    from models.memprivacy_scope_type import MemprivacyScopeType
    from models.sensitive_regex_rule import SensitiveRegexRule

    code_rows = list(
        db.session.scalars(
            select(CodeDictionary)
            .where(CodeDictionary.code_type.in_(MANAGED_CODE_TYPES))
            .order_by(
                CodeDictionary.code_type.asc(),
                CodeDictionary.sort_order.asc(),
                CodeDictionary.code_level1.asc(),
                CodeDictionary.id.asc(),
            )
        ).all()
    )
    scope_rows = list(
        db.session.scalars(
            select(MemprivacyScopeType).order_by(
                MemprivacyScopeType.sort_order.asc(), MemprivacyScopeType.code.asc()
            )
        ).all()
    )
    level_rows = list(db.session.scalars(select(MemprivacyPromptLevel)).all())
    level_rows.sort(key=lambda row: row.level, reverse=True)
    regex_rows = list(
        db.session.scalars(
            select(SensitiveRegexRule).order_by(
                SensitiveRegexRule.priority.asc(), SensitiveRegexRule.name.asc(), SensitiveRegexRule.id.asc()
            )
        ).all()
    )

    serialized_code_rows = [_serialize_row(r, CodeDictionary.__table__.columns) for r in code_rows]
    return {
        "schema_version": SCHEMA_VERSION,
        "code_dictionary": serialized_code_rows,
        "memprivacy_scope_types": [_serialize_row(r, MemprivacyScopeType.__table__.columns) for r in scope_rows],
        "memprivacy_prompt_levels": [
            _serialize_row(r, MemprivacyPromptLevel.__table__.columns) for r in level_rows
        ],
        "sensitive_regex_rules": [_serialize_row(r, SensitiveRegexRule.__table__.columns) for r in regex_rows],
        "vl_prompt": _read_vl_prompt_file(),
        "ollama_timeout": _resolve_ollama_timeout(serialized_code_rows),
    }


# ---------------------------------------------------------------------------
# Raw -> normalized settings
# ---------------------------------------------------------------------------


def _parse_bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    text = str(value).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    return default


def _parse_int(value: Any, default: int, min_value: int | None = None, max_value: int | None = None) -> int:
    try:
        number = int(float(str(value).strip()))
    except (TypeError, ValueError):
        return default
    if min_value is not None:
        number = max(min_value, number)
    if max_value is not None:
        number = min(max_value, number)
    return number


def _parse_float(value: Any, default: float, min_value: float | None = None, max_value: float | None = None) -> float:
    try:
        number = float(str(value).strip())
    except (TypeError, ValueError):
        return default
    if min_value is not None:
        number = max(min_value, number)
    if max_value is not None:
        number = min(max_value, number)
    return number


def _parse_engine(value: Any) -> str:
    text = str(value or "").strip()
    if text.lower() in ("ocr", "vl"):
        return text.lower()
    if text.startswith(("ol:", "oc:")):
        parts = text.split(":", 2)
        if len(parts) == 3 and parts[1] and parts[2]:
            return text
    return DEFAULT_IMAGE_ENGINE


def _parse_vl_opts(value: Any) -> dict[str, Any]:
    opts = dict(DEFAULT_VL_OPTS)
    try:
        parsed = json.loads(str(value or ""))
    except (TypeError, ValueError):
        return opts
    if not isinstance(parsed, dict):
        return opts
    for key, default in DEFAULT_VL_OPTS.items():
        if key not in parsed:
            continue
        try:
            opts[key] = type(default)(parsed[key])
        except (TypeError, ValueError):
            opts[key] = default
    return opts


def _parse_asr_opts(value: Any) -> dict[str, Any]:
    opts = dict(DEFAULT_AUDIO_ASR_OPTS)
    try:
        parsed = json.loads(str(value or ""))
    except (TypeError, ValueError):
        return opts
    if not isinstance(parsed, dict):
        return opts
    language = str(parsed.get("language", opts["language"])).strip().lower()
    opts["language"] = language if language in AUDIO_LANGUAGE_CHOICES else "auto"
    use_itn_raw = parsed.get("use_itn", opts["use_itn"])
    opts["use_itn"] = use_itn_raw if isinstance(use_itn_raw, bool) else bool(use_itn_raw)
    device = str(parsed.get("device", opts["device"])).strip().lower()
    opts["device"] = device if device in AUDIO_DEVICE_CHOICES else "auto"
    opts["vad_max_single_segment_time"] = _parse_int(
        parsed.get("vad_max_single_segment_time", opts["vad_max_single_segment_time"]),
        DEFAULT_AUDIO_ASR_OPTS["vad_max_single_segment_time"],
        AUDIO_VAD_MIN,
        AUDIO_VAD_MAX,
    )
    return opts


def _unescape_delimiter(value: Any, default: str) -> str:
    raw = str(value or "")
    converted = raw.replace("\\n", "\n").replace("\\t", "\t")
    return converted or default


def _escape_delimiter(value: str) -> str:
    return value.replace("\\", "\\\\").replace("\n", "\\n").replace("\t", "\\t")


def _split_aliases(value: Any) -> list[str]:
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    text = str(value or "")
    return [item.strip() for item in text.replace("\n", ",").split(",") if item.strip()]


def _default_face_model_dir() -> str:
    """与设置页 `/inner/raner/face-model` 一致：未配置时回退内置模型目录。"""
    try:
        from internal.face_mask.detector import get_bundled_model_dir

        return str(get_bundled_model_dir() or "").strip()
    except Exception:
        return ""


def raw_to_settings(raw: dict[str, Any]) -> dict[str, Any]:
    """Convert a raw snapshot into the normalized settings object."""
    code_rows = raw.get("code_dictionary") or []
    by_type: dict[str, list[dict[str, Any]]] = {}
    for row in code_rows:
        code_type = row.get("code_type")
        if isinstance(code_type, str):
            by_type.setdefault(code_type, []).append(row)

    def _name(code_type: str, default: str | None = None) -> str | None:
        rows = by_type.get(code_type) or []
        if not rows:
            return default
        value = rows[0].get("code_name")
        return value if isinstance(value, str) else default

    # ---- scope -----------------------------------------------------------
    types: list[dict[str, Any]] = []
    for row in raw.get("memprivacy_scope_types") or []:
        types.append(
            {
                "id": str(row.get("id") or ""),
                "code": str(row.get("code") or ""),
                "privacy_level": str(row.get("privacy_level") or ""),
                "label_en": str(row.get("label_en") or ""),
                "label_zh": str(row.get("label_zh") or ""),
                "group": str(row.get("group_name") or ""),
                "group_en": str(row.get("group_en") or ""),
                "rule": str(row.get("rule") or ""),
                "rule_en": str(row.get("rule_en") or ""),
                "rule_note_en": str(row.get("rule_note_en") or ""),
                "aliases": _split_aliases(row.get("aliases")),
                "mask_char_rule": str(row.get("mask_char_rule") or ""),
                "identifier_kind": str(row.get("identifier_kind") or ""),
                "is_builtin": bool(row.get("is_builtin")),
                "enabled": bool(row.get("enabled")),
                "ui_disabled": bool(row.get("ui_disabled")),
                "sort_order": _parse_int(row.get("sort_order"), 0),
            }
        )

    levels: list[dict[str, Any]] = []
    for row in sorted(raw.get("memprivacy_prompt_levels") or [], key=lambda r: str(r.get("level") or ""), reverse=True):
        levels.append(
            {
                "level": str(row.get("level") or ""),
                "heading_en": str(row.get("heading_en") or ""),
                "heading_tag_en": str(row.get("heading_tag_en") or ""),
                "definition_en": str(row.get("definition_en") or ""),
                "core_standard_en": str(row.get("core_standard_en") or ""),
                "bullet_sep": str(row.get("bullet_sep") or ". "),
                "is_customized": bool(row.get("is_customized")),
            }
        )

    static_sections = {
        key: next(
            (
                str(row.get("code_content") or row.get("code_name") or "")
                for row in by_type.get("mpstatic") or []
                if row.get("code_level1") == key
            ),
            "",
        )
        for key in STATIC_SECTION_KEYS
    }
    static_tips = {
        row["code_level1"]: str(row.get("code_content") or "")
        for row in by_type.get("mptip") or []
        if isinstance(row.get("code_level1"), str)
    }

    # ---- text ------------------------------------------------------------
    raner_by_key = {row.get("code_level1"): row for row in by_type.get("ranermodel") or []}
    raner_models: list[dict[str, str]] = []
    for key, default_label, default_path in DEFAULT_RANER_MODELS:
        row = raner_by_key.get(key) or {}
        label = str(row.get("code_level2") or "").strip() or default_label
        path = str(row.get("code_name") or "").strip() or default_path
        raner_models.append({"key": key, "label": label, "path": path})
    selected_raw = str(_name("ranermodelselect", "") or "").strip()
    raner_selected = selected_raw if selected_raw in RANER_SLOT_KEYS else DEFAULT_RANER_SELECTED

    full_raw = _name("textmaskfullchar", "")
    full_char = next(iter(full_raw), DEFAULT_FULL_CHAR) if isinstance(full_raw, str) and full_raw else DEFAULT_FULL_CHAR
    half_raw = _name("textmaskhalfchar", "")
    half_char = (
        next(iter(half_raw), DEFAULT_HALF_CHAR) if isinstance(half_raw, str) and half_raw else DEFAULT_HALF_CHAR
    )

    regex_rules = [
        {
            "id": str(row.get("id") or ""),
            "name": str(row.get("name") or ""),
            "entity_type": str(row.get("entity_type") or ""),
            "pattern": str(row.get("pattern") or ""),
            "priority": _parse_int(row.get("priority"), 0),
            "enabled": bool(row.get("enabled")),
            "description": (str(row.get("description")) if row.get("description") not in (None, "") else None),
        }
        for row in raw.get("sensitive_regex_rules") or []
    ]

    pii_mode = str(_name("piimodeselect", DEFAULT_PII_MODE) or DEFAULT_PII_MODE).strip() or DEFAULT_PII_MODE
    ollama_timeout = _parse_int(
        raw.get("ollama_timeout", _name("ollamatimeout", DEFAULT_OLLAMA_TIMEOUT)),
        DEFAULT_OLLAMA_TIMEOUT,
        OLLAMA_TIMEOUT_MIN,
        OLLAMA_TIMEOUT_MAX,
    )

    # ---- image -----------------------------------------------------------
    mask_mode_raw = str(_name("imgmaskmode", DEFAULT_IMAGE_MASK_MODE) or "").strip().lower()
    image_settings = {
        "enabled": _parse_bool(_name("imgdetect"), False),
        "engine": _parse_engine(_name("imgdetectengine")),
        "vl_model": str(_name("qwen2vlmodel", DEFAULT_VL_MODEL) or DEFAULT_VL_MODEL).strip() or DEFAULT_VL_MODEL,
        "vl_opts": _parse_vl_opts(_name("qwenvlopts")),
        "vl_prompt": str(raw.get("vl_prompt") or _read_vl_prompt_file()),
        "mask_mode": mask_mode_raw if mask_mode_raw in IMAGE_MASK_MODES else DEFAULT_IMAGE_MASK_MODE,
        "ocr_model_dir": str(_name("ocrpdxroot", DEFAULT_OCR_MODEL_DIR) or "").strip() or DEFAULT_OCR_MODEL_DIR,
        "ocr_batch_split": _parse_bool(_name("imgocrbatch"), DEFAULT_OCR_BATCH_SPLIT),
        "ocr_batch_max_chars": _parse_int(
            _name("imgocrmaxchars"),
            DEFAULT_OCR_BATCH_MAX_CHARS,
            OCR_BATCH_MAX_CHARS_MIN,
            OCR_BATCH_MAX_CHARS_MAX,
        ),
        "ocr_para_split": _parse_bool(_name("imgocrparasplit"), DEFAULT_OCR_PARA_SPLIT),
    }

    # ---- xlsx ------------------------------------------------------------
    xlsx_defaults = XLSX_DEFAULTS
    row_limit_raw = _name("xlsxrowlimit")
    if row_limit_raw is None:
        row_limit_raw = _name("xlsxsegment")
    merged_cell = str(_name("xlsxmergedcell", xlsx_defaults["merged_cell"]) or "")
    mask_rule_source = str(_name("xlsxmaskrulesrc", xlsx_defaults["mask_rule_source"]) or "")
    formula_cell = str(_name("xlsxformulacell", xlsx_defaults["formula_cell"]) or "")
    multilevel_header = str(_name("xlsxmultihead", xlsx_defaults["multilevel_header"]) or "")
    xlsx_settings = {
        "row_render_limit": _parse_int(
            row_limit_raw,
            xlsx_defaults["row_render_limit"],
            XLSX_ROW_LIMIT_MIN,
            XLSX_ROW_LIMIT_MAX,
        ),
        "header_rows": _parse_int(_name("xlsxheaderrows"), xlsx_defaults["header_rows"], 0, 20),
        "merged_cell": merged_cell if merged_cell in XLSX_MERGED_CELL_CHOICES else xlsx_defaults["merged_cell"],
        "delimiter": _unescape_delimiter(_name("xlsxdelimiter"), xlsx_defaults["delimiter"]),
        "cell_fallback_enable": _parse_bool(_name("xlsxcellfallback"), xlsx_defaults["cell_fallback_enable"]),
        "text_only": _parse_bool(_name("xsltonlytext"), xlsx_defaults["text_only"]),
        "skip_blank": _parse_bool(_name("xlsxskipblank"), xlsx_defaults["skip_blank"]),
        "skip_formula_number": _parse_bool(_name("xlsxskipformula"), xlsx_defaults["skip_formula_number"]),
        "mask_rule_source": (
            mask_rule_source if mask_rule_source in XLSX_MASK_RULE_SOURCE_CHOICES else xlsx_defaults["mask_rule_source"]
        ),
        "formula_cell": formula_cell if formula_cell in XLSX_FORMULA_CELL_CHOICES else xlsx_defaults["formula_cell"],
        "multilevel_header": (
            multilevel_header
            if multilevel_header in XLSX_MULTILEVEL_HEADER_CHOICES
            else xlsx_defaults["multilevel_header"]
        ),
        "col_name_placeholder": _parse_bool(_name("xlsxcolph"), xlsx_defaults["col_name_placeholder"]),
        "batch_split": _parse_bool(_name("xlsxbatchsplit"), xlsx_defaults["batch_split"]),
        "batch_max_chars": _parse_int(
            _name("xlsxmaxchars"),
            xlsx_defaults["batch_max_chars"],
            WPDF_BATCH_MAX_CHARS_MIN,
            WPDF_BATCH_MAX_CHARS_MAX,
        ),
    }

    # ---- word/pdf --------------------------------------------------------
    wpdf_settings = {
        "batch_split": _parse_bool(_name("wpdfbatch"), DEFAULT_WPDF_BATCH_SPLIT),
        "batch_max_chars": _parse_int(
            _name("wpdfmaxchars"),
            DEFAULT_WPDF_BATCH_MAX_CHARS,
            WPDF_BATCH_MAX_CHARS_MIN,
            WPDF_BATCH_MAX_CHARS_MAX,
        ),
        "para_split": _parse_bool(_name("wpdfparasplit"), DEFAULT_WPDF_PARA_SPLIT),
    }

    # ---- face ------------------------------------------------------------
    face_settings = {
        "enabled": _parse_bool(_name("imgfacemask"), False),
        "min_confidence": _parse_float(
            _name("imgfaceconf"), DEFAULT_FACE_MIN_CONFIDENCE, 0.0001, 0.9999
        ),
        "tiled_min_score": _parse_float(
            _name("imgfacetiledconf"), DEFAULT_FACE_TILED_MIN_SCORE, 0.0001, 0.9999
        ),
        # 与设置页 /inner/raner/face-model 一致：未配置时显示内置模型目录
        "model_dir": str(_name("imgfacemodeldir", "") or "").strip() or _default_face_model_dir(),
    }

    # ---- audio -----------------------------------------------------------
    mask_sound_raw = str(_name("audiomasksound", "silence") or "").strip().lower()
    mask_mode_audio = str(_name("audiomaskmode", "entity") or "").strip().lower()
    audio_settings = {
        "enabled": _parse_bool(_name("audiodetect"), False),
        "asr_opts": _parse_asr_opts(_name("audioasropts")),
        "mask_mode": "segment" if mask_mode_audio == "segment" else "entity",
        "mask_sound": "beep" if mask_sound_raw == "beep" else "silence",
        "beep_amplitude": _parse_float(
            _name("audiomaskbeepamp"), DEFAULT_AUDIO_BEEP_AMPLITUDE, AUDIO_BEEP_AMP_MIN, AUDIO_BEEP_AMP_MAX
        ),
        "beep_fade_ms": _parse_int(
            _name("audiomaskfadems"), DEFAULT_AUDIO_BEEP_FADE_MS, AUDIO_BEEP_FADE_MIN, AUDIO_BEEP_FADE_MAX
        ),
        "entity_mask_pad_ms": _parse_int(
            _name("audiomaskpadms"),
            DEFAULT_AUDIO_ENTITY_MASK_PAD_MS,
            AUDIO_ENTITY_MASK_PAD_MIN,
            AUDIO_ENTITY_MASK_PAD_MAX,
        ),
        "model_root": str(_name("audiomodelroot", DEFAULT_AUDIO_MODEL_ROOT) or "").strip()
        or DEFAULT_AUDIO_MODEL_ROOT,
    }

    # ---- video -----------------------------------------------------------
    frame_max_width_raw = _parse_int(_name("videoframemaxwidth"), VIDEO_DEFAULTS["frame_max_width"], 0, 4096)
    if 0 < frame_max_width_raw < 640:
        frame_max_width_raw = 640
    dedup_mode = str(_name("videoframededup", VIDEO_DEFAULTS["dedup_mode"]) or "").strip().lower()
    video_settings = {
        "frame_detect_enabled": _parse_bool(_name("videoframedetect"), VIDEO_DEFAULTS["frame_detect_enabled"]),
        "frame_interval": _parse_float(_name("videoframeinterval"), VIDEO_DEFAULTS["frame_interval"], 0.2, 10.0),
        "max_keyframes": _parse_int(_name("videomaxkeyframes"), VIDEO_DEFAULTS["max_keyframes"], 100, 72000),
        "frame_max_width": frame_max_width_raw,
        "frame_roundup": _parse_bool(_name("videoframeroundup"), VIDEO_DEFAULTS["frame_roundup"]),
        "dedup_mode": dedup_mode if dedup_mode in VIDEO_DEDUP_MODES else VIDEO_DEFAULTS["dedup_mode"],
        "dedup_threshold": _parse_int(_name("videodedupthreshold"), VIDEO_DEFAULTS["dedup_threshold"], 0, 10),
        "dedup_pixdiff": _parse_float(_name("videodeduppixdiff"), VIDEO_DEFAULTS["dedup_pixdiff"], 0.0, 5.0),
        "refine_enabled": _parse_bool(_name("videoframerefine"), VIDEO_DEFAULTS["refine_enabled"]),
        "refine_fps": _parse_int(_name("videorefinefps"), VIDEO_DEFAULTS["refine_fps"], 2, 10),
        "refine_width": _parse_int(_name("videorefinewidth"), VIDEO_DEFAULTS["refine_width"], 80, 640),
        "refine_diff": _parse_float(_name("videorefinediff"), VIDEO_DEFAULTS["refine_diff"], 1.0, 30.0),
        "min_row_ratio": _parse_float(_name("videominrowratio"), VIDEO_DEFAULTS["min_row_ratio"], 0.0, 10.0),
        "frame_mask": _parse_bool(_name("videoframemask"), VIDEO_DEFAULTS["frame_mask"]),
        "mask_pad": _parse_int(_name("videomaskpad"), VIDEO_DEFAULTS["mask_pad"], 0, 20),
        "ocr_batch_split": _parse_bool(_name("ocrbatch"), VIDEO_DEFAULTS["ocr_batch_split"]),
        "ocr_batch_max_chars": _parse_int(
            _name("ocrmaxchars"),
            VIDEO_DEFAULTS["ocr_batch_max_chars"],
            OCR_BATCH_MAX_CHARS_MIN,
            OCR_BATCH_MAX_CHARS_MAX,
        ),
        "ocr_para_split": _parse_bool(_name("ocrparasplit"), VIDEO_DEFAULTS["ocr_para_split"]),
    }

    return {
        "schema_version": SCHEMA_VERSION,
        "scope": {
            "types": types,
            "levels": levels,
            "static_sections": static_sections,
            "static_tips": static_tips,
        },
        "text": {
            "pii_mode": pii_mode,
            "raner_models": raner_models,
            "raner_selected": raner_selected,
            "full_char": full_char,
            "half_char": half_char,
            "pdf_blackbox": _parse_bool(_name("pdfblackboxfill"), DEFAULT_PDF_BLACKBOX),
            "regex_rules": regex_rules,
            "ollama_timeout": ollama_timeout,
        },
        "image": image_settings,
        "xlsx": xlsx_settings,
        "word_pdf": wpdf_settings,
        "face": face_settings,
        "audio": audio_settings,
        "video": video_settings,
    }


# ---------------------------------------------------------------------------
# Validation / normalization of submitted settings
# ---------------------------------------------------------------------------


def _deep_merge(base: Any, override: Any) -> Any:
    if isinstance(base, dict) and isinstance(override, dict):
        merged = dict(base)
        for key, value in override.items():
            if key in base and isinstance(base[key], dict) and isinstance(value, dict):
                merged[key] = _deep_merge(base[key], value)
            else:
                merged[key] = value
        return merged
    return override


def _require_dict(value: Any, field: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError(f"{field} 必须为对象")
    return value


def _require_str(value: Any, field: str, *, max_length: int | None = None, allow_empty: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ValueError(f"{field} 必须为字符串")
    text = value.strip()
    if not text and not allow_empty:
        raise ValueError(f"{field} 不能为空")
    if max_length is not None and len(text) > max_length:
        raise ValueError(f"{field} 长度不能超过 {max_length}")
    return text


def _coerce_bool(value: Any, field: str) -> bool:
    if isinstance(value, bool):
        return value
    raise ValueError(f"{field} 必须为布尔值")


def _coerce_int(
    value: Any,
    field: str,
    *,
    default: int | None = None,
    min_value: int | None = None,
    max_value: int | None = None,
) -> int:
    if isinstance(value, bool):
        raise ValueError(f"{field} 必须为整数")
    if value is None or value == "":
        if default is None:
            raise ValueError(f"{field} 不能为空")
        number = default
    else:
        try:
            number = int(float(value))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{field} 必须为整数") from exc
    if min_value is not None and number < min_value:
        raise ValueError(f"{field} 不能小于 {min_value}")
    if max_value is not None and number > max_value:
        raise ValueError(f"{field} 不能大于 {max_value}")
    return number


def _coerce_float(
    value: Any,
    field: str,
    *,
    default: float | None = None,
    min_value: float | None = None,
    max_value: float | None = None,
) -> float:
    if isinstance(value, bool):
        raise ValueError(f"{field} 必须为数字")
    if value is None or value == "":
        if default is None:
            raise ValueError(f"{field} 不能为空")
        number = default
    else:
        try:
            number = float(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{field} 必须为数字") from exc
    if min_value is not None and number < min_value:
        raise ValueError(f"{field} 不能小于 {min_value}")
    if max_value is not None and number > max_value:
        raise ValueError(f"{field} 不能大于 {max_value}")
    return number


def _validate_one_codepoint(value: Any, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} 必须为字符串")
    chars = list(value)
    if len(chars) != 1:
        raise ValueError(f"{field} 必须是单个字符")
    return chars[0]


def _validate_pii_mode(value: Any) -> str:
    text = _require_str(value, "文本检测模式")
    if text in ("1", "2", "3"):
        return text
    for prefix in ("oc:", "ol:"):
        if text.startswith(prefix):
            parts = text.split(":", 2)
            if len(parts) == 3 and parts[1].strip() and parts[2].strip():
                return text
            raise ValueError("文本检测模式格式应为 oc:<provider>:<model> 或 ol:<provider>:<model>")
    raise ValueError("文本检测模式不合法，应为 1/2/3 或 oc:<provider>:<model> / ol:<provider>:<model>")


def _validate_image_engine(value: Any) -> str:
    text = _require_str(value, "图像检测引擎")
    if text in ("ocr", "vl"):
        return text
    for prefix in ("oc:", "ol:"):
        if text.startswith(prefix):
            parts = text.split(":", 2)
            if len(parts) == 3 and parts[1].strip() and parts[2].strip():
                return text
            raise ValueError("图像检测引擎格式应为 oc:<provider>:<model> 或 ol:<provider>:<model>")
    raise ValueError("图像检测引擎不合法，应为 ocr / vl / oc:<provider>:<model> / ol:<provider>:<model>")


def _clean_id(value: Any) -> str:
    text = str(value or "").strip()
    if 1 <= len(text) <= 36:
        return text
    return _new_id()


def _normalize_scope(candidate: dict[str, Any], baseline: dict[str, Any]) -> dict[str, Any]:
    raw_types = candidate.get("types")
    if not isinstance(raw_types, list):
        raise ValueError("scope.types 必须为列表")
    if not raw_types:
        raise ValueError("敏感信息类型至少需要保留一项")
    baseline_types_by_key: dict[str, dict[str, Any]] = {}
    for row in baseline.get("types") or []:
        if isinstance(row, dict):
            baseline_types_by_key[str(row.get("id") or row.get("code") or "")] = row
    seen_codes: set[str] = set()
    seen_label_en: set[str] = set()
    types: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_types, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"scope.types[{idx}] 必须为对象")
        code = _require_str(item.get("code"), f"类型 #{idx} 的编码", max_length=16)
        if code in seen_codes:
            raise ValueError(f"类型编码重复：{code}")
        seen_codes.add(code)
        privacy_level = _require_str(item.get("privacy_level"), f"类型 {code} 的隐私等级")
        if privacy_level not in PRIVACY_LEVEL_CHOICES:
            raise ValueError(f"类型 {code} 的隐私等级必须为 PL2、PL3 或 PL4")
        aliases_raw = item.get("aliases")
        if aliases_raw is None:
            aliases: list[str] = []
        elif isinstance(aliases_raw, list):
            aliases = [str(alias).strip() for alias in aliases_raw if str(alias).strip()]
        else:
            raise ValueError(f"类型 {code} 的 aliases 必须为字符串列表")
        identifier_kind = str(item.get("identifier_kind") or "").strip().lower()
        if identifier_kind not in IDENTIFIER_KIND_CHOICES:
            identifier_kind = ""
        mask_char_rule = str(item.get("mask_char_rule") or "").strip()
        if mask_char_rule:
            try:
                from internal.image_mask.burn_in import parse_mask_char_rule
            except Exception:
                parse_mask_char_rule = None  # type: ignore[assignment]
            if parse_mask_char_rule is not None and parse_mask_char_rule(mask_char_rule) is None:
                raise ValueError(f"类型 {code} 的 mask_char_rule 格式无效：应为“起点[,终点]”的非零整数")
        ui_disabled = _coerce_bool(item.get("ui_disabled", False), f"类型 {code} 的 ui_disabled")
        enabled = _coerce_bool(item.get("enabled", False), f"类型 {code} 的 enabled")
        if ui_disabled:
            enabled = False
        label_en = _require_str(item.get("label_en"), f"类型 {code} 的英文标签", max_length=255)
        label_key = label_en.casefold()
        if label_key in seen_label_en:
            raise ValueError(f"英文标签已存在：{label_en}（英文标签必须唯一）")
        seen_label_en.add(label_key)
        normalized_type = {
            "id": _clean_id(item.get("id")),
            "code": code,
            "privacy_level": privacy_level,
            "label_en": label_en,
            "label_zh": _require_str(item.get("label_zh"), f"类型 {code} 的中文名称", max_length=255),
            "group": _require_str(item.get("group", ""), f"类型 {code} 的分组", allow_empty=True, max_length=255),
            "group_en": _require_str(
                item.get("group_en", ""), f"类型 {code} 的英文分组", allow_empty=True, max_length=255
            ),
            "rule": _require_str(item.get("rule", ""), f"类型 {code} 的中文规则", allow_empty=True),
            "rule_en": _require_str(item.get("rule_en", ""), f"类型 {code} 的英文规则", allow_empty=True),
            "rule_note_en": _require_str(
                item.get("rule_note_en", ""), f"类型 {code} 的英文备注", allow_empty=True
            ),
            "aliases": aliases,
            "mask_char_rule": mask_char_rule,
            "identifier_kind": identifier_kind,
            "is_builtin": _coerce_bool(item.get("is_builtin", False), f"类型 {code} 的 is_builtin"),
            "enabled": enabled,
            "ui_disabled": ui_disabled,
            "sort_order": _coerce_int(
                item.get("sort_order", 0), f"类型 {code} 的排序", default=0, min_value=0
            ),
        }
        # 与设置页一致：ui_disabled（已永久停用）的类型只读，任何字段修改都会被后端拒绝。
        baseline_row = baseline_types_by_key.get(str(normalized_type["id"] or code))
        if baseline_row and baseline_row.get("ui_disabled"):
            locked_fields = (
                "privacy_level",
                "label_en",
                "label_zh",
                "group",
                "group_en",
                "rule",
                "rule_en",
                "rule_note_en",
                "aliases",
                "mask_char_rule",
                "identifier_kind",
                "is_builtin",
                "ui_disabled",
                "sort_order",
            )
            if any(normalized_type[field] != baseline_row.get(field) for field in locked_fields):
                raise ValueError(f"类型 {code} 已停用，不可编辑")
        types.append(normalized_type)

    raw_levels = candidate.get("levels")
    if not isinstance(raw_levels, list):
        raise ValueError("scope.levels 必须为列表")
    levels_by_key: dict[str, dict[str, Any]] = {}
    for idx, item in enumerate(raw_levels, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"scope.levels[{idx}] 必须为对象")
        level = _require_str(item.get("level"), f"隐私等级 #{idx}").upper()
        if level not in PROMPT_LEVELS:
            raise ValueError(f"不支持的隐私等级：{level}")
        levels_by_key[level] = {
            "level": level,
            "heading_en": _require_str(item.get("heading_en"), f"{level} heading_en"),
            "heading_tag_en": _require_str(item.get("heading_tag_en", ""), f"{level} heading_tag_en"),
            "definition_en": _require_str(item.get("definition_en"), f"{level} definition_en"),
            "core_standard_en": _require_str(item.get("core_standard_en"), f"{level} core_standard_en"),
            "bullet_sep": _require_str(item.get("bullet_sep", ". "), f"{level} bullet_sep", max_length=8),
            "is_customized": _coerce_bool(item.get("is_customized", False), f"{level} is_customized"),
        }
    missing_levels = [level for level in PROMPT_LEVELS if level not in levels_by_key]
    if missing_levels:
        raise ValueError(f"缺少隐私等级提示词：{', '.join(missing_levels)}")
    levels = [levels_by_key[level] for level in PROMPT_LEVELS]

    raw_sections = _require_dict(candidate.get("static_sections"), "scope.static_sections")
    static_sections: dict[str, str] = {}
    for key in STATIC_SECTION_KEYS:
        value = raw_sections.get(key)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"固定提示词段落 {key} 不能为空")
        # 与设置页保存一致：首尾空白会被 trim
        static_sections[key] = value.strip()

    raw_tips = candidate.get("static_tips")
    static_tips: dict[str, str] = {}
    if isinstance(raw_tips, dict):
        for key in STATIC_SECTION_KEYS:
            value = raw_tips.get(key)
            static_tips[key] = value.strip() if isinstance(value, str) else ""

    return {
        "types": types,
        "levels": levels,
        "static_sections": static_sections,
        "static_tips": static_tips,
    }


def _normalize_text(candidate: dict[str, Any], baseline: dict[str, Any] | None = None) -> dict[str, Any]:
    pii_mode = _validate_pii_mode(candidate.get("pii_mode"))
    raw_models = candidate.get("raner_models")
    if not isinstance(raw_models, list):
        raise ValueError("text.raner_models 必须为列表")
    models_by_key: dict[str, dict[str, str]] = {}
    for idx, item in enumerate(raw_models, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"text.raner_models[{idx}] 必须为对象")
        key = _require_str(item.get("key"), f"RaNER 模型 #{idx} 的 key", max_length=8)
        if key not in RANER_SLOT_KEYS:
            raise ValueError(f"RaNER 模型槽位不合法：{key}")
        label = _require_str(item.get("label"), f"RaNER 模型 {key} 的名称", max_length=255)
        path = _require_str(item.get("path"), f"RaNER 模型 {key} 的目录", max_length=500).replace("\\", "/")
        models_by_key[key] = {"key": key, "label": label, "path": path}
    if set(models_by_key) != set(RANER_SLOT_KEYS):
        raise ValueError("RaNER 模型必须包含 01、02、03 三个槽位")
    raner_models = [models_by_key[key] for key in sorted(models_by_key)]

    raner_selected = _require_str(candidate.get("raner_selected"), "text.raner_selected", max_length=8)
    if raner_selected not in RANER_SLOT_KEYS:
        raise ValueError("text.raner_selected 必须是 01、02、03 之一")
    # 与设置页保存 RaNER 模型时一致：变更了模型选择/目录时，选中的目录必须存在。
    baseline_text = baseline if isinstance(baseline, dict) else None
    if baseline_text is None:
        raner_changed = True
    else:
        raner_changed = (
            raner_models != (baseline_text.get("raner_models") or [])
            or raner_selected != baseline_text.get("raner_selected")
        )
    if raner_changed and not Path(models_by_key[raner_selected]["path"]).is_dir():
        raise ValueError(f"选中的 RaNER 模型目录不存在：{models_by_key[raner_selected]['path']}")

    full_char = _validate_one_codepoint(candidate.get("full_char"), "全角替换符")
    half_char = _validate_one_codepoint(candidate.get("half_char"), "半角替换符")
    pdf_blackbox = _coerce_bool(candidate.get("pdf_blackbox", DEFAULT_PDF_BLACKBOX), "PDF 黑框填充")

    raw_rules = candidate.get("regex_rules")
    if not isinstance(raw_rules, list):
        raise ValueError("text.regex_rules 必须为列表")
    regex_rules: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_rules, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"正则规则 #{idx} 必须为对象")
        name = _require_str(item.get("name"), f"正则规则 #{idx} 的名称", max_length=255)
        entity_type = _require_str(item.get("entity_type"), f"正则规则 {name} 的实体类型", max_length=255)
        pattern = _require_str(item.get("pattern"), f"正则规则 {name} 的匹配模式")
        try:
            re.compile(pattern)
        except re.error as exc:
            raise ValueError(f"正则规则「{name}」的匹配模式无效：{exc}") from exc
        description_raw = item.get("description")
        description: str | None
        if description_raw is None:
            description = None
        else:
            description = str(description_raw).strip() or None
        regex_rules.append(
            {
                "id": _clean_id(item.get("id")),
                "name": name,
                "entity_type": entity_type,
                "pattern": pattern,
                "priority": _coerce_int(item.get("priority", 0), f"正则规则 {name} 的优先级", default=0),
                "enabled": _coerce_bool(item.get("enabled", True), f"正则规则 {name} 的启用状态"),
                "description": description,
            }
        )

    ollama_timeout = _coerce_int(
        candidate.get("ollama_timeout"),
        "Ollama 请求超时",
        default=DEFAULT_OLLAMA_TIMEOUT,
        min_value=OLLAMA_TIMEOUT_MIN,
        max_value=OLLAMA_TIMEOUT_MAX,
    )

    return {
        "pii_mode": pii_mode,
        "raner_models": raner_models,
        "raner_selected": raner_selected,
        "full_char": full_char,
        "half_char": half_char,
        "pdf_blackbox": pdf_blackbox,
        "regex_rules": regex_rules,
        "ollama_timeout": ollama_timeout,
    }


def _normalize_image(candidate: dict[str, Any]) -> dict[str, Any]:
    raw_opts = _require_dict(candidate.get("vl_opts"), "image.vl_opts")
    vl_opts = {
        "temperature": _coerce_float(
            raw_opts.get("temperature"), "temperature", default=0.0, min_value=0.0, max_value=2.0
        ),
        "top_p": _coerce_float(raw_opts.get("top_p"), "top_p", default=0.1, min_value=0.0, max_value=1.0),
        "seed": _coerce_int(raw_opts.get("seed"), "seed", default=42),
        "num_ctx": _coerce_int(raw_opts.get("num_ctx"), "num_ctx", default=8192, min_value=512, max_value=131072),
    }
    vl_prompt = candidate.get("vl_prompt")
    if not isinstance(vl_prompt, str) or not vl_prompt.strip():
        raise ValueError("图像检测 VL 提示词不能为空")
    if len(vl_prompt.strip()) > VL_PROMPT_MAX_LENGTH:
        raise ValueError(f"图像检测 VL 提示词长度不能超过 {VL_PROMPT_MAX_LENGTH}")
    mask_mode = _require_str(candidate.get("mask_mode"), "图像脱敏样式")
    if mask_mode not in IMAGE_MASK_MODES:
        raise ValueError("图像脱敏样式必须为 highlight 或 blackout")
    return {
        "enabled": _coerce_bool(candidate.get("enabled", False), "图像检测开关"),
        "engine": _validate_image_engine(candidate.get("engine")),
        "vl_model": _require_str(candidate.get("vl_model"), "VL 模型名称", max_length=255),
        "vl_opts": vl_opts,
        "vl_prompt": vl_prompt.strip(),
        "mask_mode": mask_mode,
        "ocr_model_dir": _require_str(candidate.get("ocr_model_dir"), "PaddleOCR 模型目录", max_length=500),
        "ocr_batch_split": _coerce_bool(candidate.get("ocr_batch_split", DEFAULT_OCR_BATCH_SPLIT), "图像 OCR 合并分段"),
        "ocr_batch_max_chars": _coerce_int(
            candidate.get("ocr_batch_max_chars", DEFAULT_OCR_BATCH_MAX_CHARS),
            "图像 OCR 单批最大字符数",
            default=DEFAULT_OCR_BATCH_MAX_CHARS,
            min_value=OCR_BATCH_MAX_CHARS_MIN,
            max_value=OCR_BATCH_MAX_CHARS_MAX,
        ),
        "ocr_para_split": _coerce_bool(candidate.get("ocr_para_split", DEFAULT_OCR_PARA_SPLIT), "图像 OCR 段内切分"),
    }


def _normalize_xlsx(candidate: dict[str, Any]) -> dict[str, Any]:
    defaults = XLSX_DEFAULTS
    merged_cell = _require_str(candidate.get("merged_cell", defaults["merged_cell"]), "xlsx.merged_cell")
    if merged_cell not in XLSX_MERGED_CELL_CHOICES:
        raise ValueError("xlsx.merged_cell 必须为 top_left 或 all")
    mask_rule_source = _require_str(
        candidate.get("mask_rule_source", defaults["mask_rule_source"]), "xlsx.mask_rule_source"
    )
    if mask_rule_source not in XLSX_MASK_RULE_SOURCE_CHOICES:
        raise ValueError("xlsx.mask_rule_source 必须为 reuse 或 full_stellar")
    formula_cell = _require_str(candidate.get("formula_cell", defaults["formula_cell"]), "xlsx.formula_cell")
    if formula_cell not in XLSX_FORMULA_CELL_CHOICES:
        raise ValueError("xlsx.formula_cell 必须为 to_stellar / keep_formula / skip")
    multilevel_header = _require_str(
        candidate.get("multilevel_header", defaults["multilevel_header"]), "xlsx.multilevel_header"
    )
    if multilevel_header not in XLSX_MULTILEVEL_HEADER_CHOICES:
        raise ValueError("xlsx.multilevel_header 必须为 join / last / first")
    delimiter = candidate.get("delimiter", defaults["delimiter"])
    if not isinstance(delimiter, str) or delimiter == "":
        raise ValueError("xlsx.delimiter 不能为空")
    return {
        "row_render_limit": _coerce_int(
            candidate.get("row_render_limit", defaults["row_render_limit"]),
            "xlsx.row_render_limit",
            default=defaults["row_render_limit"],
            min_value=XLSX_ROW_LIMIT_MIN,
            max_value=XLSX_ROW_LIMIT_MAX,
        ),
        "header_rows": _coerce_int(
            candidate.get("header_rows", defaults["header_rows"]),
            "xlsx.header_rows",
            default=defaults["header_rows"],
            min_value=0,
            max_value=20,
        ),
        "merged_cell": merged_cell,
        "delimiter": delimiter,
        "cell_fallback_enable": _coerce_bool(
            candidate.get("cell_fallback_enable", defaults["cell_fallback_enable"]), "xlsx.cell_fallback_enable"
        ),
        "text_only": _coerce_bool(candidate.get("text_only", defaults["text_only"]), "xlsx.text_only"),
        "skip_blank": _coerce_bool(candidate.get("skip_blank", defaults["skip_blank"]), "xlsx.skip_blank"),
        "skip_formula_number": _coerce_bool(
            candidate.get("skip_formula_number", defaults["skip_formula_number"]), "xlsx.skip_formula_number"
        ),
        "mask_rule_source": mask_rule_source,
        "formula_cell": formula_cell,
        "multilevel_header": multilevel_header,
        "col_name_placeholder": _coerce_bool(
            candidate.get("col_name_placeholder", defaults["col_name_placeholder"]), "xlsx.col_name_placeholder"
        ),
        "batch_split": _coerce_bool(candidate.get("batch_split", defaults["batch_split"]), "xlsx.batch_split"),
        "batch_max_chars": _coerce_int(
            candidate.get("batch_max_chars", defaults["batch_max_chars"]),
            "xlsx.batch_max_chars",
            default=defaults["batch_max_chars"],
            min_value=WPDF_BATCH_MAX_CHARS_MIN,
            max_value=WPDF_BATCH_MAX_CHARS_MAX,
        ),
    }


def _normalize_word_pdf(candidate: dict[str, Any]) -> dict[str, Any]:
    return {
        "batch_split": _coerce_bool(candidate.get("batch_split", DEFAULT_WPDF_BATCH_SPLIT), "word_pdf.batch_split"),
        "batch_max_chars": _coerce_int(
            candidate.get("batch_max_chars", DEFAULT_WPDF_BATCH_MAX_CHARS),
            "word_pdf.batch_max_chars",
            default=DEFAULT_WPDF_BATCH_MAX_CHARS,
            min_value=WPDF_BATCH_MAX_CHARS_MIN,
            max_value=WPDF_BATCH_MAX_CHARS_MAX,
        ),
        "para_split": _coerce_bool(candidate.get("para_split", DEFAULT_WPDF_PARA_SPLIT), "word_pdf.para_split"),
    }


def _normalize_face(candidate: dict[str, Any]) -> dict[str, Any]:
    return {
        "enabled": _coerce_bool(candidate.get("enabled", False), "人脸检测开关"),
        "min_confidence": _coerce_float(
            candidate.get("min_confidence", DEFAULT_FACE_MIN_CONFIDENCE),
            "face.min_confidence",
            default=DEFAULT_FACE_MIN_CONFIDENCE,
            min_value=0.0001,
            max_value=0.9999,
        ),
        "tiled_min_score": _coerce_float(
            candidate.get("tiled_min_score", DEFAULT_FACE_TILED_MIN_SCORE),
            "face.tiled_min_score",
            default=DEFAULT_FACE_TILED_MIN_SCORE,
            min_value=0.0001,
            max_value=0.9999,
        ),
        "model_dir": _require_str(
            candidate.get("model_dir", ""), "face.model_dir", allow_empty=True, max_length=500
        ),
    }


def _normalize_audio(candidate: dict[str, Any]) -> dict[str, Any]:
    raw_opts = _require_dict(candidate.get("asr_opts"), "audio.asr_opts")
    language = _require_str(raw_opts.get("language", "auto"), "audio.asr_opts.language")
    if language not in AUDIO_LANGUAGE_CHOICES:
        raise ValueError("audio.asr_opts.language 不合法")
    device = _require_str(raw_opts.get("device", "auto"), "audio.asr_opts.device")
    if device not in AUDIO_DEVICE_CHOICES:
        raise ValueError("audio.asr_opts.device 必须为 auto 或 cpu")
    mask_mode = _require_str(candidate.get("mask_mode", "entity"), "音频脱敏方式")
    if mask_mode not in ("entity", "segment"):
        raise ValueError("音频脱敏方式必须为 entity 或 segment")
    mask_sound = _require_str(candidate.get("mask_sound", "silence"), "音频替换声音")
    if mask_sound not in ("silence", "beep"):
        raise ValueError("音频替换声音必须为 silence 或 beep")
    return {
        "enabled": _coerce_bool(candidate.get("enabled", False), "音频检测开关"),
        "asr_opts": {
            "language": language,
            "use_itn": _coerce_bool(raw_opts.get("use_itn", True), "audio.asr_opts.use_itn"),
            "device": device,
            "vad_max_single_segment_time": _coerce_int(
                raw_opts.get("vad_max_single_segment_time", 60000),
                "audio.asr_opts.vad_max_single_segment_time",
                default=60000,
                min_value=AUDIO_VAD_MIN,
                max_value=AUDIO_VAD_MAX,
            ),
        },
        "mask_mode": mask_mode,
        "mask_sound": mask_sound,
        "beep_amplitude": _coerce_float(
            candidate.get("beep_amplitude", DEFAULT_AUDIO_BEEP_AMPLITUDE),
            "音频蜂鸣音量",
            default=DEFAULT_AUDIO_BEEP_AMPLITUDE,
            min_value=AUDIO_BEEP_AMP_MIN,
            max_value=AUDIO_BEEP_AMP_MAX,
        ),
        "beep_fade_ms": _coerce_int(
            candidate.get("beep_fade_ms", DEFAULT_AUDIO_BEEP_FADE_MS),
            "音频蜂鸣淡入淡出毫秒",
            default=DEFAULT_AUDIO_BEEP_FADE_MS,
            min_value=AUDIO_BEEP_FADE_MIN,
            max_value=AUDIO_BEEP_FADE_MAX,
        ),
        "entity_mask_pad_ms": _coerce_int(
            candidate.get("entity_mask_pad_ms", DEFAULT_AUDIO_ENTITY_MASK_PAD_MS),
            "音频实体边界外扩毫秒",
            default=DEFAULT_AUDIO_ENTITY_MASK_PAD_MS,
            min_value=AUDIO_ENTITY_MASK_PAD_MIN,
            max_value=AUDIO_ENTITY_MASK_PAD_MAX,
        ),
        "model_root": _require_str(
            candidate.get("model_root", DEFAULT_AUDIO_MODEL_ROOT),
            "音频模型目录",
            allow_empty=True,
            max_length=500,
        ),
    }


def _normalize_video(candidate: dict[str, Any]) -> dict[str, Any]:
    defaults = VIDEO_DEFAULTS
    dedup_mode = _require_str(candidate.get("dedup_mode", defaults["dedup_mode"]), "video.dedup_mode").lower()
    if dedup_mode not in VIDEO_DEDUP_MODES:
        raise ValueError("video.dedup_mode 必须为 byte_exact 或 phash")
    frame_max_width = _coerce_int(
        candidate.get("frame_max_width", defaults["frame_max_width"]),
        "video.frame_max_width",
        default=0,
        min_value=0,
        max_value=4096,
    )
    if 0 < frame_max_width < 640:
        # 与设置页一致：非 0 宽度低于 640 时自动抬到 640
        frame_max_width = 640
    return {
        "frame_detect_enabled": _coerce_bool(
            candidate.get("frame_detect_enabled", defaults["frame_detect_enabled"]), "video.frame_detect_enabled"
        ),
        "frame_interval": _coerce_float(
            candidate.get("frame_interval", defaults["frame_interval"]),
            "video.frame_interval",
            default=defaults["frame_interval"],
            min_value=0.2,
            max_value=10.0,
        ),
        "max_keyframes": _coerce_int(
            candidate.get("max_keyframes", defaults["max_keyframes"]),
            "video.max_keyframes",
            default=defaults["max_keyframes"],
            min_value=100,
            max_value=72000,
        ),
        "frame_max_width": frame_max_width,
        "frame_roundup": _coerce_bool(candidate.get("frame_roundup", defaults["frame_roundup"]), "video.frame_roundup"),
        "dedup_mode": dedup_mode,
        "dedup_threshold": _coerce_int(
            candidate.get("dedup_threshold", defaults["dedup_threshold"]),
            "video.dedup_threshold",
            default=defaults["dedup_threshold"],
            min_value=0,
            max_value=10,
        ),
        "dedup_pixdiff": _coerce_float(
            candidate.get("dedup_pixdiff", defaults["dedup_pixdiff"]),
            "video.dedup_pixdiff",
            default=defaults["dedup_pixdiff"],
            min_value=0.0,
            max_value=5.0,
        ),
        "refine_enabled": _coerce_bool(
            candidate.get("refine_enabled", defaults["refine_enabled"]), "video.refine_enabled"
        ),
        "refine_fps": _coerce_int(
            candidate.get("refine_fps", defaults["refine_fps"]),
            "video.refine_fps",
            default=defaults["refine_fps"],
            min_value=2,
            max_value=10,
        ),
        "refine_width": _coerce_int(
            candidate.get("refine_width", defaults["refine_width"]),
            "video.refine_width",
            default=defaults["refine_width"],
            min_value=80,
            max_value=640,
        ),
        "refine_diff": _coerce_float(
            candidate.get("refine_diff", defaults["refine_diff"]),
            "video.refine_diff",
            default=defaults["refine_diff"],
            min_value=1.0,
            max_value=30.0,
        ),
        "min_row_ratio": _coerce_float(
            candidate.get("min_row_ratio", defaults["min_row_ratio"]),
            "video.min_row_ratio",
            default=defaults["min_row_ratio"],
            min_value=0.0,
            max_value=10.0,
        ),
        "frame_mask": _coerce_bool(candidate.get("frame_mask", defaults["frame_mask"]), "video.frame_mask"),
        "mask_pad": _coerce_int(
            candidate.get("mask_pad", defaults["mask_pad"]),
            "video.mask_pad",
            default=defaults["mask_pad"],
            min_value=0,
            max_value=20,
        ),
        "ocr_batch_split": _coerce_bool(
            candidate.get("ocr_batch_split", defaults["ocr_batch_split"]), "video.ocr_batch_split"
        ),
        "ocr_batch_max_chars": _coerce_int(
            candidate.get("ocr_batch_max_chars", defaults["ocr_batch_max_chars"]),
            "video.ocr_batch_max_chars",
            default=defaults["ocr_batch_max_chars"],
            min_value=OCR_BATCH_MAX_CHARS_MIN,
            max_value=OCR_BATCH_MAX_CHARS_MAX,
        ),
        "ocr_para_split": _coerce_bool(
            candidate.get("ocr_para_split", defaults["ocr_para_split"]), "video.ocr_para_split"
        ),
    }


def normalize_settings(payload: dict[str, Any], baseline: dict[str, Any]) -> dict[str, Any]:
    """Merge ``payload`` onto ``baseline`` and validate/coerce every field."""
    if not isinstance(payload, dict):
        raise ValueError("settings 必须为对象")
    merged = _deep_merge(baseline, payload)
    scope = _normalize_scope(_require_dict(merged.get("scope"), "scope"), baseline.get("scope") or {})
    text = _normalize_text(
        _require_dict(merged.get("text"), "text"),
        baseline.get("text") if isinstance(baseline.get("text"), dict) else None,
    )
    image = _normalize_image(_require_dict(merged.get("image"), "image"))
    xlsx = _normalize_xlsx(_require_dict(merged.get("xlsx"), "xlsx"))
    word_pdf = _normalize_word_pdf(_require_dict(merged.get("word_pdf"), "word_pdf"))
    face = _normalize_face(_require_dict(merged.get("face"), "face"))
    audio = _normalize_audio(_require_dict(merged.get("audio"), "audio"))
    video = _normalize_video(_require_dict(merged.get("video"), "video"))
    return {
        "schema_version": SCHEMA_VERSION,
        "scope": scope,
        "text": text,
        "image": image,
        "xlsx": xlsx,
        "word_pdf": word_pdf,
        "face": face,
        "audio": audio,
        "video": video,
    }


# ---------------------------------------------------------------------------
# Settings -> raw snapshot merge
# ---------------------------------------------------------------------------


def _synthetic_code_row(code_type: str, code_name: str, type_name: str = "PII Detection Mode") -> dict[str, Any]:
    now = _now_iso()
    return {
        "id": _new_id(),
        "code_type": code_type,
        "type_name": type_name[:30],
        "code_level1": "default",
        "code_level2": "",
        "code_name": code_name,
        "code_content": None,
        "enabled": True,
        "sort_order": 0,
        "created_at": now,
        "updated_at": now,
    }


def apply_settings_to_raw(settings: dict[str, Any], baseline_raw: dict[str, Any]) -> dict[str, Any]:
    """Rebuild a raw snapshot from normalized settings, preserving full rows."""
    raw = copy.deepcopy(baseline_raw or {})
    raw["schema_version"] = SCHEMA_VERSION
    raw.setdefault("code_dictionary", [])
    raw.setdefault("memprivacy_scope_types", [])
    raw.setdefault("memprivacy_prompt_levels", [])
    raw.setdefault("sensitive_regex_rules", [])

    code_rows: list[dict[str, Any]] = list(raw["code_dictionary"])
    by_type: dict[str, list[dict[str, Any]]] = {}
    for row in code_rows:
        code_type = row.get("code_type")
        if isinstance(code_type, str):
            by_type.setdefault(code_type, []).append(row)

    def _set_scalar(code_type: str, value: str, type_name: str = "PII Detection Mode") -> None:
        rows = by_type.get(code_type) or []
        if rows:
            rows[0]["code_name"] = value
        else:
            new_row = _synthetic_code_row(code_type, value, type_name)
            code_rows.append(new_row)
            by_type.setdefault(code_type, []).append(new_row)

    # ---- text ------------------------------------------------------------
    text = settings["text"]
    _set_scalar("piimodeselect", text["pii_mode"])

    existing_raner_by_key = {
        row.get("code_level1"): row for row in by_type.get("ranermodel") or [] if row.get("code_level1")
    }
    new_raner_rows: list[dict[str, Any]] = []
    for item in text["raner_models"]:
        key = item["key"]
        row = existing_raner_by_key.get(key)
        if row is None:
            now = _now_iso()
            row = {
                "id": _new_id(),
                "code_type": "ranermodel",
                "type_name": "判别式预训练语言模型",
                "code_level1": key,
                "code_level2": item["label"],
                "code_name": item["path"],
                "code_content": None,
                "enabled": True,
                "sort_order": int(key) if key.isdigit() else 0,
                "created_at": now,
                "updated_at": now,
            }
        else:
            row["code_level2"] = item["label"]
            row["code_name"] = item["path"]
            row["enabled"] = True
            row["sort_order"] = int(key) if key.isdigit() else 0
        new_raner_rows.append(row)
    if "ranermodel" in by_type or new_raner_rows:
        code_rows = [row for row in code_rows if row.get("code_type") != "ranermodel"] + new_raner_rows
        by_type["ranermodel"] = new_raner_rows

    _set_scalar("ranermodelselect", text["raner_selected"], "判别式预训练语言模型")
    _set_scalar("textmaskfullchar", text["full_char"], "文本脱敏替换符")
    _set_scalar("textmaskhalfchar", text["half_char"], "文本脱敏替换符")
    _set_scalar("pdfblackboxfill", "1" if text["pdf_blackbox"] else "0", "PDF文本黑框填充")
    _set_scalar("ollamatimeout", str(text["ollama_timeout"]), "Ollama Timeout")

    baseline_rules = {str(row.get("id")): row for row in raw.get("sensitive_regex_rules") or [] if row.get("id")}
    rebuilt_rules: list[dict[str, Any]] = []
    for rule in text["regex_rules"]:
        base = baseline_rules.get(rule["id"]) or {}
        now = _now_iso()
        rebuilt_rules.append(
            {
                "id": rule["id"],
                "name": rule["name"],
                "entity_type": rule["entity_type"],
                "pattern": rule["pattern"],
                "priority": rule["priority"],
                "enabled": rule["enabled"],
                "description": rule["description"],
                "created_at": base.get("created_at") or now,
                "updated_at": now,
            }
        )
    rebuilt_rules.sort(key=operator.itemgetter("priority", "name", "id"))
    raw["sensitive_regex_rules"] = rebuilt_rules

    # ---- image -----------------------------------------------------------
    image = settings["image"]
    _set_scalar("imgdetect", "true" if image["enabled"] else "false")
    _set_scalar("imgdetectengine", image["engine"])
    _set_scalar("qwen2vlmodel", image["vl_model"])
    _set_scalar("qwenvlopts", json.dumps(image["vl_opts"], ensure_ascii=False, separators=(",", ":")))
    _set_scalar("imgmaskmode", image["mask_mode"])
    _set_scalar("ocrpdxroot", image["ocr_model_dir"])
    _set_scalar("imgocrbatch", "true" if image["ocr_batch_split"] else "false")
    _set_scalar("imgocrmaxchars", str(image["ocr_batch_max_chars"]))
    _set_scalar("imgocrparasplit", "true" if image["ocr_para_split"] else "false")
    raw["vl_prompt"] = image["vl_prompt"]

    # ---- scope -----------------------------------------------------------
    scope = settings["scope"]
    baseline_static_rows = {row.get("code_level1"): row for row in by_type.get("mpstatic") or []}
    for key in STATIC_SECTION_KEYS:
        row = baseline_static_rows.get(key)
        if row is None:
            now = _now_iso()
            row = {
                "id": _new_id(),
                "code_type": "mpstatic",
                "type_name": "MemPrivacy固定段落",
                "code_level1": key,
                "code_level2": "",
                "code_name": DEFAULT_STATIC_SECTION_TITLES.get(key, key)[:20],
                "code_content": scope["static_sections"][key],
                "enabled": True,
                "sort_order": DEFAULT_STATIC_SECTION_SORT.get(key, 0),
                "created_at": now,
                "updated_at": now,
            }
            code_rows.append(row)
            by_type.setdefault("mpstatic", []).append(row)
        else:
            row["code_content"] = scope["static_sections"][key]
            row["enabled"] = True

    baseline_tip_rows = {row.get("code_level1"): row for row in by_type.get("mptip") or []}
    for key in STATIC_SECTION_KEYS:
        tip_value = (scope.get("static_tips") or {}).get(key)
        row = baseline_tip_rows.get(key)
        if row is not None:
            row["code_content"] = tip_value if isinstance(tip_value, str) else ""
        elif isinstance(tip_value, str) and tip_value:
            now = _now_iso()
            row = {
                "id": _new_id(),
                "code_type": "mptip",
                "type_name": "MemPrivacy提示文案",
                "code_level1": key,
                "code_level2": "",
                "code_name": DEFAULT_STATIC_SECTION_TITLES.get(key, key)[:20],
                "code_content": tip_value,
                "enabled": True,
                "sort_order": DEFAULT_STATIC_SECTION_SORT.get(key, 0),
                "created_at": now,
                "updated_at": now,
            }
            code_rows.append(row)
            by_type.setdefault("mptip", []).append(row)

    baseline_types = {
        str(row.get("id")): row for row in raw.get("memprivacy_scope_types") or [] if row.get("id")
    }
    rebuilt_types: list[dict[str, Any]] = []
    for type_item in scope["types"]:
        base = baseline_types.get(type_item["id"]) or {}
        now = _now_iso()
        rebuilt_types.append(
            {
                "id": type_item["id"],
                "code": type_item["code"],
                "privacy_level": type_item["privacy_level"],
                "label_en": type_item["label_en"],
                "label_zh": type_item["label_zh"],
                "group_name": type_item["group"],
                "group_en": type_item["group_en"],
                "rule": type_item["rule"],
                "rule_en": type_item["rule_en"],
                "rule_note_en": type_item["rule_note_en"],
                "aliases": ",".join(type_item["aliases"]) if type_item["aliases"] else None,
                "mask_char_rule": type_item["mask_char_rule"] or None,
                "identifier_kind": type_item["identifier_kind"] or None,
                "is_builtin": type_item["is_builtin"],
                "sort_order": type_item["sort_order"],
                "enabled": type_item["enabled"],
                "ui_disabled": type_item["ui_disabled"],
                "created_at": base.get("created_at") or now,
                "updated_at": now,
            }
        )
    raw["memprivacy_scope_types"] = rebuilt_types

    baseline_levels = {str(row.get("level")): row for row in raw.get("memprivacy_prompt_levels") or []}
    rebuilt_levels: list[dict[str, Any]] = []
    for level_item in scope["levels"]:
        base = baseline_levels.get(level_item["level"]) or {}
        now = _now_iso()
        rebuilt_levels.append(
            {
                "level": level_item["level"],
                "heading_en": level_item["heading_en"],
                "definition_en": level_item["definition_en"],
                "core_standard_en": level_item["core_standard_en"],
                "heading_tag_en": level_item["heading_tag_en"],
                "bullet_sep": level_item["bullet_sep"],
                "is_customized": level_item["is_customized"],
                "created_at": base.get("created_at") or now,
                "updated_at": now,
            }
        )
    raw["memprivacy_prompt_levels"] = rebuilt_levels

    # ---- xlsx ------------------------------------------------------------
    xlsx = settings["xlsx"]
    _set_scalar("xlsxrowlimit", str(xlsx["row_render_limit"]))
    _set_scalar("xlsxheaderrows", str(xlsx["header_rows"]))
    _set_scalar("xlsxmergedcell", xlsx["merged_cell"])
    _set_scalar("xlsxdelimiter", _escape_delimiter(xlsx["delimiter"]))
    _set_scalar("xlsxcellfallback", "true" if xlsx["cell_fallback_enable"] else "false")
    _set_scalar("xsltonlytext", "true" if xlsx["text_only"] else "false")
    _set_scalar("xlsxskipblank", "true" if xlsx["skip_blank"] else "false")
    _set_scalar("xlsxskipformula", "true" if xlsx["skip_formula_number"] else "false")
    _set_scalar("xlsxmaskrulesrc", xlsx["mask_rule_source"])
    _set_scalar("xlsxformulacell", xlsx["formula_cell"])
    _set_scalar("xlsxmultihead", xlsx["multilevel_header"])
    _set_scalar("xlsxcolph", "true" if xlsx["col_name_placeholder"] else "false")
    _set_scalar("xlsxbatchsplit", "true" if xlsx["batch_split"] else "false")
    _set_scalar("xlsxmaxchars", str(xlsx["batch_max_chars"]))

    # ---- word / pdf ------------------------------------------------------
    wpdf = settings["word_pdf"]
    _set_scalar("wpdfbatch", "true" if wpdf["batch_split"] else "false")
    _set_scalar("wpdfmaxchars", str(wpdf["batch_max_chars"]))
    _set_scalar("wpdfparasplit", "true" if wpdf["para_split"] else "false")

    # ---- face ------------------------------------------------------------
    face = settings["face"]
    _set_scalar("imgfacemask", "true" if face["enabled"] else "false")
    _set_scalar("imgfaceconf", str(face["min_confidence"]))
    _set_scalar("imgfacetiledconf", str(face["tiled_min_score"]))
    _set_scalar("imgfacemodeldir", face["model_dir"])

    # ---- audio -----------------------------------------------------------
    audio = settings["audio"]
    _set_scalar("audiodetect", "true" if audio["enabled"] else "false")
    _set_scalar("audioasropts", json.dumps(audio["asr_opts"], ensure_ascii=False, separators=(",", ":")))
    _set_scalar("audiomaskmode", audio["mask_mode"])
    _set_scalar("audiomasksound", audio["mask_sound"])
    _set_scalar("audiomaskbeepamp", str(audio["beep_amplitude"]))
    _set_scalar("audiomaskfadems", str(audio["beep_fade_ms"]))
    _set_scalar("audiomaskpadms", str(audio["entity_mask_pad_ms"]))
    _set_scalar("audiomodelroot", audio["model_root"])

    # ---- video -----------------------------------------------------------
    video = settings["video"]
    _set_scalar("videoframedetect", "true" if video["frame_detect_enabled"] else "false")
    _set_scalar("videoframeinterval", str(video["frame_interval"]))
    _set_scalar("videomaxkeyframes", str(video["max_keyframes"]))
    _set_scalar("videoframemaxwidth", str(video["frame_max_width"]))
    _set_scalar("videoframeroundup", "true" if video["frame_roundup"] else "false")
    _set_scalar("videoframededup", video["dedup_mode"])
    _set_scalar("videodedupthreshold", str(video["dedup_threshold"]))
    _set_scalar("videodeduppixdiff", str(video["dedup_pixdiff"]))
    _set_scalar("videoframerefine", "true" if video["refine_enabled"] else "false")
    _set_scalar("videorefinefps", str(video["refine_fps"]))
    _set_scalar("videorefinewidth", str(video["refine_width"]))
    _set_scalar("videorefinediff", str(video["refine_diff"]))
    _set_scalar("videominrowratio", str(video["min_row_ratio"]))
    _set_scalar("videoframemask", "true" if video["frame_mask"] else "false")
    _set_scalar("videomaskpad", str(video["mask_pad"]))
    _set_scalar("ocrbatch", "true" if video["ocr_batch_split"] else "false")
    _set_scalar("ocrmaxchars", str(video["ocr_batch_max_chars"]))
    _set_scalar("ocrparasplit", "true" if video["ocr_para_split"] else "false")

    # Deterministic ordering keeps snapshots/hashes stable across no-op saves.
    code_rows.sort(
        key=lambda row: (
            str(row.get("code_type") or ""),
            _parse_int(row.get("sort_order"), 0),
            str(row.get("code_level1") or ""),
            str(row.get("code_level2") or ""),
            str(row.get("id") or ""),
        )
    )
    raw["code_dictionary"] = code_rows
    return raw


# ---------------------------------------------------------------------------
# Prompt snapshot + hash
# ---------------------------------------------------------------------------


def assemble_prompt_from_settings(settings: dict[str, Any]) -> str:
    """Assemble the MemPrivacy prompt template from the snapshot's own parts."""
    from types import SimpleNamespace

    from internal.memprivacy.prompt_assembler import PromptAssemblyError, assemble_from_sections

    scope = settings["scope"]
    sections = scope["static_sections"]
    # ``assemble_from_sections`` reads the level row via attribute access
    # (``r.level``), while the scope-type rows are accepted as plain dicts.
    level_rows = [
        SimpleNamespace(
            level=level["level"],
            heading_en=level["heading_en"],
            heading_tag_en=level["heading_tag_en"],
            definition_en=level["definition_en"],
            core_standard_en=level["core_standard_en"],
            bullet_sep=level["bullet_sep"],
        )
        for level in scope["levels"]
    ]
    types = [t for t in scope["types"] if t.get("enabled") and not t.get("ui_disabled")]
    try:
        return assemble_from_sections(dict(sections), level_rows, types)
    except PromptAssemblyError as exc:
        raise ValueError(f"提示词组装失败：{exc}") from exc
    except KeyError as exc:
        raise ValueError(f"提示词段落缺失：{exc}") from exc


def compute_params_hash(settings: dict[str, Any]) -> str:
    canonical = json.dumps(settings, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
