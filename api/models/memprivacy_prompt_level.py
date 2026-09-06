from datetime import datetime

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from .base import TypeBase
from .types import LongText


class MemprivacyPromptLevel(TypeBase):
    """English text of the three Privacy Level sections rendered into the
    MemPrivacy detection prompt (``detect.txt``) by the prompt assembler.

    The factory ``detect.txt`` ships these three sections verbatim; the
    settings screen can edit them (advanced prompt customisation) and the
    assembler re-renders the whole file from this table plus
    :class:`MemprivacyScopeType` builtin rows.

    Columns (all English — they are written straight into the prompt):

    - ``level``             — primary key, ``PL4`` / ``PL3`` / ``PL2``.
    - ``heading_en``        — text between ``【PLx:`` and ``】``, e.g.
                              ``Confidential/Credentials/Critical Loss``.
    - ``definition_en``     — the ``- Definition:`` line body.
    - ``core_standard_en``  — the ``- Core Standard:`` line body.
    - ``heading_tag_en``    — trailing parenthetical, e.g.
                              ``(Highest Priority)``.
    - ``bullet_sep``       — separator between bullet number and label
                              (``". "`` for PL4/PL3, ``".  "`` for PL2 in
                              the factory prompt).
    - ``is_customized``     — set once the admin edits any field; backs the
                              per-section "reset to factory" action.
    """

    __tablename__ = "memprivacy_prompt_levels"
    __table_args__ = (
        sa.PrimaryKeyConstraint("level", name="memprivacy_prompt_level_pkey"),
    )

    level: Mapped[str] = mapped_column(sa.String(8), primary_key=True)
    heading_en: Mapped[str] = mapped_column(LongText, nullable=False)
    definition_en: Mapped[str] = mapped_column(LongText, nullable=False)
    core_standard_en: Mapped[str] = mapped_column(LongText, nullable=False)
    heading_tag_en: Mapped[str] = mapped_column(sa.String(64), nullable=False, default="")
    bullet_sep: Mapped[str] = mapped_column(sa.String(8), nullable=False, default=". ")
    is_customized: Mapped[bool] = mapped_column(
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
