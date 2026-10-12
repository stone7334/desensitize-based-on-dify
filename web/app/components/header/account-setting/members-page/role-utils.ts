// A role selector value is either a built-in role key or a custom role id (uuid).
export const isBuiltinRoleKey = (value: string): value is 'normal' | 'editor' | 'admin' | 'dataset_operator' =>
  value === 'normal' || value === 'editor' || value === 'admin' || value === 'dataset_operator'
