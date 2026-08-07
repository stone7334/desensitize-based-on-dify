from datetime import datetime

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import LongText, StringUUID


class SensitiveRegexRule(TypeBase):
    """Persisted regex rules for structured PII detection.

    Loaded by ``internal.raner_local.raner_infer.regex_pii_extract`` via
    ``_get_regex_rules()`` with a process-local cache keyed on
    ``max(updated_at)``. There is no hardcoded fallback: if the table is
    empty, no regex matching is performed. Rules are seeded by Alembic
    migration ``a3f7c2e91b4d`` with the five patterns previously
    hardcoded in ``raner_infer.py``.
    """

    __tablename__ = "sensitive_regex_rules"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="sensitive_regex_rule_pkey"),
        sa.Index("sensitive_regex_rule_priority_idx", "priority"),
        sa.Index("sensitive_regex_rule_enabled_idx", "enabled"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    name: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    entity_type: Mapped[str] = mapped_column(sa.String(255), nullable=False)
    pattern: Mapped[str] = mapped_column(LongText, nullable=False)
    priority: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0"), default=0
    )
    enabled: Mapped[bool] = mapped_column(
        sa.Boolean, nullable=False, server_default=sa.text("true"), default=True
    )
    description: Mapped[str | None] = mapped_column(LongText, nullable=True, default=None)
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
