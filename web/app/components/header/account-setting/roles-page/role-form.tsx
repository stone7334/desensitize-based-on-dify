'use client'
import type { CustomRoleItem, MenuItem } from '@/service/use-custom-roles'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { FieldControl, FieldError, FieldLabel, FieldRoot } from '@langgenius/dify-ui/field'
import { Form } from '@langgenius/dify-ui/form'
import { toast } from '@langgenius/dify-ui/toast'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ALL_SETTINGS_BUTTON_KEYS, SETTINGS_BUTTON_GROUPS } from '@/constants/settings-button-permissions'
import { useCreateCustomRole, useUpdateCustomRole } from '@/service/use-custom-roles'
import { CROSS_DATASET_MENU_KEY, MENU_LABEL_KEY } from './menu-labels'

type FormValues = { name: string, description: string }

type RoleFormModalProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  menuRegistry: MenuItem[]
} & ({
  mode: 'create'
} | {
  mode: 'edit'
  role: CustomRoleItem
})

const RoleFormModal = ({ open, onOpenChange, menuRegistry, ...rest }: RoleFormModalProps) => {
  const { t } = useTranslation()
  const editingRole = rest.mode === 'edit' ? rest.role : null
  const [selectedMenus, setSelectedMenus] = useState<string[]>(
    (editingRole?.menus ?? []).filter(key => key !== CROSS_DATASET_MENU_KEY),
  )
  // Standalone capability stored inside ``menus`` on the backend but rendered
  // as its own checkbox below the menu grid (never as a menu entry).
  const [crossDatasetView, setCrossDatasetView] = useState(
    editingRole?.menus.includes(CROSS_DATASET_MENU_KEY) ?? false,
  )
  const [selectedButtons, setSelectedButtons] = useState<string[]>(editingRole?.buttons ?? [])
  const [activeButtonGroup, setActiveButtonGroup] = useState(() => {
    const index = SETTINGS_BUTTON_GROUPS.findIndex(group =>
      group.items.some(item => editingRole?.buttons?.includes(item.key)),
    )
    return index >= 0 ? index : 0
  })
  const createMutation = useCreateCustomRole()
  const updateMutation = useUpdateCustomRole()
  const isSaving = createMutation.isPending || updateMutation.isPending
  const nameLabel = t('customRole.name', { ns: 'common' })
  const currentButtonGroup = SETTINGS_BUTTON_GROUPS[activeButtonGroup]

  const toggleMenu = (key: string) => {
    setSelectedMenus(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  }

  const toggleButton = (key: string) => {
    setSelectedButtons(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  }

  const handleSubmit = (values: FormValues) => {
    if (!selectedMenus.length) {
      toast.error(t('customRole.menuRequired', { ns: 'common' }))
      return
    }
    const menus = crossDatasetView ? [...selectedMenus, CROSS_DATASET_MENU_KEY] : selectedMenus
    const body = { name: values.name, description: values.description || null, menus, buttons: selectedButtons }
    const onSuccess = () => {
      toast.success(t(editingRole ? 'customRole.updateSuccess' : 'customRole.createSuccess', { ns: 'common' }))
      onOpenChange(false)
    }
    if (editingRole)
      updateMutation.mutate({ roleId: editingRole.id, body }, { onSuccess })
    else
      createMutation.mutate(body, { onSuccess })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} disablePointerDismissal>
      <DialogContent
        backdropProps={{ forceRender: true }}
        className="max-h-[calc(100vh-2rem)] min-h-[360px] w-[1080px] max-w-[calc(100vw-2rem)] min-w-[560px] resize overflow-y-auto border-none p-8 pb-6 text-left"
      >
        <DialogCloseButton />
        <DialogTitle className="mb-2 pr-8 text-xl font-semibold text-text-primary">
          {editingRole
            ? t('customRole.edit', { ns: 'common' })
            : t('customRole.create', { ns: 'common' })}
        </DialogTitle>
        <Form<FormValues> className="grid gap-4 pt-2" onFormSubmit={handleSubmit}>
          <FieldRoot name="name">
            <FieldLabel>{nameLabel}</FieldLabel>
            <FieldControl
              required
              maxLength={64}
              defaultValue={editingRole?.name || ''}
              placeholder={t('customRole.namePlaceholder', { ns: 'common' }) || ''}
            />
            <FieldError match="valueMissing">{t('errorMsg.fieldRequired', { ns: 'common', field: nameLabel })}</FieldError>
          </FieldRoot>
          <FieldRoot name="description">
            <FieldLabel>{t('customRole.description', { ns: 'common' })}</FieldLabel>
            <FieldControl
              maxLength={255}
              defaultValue={editingRole?.description || ''}
              placeholder={t('customRole.descriptionPlaceholder', { ns: 'common' }) || ''}
            />
          </FieldRoot>

          <div>
            <div className="system-sm-medium text-text-secondary">{t('customRole.menuSection', { ns: 'common' })}</div>
            <div className="mt-1 system-xs-regular text-text-tertiary">{t('customRole.menuSectionTip', { ns: 'common' })}</div>
            <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 rounded-xl border border-components-panel-border bg-components-input-bg-normal p-3">
              {menuRegistry.filter(menu => menu.key !== CROSS_DATASET_MENU_KEY).map((menu) => {
                const label = t(MENU_LABEL_KEY[menu.key as keyof typeof MENU_LABEL_KEY] ?? menu.key, { ns: 'common' })
                return (
                  <label
                    key={menu.key}
                    className="flex cursor-pointer items-center gap-2 rounded-lg py-1 system-sm-regular text-text-secondary"
                  >
                    <Checkbox
                      checked={selectedMenus.includes(menu.key)}
                      onCheckedChange={() => toggleMenu(menu.key)}
                      aria-label={`${label} (${menu.key})`}
                    />
                    <span className="flex items-center gap-1">
                      <span>{label}</span>
                      <span className="system-xs-regular text-text-tertiary">{`(${menu.key})`}</span>
                    </span>
                  </label>
                )
              })}
            </div>
          </div>

          {/* Standalone capability row: cross-dataset masked-file viewing.
              Deliberately NOT a menu-grid entry — kept directly visible and
              toggleable at the bottom of the config area. */}
          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-components-panel-border bg-components-input-bg-normal px-3 py-2.5 system-sm-regular text-text-secondary">
            <Checkbox
              checked={crossDatasetView}
              onCheckedChange={() => setCrossDatasetView(prev => !prev)}
              aria-label={`${t(MENU_LABEL_KEY.cross_dataset_view, { ns: 'common' })} (${CROSS_DATASET_MENU_KEY})`}
            />
            <span className="flex items-center gap-1">
              <span>{t(MENU_LABEL_KEY.cross_dataset_view, { ns: 'common' })}</span>
              <span className="system-xs-regular text-text-tertiary">{`(${CROSS_DATASET_MENU_KEY})`}</span>
            </span>
          </label>

          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="system-sm-medium text-text-secondary">{t('customRole.buttonsSection', { ns: 'common' })}</div>
              <div className="flex items-center gap-2">
                <div className="system-xs-regular text-text-tertiary">
                  {t('customRole.buttonsSelected', { ns: 'common', selected: selectedButtons.length, total: ALL_SETTINGS_BUTTON_KEYS.length })}
                </div>
                <Button
                  variant="ghost-accent"
                  size="small"
                  onClick={() => setSelectedButtons([...ALL_SETTINGS_BUTTON_KEYS])}
                >
                  {t('customRole.btnSelectAll', { ns: 'common' })}
                </Button>
                <Button
                  variant="ghost-accent"
                  size="small"
                  onClick={() => setSelectedButtons([])}
                >
                  {t('customRole.btnClearAll', { ns: 'common' })}
                </Button>
              </div>
            </div>
            <div className="mt-1 system-xs-regular text-text-tertiary">{t('customRole.buttonsSectionTip', { ns: 'common' })}</div>
            <div className="mt-2 rounded-xl border border-components-panel-border bg-components-input-bg-normal p-3">
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label={t('customRole.buttonsSection', { ns: 'common' })}>
                {SETTINGS_BUTTON_GROUPS.map((group, index) => (
                  <button
                    key={group.key}
                    type="button"
                    role="tab"
                    aria-selected={index === activeButtonGroup}
                    className={index === activeButtonGroup
                      ? 'rounded-lg border border-text-accent bg-state-base-hover px-2 py-1 system-xs-medium text-text-accent'
                      : 'rounded-lg border border-divider-regular bg-components-panel-bg-blur px-2 py-1 system-xs-medium text-text-secondary hover:bg-state-base-hover'}
                    onClick={() => setActiveButtonGroup(index)}
                  >
                    {t(group.labelKey, { ns: 'common' })}
                  </button>
                ))}
              </div>
              <div className="mt-3 flex items-center justify-between gap-2 border-t border-divider-subtle pt-3">
                <div className="system-sm-medium text-text-secondary">
                  {t(currentButtonGroup.labelKey, { ns: 'common' })}
                </div>
                <div className="system-xs-regular text-text-tertiary">
                  {t('customRole.buttonsSelected', {
                    ns: 'common',
                    selected: currentButtonGroup.items.filter(item => selectedButtons.includes(item.key)).length,
                    total: currentButtonGroup.items.length,
                  })}
                </div>
              </div>
              <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1">
                {currentButtonGroup.items.map(item => (
                  <label
                    key={item.key}
                    className="flex cursor-pointer items-start gap-2 rounded-lg py-1 system-sm-regular text-text-secondary"
                  >
                    <Checkbox
                      checked={selectedButtons.includes(item.key)}
                      onCheckedChange={() => toggleButton(item.key)}
                      aria-label={t(item.labelKey, { ns: 'common' })}
                    />
                    <span className="flex flex-wrap items-center gap-1">
                      {t(item.labelKey, { ns: 'common' })}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          <div className="mt-2 flex items-center justify-end gap-2">
            <Button type="button" onClick={() => onOpenChange(false)}>
              {t('operation.cancel', { ns: 'common' })}
            </Button>
            <Button type="submit" variant="primary" disabled={isSaving}>
              {t('operation.save', { ns: 'common' })}
            </Button>
          </div>
        </Form>
      </DialogContent>
    </Dialog>
  )
}

export default RoleFormModal
