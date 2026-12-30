"""Custom role service: menu registry, role CRUD and member assignment.

Design contract (layered custom roles):

- Built-in roles (``TenantAccountRole``) stay the ONLY source of API
  capability. Every legacy check keeps consuming ``TenantAccountJoin.role``.
- Custom roles add a menu-visibility layer. A member with ``custom_role_id``
  set also keeps a *derived* built-in role in ``role`` computed from the
  checked menus via :data:`MENU_MIN_ROLE`, so "menu visibility" and "API
  capability" never contradict each other.
- The 5 built-in roles are intentionally NOT seeded as rows; they are
  virtual constants mapped to fixed menu sets by :func:`get_builtin_menus`.

Cross-links: models.custom_role.CustomRole, models.account.TenantAccountJoin,
services.workspace_service (tenant_info accessible_menus).
"""

from __future__ import annotations

from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from extensions.ext_database import db
from models.account import TenantAccountJoin, TenantAccountRole
from models.custom_role import CustomRole
from services.errors.account import NoPermissionError

# Console menu registry.
# ``min_role`` is the lowest built-in tier that can hold this menu; it drives
# both the derived bottom role for custom roles and the built-in menu sets.
MenuKey = Literal[
    "explore",
    "apps",
    "dataset_dashboard",
    "datasets",
    "document_manage",
    "upload_detection",
    "local_doc_detection",
    "offline_detection",
    "file_masking",
    "tools",
    "plugins",
    "members",
    "settings",
    "dataset_settings",
    "cross_dataset_view",
]

# Pseudo-menu capability (not a nav menu): members of a custom role with this
# key checked may resolve masked artifacts and their entity details across all
# datasets of the tenant. Excluded from every built-in menu set, so built-in
# roles keep the dataset-scoped behaviour and only custom roles opt in.
CROSS_DATASET_MENU_KEY = "cross_dataset_view"

# Settings-page button registry (dataset settings tabs). ``group`` mirrors the
# tab grouping shown in the role edit modal; labels live on the frontend.
BUTTON_REGISTRY: list[dict[str, str]] = [
    {"key": "base_params.save", "group": "base_params"},
    {"key": "mp.select_all", "group": "mp_scope"},
    {"key": "mp.clear_all", "group": "mp_scope"},
    {"key": "mp.expand_all", "group": "mp_scope"},
    {"key": "mp.collapse_all", "group": "mp_scope"},
    {"key": "mp.preview_prompt", "group": "mp_scope"},
    {"key": "mp.load_snapshot", "group": "mp_scope"},
    {"key": "mp.save_snapshot", "group": "mp_scope"},
    {"key": "mp.delete_snapshot", "group": "mp_scope"},
    {"key": "mp.save_apply", "group": "mp_scope"},
    {"key": "mp.add_type", "group": "mp_scope"},
    {"key": "mp.edit_type", "group": "mp_scope"},
    {"key": "mp.delete_type", "group": "mp_scope"},
    {"key": "mp.edit_level", "group": "mp_scope"},
    {"key": "mp.edit_static_tip", "group": "mp_scope"},
    {"key": "mp.save_static_section", "group": "mp_scope"},
    {"key": "text.save_detection_model", "group": "text_detection"},
    {"key": "text.save_ollama_timeout", "group": "text_detection"},
    {"key": "text.add_regex_rule", "group": "text_detection"},
    {"key": "text.save_regex_rule", "group": "text_detection"},
    {"key": "text.edit_regex_rule", "group": "text_detection"},
    {"key": "text.delete_regex_rule", "group": "text_detection"},
    {"key": "text.save_mask_style", "group": "text_detection"},
    {"key": "image.save_settings", "group": "image_detection"},
    {"key": "image.save_engine", "group": "image_detection"},
    {"key": "image.reset_vl_prompt", "group": "image_detection"},
    {"key": "image.save_vl_prompt", "group": "image_detection"},
    {"key": "image.save_ocr_batch", "group": "image_detection"},
    {"key": "xlsx.save_row_limit", "group": "xlsx_segment"},
    {"key": "xlsx.save_row_level", "group": "xlsx_segment"},
    {"key": "xlsx.save_cell_fallback", "group": "xlsx_segment"},
    {"key": "xlsx.save_output", "group": "xlsx_segment"},
    {"key": "wordpdf.save", "group": "wordpdf_segment"},
    {"key": "face.save_settings", "group": "face_detection"},
    {"key": "face.save_model", "group": "face_detection"},
    {"key": "audio.save_asr", "group": "audio_detection"},
    {"key": "audio.save_model", "group": "audio_detection"},
    {"key": "audio.save_strategy", "group": "audio_detection"},
    {"key": "audio.save_sound", "group": "audio_detection"},
    {"key": "video.save_basic", "group": "video_detection"},
    {"key": "video.save_dedup", "group": "video_detection"},
    {"key": "video.save_refine", "group": "video_detection"},
    {"key": "video.save_mask", "group": "video_detection"},
    {"key": "video.save_ocr_batch", "group": "video_detection"},
    {"key": "storage.save", "group": "storage"},
]
BUTTON_KEYS: frozenset[str] = frozenset(item["key"] for item in BUTTON_REGISTRY)

MENU_MIN_ROLE: dict[str, TenantAccountRole] = {
    # explore/apps/tools/plugins are visible to plain normal members in the
    # current header, so their floor stays NORMAL to keep builtin menu sets
    # byte-for-byte identical with legacy behaviour.
    "explore": TenantAccountRole.NORMAL,
    "apps": TenantAccountRole.NORMAL,
    "dataset_dashboard": TenantAccountRole.NORMAL,
    "datasets": TenantAccountRole.EDITOR,
    "document_manage": TenantAccountRole.NORMAL,
    "upload_detection": TenantAccountRole.NORMAL,
    "local_doc_detection": TenantAccountRole.NORMAL,
    "offline_detection": TenantAccountRole.NORMAL,
    "file_masking": TenantAccountRole.NORMAL,
    "tools": TenantAccountRole.NORMAL,
    "plugins": TenantAccountRole.NORMAL,
    "members": TenantAccountRole.ADMIN,
    "settings": TenantAccountRole.NORMAL,
    "dataset_settings": TenantAccountRole.NORMAL,
    "cross_dataset_view": TenantAccountRole.NORMAL,
}

# Menus a dataset_operator can see, mirroring current header behaviour
# (no Explore/Apps/Tools, but datasets plus the always-visible Plugins entry).
_DATASET_OPERATOR_MENUS = [
    "dataset_dashboard",
    "datasets",
    "document_manage",
    "upload_detection",
    "local_doc_detection",
    "offline_detection",
    "file_masking",
    "plugins",
    "settings",
    "dataset_settings",
]

_ROLE_ORDER = [
    TenantAccountRole.NORMAL,
    TenantAccountRole.EDITOR,
    TenantAccountRole.ADMIN,
    TenantAccountRole.OWNER,
]


class CustomRoleService:
    @staticmethod
    def get_menu_registry() -> list[dict[str, str]]:
        """Registry payload for the console UI (menu key + minimum tier)."""
        return [{"key": key, "min_role": role.value} for key, role in MENU_MIN_ROLE.items()]

    @staticmethod
    def get_button_registry() -> list[dict[str, str]]:
        """Registry payload for the role UI (settings button key + tab group)."""
        return [dict(item) for item in BUTTON_REGISTRY]

    @staticmethod
    def get_builtin_menus(role: TenantAccountRole) -> list[str]:
        """Fixed menu set for a built-in role, reproducing current header behaviour.

        The ``cross_dataset_view`` pseudo-menu is never part of a built-in set:
        it only exists as an explicit opt-in checkbox on custom roles, so
        built-in members keep today's dataset-scoped lookups.
        """
        if role in (TenantAccountRole.OWNER, TenantAccountRole.ADMIN):
            return [key for key in MENU_MIN_ROLE if key != CROSS_DATASET_MENU_KEY]
        if role == TenantAccountRole.EDITOR:
            return [
                key
                for key, min_role in MENU_MIN_ROLE.items()
                if min_role != TenantAccountRole.ADMIN and key != CROSS_DATASET_MENU_KEY
            ]
        if role == TenantAccountRole.DATASET_OPERATOR:
            return list(_DATASET_OPERATOR_MENUS)
        # NORMAL
        return [
            key
            for key, min_role in MENU_MIN_ROLE.items()
            if min_role == TenantAccountRole.NORMAL and key != CROSS_DATASET_MENU_KEY
        ]

    @staticmethod
    def resolve_bottom_role(menus: list[str]) -> TenantAccountRole:
        """Derive the built-in role tier a custom role's menus require."""
        bottom = TenantAccountRole.NORMAL
        for menu in menus:
            min_role = MENU_MIN_ROLE.get(menu)
            if min_role and _ROLE_ORDER.index(min_role) > _ROLE_ORDER.index(bottom):
                bottom = min_role
        return bottom

    @staticmethod
    def get_tenant_custom_roles(tenant_id: str) -> list[CustomRole]:
        stmt = select(CustomRole).where(CustomRole.tenant_id == tenant_id).order_by(CustomRole.created_at.asc())
        return list(db.session.scalars(stmt).all())

    @staticmethod
    def get_custom_role(tenant_id: str, custom_role_id: str) -> CustomRole | None:
        return db.session.scalar(
            select(CustomRole).where(CustomRole.tenant_id == tenant_id, CustomRole.id == custom_role_id).limit(1)
        )

    @staticmethod
    def _validate_menus(menus: list[str]) -> list[str]:
        cleaned = list(dict.fromkeys(menu for menu in menus if isinstance(menu, str)))
        unknown = [menu for menu in cleaned if menu not in MENU_MIN_ROLE]
        if unknown:
            raise ValueError(f"Unknown menu keys: {', '.join(unknown)}")
        if not cleaned:
            raise ValueError("At least one menu must be selected.")
        return cleaned

    @staticmethod
    def _validate_buttons(buttons: list[str]) -> list[str]:
        cleaned = list(dict.fromkeys(button for button in buttons if isinstance(button, str)))
        unknown = [button for button in cleaned if button not in BUTTON_KEYS]
        if unknown:
            raise ValueError(f"Unknown button keys: {', '.join(unknown)}")
        return cleaned

    @staticmethod
    def create_custom_role(
        tenant_id: str,
        name: str,
        menus: list[str],
        description: str | None = None,
        buttons: list[str] | None = None,
    ) -> CustomRole:
        menus = CustomRoleService._validate_menus(menus)
        cleaned_buttons = CustomRoleService._validate_buttons(buttons or [])
        name = (name or "").strip()
        if not name:
            raise ValueError("Role name is required.")
        if len(name) > 64:
            raise ValueError("Role name is too long (max 64 chars).")

        with Session(db.engine, expire_on_commit=False) as session:
            exists = session.scalar(
                select(CustomRole.id).where(CustomRole.tenant_id == tenant_id, CustomRole.name == name).limit(1)
            )
            if exists:
                raise ValueError(f"Role name '{name}' already exists in this workspace.")

            role = CustomRole(tenant_id=tenant_id, name=name, description=description)
            role.menus = menus
            role.buttons = cleaned_buttons
            session.add(role)
            session.commit()
            return role

    @staticmethod
    def update_custom_role(
        tenant_id: str,
        custom_role_id: str,
        name: str | None = None,
        menus: list[str] | None = None,
        description: str | None = None,
        buttons: list[str] | None = None,
    ) -> CustomRole:
        with Session(db.engine, expire_on_commit=False) as session:
            role = session.scalar(
                select(CustomRole).where(CustomRole.tenant_id == tenant_id, CustomRole.id == custom_role_id).limit(1)
            )
            if role is None:
                raise ValueError("Custom role not found.")

            if name is not None:
                new_name = name.strip()
                if not new_name:
                    raise ValueError("Role name is required.")
                if len(new_name) > 64:
                    raise ValueError("Role name is too long (max 64 chars).")
                if new_name != role.name:
                    exists = session.scalar(
                        select(CustomRole.id)
                        .where(CustomRole.tenant_id == tenant_id, CustomRole.name == new_name, CustomRole.id != role.id)
                        .limit(1)
                    )
                    if exists:
                        raise ValueError(f"Role name '{new_name}' already exists in this workspace.")
                    role.name = new_name

            if description is not None:
                role.description = description

            if buttons is not None:
                role.buttons = CustomRoleService._validate_buttons(buttons)

            if menus is not None:
                role.menus = CustomRoleService._validate_menus(menus)
                # Keep every member's derived bottom role in sync with the new
                # menu set so capability checks stay consistent.
                bottom_role = CustomRoleService.resolve_bottom_role(role.menus)
                joins = session.scalars(
                        select(TenantAccountJoin).where(
                            TenantAccountJoin.tenant_id == role.tenant_id,
                            TenantAccountJoin.custom_role_id == role.id,
                        )
                    ).all()
                for join in joins:
                    if join.role != TenantAccountRole.OWNER:
                        join.role = bottom_role

            session.commit()
            return role

    @staticmethod
    def delete_custom_role(tenant_id: str, custom_role_id: str) -> None:
        """Delete the role; members still referencing it fall back to plain normal."""
        with Session(db.engine, expire_on_commit=False) as session:
            role = session.scalar(
                select(CustomRole).where(CustomRole.tenant_id == tenant_id, CustomRole.id == custom_role_id).limit(1)
            )
            if role is None:
                raise ValueError("Custom role not found.")

            joins = session.scalars(
                select(TenantAccountJoin).where(
                    TenantAccountJoin.tenant_id == role.tenant_id,
                    TenantAccountJoin.custom_role_id == role.id,
                )
            ).all()
            for join in joins:
                if join.role != TenantAccountRole.OWNER:
                    join.role = TenantAccountRole.NORMAL
                join.custom_role_id = None

            session.delete(role)
            session.commit()

    @staticmethod
    def assign_to_member(tenant_id: str, account_id: str, custom_role_id: str) -> None:
        """Attach a custom role to a member and set its derived bottom role."""
        with Session(db.engine, expire_on_commit=False) as session:
            role = session.scalar(
                select(CustomRole).where(CustomRole.tenant_id == tenant_id, CustomRole.id == custom_role_id).limit(1)
            )
            if role is None:
                raise ValueError("Custom role not found.")

            join = session.scalar(
                select(TenantAccountJoin)
                .where(TenantAccountJoin.tenant_id == tenant_id, TenantAccountJoin.account_id == account_id)
                .limit(1)
            )
            if join is None:
                raise ValueError("Member not in tenant.")
            if join.role == TenantAccountRole.OWNER:
                raise NoPermissionError("Workspace owner cannot be assigned a custom role.")

            join.custom_role_id = role.id
            join.role = CustomRoleService.resolve_bottom_role(role.menus)
            session.commit()

    @staticmethod
    def clear_member_custom_role(tenant_id: str, account_id: str) -> None:
        """Drop the custom-role layer from a member (keeps their built-in role)."""
        with Session(db.engine, expire_on_commit=False) as session:
            join = session.scalar(
                select(TenantAccountJoin)
                .where(TenantAccountJoin.tenant_id == tenant_id, TenantAccountJoin.account_id == account_id)
                .limit(1)
            )
            if join is not None:
                join.custom_role_id = None
                session.commit()

    @staticmethod
    def get_accessible_menus(tenant_id: str, role: TenantAccountRole, custom_role_id: str | None) -> list[str]:
        """Effective menu list for the current workspace context."""
        if custom_role_id:
            role_row = CustomRoleService.get_custom_role(tenant_id, custom_role_id)
            if role_row is not None:
                return list(role_row.menus)
        return CustomRoleService.get_builtin_menus(role)

    @staticmethod
    def can_view_across_datasets(tenant_id: str, role: TenantAccountRole, custom_role_id: str | None) -> bool:
        """Whether the workspace identity may view masked artifacts tenant-wide.

        Only custom roles that checked the ``cross_dataset_view`` pseudo-menu
        qualify; built-in roles never carry it (see :meth:`get_builtin_menus`),
        so their lookups stay dataset-scoped.
        """
        return CROSS_DATASET_MENU_KEY in CustomRoleService.get_accessible_menus(tenant_id, role, custom_role_id)

    @staticmethod
    def get_accessible_buttons(tenant_id: str, role: TenantAccountRole, custom_role_id: str | None) -> list[str]:
        """Effective settings-page button list for the current workspace identity.

        Built-in roles (no custom role) keep full access to preserve existing
        behaviour; custom roles are restricted to the buttons checked on them.
        """
        if custom_role_id:
            role_row = CustomRoleService.get_custom_role(tenant_id, custom_role_id)
            if role_row is not None:
                return list(role_row.buttons)
        return sorted(BUTTON_KEYS)

    @staticmethod
    def can_use_button(tenant_id: str, role: TenantAccountRole, custom_role_id: str | None, button_key: str) -> bool:
        return button_key in CustomRoleService.get_accessible_buttons(tenant_id, role, custom_role_id)

    @staticmethod
    def can_account_use_button(tenant_id: str, account_id: str, button_key: str) -> bool:
        """Resolve the member's tenant join and check one settings button key."""
        join = db.session.scalar(
            select(TenantAccountJoin)
            .where(
                TenantAccountJoin.tenant_id == tenant_id,
                TenantAccountJoin.account_id == account_id,
            )
            .limit(1)
        )
        if join is None:
            return False
        try:
            role = TenantAccountRole(join.role)
        except ValueError:
            return False
        return CustomRoleService.can_use_button(tenant_id, role, join.custom_role_id, button_key)
