from datetime import datetime

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import LongText, StringUUID


class MemprivacyScopeType(TypeBase):
    """Full MemPrivacy sensitive-type taxonomy persisted in the database.

    Replaces the previous split where the 28 builtin type definitions lived
    only in a Python constant and the ``mpscope`` ``code_dictionary`` rows
    stored just the enabled flags. Now every type
    (builtin seed rows ``is_builtin=True`` plus admin-defined custom rows) is
    a real row, so the settings screen can create/edit/delete types and the
    detector reads the whole taxonomy from this table:

    - ``code``       — canonical short code (builtin ``P2xx/P3xx/P4xx``,
                       custom ``C0xx``); the identity used by scope checks.
    - ``label_en``   — the English tag the model emits (and the alias
                       normaliser maps variants onto).
    - ``label_zh``   — Chinese display name stored on detected entities.
    - ``group_name`` — theme group shown in the settings table ("group" is a
                       reserved SQL word, hence the column name).
    - ``group_en``   — English group label rendered into the prompt's
                       Classification Rules bullets (builtin rows seeded from
                       factory prompt; empty falls back to no label).
    - ``rule``       — one-line Chinese detection summary (settings display)
                       and, for custom types, injected into the prompt so the
                       model knows what to extract.
    - ``rule_en``    — English rule fragment rendered into the prompt manual:
                       fragments of types sharing a ``group_name`` are joined
                       into one Classification Rules bullet. Builtin rows are
                       seeded from the factory prompt (so the assembled
                       ``detect.txt`` is byte-identical to the factory file);
                       custom types leave this empty and are taught via the
                       runtime custom-definitions block instead.
    - ``rule_note_en`` — optional ``*[Note]*`` sub-bullet rendered right after
                       the group's bullet (factory prompt ships one on P303).
    - ``aliases``    — comma-separated variant labels the model may emit
                       instead of ``label_en``.
    - ``mask_char_rule`` — optional per-type character-range rule for the
                       blackout burn-in (``internal/image_mask/burn_in.py``):
                       ``"start,end"`` 1-based inclusive indexes, negative
                       counts from the end, empty end = through the last
                       character; ``NULL`` masks every character (default).
    - ``identifier_kind`` — GB/T 42460 identifier category for the
                       de-identification grading feature: ``"direct"``
                       (直接标识符, 附录 A) / ``"quasi"`` (准标识符, 附录 B) /
                       ``NULL`` (不参与标识度评估，如安全凭证、通信内容).
                       Builtin rows are seeded by migration; custom rows
                       default to NULL and are admin-editable.
    - ``enabled``    — the per-type checkbox of the detection-scope feature
                       (replaces the ``mpscope`` code_dictionary rows).
    - ``ui_disabled``— admin lock: when True the type is permanently hidden
                       from the settings UI (greyed out, checkbox/edit
                       disabled) and forced ``enabled=False`` at save time.
                       Used to retire a type without deleting its row.
    - ``is_builtin`` — marks factory-seeded rows. Deletion is allowed for
                       builtin and custom rows alike; ``ui_disabled`` rows
                       are still deletable on purpose (hard retirement).

    Loaded per detection *task* (not per segment) via
    ``internal.memprivacy.memprivacy_infer.load_memprivacy_scope_context``.
    Seeded by Alembic migration with the 28 factory types; there is no
    hardcoded runtime fallback — a database failure raises so the detection
    task surfaces the error instead of silently returning partial results.
    """

    __tablename__ = "memprivacy_scope_types"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="memprivacy_scope_type_pkey"),
        sa.UniqueConstraint("code", name="memprivacy_scope_type_code_unique"),
        sa.Index("memprivacy_scope_type_label_en_idx", "label_en"),
        sa.Index("memprivacy_scope_type_sort_idx", "sort_order"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    code: Mapped[str] = mapped_column(sa.String(16), nullable=False)
    privacy_level: Mapped[str] = mapped_column(sa.String(8), nullable=False)
    label_en: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    label_zh: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    group_name: Mapped[str] = mapped_column(sa.String(255), nullable=False, default="")
    group_en: Mapped[str | None] = mapped_column(sa.String(255), nullable=True, default=None)
    rule: Mapped[str] = mapped_column(LongText, nullable=False, default="")
    rule_en: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    rule_note_en: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    aliases: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    mask_char_rule: Mapped[str | None] = mapped_column(sa.String(32), nullable=True, default=None)
    identifier_kind: Mapped[str | None] = mapped_column(
        sa.String(16),
        nullable=True,
        default=None,
        comment="GB/T 42460 identifier category: direct / quasi / NULL (not an identifier)",
    )
    is_builtin: Mapped[bool] = mapped_column(sa.Boolean, nullable=False, server_default=sa.text("false"), default=False)
    sort_order: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
    enabled: Mapped[bool] = mapped_column(sa.Boolean, nullable=False, server_default=sa.text("true"), default=True)
    ui_disabled: Mapped[bool] = mapped_column(
        sa.Boolean, nullable=False, server_default=sa.text("false"), default=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.current_timestamp(), init=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        server_default=func.current_timestamp(),
        onupdate=func.current_timestamp(),
        init=False,
    )
