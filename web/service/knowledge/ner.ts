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
