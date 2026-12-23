// Settings-page button permissions. Keys must mirror BUTTON_REGISTRY in
// api/services/custom_role_service.py (order and grouping drive the role form).
export const SETTINGS_BUTTON_GROUPS = [
  {
    key: 'base_params',
    labelKey: 'customRole.btnGroup_base_params',
    items: [
      { key: 'base_params.save', labelKey: 'customRole.btn_base_params_save' },
    ],
  },
  {
    key: 'mp_scope',
    labelKey: 'customRole.btnGroup_mp_scope',
    items: [
      { key: 'mp.select_all', labelKey: 'customRole.btn_mp_select_all' },
      { key: 'mp.clear_all', labelKey: 'customRole.btn_mp_clear_all' },
      { key: 'mp.expand_all', labelKey: 'customRole.btn_mp_expand_all' },
      { key: 'mp.collapse_all', labelKey: 'customRole.btn_mp_collapse_all' },
      { key: 'mp.preview_prompt', labelKey: 'customRole.btn_mp_preview_prompt' },
      { key: 'mp.load_snapshot', labelKey: 'customRole.btn_mp_load_snapshot' },
      { key: 'mp.save_snapshot', labelKey: 'customRole.btn_mp_save_snapshot' },
      { key: 'mp.delete_snapshot', labelKey: 'customRole.btn_mp_delete_snapshot' },
      { key: 'mp.save_apply', labelKey: 'customRole.btn_mp_save_apply' },
      { key: 'mp.add_type', labelKey: 'customRole.btn_mp_add_type' },
      { key: 'mp.edit_type', labelKey: 'customRole.btn_mp_edit_type' },
      { key: 'mp.delete_type', labelKey: 'customRole.btn_mp_delete_type' },
      { key: 'mp.edit_level', labelKey: 'customRole.btn_mp_edit_level' },
      { key: 'mp.edit_static_tip', labelKey: 'customRole.btn_mp_edit_static_tip' },
      { key: 'mp.save_static_section', labelKey: 'customRole.btn_mp_save_static_section' },
    ],
  },
  {
    key: 'text_detection',
    labelKey: 'customRole.btnGroup_text_detection',
    items: [
      { key: 'text.save_detection_model', labelKey: 'customRole.btn_text_save_detection_model' },
      { key: 'text.save_ollama_timeout', labelKey: 'customRole.btn_text_save_ollama_timeout' },
      { key: 'text.add_regex_rule', labelKey: 'customRole.btn_text_add_regex_rule' },
      { key: 'text.save_regex_rule', labelKey: 'customRole.btn_text_save_regex_rule' },
      { key: 'text.edit_regex_rule', labelKey: 'customRole.btn_text_edit_regex_rule' },
      { key: 'text.delete_regex_rule', labelKey: 'customRole.btn_text_delete_regex_rule' },
      { key: 'text.save_mask_style', labelKey: 'customRole.btn_text_save_mask_style' },
    ],
  },
  {
    key: 'image_detection',
    labelKey: 'customRole.btnGroup_image_detection',
    items: [
      { key: 'image.save_settings', labelKey: 'customRole.btn_image_save_settings' },
      { key: 'image.save_engine', labelKey: 'customRole.btn_image_save_engine' },
      { key: 'image.reset_vl_prompt', labelKey: 'customRole.btn_image_reset_vl_prompt' },
      { key: 'image.save_vl_prompt', labelKey: 'customRole.btn_image_save_vl_prompt' },
      { key: 'image.save_ocr_batch', labelKey: 'customRole.btn_image_save_ocr_batch' },
    ],
  },
  {
    key: 'xlsx_segment',
    labelKey: 'customRole.btnGroup_xlsx_segment',
    items: [
      { key: 'xlsx.save_row_limit', labelKey: 'customRole.btn_xlsx_save_row_limit' },
      { key: 'xlsx.save_row_level', labelKey: 'customRole.btn_xlsx_save_row_level' },
      { key: 'xlsx.save_cell_fallback', labelKey: 'customRole.btn_xlsx_save_cell_fallback' },
      { key: 'xlsx.save_output', labelKey: 'customRole.btn_xlsx_save_output' },
    ],
  },
  {
    key: 'wordpdf_segment',
    labelKey: 'customRole.btnGroup_wordpdf_segment',
    items: [
      { key: 'wordpdf.save', labelKey: 'customRole.btn_wordpdf_save' },
    ],
  },
  {
    key: 'face_detection',
    labelKey: 'customRole.btnGroup_face_detection',
    items: [
      { key: 'face.save_settings', labelKey: 'customRole.btn_face_save_settings' },
      { key: 'face.save_model', labelKey: 'customRole.btn_face_save_model' },
    ],
  },
  {
    key: 'audio_detection',
    labelKey: 'customRole.btnGroup_audio_detection',
    items: [
      { key: 'audio.save_asr', labelKey: 'customRole.btn_audio_save_asr' },
      { key: 'audio.save_model', labelKey: 'customRole.btn_audio_save_model' },
      { key: 'audio.save_strategy', labelKey: 'customRole.btn_audio_save_strategy' },
      { key: 'audio.save_sound', labelKey: 'customRole.btn_audio_save_sound' },
    ],
  },
  {
    key: 'video_detection',
    labelKey: 'customRole.btnGroup_video_detection',
    items: [
      { key: 'video.save_basic', labelKey: 'customRole.btn_video_save_basic' },
      { key: 'video.save_dedup', labelKey: 'customRole.btn_video_save_dedup' },
      { key: 'video.save_refine', labelKey: 'customRole.btn_video_save_refine' },
      { key: 'video.save_mask', labelKey: 'customRole.btn_video_save_mask' },
      { key: 'video.save_ocr_batch', labelKey: 'customRole.btn_video_save_ocr_batch' },
    ],
  },
  {
    key: 'storage',
    labelKey: 'customRole.btnGroup_storage',
    items: [
      { key: 'storage.save', labelKey: 'customRole.btn_storage_save' },
    ],
  },
] as const

export type SettingsButtonGroupKey = typeof SETTINGS_BUTTON_GROUPS[number]['key']
export type SettingsButtonKey = typeof SETTINGS_BUTTON_GROUPS[number]['items'][number]['key']

export const ALL_SETTINGS_BUTTON_KEYS: string[] = SETTINGS_BUTTON_GROUPS.flatMap(group =>
  group.items.map(item => item.key),
)
