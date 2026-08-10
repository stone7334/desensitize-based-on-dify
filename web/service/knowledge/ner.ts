// eslint-disable-next-line no-restricted-imports -- NER endpoint has no generated contract yet
import { del, get, post, put } from '../base'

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
  start: number
  end: number
  prob?: number
  source?: string
  privacy_level?: string | null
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

/**
 * Fetch the current PII detection mode from code_dictionary table.
 * Returns '1' for RaNER+regex mode, '2' for MemPrivacy mode.
 */
export async function fetchCurrentPiiMode(): Promise<string> {
  try {
    const res = await fetchCodeDictionary('piimodeselect')
    if (res.entries && res.entries.length > 0)
      return res.entries[0].code_name
    return '1' // default to RaNER mode
  }
  catch {
    return '1' // fallback to RaNER mode on error
  }
}
