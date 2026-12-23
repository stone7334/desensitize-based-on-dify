"""Console API for workspace custom roles (layered menu authorization).

Read endpoints are open to every workspace member (the member UI needs role
names for display); mutations are restricted to owner/admin via
``is_admin_or_owner_required``.
"""

from typing import Any
from uuid import UUID

from flask_restx import Resource
from pydantic import BaseModel, Field

from controllers.common.schema import register_response_schema_models, register_schema_models
from controllers.console import console_ns
from controllers.console.wraps import (
    account_initialization_required,
    is_admin_or_owner_required,
    setup_required,
)
from libs.login import current_account_with_tenant, login_required
from models.custom_role import CustomRole
from services.custom_role_service import CustomRoleService


class CustomRolePayload(BaseModel):
    name: str = Field(..., max_length=64)
    description: str | None = Field(default=None, max_length=255)
    menus: list[str] = Field(default_factory=list)
    buttons: list[str] = Field(default_factory=list)


class CustomRoleUpdatePayload(BaseModel):
    name: str | None = Field(default=None, max_length=64)
    description: str | None = Field(default=None, max_length=255)
    menus: list[str] | None = None
    buttons: list[str] | None = None


class CustomRoleItem(BaseModel):
    id: str
    name: str
    description: str | None = None
    menus: list[str]
    buttons: list[str] = Field(default_factory=list)
    created_at: int | None = None


class CustomRoleListResponse(BaseModel):
    data: list[CustomRoleItem]
    menu_registry: list[dict]
    button_registry: list[dict]


class SimpleResultResponse(BaseModel):
    result: str = "success"


class CustomRoleCreatedResponse(BaseModel):
    id: str
    name: str
    description: str | None = None
    menus: list[str]
    buttons: list[str] = Field(default_factory=list)
    created_at: int | None = None


register_schema_models(console_ns, CustomRolePayload, CustomRoleUpdatePayload, CustomRoleItem, CustomRoleListResponse)
register_response_schema_models(console_ns, SimpleResultResponse, CustomRoleCreatedResponse)


def _serialize_role(role: CustomRole) -> dict[str, Any]:
    return {
        "id": role.id,
        "name": role.name,
        "description": role.description,
        "menus": role.menus,
        "buttons": role.buttons,
        "created_at": int(role.created_at.timestamp()) if role.created_at else None,
    }


@console_ns.route("/workspaces/current/custom-roles")
class CustomRoleListApi(Resource):
    @setup_required
    @login_required
    @account_initialization_required
    @console_ns.response(200, "Success", console_ns.models[CustomRoleListResponse.__name__])
    def get(self):
        current_user, current_tenant_id = current_account_with_tenant()
        roles = CustomRoleService.get_tenant_custom_roles(current_tenant_id)
        return {
            "data": [_serialize_role(role) for role in roles],
            "menu_registry": CustomRoleService.get_menu_registry(),
            "button_registry": CustomRoleService.get_button_registry(),
        }, 200

    @console_ns.expect(console_ns.models[CustomRolePayload.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    @is_admin_or_owner_required
    @console_ns.response(201, "Created", console_ns.models[CustomRoleCreatedResponse.__name__])
    def post(self):
        _, current_tenant_id = current_account_with_tenant()
        payload = console_ns.payload or {}
        args = CustomRolePayload.model_validate(payload)

        try:
            role = CustomRoleService.create_custom_role(
                tenant_id=current_tenant_id,
                name=args.name,
                menus=args.menus,
                description=args.description,
                buttons=args.buttons,
            )
        except ValueError as e:
            return {"code": "invalid-params", "message": str(e)}, 400

        return _serialize_role(role), 201


@console_ns.route("/workspaces/current/custom-roles/<uuid:custom_role_id>")
class CustomRoleApi(Resource):
    @console_ns.expect(console_ns.models[CustomRoleUpdatePayload.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    @is_admin_or_owner_required
    @console_ns.response(200, "Success", console_ns.models[CustomRoleItem.__name__])
    def put(self, custom_role_id: UUID):
        _, current_tenant_id = current_account_with_tenant()
        payload = console_ns.payload or {}
        args = CustomRoleUpdatePayload.model_validate(payload)

        try:
            role = CustomRoleService.update_custom_role(
                tenant_id=current_tenant_id,
                custom_role_id=str(custom_role_id),
                name=args.name,
                menus=args.menus,
                description=args.description,
                buttons=args.buttons,
            )
        except ValueError as e:
            return {"code": "invalid-params", "message": str(e)}, 400

        return _serialize_role(role), 200

    @setup_required
    @login_required
    @account_initialization_required
    @is_admin_or_owner_required
    @console_ns.response(200, "Success", console_ns.models[SimpleResultResponse.__name__])
    def delete(self, custom_role_id: UUID):
        _, current_tenant_id = current_account_with_tenant()

        try:
            CustomRoleService.delete_custom_role(tenant_id=current_tenant_id, custom_role_id=str(custom_role_id))
        except ValueError as e:
            return {"code": "invalid-params", "message": str(e)}, 400

        return {"result": "success"}, 200
