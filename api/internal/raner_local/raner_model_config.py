"""Read the selectable local RaNER model directories.

The dataset settings page lets admins pick one of three RaNER model
directories (and replace any of them through a machine directory browser).
Paths and labels are stored in ``code_dictionary``:

- ``code_type='ranermodel'``: one row per slot, ``code_level1`` is the slot
  key (``01``/``02``/``03``), ``code_level2`` the Chinese label and
  ``code_name`` the absolute directory path.
- ``code_type='ranermodelselect'``: one row whose ``code_name`` is the
  selected slot key.

Rows may be absent (fresh install / legacy data), so reads fall back to the
built-in defaults below. Nothing is written until the admin saves.
"""

from pathlib import Path

from sqlalchemy import select

from extensions.ext_database import db

RANER_MODEL_TYPE = "ranermodel"
RANER_MODEL_SELECT_TYPE = "ranermodelselect"
RANER_MODEL_TYPE_NAME = "判别式预训练语言模型"

# (slot key, default label, default directory)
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

DEFAULT_RANER_SELECTED = DEFAULT_RANER_MODELS[0][0]


def _is_dir(path: str) -> bool:
    if not path:
        return False
    try:
        return Path(path).is_dir()
    except OSError:
        return False


def get_raner_model_list() -> list[dict[str, object]]:
    """Return the three model slots merged with their configured values."""
    from models.code_dictionary import CodeDictionary

    rows = db.session.scalars(
        select(CodeDictionary).where(
            CodeDictionary.code_type == RANER_MODEL_TYPE,
            CodeDictionary.enabled == True,
        )
    ).all()
    by_key = {row.code_level1: row for row in rows}

    result: list[dict[str, object]] = []
    for key, default_label, default_path in DEFAULT_RANER_MODELS:
        row = by_key.get(key)
        path = (row.code_name or "").strip() if row else ""
        label = (row.code_level2 or "").strip() if row else ""
        result.append(
            {
                "key": key,
                "label": label or default_label,
                "path": path or default_path,
                "exists": _is_dir(path or default_path),
            }
        )
    return result


def get_selected_raner_model_key() -> str:
    """Return the selected slot key, falling back to the first slot."""
    from models.code_dictionary import CodeDictionary

    row = db.session.scalar(select(CodeDictionary).where(CodeDictionary.code_type == RANER_MODEL_SELECT_TYPE))
    key = (row.code_name or "").strip() if row else ""
    valid_keys = {item[0] for item in DEFAULT_RANER_MODELS}
    return key if key in valid_keys else DEFAULT_RANER_SELECTED


def get_selected_raner_model() -> dict[str, object]:
    """Return the selected model slot (always one of the three slots)."""
    items = get_raner_model_list()
    selected_key = get_selected_raner_model_key()
    for item in items:
        if item["key"] == selected_key:
            return item
    return items[0]


def current_raner_model_key_for_mode(mode: str) -> str | None:
    """Return the RaNER slot key actually used for a task's ``mode``.

    只有 ``mode="1"``（正则+RaNER）才有槽位概念；其他模式返回 ``None``，让
    任务/文件行上的 ``raner_model_key`` 保持 NULL。检测任务与脱敏任务在真正
    开始执行时调用它，把"当时实际用的变体"落到数据库——``mode`` 本身区分不了
    base / large / 简历 三个变体。
    """
    if mode != "1":
        return None
    return get_selected_raner_model_key()
