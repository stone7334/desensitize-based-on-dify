'use client'
import type { SettingsButtonKey } from '@/constants/settings-button-permissions'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppContext } from '@/context/app-context'

/**
 * Guard settings-page buttons against the current role's ``buttons`` grants.
 * Unauthorized clicks are intercepted and show "当前角色无权限".
 */
export const useButtonPermission = () => {
  const { accessibleButtons } = useAppContext()
  const { t } = useTranslation()

  const guardButton = useCallback((
    key: SettingsButtonKey,
    event?: { preventDefault?: () => void, stopPropagation?: () => void },
  ) => {
    if (accessibleButtons.includes(key))
      return true
    event?.preventDefault?.()
    event?.stopPropagation?.()
    toast.error(t('customRole.noPermission', { ns: 'common' }))
    return false
  }, [accessibleButtons, t])

  return { accessibleButtons, guardButton }
}
