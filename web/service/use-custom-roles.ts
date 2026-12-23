import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
// eslint-disable-next-line no-restricted-imports
import { del, get, post, put } from './base'

const NAME_SPACE = 'custom-roles'

export type CustomRoleItem = {
  id: string
  name: string
  description: string | null
  menus: string[]
  buttons: string[]
  created_at: number
}

export type MenuItem = {
  key: string
  min_role: string
}

export type ButtonRegistryItem = {
  key: string
  group: string
}

export type CustomRoleListResponse = {
  data: CustomRoleItem[]
  menu_registry: MenuItem[]
  button_registry: ButtonRegistryItem[]
}

export type CustomRoleActionResponse = { result: string }

export const customRoleQueryKeys = {
  list: [NAME_SPACE, 'list'] as const,
}

export const useCustomRoles = () => {
  return useQuery<CustomRoleListResponse>({
    queryKey: customRoleQueryKeys.list,
    queryFn: () => get<CustomRoleListResponse>('/workspaces/current/custom-roles'),
  })
}

export const useCreateCustomRole = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: [NAME_SPACE, 'create'],
    mutationFn: (body: { name: string, description?: string | null, menus: string[], buttons?: string[] }) => {
      return post<CustomRoleItem>('/workspaces/current/custom-roles', { body })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: customRoleQueryKeys.list })
    },
  })
}

export const useUpdateCustomRole = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: [NAME_SPACE, 'update'],
    mutationFn: ({ roleId, body }: { roleId: string, body: { name?: string, description?: string | null, menus?: string[], buttons?: string[] } }) => {
      return put<CustomRoleItem>(`/workspaces/current/custom-roles/${roleId}`, { body })
    },
    onSuccess: () => {
      // Members' derived roles may change with the menu set.
      queryClient.invalidateQueries({ queryKey: customRoleQueryKeys.list })
      queryClient.invalidateQueries({ queryKey: ['common', 'members'] })
      queryClient.invalidateQueries({ queryKey: ['common', 'current-workspace'] })
    },
  })
}

export const useDeleteCustomRole = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: [NAME_SPACE, 'delete'],
    mutationFn: (roleId: string) => {
      return del<CustomRoleActionResponse>(`/workspaces/current/custom-roles/${roleId}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: customRoleQueryKeys.list })
      queryClient.invalidateQueries({ queryKey: ['common', 'members'] })
      queryClient.invalidateQueries({ queryKey: ['common', 'current-workspace'] })
    },
  })
}
