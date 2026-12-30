// Reuses existing nav translations across all locales; falls back to the raw key.
export const MENU_LABEL_KEY = {
  explore: 'menus.explore',
  apps: 'menus.apps',
  dataset_dashboard: 'datasetMenus.dashboard',
  datasets: 'menus.datasets',
  document_manage: 'datasetMenus.documentUploadManage',
  upload_detection: 'menus.uploadDetection',
  local_doc_detection: 'datasetMenus.localDocDetection',
  offline_detection: 'datasetMenus.offlineDocDetection',
  file_masking: 'datasetMenus.docMasking',
  tools: 'menus.tools',
  plugins: 'menus.plugins',
  members: 'settings.members',
  settings: 'userProfile.settings',
  dataset_settings: 'customRole.menuDatasetSettings',
  // Pseudo-menu capability (no nav entry): cross-dataset masked-file viewing.
  cross_dataset_view: 'customRole.menuCrossDatasetView',
} as const

// The capability key is stored inside the role's ``menus`` JSON by the backend,
// but the UI renders it as a standalone checkbox below the menu grid instead
// of a menu entry.
export const CROSS_DATASET_MENU_KEY = 'cross_dataset_view'
