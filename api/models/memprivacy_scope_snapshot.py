import json
from datetime import datetime

import sqlalchemy as sa
from sqlalchemy import DateTime, func
from sqlalchemy.orm import Mapped, mapped_column

from libs.uuid_utils import uuidv7

from .base import TypeBase
from .types import LongText, StringUUID


class MemprivacyScopeSnapshot(TypeBase):
    """A named snapshot of the MemPrivacy checkbox selection (text modes 2/3).

    The settings screen used to keep exactly one selection: saving overwrote the
    ``memprivacy_scope_types.enabled`` flags, so admins could not keep several
    saved scopes around. This table stores each save under an admin-supplied
    name so a whole selection can be restored later.

    Important invariants:

    - A snapshot is **not** the live detection config. Detection still reads
      ``memprivacy_scope_types.enabled``; loading a snapshot only restores the
      checkboxes in the UI, and the admin must press Save to persist it.
    - ``codes`` is a JSON array of scope type codes (``P401``/``C001``…) stored
      as text, deliberately *not* a foreign key: a type may be deleted after a
      snapshot was taken, and the loader simply ignores codes that no longer
      exist instead of blocking the delete.
    - ``name`` is unique so re-saving under an existing name overwrites that
      row (the controller reports ``overwritten`` so the UI can warn).
    - ``enabled_count`` is a denormalised display value (item count shown in the
      snapshot list); it is trusted for display only.
    """

    __tablename__ = "memprivacy_scope_snapshots"
    __table_args__ = (
        sa.PrimaryKeyConstraint("id", name="memprivacy_scope_snapshot_pkey"),
        sa.UniqueConstraint("name", name="memprivacy_scope_snapshot_name_unique"),
    )

    id: Mapped[str] = mapped_column(
        StringUUID,
        primary_key=True,
        init=False,
        insert_default=lambda: str(uuidv7()),
        default_factory=lambda: str(uuidv7()),
    )
    name: Mapped[str] = mapped_column(sa.String(128), nullable=False)
    codes: Mapped[str] = mapped_column(LongText, nullable=False, default="[]")
    enabled_count: Mapped[int] = mapped_column(sa.Integer, nullable=False, server_default=sa.text("0"), default=0)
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

    @property
    def code_list(self) -> list[str]:
        """Decode ``codes`` as a list of scope codes (tolerates legacy rows)."""
        try:
            parsed = json.loads(self.codes or "[]")
        except ValueError:
            return []
        if not isinstance(parsed, list):
            return []
        return [str(item) for item in parsed]

    def set_codes(self, codes: list[str]) -> None:
        """Store the code list (deduplicated, order preserved) as JSON text."""
        seen: set[str] = set()
        ordered: list[str] = []
        for code in codes:
            text = str(code).strip()
            if text and text not in seen:
                seen.add(text)
                ordered.append(text)
        self.codes = json.dumps(ordered, ensure_ascii=False)
        self.enabled_count = len(ordered)
