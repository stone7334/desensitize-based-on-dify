"""External interception context for custom-parameter doc masking tasks.

The existing maskers / loaders / worker read their settings from the global
database tables and the global VL prompt file.  To run a custom-parameter task
against its frozen snapshot WITHOUT touching any existing execution code this
module installs an external, contextvar-guarded interception layer:

1. A SQLAlchemy ``Session`` ``do_orm_execute`` listener redirects queries on
   the four configuration tables (``code_dictionary``,
   ``memprivacy_scope_types``, ``memprivacy_prompt_levels``,
   ``sensitive_regex_rules``) to a per-task in-memory SQLite shadow database
   populated from ``params["raw"]``.  All other queries hit the real database
   untouched.
2. ``memprivacy_infer.render_prompt_template`` is temporarily replaced so the
   MemPrivacy prompt is taken from the task's ``prompt_snapshot``.
3. ``qwen_vl_infer._load_prompt`` is temporarily replaced so the VL prompt is
   taken from the snapshot instead of the on-disk ``detect.txt``.
4. Process-level caches that could leak global config across tasks (regex rule
   cache and RaNER selected-model cache) are reset on enter and exit.

Everything is restored in ``finally``; global setting tables are never written
and base-parameter tasks never enter this context.
"""

from __future__ import annotations

import logging
import sys
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
from typing import Any

from sqlalchemy import DateTime, create_engine
from sqlalchemy.pool import StaticPool

logger = logging.getLogger(__name__)

_SHADOW_TABLES = frozenset(
    {
        "code_dictionary",
        "memprivacy_scope_types",
        "memprivacy_prompt_levels",
        "sensitive_regex_rules",
    }
)

_OVERRIDE_STATE: ContextVar[dict[str, Any] | None] = ContextVar("doc_masking_params_override", default=None)
_LISTENER_INSTALLED = False


def _ensure_listener() -> None:
    global _LISTENER_INSTALLED
    if _LISTENER_INSTALLED:
        return
    from sqlalchemy import event
    from sqlalchemy.orm import Session

    event.listen(Session, "do_orm_execute", _on_do_orm_execute)
    _LISTENER_INSTALLED = True


def _collect_from_names(expr: Any, out: set[str], depth: int = 0) -> None:
    if expr is None or depth > 5:
        return
    from sqlalchemy.sql.schema import Table

    if isinstance(expr, Table):
        name = getattr(expr, "name", None)
        if name:
            out.add(name)
        return
    name = getattr(expr, "name", None)
    if isinstance(name, str) and name in _SHADOW_TABLES:
        out.add(name)
        return
    element = getattr(expr, "element", None)
    if element is not None and element is not expr:
        _collect_from_names(element, out, depth + 1)
    _collect_from_names(getattr(expr, "left", None), out, depth + 1)
    _collect_from_names(getattr(expr, "right", None), out, depth + 1)
    froms = getattr(expr, "froms", None)
    if froms:
        try:
            for item in froms:
                _collect_from_names(item, out, depth + 1)
        except Exception:
            logger.debug("Failed to iterate FROM elements", exc_info=True)


def _statement_targets_shadow(stmt: Any) -> bool:
    names: set[str] = set()
    try:
        for from_item in stmt.get_final_froms():
            _collect_from_names(from_item, names)
    except Exception:
        logger.debug("Failed to inspect select FROM targets", exc_info=True)
    try:
        for col in stmt.selected_columns:
            table = getattr(col, "table", None)
            if table is not None and getattr(table, "name", None):
                names.add(table.name)
            else:
                _collect_from_names(getattr(col, "element", None), names)
    except Exception:
        logger.debug("Failed to inspect select columns", exc_info=True)
    if names & _SHADOW_TABLES:
        return True
    if names:
        return False
    # Fallback for aggregate selects (e.g. func.max(updated_at)) where no table
    # name was collected above.
    try:
        sql = str(stmt.compile(compile_kwargs={"literal_binds": False}))
    except Exception:
        return False
    return any(table in sql for table in _SHADOW_TABLES)


def _on_do_orm_execute(orm_execute_state: Any) -> Any:
    state = _OVERRIDE_STATE.get()
    if state is None or not orm_execute_state.is_select:
        return None
    session = orm_execute_state.session
    try:
        bind = session.get_bind()
    except Exception:
        bind = None
    if bind is not None and id(bind) in state["shadow_engine_ids"]:
        return None
    stmt = orm_execute_state.statement
    if not _statement_targets_shadow(stmt):
        return None

    from sqlalchemy.orm import Session

    shadow_session = Session(bind=state["shadow_engine"])
    state["sessions"].append(shadow_session)
    params = orm_execute_state.parameters or None
    return shadow_session.execute(stmt, params=params)


def _prepare_row(table: Any, row: dict[str, Any]) -> dict[str, Any]:
    prepared: dict[str, Any] = {}
    for col in table.columns:
        if col.key not in row:
            continue
        value = row[col.key]
        if isinstance(value, str) and isinstance(col.type, DateTime):
            try:
                value = datetime.fromisoformat(value)
            except ValueError:
                value = None
        prepared[col.key] = value
    return prepared


def _build_shadow_engine(raw_snapshot: dict[str, Any]) -> Any:
    from models.code_dictionary import CodeDictionary
    from models.memprivacy_prompt_level import MemprivacyPromptLevel
    from models.memprivacy_scope_type import MemprivacyScopeType
    from models.sensitive_regex_rule import SensitiveRegexRule

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    specs = (
        ("code_dictionary", CodeDictionary.__table__),
        ("memprivacy_scope_types", MemprivacyScopeType.__table__),
        ("memprivacy_prompt_levels", MemprivacyPromptLevel.__table__),
        ("sensitive_regex_rules", SensitiveRegexRule.__table__),
    )
    for _key, table in specs:
        table.create(engine)
    with engine.begin() as conn:
        for key, table in specs:
            rows = raw_snapshot.get(key) or []
            prepared = [_prepare_row(table, row) for row in rows if isinstance(row, dict)]
            prepared = [row for row in prepared if row]
            if prepared:
                conn.execute(table.insert(), prepared)
    return engine


def _reset_process_caches() -> None:
    """Reset process-level caches that could leak settings across tasks."""
    mod = sys.modules.get("internal.raner_local.raner_infer")
    if mod is None:
        return
    if hasattr(mod, "_regex_rules_cache"):
        mod._regex_rules_cache = None
    if hasattr(mod, "_regex_rules_cache_fingerprint"):
        mod._regex_rules_cache_fingerprint = None
    if hasattr(mod, "_model_config_cache"):
        mod._model_config_cache = None
    if hasattr(mod, "_model_config_checked_at"):
        mod._model_config_checked_at = 0.0


@contextmanager
def custom_params_override(raw_snapshot: dict[str, Any], prompt_snapshot: str | None = None):
    """Serve config reads from the task snapshot for the duration of a task run."""
    _ensure_listener()
    engine = _build_shadow_engine(raw_snapshot)
    state: dict[str, Any] = {
        "shadow_engine": engine,
        "shadow_engine_ids": {id(engine)},
        "sessions": [],
    }
    token = _OVERRIDE_STATE.set(state)
    _reset_process_caches()
    patched: list[tuple[Any, str, Any]] = []
    try:
        if isinstance(prompt_snapshot, str) and prompt_snapshot:
            try:
                from internal.memprivacy import memprivacy_infer as memprivacy_module

                original_render = memprivacy_module.render_prompt_template

                def _render_snapshot() -> str:
                    return prompt_snapshot

                memprivacy_module.render_prompt_template = _render_snapshot  # type: ignore[assignment]
                patched.append((memprivacy_module, "render_prompt_template", original_render))
            except Exception:
                logger.exception("Failed to patch MemPrivacy prompt renderer for custom task snapshot")

        vl_prompt = raw_snapshot.get("vl_prompt") if isinstance(raw_snapshot, dict) else None
        if isinstance(vl_prompt, str) and vl_prompt.strip():
            snapshot_prompt = vl_prompt.strip()
            try:
                from internal.qwen_vl import qwen_vl_infer as qwen_vl_module

                original_loader = qwen_vl_module._load_prompt

                def _load_snapshot_prompt() -> str:
                    return snapshot_prompt

                qwen_vl_module._load_prompt = _load_snapshot_prompt  # type: ignore[assignment]
                patched.append((qwen_vl_module, "_load_prompt", original_loader))
            except Exception:
                logger.exception("Failed to patch VL prompt loader for custom task snapshot")

        yield
    finally:
        for module, attr, original in reversed(patched):
            try:
                setattr(module, attr, original)
            except Exception:
                logger.exception("Failed to restore %s.%s after custom task", module, attr)
        _reset_process_caches()
        _OVERRIDE_STATE.reset(token)
        for shadow_session in state["sessions"]:
            try:
                shadow_session.close()
            except Exception:
                logger.debug("Failed to close shadow session", exc_info=True)
        try:
            engine.dispose()
        except Exception:
            logger.debug("Failed to dispose shadow engine", exc_info=True)
