'use client'
import { cn } from '@langgenius/dify-ui/cn'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@langgenius/dify-ui/popover'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useProviderContext } from '@/context/provider-context'
import { useCustomRoles } from '@/service/use-custom-roles'
import { isBuiltinRoleKey } from '../role-utils'

const roleI18nKeyMap = {
  normal: 'members.normal',
  editor: 'members.editor',
  admin: 'members.admin',
  dataset_operator: 'members.datasetOperator',
} as const

export type RoleKey = keyof typeof roleI18nKeyMap

type OptionItemProps = {
  label: string
  tip: string
  selected: boolean
  onClick: () => void
}

const OptionItem = ({ label, tip, selected, onClick }: OptionItemProps) => (
  <button
    type="button"
    aria-pressed={selected}
    className="w-full cursor-pointer rounded-lg border-none bg-transparent p-2 text-left hover:bg-state-base-hover"
    onClick={onClick}
  >
    <div className="relative pl-5">
      <div className="text-sm/5 text-text-secondary">{label}</div>
      {tip && <div className="text-xs leading-[18px] text-text-tertiary">{tip}</div>}
      {selected && (
        <div
          aria-hidden="true"
          className="absolute top-0.5 left-0 i-custom-vender-line-general-check size-4 text-text-accent"
        />
      )}
    </div>
  </button>
)

type RoleSelectorProps = {
  value: string
  onChange: (role: string) => void
}

const RoleSelector = ({ value, onChange }: RoleSelectorProps) => {
  const { t } = useTranslation()
  const { datasetOperatorEnabled } = useProviderContext()
  const { data: customRolesData } = useCustomRoles()
  const [open, setOpen] = React.useState(false)
  const customRoles = customRolesData?.data ?? []
  const selectedLabel = isBuiltinRoleKey(value)
    ? t(roleI18nKeyMap[value], { ns: 'common' })
    : (customRoles.find(role => role.id === value)?.name ?? value)

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
    >
      <PopoverTrigger
        data-testid="role-selector-trigger"
        className={cn(
          'flex w-full cursor-pointer items-center rounded-lg bg-components-input-bg-normal px-3 py-2 hover:bg-state-base-hover',
          open && 'bg-state-base-hover',
        )}
      >
        <div className="mr-2 grow text-sm/5 text-text-primary">{t('members.invitedAsRole', { ns: 'common', role: selectedLabel })}</div>
        <div className="i-ri-arrow-down-s-line size-4 shrink-0 text-text-secondary" />
      </PopoverTrigger>
      <PopoverContent
        placement="bottom-start"
        sideOffset={4}
        popupClassName="w-[336px] rounded-lg border-[0.5px] border-components-panel-border bg-components-panel-bg shadow-lg"
      >
        <div className="p-1">
          <OptionItem
            label={t('members.normal', { ns: 'common' })}
            tip={t('members.normalTip', { ns: 'common' })}
            selected={value === 'normal'}
            onClick={() => {
              onChange('normal')
              setOpen(false)
            }}
          />
          <OptionItem
            label={t('members.editor', { ns: 'common' })}
            tip={t('members.editorTip', { ns: 'common' })}
            selected={value === 'editor'}
            onClick={() => {
              onChange('editor')
              setOpen(false)
            }}
          />
          <OptionItem
            label={t('members.admin', { ns: 'common' })}
            tip={t('members.adminTip', { ns: 'common' })}
            selected={value === 'admin'}
            onClick={() => {
              onChange('admin')
              setOpen(false)
            }}
          />
          {datasetOperatorEnabled && (
            <OptionItem
              label={t('members.datasetOperator', { ns: 'common' })}
              tip={t('members.datasetOperatorTip', { ns: 'common' })}
              selected={value === 'dataset_operator'}
              onClick={() => {
                onChange('dataset_operator')
                setOpen(false)
              }}
            />
          )}
          {customRoles.length > 0 && (
            <>
              <div className="px-2 pt-2 pb-1 system-xs-medium-uppercase text-text-tertiary">
                {t('members.customRolesSection', { ns: 'common' })}
              </div>
              {customRoles.map(role => (
                <OptionItem
                  key={role.id}
                  label={role.name}
                  tip={role.description ?? ''}
                  selected={value === role.id}
                  onClick={() => {
                    onChange(role.id)
                    setOpen(false)
                  }}
                />
              ))}
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export default RoleSelector
