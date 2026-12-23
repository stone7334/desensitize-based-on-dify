'use client'
import type { CustomRoleItem } from '@/service/use-custom-roles'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { toast } from '@langgenius/dify-ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppContext } from '@/context/app-context'
import { useCustomRoles, useDeleteCustomRole } from '@/service/use-custom-roles'
import { MENU_LABEL_KEY } from './menu-labels'
import RoleFormModal from './role-form'

const RolesPage = () => {
  const { t } = useTranslation()
  const { isCurrentWorkspaceManager } = useAppContext()
  const { data } = useCustomRoles()
  const deleteMutation = useDeleteCustomRole()
  const [formOpen, setFormOpen] = useState(false)
  const [editingRole, setEditingRole] = useState<CustomRoleItem | null>(null)
  const [deletingRole, setDeletingRole] = useState<CustomRoleItem | null>(null)

  const roles = data?.data ?? []
  const menuRegistry = data?.menu_registry ?? []

  const openCreate = () => {
    setEditingRole(null)
    setFormOpen(true)
  }
  const openEdit = (role: CustomRoleItem) => {
    setEditingRole(role)
    setFormOpen(true)
  }
  const handleDelete = () => {
    if (!deletingRole)
      return
    deleteMutation.mutate(deletingRole.id, {
      onSuccess: () => {
        toast.success(t('customRole.deleteSuccess', { ns: 'common' }))
        setDeletingRole(null)
      },
    })
  }

  return (
    <div className="flex flex-col">
      <div className="mb-2 flex items-center justify-between">
        <div className="system-xs-regular text-text-tertiary">{t('customRole.menuSectionTip', { ns: 'common' })}</div>
        {isCurrentWorkspaceManager && (
          <Button variant="primary" size="small" onClick={openCreate}>
            <span aria-hidden className="mr-1 i-ri-add-line size-4" />
            {t('customRole.create', { ns: 'common' })}
          </Button>
        )}
      </div>
      {roles.length === 0
        ? (
            <div className="flex flex-col items-center rounded-xl border border-divider-subtle py-10">
              <div className="system-sm-medium text-text-secondary">{t('customRole.empty', { ns: 'common' })}</div>
              <div className="mt-1 system-xs-regular text-text-tertiary">{t('customRole.emptyTip', { ns: 'common' })}</div>
            </div>
          )
        : (
            <div>
              <div className="flex min-w-[480px] items-center border-b border-divider-regular py-[7px]">
                <div className="grow px-3 system-xs-medium-uppercase text-text-tertiary">{t('customRole.name', { ns: 'common' })}</div>
                <div className="w-[140px] shrink-0 px-3 system-xs-medium-uppercase text-text-tertiary">{t('customRole.menuSection', { ns: 'common' })}</div>
                {isCurrentWorkspaceManager && <div className="w-[88px] shrink-0 px-3 system-xs-medium-uppercase text-text-tertiary">{t('operation.settings', { ns: 'common' })}</div>}
              </div>
              <div className="relative min-w-[480px]">
                {roles.map(role => (
                  <div key={role.id} className="flex border-b border-divider-subtle">
                    <div className="flex grow flex-col justify-center px-3 py-2">
                      <div className="system-sm-medium text-text-secondary">{role.name}</div>
                      {role.description && <div className="mt-0.5 system-xs-regular text-text-tertiary">{role.description}</div>}
                    </div>
                    <div className="flex w-[140px] shrink-0 items-center px-3">
                      <Tooltip>
                        <TooltipTrigger
                          render={(
                            <span className="cursor-default system-sm-regular text-text-secondary">
                              {t('customRole.menusCount', { ns: 'common', count: role.menus.length })}
                            </span>
                          )}
                        />
                        <TooltipContent>
                          {role.menus.map(menu => `${t(MENU_LABEL_KEY[menu as keyof typeof MENU_LABEL_KEY] ?? menu, { ns: 'common' })} (${menu})`).join(' / ')}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                    {isCurrentWorkspaceManager && (
                      <div className="flex w-[88px] shrink-0 items-center gap-1 px-3">
                        <Button
                          variant="tertiary"
                          size="small"
                          aria-label={t('operation.edit', { ns: 'common' })}
                          onClick={() => openEdit(role)}
                        >
                          <span aria-hidden className="i-ri-pencil-line size-4" />
                        </Button>
                        <Button
                          variant="tertiary"
                          size="small"
                          aria-label={t('operation.delete', { ns: 'common' })}
                          onClick={() => setDeletingRole(role)}
                        >
                          <span aria-hidden className="i-ri-delete-bin-line size-4 text-text-tertiary" />
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
      {formOpen && (
        <RoleFormModal
          open={formOpen}
          onOpenChange={setFormOpen}
          menuRegistry={menuRegistry}
          {...(editingRole ? { mode: 'edit' as const, role: editingRole } : { mode: 'create' as const })}
        />
      )}
      {deletingRole && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open)
              setDeletingRole(null)
          }}
        >
          <DialogContent className="w-[420px] border-none p-8 text-left">
            <DialogTitle className="text-lg font-semibold text-text-primary">
              {t('customRole.deleteConfirmTitle', { ns: 'common' })}
            </DialogTitle>
            <div className="mt-2 system-sm-regular text-text-secondary">
              {t('customRole.deleteConfirmContent', { ns: 'common', name: deletingRole.name })}
            </div>
            <div className="mt-6 flex items-center justify-end gap-2">
              <Button onClick={() => setDeletingRole(null)}>
                {t('operation.cancel', { ns: 'common' })}
              </Button>
              <Button variant="primary" disabled={deleteMutation.isPending} onClick={handleDelete}>
                {t('operation.delete', { ns: 'common' })}
              </Button>
            </div>
            <DialogCloseButton />
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

export default RolesPage
