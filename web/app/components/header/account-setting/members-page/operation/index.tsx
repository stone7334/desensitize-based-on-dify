'use client'
import type { Member } from '@/models/common'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@langgenius/dify-ui/dropdown-menu'
import { toast } from '@langgenius/dify-ui/toast'
import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useProviderContext } from '@/context/provider-context'
import { deleteMemberOrCancelInvitation, updateMemberRole } from '@/service/common'
import { useCustomRoles } from '@/service/use-custom-roles'
import { isBuiltinRoleKey } from '../role-utils'

type IOperationProps = {
  member: Member
  operatorRole: string
  onOperate: () => void
}
const roleI18nKeyMap = {
  admin: { label: 'members.admin', tip: 'members.adminTip' },
  editor: { label: 'members.editor', tip: 'members.editorTip' },
  normal: { label: 'members.normal', tip: 'members.normalTip' },
  dataset_operator: { label: 'members.datasetOperator', tip: 'members.datasetOperatorTip' },
} as const
type OperationRoleKey = keyof typeof roleI18nKeyMap
const nonOwnerRoles = ['admin', 'editor', 'normal'] as const
const isNonOwnerRole = (role: Member['role']) => role !== 'owner'

const Operation = ({ member, operatorRole, onOperate }: IOperationProps) => {
  const { t } = useTranslation()
  const { datasetOperatorEnabled } = useProviderContext()
  const { data: customRolesData } = useCustomRoles()
  const customRoles = useMemo(() => customRolesData?.data ?? [], [customRolesData])
  const RoleMap = {
    owner: t('members.owner', { ns: 'common' }),
    admin: t('members.admin', { ns: 'common' }),
    editor: t('members.editor', { ns: 'common' }),
    normal: t('members.normal', { ns: 'common' }),
    dataset_operator: t('members.datasetOperator', { ns: 'common' }),
  }
  // A member's effective selection: custom role id when set, else built-in key.
  const selectedCustomRole = member.custom_role_id
    ? customRoles.find(role => role.id === member.custom_role_id)
    : undefined
  const triggerLabel = selectedCustomRole?.name ?? RoleMap[member.role] ?? RoleMap.normal
  const roleList = useMemo((): OperationRoleKey[] => {
    if (operatorRole === 'owner') {
      return [
        'admin',
        'editor',
        'normal',
        ...(datasetOperatorEnabled ? ['dataset_operator'] as const : []),
      ]
    }
    if (operatorRole === 'admin') {
      return [
        ...nonOwnerRoles,
        ...(datasetOperatorEnabled ? ['dataset_operator'] as const : []),
      ]
    }
    return []
  }, [operatorRole, datasetOperatorEnabled])
  const canRemoveMember = operatorRole === 'owner' || (operatorRole === 'admin' && isNonOwnerRole(member.role))
  const handleDeleteMemberOrCancelInvitation = async () => {
    try {
      await deleteMemberOrCancelInvitation({ url: `/workspaces/current/members/${member.id}` })
      onOperate()
      toast.success(t('actionMsg.modifiedSuccessfully', { ns: 'common' }))
    }
    catch {
    }
  }
  const handleUpdateMemberRole = async (value: string) => {
    try {
      // Built-in key → plain role update (drops the custom-role layer);
      // custom role id → assign with a derived bottom role on the backend.
      const isCustom = !isBuiltinRoleKey(value)
      await updateMemberRole({
        url: `/workspaces/current/members/${member.id}/update-role`,
        body: isCustom
          ? { role: 'normal', custom_role_id: value }
          : { role: value },
      })
      onOperate()
      toast.success(t('actionMsg.modifiedSuccessfully', { ns: 'common' }))
    }
    catch {
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="group flex size-full cursor-pointer items-center justify-between border-none bg-transparent px-3 text-left system-sm-regular text-text-secondary hover:bg-state-base-hover data-popup-open:bg-state-base-hover"
      >
        {triggerLabel}
        <span aria-hidden className="i-ri-arrow-down-s-line hidden size-4 shrink-0 group-hover:block group-data-popup-open:block" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        placement="bottom-end"
        sideOffset={4}
        popupClassName="inline-flex flex-col rounded-xl p-0"
      >
        <div className="p-1">
          {roleList.map(role => (
            <DropdownMenuItem
              key={role}
              className="h-auto items-start gap-2 rounded-lg px-3 py-2"
              onClick={() => handleUpdateMemberRole(role)}
            >
              {!member.custom_role_id && role === member.role
                ? <span aria-hidden className="mt-[2px] i-ri-check-line h-4 w-4 shrink-0 text-text-accent" />
                : <span aria-hidden className="mt-[2px] h-4 w-4 shrink-0" />}
              <div>
                <div className="system-sm-semibold whitespace-nowrap text-text-secondary">{t(roleI18nKeyMap[role].label, { ns: 'common' })}</div>
                <div className="system-xs-regular whitespace-nowrap text-text-tertiary">{t(roleI18nKeyMap[role].tip, { ns: 'common' })}</div>
              </div>
            </DropdownMenuItem>
          ))}
          {customRoles.length > 0 && (
            <>
              <div className="px-3 pt-2 pb-1 system-xs-medium-uppercase text-text-tertiary">
                {t('members.customRolesSection', { ns: 'common' })}
              </div>
              {customRoles.map(role => (
                <DropdownMenuItem
                  key={role.id}
                  className="h-auto items-start gap-2 rounded-lg px-3 py-2"
                  onClick={() => handleUpdateMemberRole(role.id)}
                >
                  {member.custom_role_id === role.id
                    ? <span aria-hidden className="mt-[2px] i-ri-check-line h-4 w-4 shrink-0 text-text-accent" />
                    : <span aria-hidden className="mt-[2px] h-4 w-4 shrink-0" />}
                  <div>
                    <div className="system-sm-semibold whitespace-nowrap text-text-secondary">{role.name}</div>
                    {role.description && (
                      <div className="system-xs-regular whitespace-nowrap text-text-tertiary">{role.description}</div>
                    )}
                  </div>
                </DropdownMenuItem>
              ))}
            </>
          )}
        </div>
        {canRemoveMember && (
          <>
            <DropdownMenuSeparator className="my-0" />
            <div className="p-1">
              <DropdownMenuItem
                className="h-auto items-start gap-2 rounded-lg px-3 py-2"
                onClick={handleDeleteMemberOrCancelInvitation}
              >
                <span aria-hidden className="mt-[2px] h-4 w-4 shrink-0" />
                <div>
                  <div className="system-sm-semibold whitespace-nowrap text-text-secondary">{t('members.removeFromTeam', { ns: 'common' })}</div>
                  <div className="system-xs-regular whitespace-nowrap text-text-tertiary">{t('members.removeFromTeamTip', { ns: 'common' })}</div>
                </div>
              </DropdownMenuItem>
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
export default memo(Operation)
