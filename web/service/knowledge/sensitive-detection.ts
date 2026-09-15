import Cookies from 'js-cookie'
import { API_PREFIX, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '@/config'
// eslint-disable-next-line no-restricted-imports -- consistent with all other knowledge service modules; gradual migration to consoleClient is tracked separately
import { get } from '../base'
import { ModelUnavailableError } from './ner'

export type BatchDetectStreamEvent
  = | { event: 'batch_start', total_documents: number, mode: string }
    | { event: 'document_start', current_doc: number, total_documents: number, document_id: string, path?: string }
    | { event: 'document_id_mapping', current_doc: number, total_documents: number, path: string, document_id: string }
    | { event: 'upload_progress', current_doc: number, total_documents: number, stage: 'uploading' | 'indexing' }
    | { event: 'progress', current: number, total: number, segment_id: string, entities: number, document_id: string, current_doc: number, total_documents: number }
    | { event: 'done', updated: number, failed: number, total: number, document_id: string, current_doc: number, total_documents: number }
    | { event: 'model_unavailable', segment_id: string, message: string, document_id?: string, current_doc?: number, total_documents?: number }
    | { event: 'batch_done', total_documents: number, total_updated: number, total_failed: number, aborted?: boolean, error?: string }

export type BatchDetectDoneEvent = Extract<BatchDetectStreamEvent, { event: 'batch_done' }>

export type SensitiveEntitiesSummaryResponse = {
  document_count: number
  detected_count: number
  hit_count: number
  entity_type_distribution: Array<{ entity_type: string, count: number }>
  top_documents: Array<{ document_id: string, entity_count: number }>
  mode: string
}

// ---------------- Local file browse & detect -----------------------------

export type LocalFolderNode = {
  name: string
  path: string
  has_children: boolean
}

export type LocalFileInfo = {
  name: string
  absolute_path: string
  extension: string
  size: number
  mtime: number
  document_id?: string | null
  upload_time?: number | null
  char_count?: number | null
  available?: boolean
}

export type LocalBrowseResponse = {
  current_path: string
  parent_path: string | null
  folders: LocalFolderNode[]
  files: {
    total: number
    page: number
    limit: number
    data: LocalFileInfo[]
  }
}

export type LocalBatchDetectStreamEvent = BatchDetectStreamEvent

export type LocalBatchDetectDoneEvent = BatchDetectDoneEvent

/**
 * Fetch cross-document sensitive entity summary for a dataset.
 * Used by the sensitive detection page to show aggregate statistics.
 */
export function fetchSensitiveEntitiesSummary(datasetId: string): Promise<SensitiveEntitiesSummaryResponse> {
  return get<SensitiveEntitiesSummaryResponse>(`/datasets/${datasetId}/sensitive-entities-summary`)
}

/**
 * Browse a server-local directory and return the folder tree plus a paginated
 * list of scannable files (docx / pdf / txt / xlsx / csv).
 */
export function browseLocalDirectory(
  datasetId: string,
  params: { path: string, page: number, limit: number },
): Promise<LocalBrowseResponse> {
  const search = new URLSearchParams({
    path: params.path,
    page: String(params.page),
    limit: String(params.limit),
  })
  return get<LocalBrowseResponse>(`/datasets/${datasetId}/documents/browse-local?${search.toString()}`)
}

/**
 * Fetch a server-local docx file as an ArrayBuffer through the authenticated
 * console API client (cookies / CORS handled by the shared base fetch).
 *
 * The endpoint streams the raw file bytes; the path query param is validated
 * against the browse-root whitelist by the backend. ``getAbortController``
 * lets the caller cancel the in-flight request on unmount.
 */
export async function fetchLocalDocxArrayBuffer(
  datasetId: string,
  path: string,
  getAbortController?: (controller: AbortController) => void,
): Promise<ArrayBuffer> {
  const search = new URLSearchParams({ path })
  const res = await get<Response>(
    `/datasets/${datasetId}/documents/local-file-download?${search.toString()}`,
    {},
    { needAllResponseContent: true, getAbortController },
  )
  return res.arrayBuffer()
}

/**
 * Stream batch sensitive-entity detection for server-local files.
 *
 * Implementation is byte-for-byte aligned with `batchDetectSaveStream`
 * above; only the URL and JSON request body fields differ, so both SSE
 * parsers behave identically for progress/done/batch_done events.
 */
export async function batchDetectLocalSaveStream(
  datasetId: string,
  localFilePaths: string[],
  onProgress: (event: LocalBatchDetectStreamEvent) => void,
): Promise<LocalBatchDetectDoneEvent> {
  const url = `${API_PREFIX}/datasets/${datasetId}/documents/batch-detect-local-stream`
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      [CSRF_HEADER_NAME]: Cookies.get(CSRF_COOKIE_NAME()) || '',
    },
    body: JSON.stringify({ local_file_paths: localFilePaths }),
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
  let doneEvent: LocalBatchDetectDoneEvent | null = null

  while (true) {
    const { done, value } = await reader.read()
    if (done)
      break
    buffer += decoder.decode(value, { stream: true })

    // SSE events are separated by "\n\n"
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
          const evt = JSON.parse(jsonStr) as LocalBatchDetectStreamEvent
          if (evt.event === 'model_unavailable') {
            // Abort immediately: model backend is down, remaining events
            // would only repeat the failure.
            throw new ModelUnavailableError(evt.message || 'Model service unavailable')
          }
          onProgress(evt)
          if (evt.event === 'batch_done')
            doneEvent = evt
        }
        catch (e) {
          if (e instanceof ModelUnavailableError)
            throw e
          // ignore malformed lines
        }
      }
      idx = buffer.indexOf('\n\n')
    }
  }

  if (!doneEvent)
    throw new Error('Stream ended without batch_done event')
  return doneEvent
}

/**
 * Stream batch sensitive-entity detection progress via SSE.
 *
 * Reuses the same native fetch + ReadableStream pattern as the single-document
 * detectAndSaveStream in ner.ts, since the ky-based system helper would buffer
 * the entire response body.
 */
export async function batchDetectSaveStream(
  datasetId: string,
  documentIds: string[],
  onProgress: (event: BatchDetectStreamEvent) => void,
): Promise<BatchDetectDoneEvent> {
  const url = `${API_PREFIX}/datasets/${datasetId}/documents/batch-detect-sensitive-stream`
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      [CSRF_HEADER_NAME]: Cookies.get(CSRF_COOKIE_NAME()) || '',
    },
    body: JSON.stringify({ document_ids: documentIds }),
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
  let doneEvent: BatchDetectDoneEvent | null = null

  while (true) {
    const { done, value } = await reader.read()
    if (done)
      break
    buffer += decoder.decode(value, { stream: true })

    // SSE events are separated by "\n\n"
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
          const evt = JSON.parse(jsonStr) as BatchDetectStreamEvent
          if (evt.event === 'model_unavailable') {
            // Abort immediately: model backend is down, remaining events
            // would only repeat the failure.
            throw new ModelUnavailableError(evt.message || 'Model service unavailable')
          }
          onProgress(evt)
          if (evt.event === 'batch_done')
            doneEvent = evt
        }
        catch (e) {
          if (e instanceof ModelUnavailableError)
            throw e
          // ignore malformed lines
        }
      }
      idx = buffer.indexOf('\n\n')
    }
  }

  if (!doneEvent)
    throw new Error('Stream ended without batch_done event')
  return doneEvent
}
