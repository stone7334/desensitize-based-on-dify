// eslint-disable-next-line no-restricted-imports -- NER endpoint has no generated contract yet
import { post } from '../base'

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

/**
 * Detect sensitive info in all segments of a document and persist annotated
 * content back to the database (server-side batch operation).
 *
 * The backend strips existing NER tags before re-detection, so this is safe to
 * call repeatedly. Vector index is intentionally not refreshed.
 */
export function detectAndSave(datasetId: string, documentId: string): Promise<DetectSaveResponse> {
  return post<DetectSaveResponse>(
    `/datasets/${datasetId}/documents/${documentId}/segments/detect-sensitive-save`,
    { body: {} },
  )
}
