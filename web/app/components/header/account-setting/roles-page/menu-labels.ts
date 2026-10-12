// Reuses existing nav translations across all locales; falls back to the raw key.
export const MENU_LABEL_KEY = {
  explore: 'menus.explore',
  apps: 'menus.apps',
  dataset_dashboard: 'datasetMenus.dashboard',
  datasets: 'menus.datasets',
  upload_detection: 'menus.uploadDetection',
  file_masking: 'menus.fileMasking',
  tools: 'menus.tools',
  plugins: 'menus.plugins',
  members: 'settings.members',
} as const
