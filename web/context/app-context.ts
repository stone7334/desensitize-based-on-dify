'use client'

import type { ICurrentWorkspace, LangGeniusVersionResponse, UserProfileResponse } from '@/models/common'
import { noop } from 'es-toolkit/function'
import { createContext, useContext, useContextSelector } from 'use-context-selector'
import { ALL_SETTINGS_BUTTON_KEYS } from '@/constants/settings-button-permissions'

export type AppContextValue = {
  userProfile: UserProfileResponse
  mutateUserProfile: VoidFunction
  currentWorkspace: ICurrentWorkspace
  isCurrentWorkspaceManager: boolean
  isCurrentWorkspaceOwner: boolean
  isCurrentWorkspaceEditor: boolean
  isCurrentWorkspaceDatasetOperator: boolean
  accessibleMenus: string[]
  accessibleButtons: string[]
  mutateCurrentWorkspace: VoidFunction
  langGeniusVersionInfo: LangGeniusVersionResponse
  useSelector: typeof useSelector
  isLoadingCurrentWorkspace: boolean
  isValidatingCurrentWorkspace: boolean
}

export const userProfilePlaceholder = {
  id: '',
  name: '',
  email: '',
  avatar: '',
  avatar_url: '',
  is_password_set: false,
}

export const initialLangGeniusVersionInfo = {
  current_env: '',
  current_version: '',
  latest_version: '',
  release_date: '',
  release_notes: '',
  version: '',
  can_auto_update: false,
}

export const initialWorkspaceInfo: ICurrentWorkspace = {
  id: '',
  name: '',
  plan: '',
  status: '',
  created_at: 0,
  role: 'normal',
  providers: [],
  trial_credits: 200,
  trial_credits_used: 0,
  next_credit_reset_date: 0,
}

// Console menu keys. Must mirror MENU_MIN_ROLE in api/services/custom_role_service.py.
export const CONSOLE_MENU_KEYS = [
  'explore',
  'apps',
  'dataset_dashboard',
  'datasets',
  'document_manage',
  'upload_detection',
  'local_doc_detection',
  'file_masking',
  'tools',
  'plugins',
  'members',
  'settings',
  'dataset_settings',
] as const

/**
 * Fallback menu set derived from the built-in role, reproducing the legacy
 * header behaviour. Used when the backend hasn't returned `accessible_menus`
 * (e.g. stale API response) so visibility never silently widens/narrows.
 */
export const getBuiltinMenusByRole = (role: ICurrentWorkspace['role']): string[] => {
  if (role === 'owner' || role === 'admin')
    return [...CONSOLE_MENU_KEYS]
  if (role === 'editor')
    return CONSOLE_MENU_KEYS.filter(key => key !== 'members')
  if (role === 'dataset_operator')
    return ['dataset_dashboard', 'datasets', 'document_manage', 'upload_detection', 'local_doc_detection', 'file_masking', 'plugins', 'settings', 'dataset_settings']
  // normal
  return CONSOLE_MENU_KEYS.filter(key => !['datasets', 'members'].includes(key))
}

export const AppContext = createContext<AppContextValue>({
  userProfile: userProfilePlaceholder,
  currentWorkspace: initialWorkspaceInfo,
  isCurrentWorkspaceManager: false,
  isCurrentWorkspaceOwner: false,
  isCurrentWorkspaceEditor: false,
  isCurrentWorkspaceDatasetOperator: false,
  accessibleMenus: [],
  accessibleButtons: ALL_SETTINGS_BUTTON_KEYS,
  mutateUserProfile: noop,
  mutateCurrentWorkspace: noop,
  langGeniusVersionInfo: initialLangGeniusVersionInfo,
  useSelector,
  isLoadingCurrentWorkspace: false,
  isValidatingCurrentWorkspace: false,
})

export function useSelector<T>(selector: (value: AppContextValue) => T): T {
  return useContextSelector(AppContext, selector)
}

export const useAppContext = () => useContext(AppContext)
