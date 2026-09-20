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

/**
 * Detect sensitive info in all segments of a document and persist entity
 * coordinates (type + start/end offsets) to the database.
 *
 * The original content is NOT mutated — the frontend renders highlights from
 * coordinate data, so vector indexes remain valid and raw text stays intact.
 */
export function detectAndSave(datasetId: string, documentId: string): Promise<DetectSaveResponse> {
  return post<DetectSaveResponse>(
    `/datasets/${datasetId}/documents/${documentId}/segments/detect-sensitive-save`,
    { body: {} },
  )
}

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
      return first.code_name === 'ocr' ? 'ocr' : 'vl'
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

/**
 * Stream sensitive-entity detection progress via Server-Sent Events.
 *
 * Calls the streaming endpoint and parses each ``data: {json}`` line,
 * invoking ``onProgress`` for every event. Returns the final ``done``
 * payload so the caller can show success/failure toast.
 *
 * Uses native ``fetch`` + ReadableStream (not the system ``post`` helper)
 * because the system helper buffers the whole response body via ``ky``;
 * for SSE we must read chunks as they arrive.
 */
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
