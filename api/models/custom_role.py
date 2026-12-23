"""Workspace custom role model.

A custom role is a tenant-scoped role entity that carries an explicit list of
console menu keys it may see. It is layered ON TOP of the five built-in
workspace roles (see ``TenantAccountRole``): members assigned a custom role
still keep a derived built-in role on ``TenantAccountJoin.role`` so that every
existing capability check keeps working unchanged.

Invariants:

- ``menus`` always stores a JSON array of strings; every entry MUST exist in
  the menu registry (``services.custom_role_service.MENU_MIN_ROLE``).
- ``(tenant_id, name)`` is unique.
- Rows are soft-free of members: deleting a custom role must clear
  ``TenantAccountJoin.custom_role_id`` references pointing at it.
"""

import json
from datetime import datetime
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.orm import Mapped, mapped_column

from models.base import TypeBase
from models.types import StringUUID


class CustomRole(TypeBase):
    __tablename__ = "custom_roles"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="custom_role_pkey"),
        sa.Index("custom_role_tenant_id_idx", "tenant_id"),
        sa.UniqueConstraint("tenant_id", "name", name="unique_custom_role_tenant_name"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID, insert_default=lambda: str(uuid4()), default_factory=lambda: str(uuid4()), init=False
    )
    tenant_id: Mapped[str] = mapped_column(StringUUID)
    name: Mapped[str] = mapped_column(sa.String(64))
    description: Mapped[str | None] = mapped_column(sa.String(255), nullable=True, default=None)
    _menus_json: Mapped[str] = mapped_column(
        "menus", sa.Text, nullable=False, server_default=sa.text("'[]'"), default="[]"
    )
    _buttons_json: Mapped[str] = mapped_column(
        "buttons", sa.Text, nullable=False, server_default=sa.text("'[]'"), default="[]"
    )
    created_at: Mapped[datetime] = mapped_column(
        sa.DateTime, server_default=sa.func.current_timestamp(), nullable=False, init=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        sa.DateTime,
        server_default=sa.func.current_timestamp(),
        nullable=False,
        init=False,
        onupdate=sa.func.current_timestamp(),
    )

    @property
    def menus(self) -> list[str]:
        """Menu keys granted to this role, decoded from the JSON column."""
        try:
            decoded = json.loads(self._menus_json)
        except (TypeError, ValueError):
            return []
        return [item for item in decoded if isinstance(item, str)]

    @menus.setter
    def menus(self, value: list[str]) -> None:
        self._menus_json = json.dumps(list(dict.fromkeys(value)))

    @property
    def buttons(self) -> list[str]:
        """Settings-page button keys granted to this role, decoded from JSON."""
        try:
            decoded = json.loads(self._buttons_json)
        except (TypeError, ValueError):
            return []
        return [item for item in decoded if isinstance(item, str)]

    @buttons.setter
    def buttons(self, value: list[str]) -> None:
        self._buttons_json = json.dumps(list(dict.fromkeys(value)))
