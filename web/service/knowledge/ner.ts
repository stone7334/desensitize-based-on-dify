import Cookies from 'js-cookie'
import { API_PREFIX, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '@/config'
// eslint-disable-next-line no-restricted-imports -- NER endpoint has no generated contract yet
import { del, get, post, put } from '../base'

/**
 * Extract a human-readable message from a failed console API response.
 *
 * The request layer rejects with a bare Response object (no `.message`), and
 * some raner endpoints answer with `{"error": "..."}` instead of the usual
 * `{"message": "..."}` — re-read the body here so callers can surface the
 * real reason instead of a generic fallback.
 */
async function extractApiErrorMessage(err: unknown): Promise<string> {
  if (err instanceof Response) {
    try {
      const data = await err.clone().json() as { message?: string, error?: string }
      return data.message || data.error || ''
    }
    catch {
      return ''
    }
  }
  return (err as { message?: string } | null)?.message || ''
}

function withReadableError<T>(p: Promise<T>): Promise<T> {
  return p.catch(async (err) => {
    const msg = await extractApiErrorMessage(err)
    throw new Error(msg || (err instanceof Error ? err.message : 'Request failed'))
  })
}

export type NerFormattedTextResponse = {
  formatted_text: string
}

export function detectSensitiveInfo(text: string): Promise<NerFormattedTextResponse> {
  return post<NerFormattedTextResponse>('/inner/raner/ner', {
    body: { text, format: 'text' },
  })
}

export type DetectSaveResponse = {
  updated: number
  failed: number
  total: number
}

export type SensitiveRegexRule = {
  id: string
  name: string
  entity_type: string
  pattern: string
  priority: number
  enabled: boolean
  description: string | null
}

export type FetchSensitiveRegexRulesResponse = {
  rules: SensitiveRegexRule[]
  total: number
}

/* [2026-10-21 注释] detectAndSave — 前端无任何按钮调用，后端接口 detect-sensitive-save 同步阻塞且不走 Celery，
   与"检测并保存"按钮（走 Celery run_document_detection_task）功能重叠。暂注释，需要时放开即可。 */
/*
export function detectAndSave(datasetId: string, documentId: string): Promise<DetectSaveResponse> {
  return post<DetectSaveResponse>(
    `/datasets/${datasetId}/documents/${documentId}/segments/detect-sensitive-save`,
    { body: {} },
  )
}
*/

/**
 * Fetch all sensitive regex rules for management UI.
 */
export function fetchSensitiveRegexRules(): Promise<FetchSensitiveRegexRulesResponse> {
  return get<FetchSensitiveRegexRulesResponse>('/inner/raner/sensitive-regex-rules')
}

export type CreateSensitiveRegexRuleRequest = {
  name: string
  entity_type: string
  pattern: string
  priority?: number
  enabled?: boolean
  description?: string
}

export function createSensitiveRegexRule(data: CreateSensitiveRegexRuleRequest): Promise<SensitiveRegexRule> {
  return post<SensitiveRegexRule>('/inner/raner/sensitive-regex-rules', { body: data })
}

export type UpdateSensitiveRegexRuleRequest = Partial<CreateSensitiveRegexRuleRequest>

export function updateSensitiveRegexRule(id: string, data: UpdateSensitiveRegexRuleRequest): Promise<SensitiveRegexRule> {
  return put<SensitiveRegexRule>(`/inner/raner/sensitive-regex-rules/${id}`, { body: data })
}

export function deleteSensitiveRegexRule(id: string): Promise<void> {
  return del<void>(`/inner/raner/sensitive-regex-rules/${id}`)
}

export type FlattenedSensitiveEntity = {
  segment_id: string
  segment_position: number
  entity_index: number
  entity_text: string
  entity_type: string
  /** MemPrivacy stable taxonomy code (e.g. "P201"); null for RaNER/regex/legacy entities */
  code?: string | null
  start: number
  end: number
  prob?: number
  source?: string
  privacy_level?: string | null
  /** Set for image-detection entities (Qwen2-VL / PP-OCRv6) — the image they were found on */
  image_url?: string | null
  /** Normalised 0-1000 bbox for image-detection entities (same shape as SensitiveEntity.image_bbox) */
  image_bbox?: [number, number, number, number] | [number, number][] | null
  /** Per-character bboxes for OCR entities (same shape as SensitiveEntity.image_char_bboxes) */
  image_char_bboxes?: [number, number, number, number][] | null
}

export type FetchSensitiveEntitiesResponse = {
  entities: FlattenedSensitiveEntity[]
  total: number
}

export function fetchSensitiveEntities(datasetId: string, documentId: string): Promise<FetchSensitiveEntitiesResponse> {
  return get<FetchSensitiveEntitiesResponse>(
    `/datasets/${datasetId}/documents/${documentId}/segments/sensitive-entities`,
  )
}

export type CodeDictionaryEntry = {
  id: string
  code_type: string
  type_name: string
  code_level1: string
  code_level2: string | null
  code_name: string
  sort_order: number
}

export type FetchCodeDictionaryResponse = {
  entries: CodeDictionaryEntry[]
  total: number
}

export function fetchCodeDictionary(codeType = 'ranermodel'): Promise<FetchCodeDictionaryResponse> {
  return get<FetchCodeDictionaryResponse>(`/inner/raner/code-dictionary?code_type=${codeType}`)
}

export type FaceModelConfigResponse = {
  model_dir: string
  model_path: string
  exists: boolean
}

export function fetchFaceModelConfig(): Promise<FaceModelConfigResponse> {
  return get<FaceModelConfigResponse>('/inner/raner/face-model')
}

export type SavePIIDetectionModeRequest = {
  code_type: string
  code_name: string
}

export type SavePIIDetectionModeResponse = {
  code_type: string
  code_name: string
}

export function savePiIDetectionMode(data: SavePIIDetectionModeRequest): Promise<SavePIIDetectionModeResponse> {
  return post<SavePIIDetectionModeResponse>('/inner/raner/code-dictionary', { body: data })
}

// Ollama plugin request read timeout (seconds). The value is hard-coded in
// the installed Ollama plugin; saving patches the plugin files on the server.
export type OllamaTimeoutConfig = {
  timeout: number
  default: number
  min: number
  max: number
  plugin_available: boolean
}

export function fetchOllamaTimeout(): Promise<OllamaTimeoutConfig> {
  return withReadableError(get<OllamaTimeoutConfig>('/inner/raner/ollama-timeout'))
}

export function saveOllamaTimeout(timeout: number): Promise<{ timeout: number }> {
  return withReadableError(post<{ timeout: number }>('/inner/raner/ollama-timeout', {
    body: { timeout },
  }))
}

// ---------------------------------------------------------------------------
// Local RaNER model directories
//
// Three selectable slots are stored in ``code_dictionary``. The selected slot
// decides which local directory the RaNER pipeline loads; the backend hot
// reloads it without restarting the API/Celery process.
// ---------------------------------------------------------------------------

export type RanerModelItem = {
  key: string
  label: string
  path: string
  /** Whether the directory currently exists on the machine. */
  exists: boolean
}

export type RanerModelsResponse = {
  models: RanerModelItem[]
  selected: string
}

export function fetchRanerModels(): Promise<RanerModelsResponse> {
  return get<RanerModelsResponse>('/inner/raner/raner-models')
}

export type SaveRanerModelsRequest = {
  models: Array<Pick<RanerModelItem, 'key' | 'label' | 'path'>>
  selected: string
}

export function saveRanerModels(data: SaveRanerModelsRequest): Promise<RanerModelsResponse> {
  return post<RanerModelsResponse>('/inner/raner/raner-models', { body: data })
}

export type DirectoryEntry = {
  name: string
  path: string
}

export type BrowseDirectoriesResponse = {
  /** Empty string means the drive-root list is being shown. */
  current: string
  parent: string | null
  directories: DirectoryEntry[]
}

export function browseDirectories(path: string): Promise<BrowseDirectoriesResponse> {
  return get<BrowseDirectoriesResponse>(`/inner/raner/browse-directories?path=${encodeURIComponent(path)}`)
}

// ---------------------------------------------------------------------------
// OpenAI-API-compatible detection models
//
// PII mode values are stored in ``piimodeselect`` as raw strings. Besides the
// built-in ``1/2/3`` values, an OpenAI-API-compatible model is stored as
// ``oc:<provider id>:<model>``; this lets the backend route the detection call
// to the configured provider while keeping the existing three options intact.
// ---------------------------------------------------------------------------

export type OpenAICompatibleDetectionModel = {
  provider: string
  model: string
  /** Active model credential's endpoint URL; empty when unavailable. */
  apiBaseUrl: string
  /** Configured context window ("模型上下文长度"); null when unavailable. */
  contextSize: number | null
  /** Configured output limit ("最大 token 上限"); null when unavailable. */
  maxTokens: number | null
}

export function buildOpenAICompatibleMode(provider: string, model: string): string {
  return `oc:${provider}:${model}`
}

/** Extract the model name from ``oc:<provider>:<model>``; null for other modes. */
export function openAICompatibleModeModel(mode: string): string | null {
  if (!mode.startsWith('oc:'))
    return null
  const parts = mode.split(':', 3)
  return parts.length === 3 && parts[2] ? parts[2] : null
}

/**
 * List the LLM models configured under OpenAI-API-compatible providers.
 *
 * The backend reads each model's credential (falling back to the provider
 * credential) and returns its ``api_base_url``; ``api_key`` stays obfuscated
 * server-side and is never sent to the browser.
 */
export async function fetchOpenAICompatibleDetectionModels(): Promise<OpenAICompatibleDetectionModel[]> {
  const res = await get<{
    models: {
      provider: string
      model: string
      api_base_url: string
      context_size: number | null
      max_tokens_to_sample: number | null
    }[]
  }>('/inner/raner/openai-compatible-models')
  return (res.models ?? []).map(item => ({
    provider: item.provider,
    model: item.model,
    apiBaseUrl: item.api_base_url || '',
    contextSize: item.context_size ?? null,
    maxTokens: item.max_tokens_to_sample ?? null,
  }))
}

// ---------------------------------------------------------------------------
// Ollama detection models
//
// Every model configured under an Ollama provider is listed. PII mode values
// use ``ol:<provider id>:<model>``; Ollama model names often contain ':' (e.g.
// ``qwen3.5:4b``), so only the first two separators are split.
// ---------------------------------------------------------------------------

export type OllamaDetectionModel = {
  provider: string
  model: string
  /** ModelType value, e.g. ``llm`` or ``text-embedding``. */
  modelType: string
  /** Model credential's ``base_url``; empty when unavailable. */
  apiBaseUrl: string
  /** Configured context window ("模型上下文长度"); null when unavailable. */
  contextSize: number | null
  /** Configured output limit ("最大 token 上限"); null when unavailable. */
  maxTokens: number | null
}

export function buildOllamaMode(provider: string, model: string): string {
  return `ol:${provider}:${model}`
}

/** Extract the model name from ``ol:<provider>:<model>``; null for other modes. */
export function ollamaModeModel(mode: string): string | null {
  if (!mode.startsWith('ol:'))
    return null
  const parts = mode.split(':', 3)
  return parts.length === 3 && parts[2] ? parts[2] : null
}

/**
 * Extract the provider id from ``oc:<provider>:<model>`` / ``ol:<provider>:<model>``.
 * The provider id matches ``GET /workspaces/current/model-providers`` so the
 * UI can resolve the provider's display label from the provider settings.
 */
export function detectionModeProviderId(mode: string): string | null {
  if (!mode.startsWith('oc:') && !mode.startsWith('ol:'))
    return null
  const parts = mode.split(':', 3)
  return parts.length === 3 && parts[1] ? parts[1] : null
}

/** List every model configured under an Ollama provider (all model types). */
export async function fetchOllamaDetectionModels(): Promise<OllamaDetectionModel[]> {
  const res = await get<{
    models: {
      provider: string
      model: string
      model_type: string
      api_base_url: string
      context_size: number | null
      max_tokens: number | null
    }[]
  }>('/inner/raner/ollama-models')
  return (res.models ?? []).map(item => ({
    provider: item.provider,
    model: item.model,
    modelType: item.model_type,
    apiBaseUrl: item.api_base_url || '',
    contextSize: item.context_size ?? null,
    maxTokens: item.max_tokens ?? null,
  }))
}

// ---------------------------------------------------------------------------
// Excel (xlsx) masking / render settings — 14 independent code_dictionary
// rows, each addressed by a distinct code_type.  Each row holds one scalar
// value so the masker can read / write without parsing / validating a JSON
// blob, and callers only need to save the fields that actually changed.
// ---------------------------------------------------------------------------

export const XLSX_CODE_TYPE_ROW_LIMIT = 'xlsxrowlimit'
export const XLSX_CODE_TYPE_HEADER_ROWS = 'xlsxheaderrows'
export const XLSX_CODE_TYPE_MERGED_CELL = 'xlsxmergedcell'
export const XLSX_CODE_TYPE_DELIMITER = 'xlsxdelimiter'
export const XLSX_CODE_TYPE_CELL_FALLBACK = 'xlsxcellfallback'
export const XLSX_CODE_TYPE_TEXT_ONLY = 'xsltonlytext'
export const XLSX_CODE_TYPE_SKIP_BLANK = 'xlsxskipblank'
export const XLSX_CODE_TYPE_SKIP_FORMULA = 'xlsxskipformula'
export const XLSX_CODE_TYPE_MASK_RULE_SRC = 'xlsxmaskrulesrc'
export const XLSX_CODE_TYPE_FORMULA_CELL = 'xlsxformulacell'
export const XLSX_CODE_TYPE_MULTI_HEAD = 'xlsxmultihead'
export const XLSX_CODE_TYPE_COL_PLACEHOLDER = 'xlsxcolph'
export const XLSX_CODE_TYPE_BATCH_SPLIT = 'xlsxbatchsplit'
export const XLSX_CODE_TYPE_BATCH_MAX_CHARS = 'xlsxmaxchars'

export const XLSX_ROW_RENDER_LIMIT_DEFAULT = 5000
export const XLSX_ROW_RENDER_LIMIT_MIN = 100
export const XLSX_ROW_RENDER_LIMIT_MAX = 50000

/** Legacy code_type that held the bare-number row limit before the split. */
const XLSX_SEGMENT_LEGACY_CODE_TYPE = 'xlsxsegment'

/** Clamp / validate a raw input value to the supported row-limit range. */
export function normalizeXlsxRowRenderLimit(raw: string | number | null | undefined): number {
  const n = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n))
    return XLSX_ROW_RENDER_LIMIT_DEFAULT
  return Math.min(XLSX_ROW_RENDER_LIMIT_MAX, Math.max(XLSX_ROW_RENDER_LIMIT_MIN, n))
}

/** Read the configured per-sheet row render limit (falls back to default). */
export async function fetchXlsxRowRenderLimit(): Promise<number> {
  // New storage: dedicated 'xlsxrowlimit' row.
  try {
    const res = await fetchCodeDictionary(XLSX_CODE_TYPE_ROW_LIMIT)
    const first = res.entries[0]
    if (first)
      return normalizeXlsxRowRenderLimit(first.code_name)
  }
  catch {
    // Fall through to the legacy row below.
  }
  // Legacy storage: the pre-split 'xlsxsegment' row held a bare number.
  try {
    const res = await fetchCodeDictionary(XLSX_SEGMENT_LEGACY_CODE_TYPE)
    const first = res.entries[0]
    if (first)
      return normalizeXlsxRowRenderLimit(first.code_name)
  }
  catch {
    // Missing/unreadable row → default keeps the compare page usable.
  }
  return XLSX_ROW_RENDER_LIMIT_DEFAULT
}

// ---- Full xlsx-segment setting object (consumed by the settings tab) ----

export type XlsxSegmentSettings = {
  rowRenderLimit: number
  headerRows: number
  mergedCell: 'top_left' | 'all'
  delimiter: string
  cellFallbackEnable: boolean
  textOnly: boolean
  skipBlank: boolean
  skipFormulaNumber: boolean
  maskRuleSource: 'reuse' | 'full_stellar'
  formulaCell: 'to_stellar' | 'keep_formula' | 'skip'
  multilevelHeader: 'join' | 'last' | 'first'
  colNamePlaceholder: boolean
  batchSplit: boolean
  batchMaxChars: number
}

export const XLSX_SEGMENT_DEFAULTS: XlsxSegmentSettings = {
  rowRenderLimit: XLSX_ROW_RENDER_LIMIT_DEFAULT,
  headerRows: 1,
  mergedCell: 'top_left',
  delimiter: '\n',
  cellFallbackEnable: true,
  textOnly: true,
  skipBlank: true,
  skipFormulaNumber: true,
  maskRuleSource: 'reuse',
  formulaCell: 'to_stellar',
  multilevelHeader: 'join',
  colNamePlaceholder: true,
  batchSplit: false,
  batchMaxChars: 4000,
}

function _codeBool(name: string, fallback: boolean): boolean {
  const v = name.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v))
    return true
  if (['0', 'false', 'no', 'off'].includes(v))
    return false
  return fallback
}

function _codeInt(name: string, fallback: number, minVal?: number, maxVal?: number): number {
  const n = Number.parseInt(name, 10)
  if (!Number.isFinite(n))
    return fallback
  if (minVal !== undefined && n < minVal)
    return minVal
  if (maxVal !== undefined && n > maxVal)
    return maxVal
  return n
}

function _codeStr(name: string, fallback: string): string {
  // UI sends "\\n" (two chars) for literal newline; convert back.
  return name.replace(/\\n/g, '\n').replace(/\\t/g, '\t') || fallback
}

type EntriesMap = Record<string, string>

/** Fetch every xlsx code_type row in parallel and assemble the settings object. */
export async function fetchXlsxSegmentSettings(): Promise<XlsxSegmentSettings> {
  const allCodes = [
    XLSX_CODE_TYPE_ROW_LIMIT,
    XLSX_CODE_TYPE_HEADER_ROWS,
    XLSX_CODE_TYPE_MERGED_CELL,
    XLSX_CODE_TYPE_DELIMITER,
    XLSX_CODE_TYPE_CELL_FALLBACK,
    XLSX_CODE_TYPE_TEXT_ONLY,
    XLSX_CODE_TYPE_SKIP_BLANK,
    XLSX_CODE_TYPE_SKIP_FORMULA,
    XLSX_CODE_TYPE_MASK_RULE_SRC,
    XLSX_CODE_TYPE_FORMULA_CELL,
    XLSX_CODE_TYPE_MULTI_HEAD,
    XLSX_CODE_TYPE_COL_PLACEHOLDER,
    XLSX_CODE_TYPE_BATCH_SPLIT,
    XLSX_CODE_TYPE_BATCH_MAX_CHARS,
    XLSX_SEGMENT_LEGACY_CODE_TYPE,
  ]
  const map: EntriesMap = {}
  const results = await Promise.allSettled(allCodes.map(c => fetchCodeDictionary(c)))
  results.forEach((res, idx) => {
    const codeType = allCodes[idx]
    if (codeType && res.status === 'fulfilled') {
      const first = res.value.entries[0]
      if (first)
        map[codeType] = first.code_name
    }
  })
  const d = XLSX_SEGMENT_DEFAULTS
  return {
    rowRenderLimit: _codeInt(
      map[XLSX_CODE_TYPE_ROW_LIMIT] ?? map[XLSX_SEGMENT_LEGACY_CODE_TYPE] ?? '',
      d.rowRenderLimit,
      XLSX_ROW_RENDER_LIMIT_MIN,
      XLSX_ROW_RENDER_LIMIT_MAX,
    ),
    headerRows: _codeInt(map[XLSX_CODE_TYPE_HEADER_ROWS] ?? '', d.headerRows, 0, 20),
    mergedCell: (map[XLSX_CODE_TYPE_MERGED_CELL] as XlsxSegmentSettings['mergedCell'] | undefined) ?? d.mergedCell,
    delimiter: _codeStr(map[XLSX_CODE_TYPE_DELIMITER] ?? '', d.delimiter),
    cellFallbackEnable: _codeBool(map[XLSX_CODE_TYPE_CELL_FALLBACK] ?? '', d.cellFallbackEnable),
    textOnly: _codeBool(map[XLSX_CODE_TYPE_TEXT_ONLY] ?? '', d.textOnly),
    skipBlank: _codeBool(map[XLSX_CODE_TYPE_SKIP_BLANK] ?? '', d.skipBlank),
    skipFormulaNumber: _codeBool(map[XLSX_CODE_TYPE_SKIP_FORMULA] ?? '', d.skipFormulaNumber),
    maskRuleSource: (map[XLSX_CODE_TYPE_MASK_RULE_SRC] as XlsxSegmentSettings['maskRuleSource'] | undefined) ?? d.maskRuleSource,
    formulaCell: (map[XLSX_CODE_TYPE_FORMULA_CELL] as XlsxSegmentSettings['formulaCell'] | undefined) ?? d.formulaCell,
    multilevelHeader: (map[XLSX_CODE_TYPE_MULTI_HEAD] as XlsxSegmentSettings['multilevelHeader'] | undefined) ?? d.multilevelHeader,
    colNamePlaceholder: _codeBool(map[XLSX_CODE_TYPE_COL_PLACEHOLDER] ?? '', d.colNamePlaceholder),
    batchSplit: _codeBool(map[XLSX_CODE_TYPE_BATCH_SPLIT] ?? '', d.batchSplit),
    batchMaxChars: _codeInt(map[XLSX_CODE_TYPE_BATCH_MAX_CHARS] ?? '', d.batchMaxChars, 100, 200000),
  }
}

/** Upsert multiple xlsx setting rows; each call only writes the fields that changed. */
export async function saveXlsxSegmentSettings(
  payload: Partial<XlsxSegmentSettings>,
  original: XlsxSegmentSettings,
): Promise<number> {
  const tasks: Promise<unknown>[] = []
  const push = (codeType: string, value: string) => {
    tasks.push(savePiIDetectionMode({ code_type: codeType, code_name: value }))
  }
  if (payload.rowRenderLimit !== undefined && payload.rowRenderLimit !== original.rowRenderLimit)
    push(XLSX_CODE_TYPE_ROW_LIMIT, String(normalizeXlsxRowRenderLimit(payload.rowRenderLimit)))
  if (payload.headerRows !== undefined && payload.headerRows !== original.headerRows)
    push(XLSX_CODE_TYPE_HEADER_ROWS, String(Math.max(0, Math.min(20, Math.floor(payload.headerRows)))))
  if (payload.mergedCell !== undefined && payload.mergedCell !== original.mergedCell)
    push(XLSX_CODE_TYPE_MERGED_CELL, payload.mergedCell)
  if (payload.delimiter !== undefined && payload.delimiter !== original.delimiter) {
    // UI: escape backslashes so the two-char `\n` sent over the wire lands
    // as a literal newline on the DB (backend stores "\\n", reads it back
    // and calls str.replace("\\n", "\n") before feeding the masker).
    const escaped = payload.delimiter.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\t/g, '\\t')
    push(XLSX_CODE_TYPE_DELIMITER, escaped)
  }
  if (payload.cellFallbackEnable !== undefined && payload.cellFallbackEnable !== original.cellFallbackEnable)
    push(XLSX_CODE_TYPE_CELL_FALLBACK, String(payload.cellFallbackEnable))
  if (payload.textOnly !== undefined && payload.textOnly !== original.textOnly)
    push(XLSX_CODE_TYPE_TEXT_ONLY, String(payload.textOnly))
  if (payload.skipBlank !== undefined && payload.skipBlank !== original.skipBlank)
    push(XLSX_CODE_TYPE_SKIP_BLANK, String(payload.skipBlank))
  if (payload.skipFormulaNumber !== undefined && payload.skipFormulaNumber !== original.skipFormulaNumber)
    push(XLSX_CODE_TYPE_SKIP_FORMULA, String(payload.skipFormulaNumber))
  if (payload.maskRuleSource !== undefined && payload.maskRuleSource !== original.maskRuleSource)
    push(XLSX_CODE_TYPE_MASK_RULE_SRC, payload.maskRuleSource)
  if (payload.formulaCell !== undefined && payload.formulaCell !== original.formulaCell)
    push(XLSX_CODE_TYPE_FORMULA_CELL, payload.formulaCell)
  if (payload.multilevelHeader !== undefined && payload.multilevelHeader !== original.multilevelHeader)
    push(XLSX_CODE_TYPE_MULTI_HEAD, payload.multilevelHeader)
  if (payload.colNamePlaceholder !== undefined && payload.colNamePlaceholder !== original.colNamePlaceholder)
    push(XLSX_CODE_TYPE_COL_PLACEHOLDER, String(payload.colNamePlaceholder))
  if (payload.batchSplit !== undefined && payload.batchSplit !== original.batchSplit)
    push(XLSX_CODE_TYPE_BATCH_SPLIT, String(payload.batchSplit))
  if (payload.batchMaxChars !== undefined && payload.batchMaxChars !== original.batchMaxChars)
    push(XLSX_CODE_TYPE_BATCH_MAX_CHARS, String(Math.max(100, Math.min(200000, Math.floor(payload.batchMaxChars)))))
  await Promise.all(tasks)
  return tasks.length
}

// ---------------------------------------------------------------------------
// Word / PDF (and other) segmentation batch settings — two independent
// code_dictionary rows, same storage pattern as the xlsx batch settings but
// with their own defaults (merge ON, 4100 chars) as configured in the UI.
// ---------------------------------------------------------------------------

export const WORDPDF_CODE_TYPE_BATCH_SPLIT = 'wpdfbatch'
export const WORDPDF_CODE_TYPE_BATCH_MAX_CHARS = 'wpdfmaxchars'
export const WORDPDF_CODE_TYPE_PARA_SPLIT = 'wpdfparasplit'

export const WORDPDF_BATCH_MAX_CHARS_DEFAULT = 4100
export const WORDPDF_BATCH_MAX_CHARS_MIN = 100
export const WORDPDF_BATCH_MAX_CHARS_MAX = 200000

export type WordPdfSegmentSettings = {
  batchSplit: boolean
  batchMaxChars: number
  paraSplit: boolean
}

export const WORDPDF_SEGMENT_DEFAULTS: WordPdfSegmentSettings = {
  batchSplit: true,
  batchMaxChars: WORDPDF_BATCH_MAX_CHARS_DEFAULT,
  paraSplit: true,
}

/** Fetch the Word/PDF batch settings; falls back to defaults when rows are missing. */
export async function fetchWordPdfSegmentSettings(): Promise<WordPdfSegmentSettings> {
  const codes = [
    WORDPDF_CODE_TYPE_BATCH_SPLIT,
    WORDPDF_CODE_TYPE_BATCH_MAX_CHARS,
    WORDPDF_CODE_TYPE_PARA_SPLIT,
  ]
  const map: EntriesMap = {}
  const results = await Promise.allSettled(codes.map(c => fetchCodeDictionary(c)))
  results.forEach((res, idx) => {
    const codeType = codes[idx]
    if (codeType && res.status === 'fulfilled') {
      const first = res.value.entries[0]
      if (first)
        map[codeType] = first.code_name
    }
  })
  const d = WORDPDF_SEGMENT_DEFAULTS
  return {
    batchSplit: _codeBool(map[WORDPDF_CODE_TYPE_BATCH_SPLIT] ?? '', d.batchSplit),
    batchMaxChars: _codeInt(
      map[WORDPDF_CODE_TYPE_BATCH_MAX_CHARS] ?? '',
      d.batchMaxChars,
      WORDPDF_BATCH_MAX_CHARS_MIN,
      WORDPDF_BATCH_MAX_CHARS_MAX,
    ),
    paraSplit: _codeBool(map[WORDPDF_CODE_TYPE_PARA_SPLIT] ?? '', d.paraSplit),
  }
}

/** Upsert the Word/PDF batch setting rows; only writes fields that changed. */
export async function saveWordPdfSegmentSettings(
  payload: Partial<WordPdfSegmentSettings>,
  original: WordPdfSegmentSettings,
): Promise<number> {
  const tasks: Promise<unknown>[] = []
  const push = (codeType: string, value: string) => {
    tasks.push(savePiIDetectionMode({ code_type: codeType, code_name: value }))
  }
  if (payload.batchSplit !== undefined && payload.batchSplit !== original.batchSplit)
    push(WORDPDF_CODE_TYPE_BATCH_SPLIT, String(payload.batchSplit))
  if (payload.batchMaxChars !== undefined && payload.batchMaxChars !== original.batchMaxChars) {
    push(
      WORDPDF_CODE_TYPE_BATCH_MAX_CHARS,
      String(Math.max(WORDPDF_BATCH_MAX_CHARS_MIN, Math.min(WORDPDF_BATCH_MAX_CHARS_MAX, Math.floor(payload.batchMaxChars)))),
    )
  }
  if (payload.paraSplit !== undefined && payload.paraSplit !== original.paraSplit)
    push(WORDPDF_CODE_TYPE_PARA_SPLIT, String(payload.paraSplit))
  await Promise.all(tasks)
  return tasks.length
}

// ---------------------------------------------------------------------------
// Text mask style — single replacement characters used when masking text
// documents. Two independent code_dictionary rows store one character each:
// full-width (default ideographic space U+3000, used for CJK text) and
// half-width (default ASCII space U+0020). Whitespace values are valid and
// must not be trimmed; the backend preserves whitespace-only code_name rows.
// ---------------------------------------------------------------------------

export const TEXT_MASK_CODE_TYPE_FULL_CHAR = 'textmaskfullchar'
export const TEXT_MASK_CODE_TYPE_HALF_CHAR = 'textmaskhalfchar'
// Boolean row ("1"/"0"): PDF text pages remove text + fill black boxes.
export const TEXT_MASK_CODE_TYPE_PDF_BLACKBOX = 'pdfblackboxfill'

export const TEXT_MASK_FULL_CHAR_DEFAULT = '\u3000'
export const TEXT_MASK_HALF_CHAR_DEFAULT = ' '
export const TEXT_MASK_PDF_BLACKBOX_DEFAULT = true

export type TextMaskStyleSettings = {
  fullChar: string
  halfChar: string
  pdfBlackbox: boolean
}

export const TEXT_MASK_STYLE_DEFAULTS: TextMaskStyleSettings = {
  fullChar: TEXT_MASK_FULL_CHAR_DEFAULT,
  halfChar: TEXT_MASK_HALF_CHAR_DEFAULT,
  pdfBlackbox: TEXT_MASK_PDF_BLACKBOX_DEFAULT,
}

/** Split a string into Unicode code points (handles surrogate pairs). */
function toCodePoints(value: string): string[] {
  return Array.from(value)
}

/** Read the first code point of a stored row; fall back when the row is missing or empty. */
function firstCodePoint(raw: string | null | undefined, fallback: string): string {
  const chars = toCodePoints(raw ?? '')
  return chars[0] ?? fallback
}

/** Human-readable code point label for the settings UI, e.g. "U+3000". */
export function formatCodePointLabel(ch: string): string {
  const cp = ch.codePointAt(0)
  if (cp === undefined)
    return ''
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`
}

/** Parse a stored boolean row ("1"/"0", also accepts true/yes/on). */
function parseBoolCodeName(raw: string | null | undefined, fallback: boolean): boolean {
  if (raw === null || raw === undefined || raw === '')
    return fallback
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

/** Fetch the text-mask style settings; missing rows fall back to defaults. */
export async function fetchTextMaskStyleSettings(): Promise<TextMaskStyleSettings> {
  const codes = [
    TEXT_MASK_CODE_TYPE_FULL_CHAR,
    TEXT_MASK_CODE_TYPE_HALF_CHAR,
    TEXT_MASK_CODE_TYPE_PDF_BLACKBOX,
  ]
  const map: EntriesMap = {}
  const results = await Promise.allSettled(codes.map(c => fetchCodeDictionary(c)))
  results.forEach((res, idx) => {
    const codeType = codes[idx]
    if (codeType && res.status === 'fulfilled') {
      const first = res.value.entries[0]
      if (first)
        map[codeType] = first.code_name
    }
  })
  const d = TEXT_MASK_STYLE_DEFAULTS
  return {
    fullChar: firstCodePoint(map[TEXT_MASK_CODE_TYPE_FULL_CHAR], d.fullChar),
    halfChar: firstCodePoint(map[TEXT_MASK_CODE_TYPE_HALF_CHAR], d.halfChar),
    pdfBlackbox: parseBoolCodeName(map[TEXT_MASK_CODE_TYPE_PDF_BLACKBOX], d.pdfBlackbox),
  }
}

/**
 * Upsert the text-mask style rows. Character values must contain exactly
 * one Unicode code point; the PDF black-box boolean is stored as "1"/"0".
 * Only fields that changed are written back.
 */
export async function saveTextMaskStyleSettings(
  payload: Partial<TextMaskStyleSettings>,
  original: TextMaskStyleSettings,
): Promise<number> {
  const tasks: Promise<unknown>[] = []
  const pushSingle = (codeType: string, value: string | undefined) => {
    if (value === undefined)
      return
    const chars = toCodePoints(value)
    if (chars.length !== 1)
      throw new Error('replacement character must be a single code point')
    tasks.push(savePiIDetectionMode({ code_type: codeType, code_name: chars[0]! }))
  }
  if (payload.fullChar !== undefined && payload.fullChar !== original.fullChar)
    pushSingle(TEXT_MASK_CODE_TYPE_FULL_CHAR, payload.fullChar)
  if (payload.halfChar !== undefined && payload.halfChar !== original.halfChar)
    pushSingle(TEXT_MASK_CODE_TYPE_HALF_CHAR, payload.halfChar)
  if (payload.pdfBlackbox !== undefined && payload.pdfBlackbox !== original.pdfBlackbox)
    tasks.push(savePiIDetectionMode({ code_type: TEXT_MASK_CODE_TYPE_PDF_BLACKBOX, code_name: payload.pdfBlackbox ? '1' : '0' }))
  await Promise.all(tasks)
  return tasks.length
}

export type VlPromptResponse = {
  content: string
  default_content: string
  is_custom: boolean
}

export function fetchVlPrompt(): Promise<VlPromptResponse> {
  return get<VlPromptResponse>('/inner/raner/vl-prompt')
}

export function saveVlPrompt(content: string): Promise<{ success: boolean }> {
  return post<{ success: boolean }>('/inner/raner/vl-prompt', { body: { content } })
}

// MemPrivacy text detection no longer has an editable prompt file: the
// template is assembled from DB tables at runtime. Use
// fetchMemprivacyPromptPreview to view the currently assembled template.

// MemPrivacy configurable detection scope (text modes 2/3): taxonomy rows
// (28 factory types + admin-defined custom ones) live in the
// memprivacy_scope_types table. Every row is editable from the settings
// screen; custom rows can be deleted, factory rows are disabled via checkbox.
export type MpScopeType = {
  id: string
  code: string
  privacy_level: string
  label_en: string
  label_zh: string
  group: string
  group_en: string
  rule: string
  rule_en: string
  rule_note_en: string
  aliases: string[]
  /**
   * Blackout char-range rule ("start,end", 1-based inclusive, negatives
   * count from the end, empty end = through the last character).  Empty
   * string / undefined = mask every character (the default).
   */
  mask_char_rule?: string
  /**
   * GB/T 42460 identifier category for the de-identification grading
   * feature: 'direct' (直接标识符 / 附录 A), 'quasi' (准标识符 / 附录 B),
   * or empty string / undefined (not an identifier — e.g. security
   * credentials, communication content).
   */
  identifier_kind?: string
  is_builtin: boolean
  enabled: boolean
  /**
   * Admin lock: when true the type is permanently retired — greyed out,
   *  checkbox/edit/delete disabled, forced off at save time.
   */
  ui_disabled?: boolean
  /** Same-level display order (smaller = earlier); ties broken by code. */
  sort_order?: number
}

export type MpPromptLevel = {
  level: string
  heading_en: string
  heading_tag_en: string
  definition_en: string
  core_standard_en: string
  bullet_sep: string
  is_customized: boolean
}

// Read-only fixed sections stored in code_dictionary (code_type='mpstatic'),
// shown in the settings UI for reference; they are not editable there.
// Together they cover every template line except the three PL4/PL3/PL2
// sections, which are edited via the level modals and the type tables.
export type MpStaticSections = {
  role_task: string
  core_principles: string
  pl1_negatives: string
  granularity: string
  output_format: string
  few_shot: string
  input_anchor: string
}

export type FetchMpScopeResponse = {
  configured: boolean
  types: MpScopeType[]
  levels: MpPromptLevel[]
  static_sections?: Partial<MpStaticSections>
  static_tips?: Partial<MpStaticSections>
  total: number
}

export function fetchMemprivacyScope(): Promise<FetchMpScopeResponse> {
  return get<FetchMpScopeResponse>('/inner/raner/memprivacy-scope')
}

export type SaveMpScopeResponse = {
  success: boolean
  configured: boolean
  enabled_count: number
}

export function saveMemprivacyScope(codes: string[]): Promise<SaveMpScopeResponse> {
  return post<SaveMpScopeResponse>('/inner/raner/memprivacy-scope', { body: { codes } })
}

// Named snapshots of the checkbox selection: each save stores its codes under
// an admin-supplied name so a whole selection can be restored later. Loading a
// snapshot only restores the checkboxes — detection keeps using the live
// enabled flags until the admin presses Save.
export type MpScopeSnapshot = {
  id: string
  name: string
  codes: string[]
  enabled_count: number
  created_at: string | null
  updated_at: string | null
}

export type FetchMpScopeSnapshotsResponse = {
  snapshots: MpScopeSnapshot[]
  total: number
}

export function fetchMemprivacyScopeSnapshots(): Promise<FetchMpScopeSnapshotsResponse> {
  return withReadableError(get<FetchMpScopeSnapshotsResponse>('/inner/raner/memprivacy-scope-snapshots'))
}

export type SaveMpScopeSnapshotResponse = {
  success: boolean
  id: string
  name: string
  enabled_count: number
  /** True when a snapshot with the same name already existed and was replaced. */
  overwritten: boolean
}

export function saveMemprivacyScopeSnapshot(name: string, codes: string[]): Promise<SaveMpScopeSnapshotResponse> {
  return withReadableError(post<SaveMpScopeSnapshotResponse>(
    '/inner/raner/memprivacy-scope-snapshots',
    { body: { name, codes } },
  ))
}

export function deleteMemprivacyScopeSnapshot(id: string): Promise<void> {
  return withReadableError(del<void>(`/inner/raner/memprivacy-scope-snapshots/${id}`))
}

export type CreateMemprivacyCustomTypeRequest = {
  label_en: string
  label_zh: string
  privacy_level: string
  group?: string
  group_en?: string
  rule?: string
  rule_en?: string
  rule_note_en?: string
  aliases?: string[]
  identifier_kind?: string
}

export function createMemprivacyCustomType(
  data: CreateMemprivacyCustomTypeRequest,
): Promise<{ id: string, code: string, label_en: string }> {
  return withReadableError(post<{ id: string, code: string, label_en: string }>(
    '/inner/raner/memprivacy-custom-types',
    { body: data },
  ))
}

export type UpdateMemprivacyScopeTypeRequest = Partial<CreateMemprivacyCustomTypeRequest> & {
  sort_order?: number
  mask_char_rule?: string
}

export function updateMemprivacyScopeType(
  id: string,
  data: UpdateMemprivacyScopeTypeRequest,
): Promise<{ id: string, code: string, label_en: string, label_zh: string }> {
  return withReadableError(put<{ id: string, code: string, label_en: string, label_zh: string }>(
    `/inner/raner/memprivacy-custom-types/${id}`,
    { body: data },
  ))
}

export function deleteMemprivacyScopeType(id: string): Promise<void> {
  return withReadableError(del<void>(`/inner/raner/memprivacy-custom-types/${id}`))
}

// --- structured prompt assembly (template rendered from the DB tables) ---

export type MpPromptPreviewResponse = {
  /** Fully assembled current prompt template; placeholders kept intact. */
  assembled: string
}

export function fetchMemprivacyPromptPreview(): Promise<MpPromptPreviewResponse> {
  return get<MpPromptPreviewResponse>('/inner/raner/memprivacy-prompt/preview')
}

export type UpdateMpStaticSectionRequest = {
  content?: string
  tip?: string
}

export function updateMemprivacyStaticSection(
  key: string,
  data: UpdateMpStaticSectionRequest,
): Promise<{ success: boolean, key: string }> {
  return withReadableError(put<{ success: boolean, key: string }>(
    `/inner/raner/memprivacy-static-sections/${key}`,
    { body: data },
  ))
}

export type UpdateMpPromptLevelRequest = {
  heading_en?: string
  heading_tag_en?: string
  definition_en?: string
  core_standard_en?: string
}

export function updateMemprivacyPromptLevel(
  level: string,
  data: UpdateMpPromptLevelRequest,
): Promise<{ success: boolean, level: string }> {
  return put<{ success: boolean, level: string }>(
    `/inner/raner/memprivacy-prompt-levels/${level}`,
    { body: data },
  )
}

/**
 * Fetch the current PII detection mode from code_dictionary table.
 * Returns '1' for RaNER+regex mode, '2' for MemPrivacy mode.
 */
export async function fetchCurrentPiiMode(): Promise<string> {
  try {
    const res = await fetchCodeDictionary('piimodeselect')
    const first = res.entries?.[0]
    if (first)
      return first.code_name
    return '1' // default to RaNER mode
  }
  catch {
    return '1' // fallback to RaNER mode on error
  }
}

export async function fetchCurrentImageDetectEngine(): Promise<string> {
  try {
    const res = await fetchCodeDictionary('imgdetectengine')
    const first = res.entries?.[0]
    if (first)
      return (first.code_name || '').trim() || 'vl'
    return 'vl' // default to Qwen2-VL
  }
  catch {
    return 'vl'
  }
}

export async function clearDetectionResults(
  datasetId: string,
  documentId: string,
  options?: { clearImage?: boolean },
): Promise<{ message: string, mode: string }> {
  const params = new URLSearchParams()
  if (options?.clearImage === false)
    params.set('clear_image', 'false')
  const qs = params.toString()
  return del(`/datasets/${datasetId}/documents/${documentId}/segments/clear-sensitive${qs ? `?${qs}` : ''}`)
}

export type StreamProgressEvent
  = | { event: 'start', total: number, mode: string }
    | { event: 'progress', current: number, total: number, segment_id: string, entities: number }
    | { event: 'done', updated: number, failed: number, total: number }
    | { event: 'model_unavailable', segment_id: string, message: string }

/**
 * Raised when the backend reports the model backend is unreachable
 * (e.g. Ollama down). Detection aborted; UI shows a dedicated message.
 */
export class ModelUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelUnavailableError'
  }
}

/* [2026-10-21 注释] detectAndSaveStream — 前端无任何按钮调用，后端接口 detect-sensitive-save-stream
   为 SSE 流式检测并存库，不走 Celery。"检测并保存"已统一走 Celery，此函数暂注释，需要时放开。 */
/*
export async function detectAndSaveStream(
  datasetId: string,
  documentId: string,
  onProgress: (event: StreamProgressEvent) => void,
): Promise<Extract<StreamProgressEvent, { event: 'done' }>> {
  const url = `${API_PREFIX}/datasets/${datasetId}/documents/${documentId}/segments/detect-sensitive-save-stream`
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      [CSRF_HEADER_NAME]: Cookies.get(CSRF_COOKIE_NAME()) || '',
    },
    body: JSON.stringify({}),
  })

  if (!response.ok) {
    // Try to extract the backend's user-facing error message from the
    // JSON response body (produced by the console error handler). Falls
    // back to the generic status text if parsing fails.
    let errorMessage = `Stream request failed: ${response.status}`
    try {
      const data = await response.clone().json()
      if (data?.message)
        errorMessage = data.message
    }
    catch {
      // JSON parsing failed — keep the default message
    }
    throw new Error(errorMessage)
  }

  if (!response.body)
    throw new Error('Stream request failed: no response body')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let doneEvent: Extract<StreamProgressEvent, { event: 'done' }> | null = null
  let abortError: ModelUnavailableError | null = null

  while (true) {
    if (abortError)
      break
    const { done, value } = await reader.read()
    if (done)
      break
    buffer += decoder.decode(value, { stream: true })

    // SSE events are separated by "\n\n"
    let idx = buffer.indexOf('\n\n')
    while (idx !== -1) {
      const chunk = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      // Each chunk may contain multiple "data: ..." lines; parse them.
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:'))
          continue
        const jsonStr = trimmed.slice(5).trim()
        if (!jsonStr)
          continue
        try {
          const evt = JSON.parse(jsonStr) as StreamProgressEvent
          if (evt.event === 'model_unavailable') {
            // Model backend down: the stream is about to end. Surface a
            // typed error so callers can show a dedicated message.
            abortError = new ModelUnavailableError(evt.message || 'Model service unavailable')
            break
          }
          onProgress(evt)
          if (evt.event === 'done')
            doneEvent = evt
        }
        catch {
          // ignore malformed lines
        }
      }
      idx = buffer.indexOf('\n\n')
    }
  }

  if (abortError)
    throw abortError
  if (!doneEvent)
    throw new Error('Stream ended without done event')
  return doneEvent
}
*/

// ---------------------------------------------------------------------------
// 预览流式检测（"检测仅浏览"）— 与 detectAndSaveStream 结构一致，但每段
// progress 事件多带 formatted_text 字段，且后端不写入数据库。
// ---------------------------------------------------------------------------

export type PreviewStreamProgressEvent
  = | { event: 'start', total: number, mode: string }
    | { event: 'progress', current: number, total: number, segment_id: string, entities: number, formatted_text: string }
    | { event: 'done', updated: number, failed: number, total: number }
    | { event: 'model_unavailable', segment_id: string, message: string }

/**
 * Stream preview detection progress via Server-Sent Events.
 *
 * Unlike :func:`detectAndSaveStream`, this calls the preview endpoint which
 * does **not** persist results — every ``progress`` event carries a
 * ``formatted_text`` field so the frontend can render annotations in memory.
 * Uses native ``fetch`` + ReadableStream (no ky timeout).
 */
export async function detectPreviewStream(
  datasetId: string,
  documentId: string,
  segmentIds: string[],
  onProgress: (event: PreviewStreamProgressEvent) => void,
): Promise<Extract<PreviewStreamProgressEvent, { event: 'done' }>> {
  const url = `${API_PREFIX}/datasets/${datasetId}/documents/${documentId}/segments/detect-preview-stream`
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      [CSRF_HEADER_NAME]: Cookies.get(CSRF_COOKIE_NAME()) || '',
    },
    body: JSON.stringify({ segment_ids: segmentIds }),
  })

  if (!response.ok) {
    let errorMessage = `Stream request failed: ${response.status}`
    try {
      const data = await response.clone().json()
      if (data?.message)
        errorMessage = data.message
    }
    catch {
      // JSON parsing failed — keep the default message
    }
    throw new Error(errorMessage)
  }

  if (!response.body)
    throw new Error('Stream request failed: no response body')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let doneEvent: Extract<PreviewStreamProgressEvent, { event: 'done' }> | null = null
  let abortError: ModelUnavailableError | null = null

  while (true) {
    if (abortError)
      break
    const { done, value } = await reader.read()
    if (done)
      break
    buffer += decoder.decode(value, { stream: true })

    let idx = buffer.indexOf('\n\n')
    while (idx !== -1) {
      const chunk = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:'))
          continue
        const jsonStr = trimmed.slice(5).trim()
        if (!jsonStr)
          continue
        try {
          const evt = JSON.parse(jsonStr) as PreviewStreamProgressEvent
          if (evt.event === 'model_unavailable') {
            abortError = new ModelUnavailableError(evt.message || 'Model service unavailable')
            break
          }
          onProgress(evt)
          if (evt.event === 'done')
            doneEvent = evt
        }
        catch {
          // ignore malformed lines
        }
      }
      idx = buffer.indexOf('\n\n')
    }
  }

  if (abortError)
    throw abortError
  if (!doneEvent)
    throw new Error('Stream ended without done event')
  return doneEvent
}
