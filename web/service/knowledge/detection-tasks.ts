import type { MaskedImageEntity, MaskedTextEntity } from './doc-masking-tasks'
// eslint-disable-next-line no-restricted-imports
import { del, get, post } from '../base'

export type TaskStatus
  = | 'not_started'
    | 'pending'
    | 'running'
    | 'completed'
    | 'failed'
    | 'interrupted'

export type TaskFileStatus
  = | 'not_started'
    | 'pending'
    | 'uploading'
    | 'indexing'
    | 'detecting'
    | 'detected'
    | 'failed'

// Mirrors TaskKind in api/models/detection_task.py:
// 1 = single-document re-detection (document detail page),
// 2 = local-file batch task (upload → index → detect),
// 3 = 文档禁传检测（批量任务） — offline detection-only pipeline
// (no upload/index, no documents, no masked files; entities persisted on
// the task-file rows).
export const TASK_KIND_DOCUMENT = 1
export const TASK_KIND_BATCH = 2
export const TASK_KIND_OFFLINE_BATCH = 3

export type DetectionTaskFile = {
  id: string
  task_id: string
  file_path: string
  file_name: string
  file_size: number | null
  char_count: number | null
  status: TaskFileStatus
  document_id: string | null
  error_message: string | null
  uploaded_at: string | null
  detected_at: string | null
  total_tokens: number
  completion_tokens: number | null
  llm_latency: number | null
  generation_rate: number | null
  started_at: string | null
  completed_at: string | null
  created_at: string | null
  updated_at: string | null
  // Masking tasks (kind=4) only: per-stage progress trail persisted when
  // the file reached a terminal state; feeds the 历史进度 read-only dialog.
  // Undefined for detection tasks and for files masked before the column
  // existed. ``details`` is present on the paragraph pseudo-stage of
  // masking tasks (one entry per processing batch).
  progress_history?: {
    stage: string
    processed: number
    total: number
    status: string
    details?: {
      index: number
      status: string
      unit_kind: string
      chars?: number | null
      unit_start?: number | null
      unit_end?: number | null
      unit_count?: number | null
      sheet_name?: string | null
      prompt_tokens?: number | null
      completion_tokens?: number | null
      total_tokens?: number | null
      context_size?: number | null
      latency?: number | null
    }[] | null
  }[] | null
}

export type DetectionTask = {
  id: string
  dataset_id: string
  name: string
  description: string | null
  status: TaskStatus
  mode: string
  // RaNER 模式（mode='1'）下本次运行实际使用的模型槽位 key；null/undefined
  // 表示历史任务或非 RaNER 模式，展示时回退为通用文案。
  raner_model_key?: string | null
  kind: number
  total_files: number
  completed_files: number
  failed_files: number
  current_file_index: number
  current_file_name: string | null
  current_chunk_index: number
  current_chunk_total: number
  // Masking (kind=3/offline batch) only: the audio masker's current pipeline
  // stage ('decode' | 'vad' | 'asr' | 'detect' | 'mask'), so the second
  // progress bar can show a stage-specific label. Undefined for detection
  // tasks and non-audio masking files.
  current_stage?: string | null
  current_file_indexing_status: string | null
  current_file_completed_segments: number
  current_file_total_segments: number
  total_tokens: number
  total_completion_tokens: number | null
  total_llm_latency: number | null
  started_at: string | null
  completed_at: string | null
  processing_started_at: string | null
  last_snapshot_at: string | null
  live_total_tokens: number
  live_completion_tokens: number
  live_llm_latency: number
  // True when the task archived an assembled prompt template (MemPrivacy
  // modes 2/3). The full text is fetched on demand via getDetectionTaskPrompt.
  has_prompt?: boolean
  created_by: string
  created_at: string | null
  updated_at: string | null
  // 脱敏任务（kind=4）参数来源：global 基础参数（首次执行时生成快照）/ custom 任务自定义参数快照
  params_source?: 'global' | 'custom'
  // 自定义参数当前是否可编辑（未冻结且任务未运行/排队；基础参数始终只读）
  params_editable?: boolean
  // 首次开始执行时冻结时间；null 表示尚未执行、未生成快照
  params_frozen_at?: string | null
}

export type DetectionTaskDetail = DetectionTask & {
  files?: DetectionTaskFile[]
  file_pagination?: {
    total: number
    page: number
    limit: number
  }
}

export type DetectionTaskProgressResponse = {
  task: DetectionTask
  files: DetectionTaskFile[]
}

export type DetectionTaskListResponse = {
  tasks: DetectionTask[]
  total: number
  page: number
  limit: number
  // Per-kind totals (keys are "1" = document, "2" = batch) returned
  // regardless of the active kind filter, for the sidebar tree badges.
  counts?: Record<string, number>
  // Per-kind running-task counts for the sidebar tree spinners.
  running?: Record<string, number>
}

export type CreateDetectionTaskRequest = {
  name: string
  description?: string
  file_paths: string[]
  mode?: string
  // 2 = 文档上传检测（批量任务, default), 3 = 文档禁传检测（批量任务）.
  kind?: number
}

export function listDetectionTasks(datasetId: string, params?: { name?: string, dateFrom?: string, dateTo?: string, page?: number, limit?: number, kind?: number }): Promise<DetectionTaskListResponse> {
  const sp = new URLSearchParams()
  if (params?.name)
    sp.set('name', params.name)
  if (params?.dateFrom)
    sp.set('date_from', params.dateFrom)
  if (params?.dateTo)
    sp.set('date_to', params.dateTo)
  if (params?.page)
    sp.set('page', String(params.page))
  if (params?.limit)
    sp.set('limit', String(params.limit))
  if (params?.kind != null)
    sp.set('kind', String(params.kind))
  const qs = sp.toString()
  return get<DetectionTaskListResponse>(`/datasets/${datasetId}/detection-tasks${qs ? `?${qs}` : ''}`)
}

export function createDetectionTask(
  datasetId: string,
  data: CreateDetectionTaskRequest,
): Promise<DetectionTask> {
  return post<DetectionTask>(`/datasets/${datasetId}/detection-tasks`, { body: data })
}

export function getDetectionTask(
  datasetId: string,
  taskId: string,
  params?: { page?: number, limit?: number },
): Promise<DetectionTaskDetail> {
  const sp = new URLSearchParams()
  if (params?.page)
    sp.set('page', String(params.page))
  if (params?.limit)
    sp.set('limit', String(params.limit))
  const qs = sp.toString()
  return get<DetectionTaskDetail>(`/datasets/${datasetId}/detection-tasks/${taskId}${qs ? `?${qs}` : ''}`)
}

export function deleteDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<{ success: boolean }> {
  return del<{ success: boolean }>(`/datasets/${datasetId}/detection-tasks/${taskId}`)
}

export function batchDeleteDetectionTasks(
  datasetId: string,
  taskIds: string[],
): Promise<{ success: boolean, deleted_count: number }> {
  return post<{ success: boolean, deleted_count: number }>(`/datasets/${datasetId}/detection-tasks/batch-delete`, { body: { task_ids: taskIds } })
}

export function runDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<DetectionTask> {
  return post<DetectionTask>(`/datasets/${datasetId}/detection-tasks/${taskId}/run`, { body: {} })
}

export function getDetectionTaskProgress(
  datasetId: string,
  taskId: string,
): Promise<DetectionTaskProgressResponse> {
  return get<DetectionTaskProgressResponse>(`/datasets/${datasetId}/detection-tasks/${taskId}/progress`)
}

export function stopDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<DetectionTask> {
  return post<DetectionTask>(`/datasets/${datasetId}/detection-tasks/${taskId}/stop`, { body: {} })
}

export type DetectionTaskPromptResponse = {
  // The archived prompt TEMPLATE (placeholders intact, no dialogue content).
  prompt_snapshot: string
  mode: string
}

export function getDetectionTaskPrompt(
  datasetId: string,
  taskId: string,
): Promise<DetectionTaskPromptResponse> {
  return get<DetectionTaskPromptResponse>(`/datasets/${datasetId}/detection-tasks/${taskId}/prompt`)
}

// ----------------------------------------------------------------------------
// 文档禁传检测（批量任务）— offline detection-only pipeline (kind=3).
// Results live on the detection-task-file rows (sensitive_*_entities JSON
// columns); no masked files are produced. The preview window resolves the
// latest DETECTED row via by-file, then loads its entities; the file list
// highlights already-detected rows via detected-paths. Entity types are
// shared with the doc-masking detail columns (same masker stats).
// ----------------------------------------------------------------------------

export type OfflineDetectionTaskFileRef = {
  id: string
  task_id: string
  dataset_id: string
  file_path: string
  file_name: string
  status: TaskFileStatus
  detected_at: string | null
  completed_at: string | null
}

export type DetectionTaskFileByPathResponse = {
  task_file: OfflineDetectionTaskFileRef | null
}

export function getDetectedFileByPath(
  datasetId: string,
  path: string,
): Promise<DetectionTaskFileByPathResponse> {
  const sp = new URLSearchParams()
  sp.set('path', path)
  return get<DetectionTaskFileByPathResponse>(
    `/datasets/${datasetId}/detection-tasks/by-file?${sp.toString()}`,
  )
}

export type DetectionTaskFileEntitiesResponse = {
  file_id: string
  task_id: string
  file_name: string
  status: TaskFileStatus
  text_entities: MaskedTextEntity[]
  image_entities: MaskedImageEntity[]
  text_entities_count: number
  image_entities_count: number
  /** Audio/video detection only: how many frame entities were paint-ready (0 otherwise). */
  images_masked_count?: number
  /** Audio detection only: VAD sentence segments (empty for other formats / pre-migration rows). */
  transcript_segments?: import('./doc-masking-tasks').TranscriptSegment[]
  /** Video detection only: complete OCR text of every stable picture. */
  frame_ocr_segments?: import('./doc-masking-tasks').FrameOcrSegment[]
}

export function getDetectionTaskFileEntities(
  datasetId: string,
  fileId: string,
): Promise<DetectionTaskFileEntitiesResponse> {
  return get<DetectionTaskFileEntitiesResponse>(
    `/datasets/${datasetId}/detection-task-files/${fileId}/entities`,
  )
}

/**
 * Fetch a detection html-preview document as text (文档敏感信息检测（批次）).
 *
 * Mirrors the masking-side fetchHtmlPreviewText but hits the detection
 * endpoint, which injects the ``data-html-uid`` highlight spans from the
 * DetectionTaskFile row's sensitive_*_entities columns. The masking
 * endpoint keys task_file_id off DocMaskingTaskFile, so a detection row id
 * would resolve to nothing there and the preview would render without any
 * highlights. The backend always re-serializes the document as UTF-8, so
 * Response.text() decodes it correctly.
 */
export async function fetchDetectionHtmlPreviewText(
  datasetId: string,
  path: string,
  taskFileId: string | null,
  getAbortController?: (controller: AbortController) => void,
): Promise<string> {
  const sp = new URLSearchParams({ path })
  if (taskFileId)
    sp.set('task_file_id', taskFileId)
  const res = await get<Response>(
    `/datasets/${datasetId}/detection-task-files/html-preview?${sp.toString()}`,
    {},
    { needAllResponseContent: true, getAbortController },
  )
  return res.text()
}

export type DetectedFileInfo = {
  path: string
  /** Total number of completed detection runs for this file (kind=3). */
  detection_count: number
  /** Most recent detection window (kind=3 offline batch task rows). */
  started_at: string | null
  completed_at: string | null
}

export function listDetectedFilePaths(datasetId: string): Promise<{ paths: string[], items: DetectedFileInfo[] }> {
  return get<{ paths: string[], items: DetectedFileInfo[] }>(`/datasets/${datasetId}/detection-tasks/detected-paths`)
}

/** One entity item inside a detection-history record (backend JSON). */
export type DetectionEntityRecord = {
  type?: string
  entity_text?: string
  entity_type?: string
  kind?: string
  location?: string | number
  [key: string]: unknown
}

export type FileHistoryRecord = {
  task_id: string
  task_name: string
  task_status: string
  kind: number
  file_status: string
  error_message: string | null
  file_size: number | null
  char_count: number | null
  started_at: string | null
  completed_at: string | null
  total_tokens: number
  completion_tokens: number | null
  llm_latency: number | null
  text_entities_count: number
  image_entities_count: number
  text_entities: DetectionEntityRecord[]
  image_entities: DetectionEntityRecord[]
  created_at: string | null
}

export type FileHistoryResponse = {
  path: string
  total: number
  items: FileHistoryRecord[]
}

export function getFileDetectionHistory(datasetId: string, path: string): Promise<FileHistoryResponse> {
  const sp = new URLSearchParams({ path })
  return get<FileHistoryResponse>(`/datasets/${datasetId}/detection-tasks/file-history?${sp.toString()}`)
}

// ----------------------------------------------------------------------------
// Single-document detection (kind=1) — started from the document detail page.
// The task runs in Celery with per-chunk progress persisted server-side, so
// the page polls getDetectionTaskProgress() and can resume after refresh.
// ----------------------------------------------------------------------------

export type DocumentDetectionTaskResponse = {
  task: DetectionTaskDetail | null
}

export function startDocumentDetectionTask(
  datasetId: string,
  documentId: string,
  options?: { segmentIds?: string[] },
): Promise<DocumentDetectionTaskResponse> {
  const segmentIds = options?.segmentIds
  return post<DocumentDetectionTaskResponse>(
    `/datasets/${datasetId}/documents/${documentId}/detection-task`,
    {
      body: segmentIds?.length ? { segment_ids: segmentIds } : {},
    },
  )
}

export function getDocumentDetectionTask(
  datasetId: string,
  documentId: string,
): Promise<DocumentDetectionTaskResponse> {
  return get<DocumentDetectionTaskResponse>(
    `/datasets/${datasetId}/documents/${documentId}/detection-task`,
  )
}

// ----------------------------------------------------------------------------
// Data Relation Viewer — aggregated read-only endpoints
// These mirror the controllers added in api/controllers/console/raner/detection_tasks.py
// ----------------------------------------------------------------------------

export type DatasetSummary = {
  id: string
  tenant_id: string
  name: string | null
  indexing_technique: string | null
  embedding_model: string | null
  embedding_model_provider: string | null
  collection_binding_id: string | null
  chunk_structure: unknown
  doc_form: string | null
  doc_language: string | null
  created_at: string | null
}

export type TableCounts = {
  detection_tasks: number
  detection_task_files: number
  documents: number
  document_segments: number
  upload_files: number
  child_chunks: number
  dataset_metadata_bindings: number
}

export type DetectionTaskWithCounts = DetectionTask & {
  file_counts: {
    total: number
    detected: number
    failed: number
    pending: number
  }
}

export type DataRelationOverviewResponse = {
  dataset: DatasetSummary
  counts: TableCounts
  tasks: DetectionTaskWithCounts[]
}

export type UploadFileSummary = {
  id: string
  tenant_id: string
  storage_type: string | null
  key: string
  name: string
  size: number
  extension: string
  mime_type: string | null
  created_by: string
  created_by_role: string | null
  used: boolean
  used_by: string | null
  used_at: string | null
  hash: string | null
  source_url: string
  created_at: string | null
}

export type DocumentSummary = {
  id: string
  tenant_id: string
  dataset_id: string
  position: number | null
  data_source_type: string | null
  data_source_info: Record<string, unknown> | null
  dataset_process_rule_id: string | null
  batch: string
  name: string
  created_from: string | null
  created_by: string
  processing_started_at: string | null
  file_id: string | null
  word_count: number | null
  parsing_completed_at: string | null
  cleaning_completed_at: string | null
  splitting_completed_at: string | null
  tokens: number | null
  indexing_latency: number | null
  completed_at: string | null
  indexing_status: string | null
  enabled: boolean
  archived: boolean
  doc_type: string | null
  doc_metadata: unknown
  doc_form: string | null
  doc_language: string | null
  need_summary: boolean
  error: string | null
  created_at: string | null
  updated_at: string | null
}

export type SegmentSummary = {
  id: string
  tenant_id: string
  dataset_id: string
  document_id: string
  position: number
  content: string
  word_count: number
  tokens: number
  index_node_id: string | null
  index_node_hash: string | null
  enabled: boolean
  keywords: unknown
  sensitive_entities: unknown
  sensitive_entities_count: number
  sensitive_entities_memprivacy: unknown
  sensitive_entities_memprivacy_count: number
  sensitive_entities_memprivacy_17b: unknown
  sensitive_entities_memprivacy_17b_count: number
  status: string | null
  created_by: string
  indexing_at: string | null
  completed_at: string | null
  error: string | null
  hit_count: number
  created_at: string | null
  updated_at: string | null
}

export type FileChainEntry = {
  task_file: DetectionTaskFile
  document: DocumentSummary | null
  upload_file: UploadFileSummary | null
  segments_preview: SegmentSummary[]
  segments_count: number
  child_chunks_count: number
  metadata_bindings_count: number
}

export type DataRelationTaskDetailResponse = {
  task: DetectionTask
  dataset: DatasetSummary
  files_chain: FileChainEntry[]
}

export type DataRelationSegmentsResponse = {
  document: DocumentSummary
  segments: SegmentSummary[]
  total: number
  limit: number
  offset: number
}

export function getDataRelationOverview(
  datasetId: string,
): Promise<DataRelationOverviewResponse> {
  return get<DataRelationOverviewResponse>(`/datasets/${datasetId}/data-relation/overview`)
}

export function getDataRelationTaskDetail(
  datasetId: string,
  taskId: string,
  params?: { file_id?: string },
): Promise<DataRelationTaskDetailResponse> {
  const qs = params?.file_id ? `?file_id=${encodeURIComponent(params.file_id)}` : ''
  return get<DataRelationTaskDetailResponse>(
    `/datasets/${datasetId}/data-relation/task/${taskId}${qs}`,
  )
}

export function getDataRelationDocumentSegments(
  datasetId: string,
  documentId: string,
  params?: { keyword?: string, only_sensitive?: boolean, limit?: number, offset?: number },
): Promise<DataRelationSegmentsResponse> {
  const sp = new URLSearchParams()
  if (params?.keyword)
    sp.set('keyword', params.keyword)
  if (params?.only_sensitive)
    sp.set('only_sensitive', '1')
  if (params?.limit != null)
    sp.set('limit', String(params.limit))
  if (params?.offset != null)
    sp.set('offset', String(params.offset))
  const qs = sp.toString()
  return get<DataRelationSegmentsResponse>(
    `/datasets/${datasetId}/data-relation/document/${documentId}/segments${qs ? `?${qs}` : ''}`,
  )
}
