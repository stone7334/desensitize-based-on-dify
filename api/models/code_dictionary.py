"""Code dictionary model for storing categorized code-value lookup data.

Purpose
-------
Stores system-level reference codes organized by type (e.g. gender, ID type,
organisation level), each with an optional two-level hierarchy
(``code_level1`` / ``code_level2``) and a human-readable name.

Key invariants
--------------
- **Global table**: no ``tenant_id`` — code dictionary entries are shared
  across all tenants as standard reference data.
- **Unique code triple**: ``(code_type, code_level1, code_level2)`` is
  enforced as unique. When ``code_level2`` is NULL, the row represents a
  single-level code; note that NULL values are not considered equal under
  the unique constraint on PostgreSQL (multiple NULLs allowed), so callers
  must ensure at most one NULL-level2 row per (type, level1) in application
  logic.
- **Short codes**: ``code_type`` / ``code_level1`` / ``code_level2`` are
  bounded to 6 characters — use short abbreviations or Chinese text.
"""

from datetime import datetime

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import LongText, StringUUID


class CodeDictionary(TypeBase):
    """System-level code dictionary for categorized code-value lookups.

    Each row is one code entry identified by a ``code_type`` (e.g. ``"gender"``)
    plus a two-level encoding (``code_level1`` required, ``code_level2``
    optional) and a display ``code_name``. The ``type_name`` field holds the
    human-readable label for the code type itself.
    """

    __tablename__ = "code_dictionary"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="code_dictionary_pkey"),
        sa.UniqueConstraint(
            "code_type",
            "code_level1",
            "code_level2",
            name="uq_code_dictionary_type_code",
        ),
        sa.Index("code_dictionary_type_idx", "code_type"),
        sa.Index("code_dictionary_enabled_idx", "enabled"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    code_type: Mapped[str] = mapped_column(sa.String(20), nullable=False)
    type_name: Mapped[str] = mapped_column(sa.String(30), nullable=False)
    code_level1: Mapped[str] = mapped_column(sa.String(20), nullable=False)
    code_name: Mapped[str] = mapped_column(sa.String(256), nullable=False)
    code_level2: Mapped[str | None] = mapped_column(sa.String(20), nullable=True, default=None)
    # Long-form payload for entries whose content exceeds ``code_name``
    # (256 chars). Currently used by ``code_type='mpstatic'`` rows, which
    # store the seven read-only MemPrivacy prompt sections (up to ~3k chars).
    code_content: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
    enabled: Mapped[bool] = mapped_column(sa.Boolean, nullable=False, server_default=sa.text("true"), default=True)
    sort_order: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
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
