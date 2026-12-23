// eslint-disable-next-line no-restricted-imports
import { del, get, post } from '../base'

export type DocMaskingTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted'

// pending → masking → masked / failed (no upload/index stages)
export type DocMaskingTaskFileStatus = 'pending' | 'masking' | 'masked' | 'failed'

/**
 * One processing unit inside the ``paragraph`` stage trail. ``unit_kind``
 * is ``paragraph`` / ``line`` / ``node`` / ``row`` / ``page`` / ``image``
 * / ``embedded`` (``unknown`` for the synthetic row of a failed unit whose
 * completion tick never fired). Range fields are 1-based; token fields are
 * the aggregated usage of the model calls made by this unit.
 */
export type MaskingProgressDetail = {
  index: number
  status: 'completed' | 'failed' | 'interrupted'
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
}

/**
 * One stage of a file's persisted progress trail. Written once when the
 * file reaches a terminal state; audio files report decode…mask, video
 * files v_decode…v_remux, every other format a single ``paragraph``
 * pseudo-stage. Only the stage that was running when the file failed /
 * was interrupted carries the non-completed status.
 */
export type MaskingProgressHistoryEntry = {
  stage: string
  processed: number
  total: number
  status: 'completed' | 'failed' | 'interrupted'
  details?: MaskingProgressDetail[] | null
}

export type DocMaskingTaskFile = {
  id: string
  task_id: string
  file_path: string
  file_name: string
  file_size: number | null
  status: DocMaskingTaskFileStatus
  // 该版本脱敏时实际使用的 RaNER 模型槽位（base/large/简历 对应的 01/02/03）；
  // 历史行与非 RaNER 模式为 null，展示时回退为通用文案。
  raner_model_key?: string | null
  // 该版本实际调用图像检测使用的引擎值（ocr / vl / ol:.. / oc:..）；未调用
  // 图像检测与历史行为 null。
  image_engine?: string | null
  // 该版本实际走音频模型链路时记录的模型标识（SenseVoiceSmall）；未走音频
  // 链路与历史行为 null。
  audio_model?: string | null
  // 该版本实际调用人像检测模型时记录的标识（BlazeFace）；未调用与历史行为 null。
  face_model?: string | null
  // Masked copy written next to the original file on local disk
  output_path: string | null
  output_file_name: string | null
  text_entities_count: number
  image_entities_count: number
  images_masked_count: number
  // LLM usage collected while masking this file (same口径 as detection task
  // files): Tokens = prompt + completion, 生成速率 = completion_tokens /
  // summed per-call latency. 0/NULL for rows masked before this was
  // collected and for RaNER (mode "1"), which calls no LLM.
  total_tokens: number
  completion_tokens: number | null
  llm_latency: number | null
  generation_rate: number | null
  progress_history?: MaskingProgressHistoryEntry[] | null
  error_message: string | null
  masked_at: string | null
  started_at: string | null
  completed_at: string | null
  created_at: string | null
  updated_at: string | null
}

export type DocMaskingTask = {
  id: string
  dataset_id: string
  name: string
  description: string | null
  status: DocMaskingTaskStatus
  mode: string
  // RaNER 模式（mode='1'）下本次运行实际使用的模型槽位 key；null/undefined
  // 表示历史任务（mode='1' 的旧数据）或非 RaNER 模式。
  raner_model_key?: string | null
  total_files: number
  completed_files: number
  failed_files: number
  current_file_index: number
  current_file_name: string | null
  // Paragraph masking progress of the current file (no upload/segments)
  current_paragraph_index: number
  current_paragraph_total: number
  // Current pipeline stage of the current file (audio masking only):
  // 'decode' | 'vad' | 'asr' | 'detect' | 'mask'. NULL for non-audio formats.
  current_stage: string | null
  started_at: string | null
  completed_at: string | null
  processing_started_at: string | null
  created_by: string
  created_at: string | null
  updated_at: string | null
  total_tokens?: number
  total_completion_tokens?: number | null
  total_llm_latency?: number | null
}

export type DocMaskingTaskDetail = DocMaskingTask & {
  files?: DocMaskingTaskFile[]
}

export type DocMaskingTaskProgressResponse = {
  task: DocMaskingTask
  files: DocMaskingTaskFile[]
}

export type DocMaskingTaskListResponse = {
  tasks: DocMaskingTask[]
  total: number
  page: number
  limit: number
}

export type CreateDocMaskingTaskRequest = {
  name: string
  description?: string
  file_paths: string[]
}

export function listDocMaskingTasks(
  datasetId: string,
  params?: { name?: string, dateFrom?: string, dateTo?: string, page?: number, limit?: number },
): Promise<DocMaskingTaskListResponse> {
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
  const qs = sp.toString()
  return get<DocMaskingTaskListResponse>(`/datasets/${datasetId}/doc-masking-tasks${qs ? `?${qs}` : ''}`)
}

export function createDocMaskingTask(
  datasetId: string,
  data: CreateDocMaskingTaskRequest,
): Promise<DocMaskingTask> {
  return post<DocMaskingTask>(`/datasets/${datasetId}/doc-masking-tasks`, { body: data })
}

export function getDocMaskingTask(
  datasetId: string,
  taskId: string,
): Promise<DocMaskingTaskDetail> {
  return get<DocMaskingTaskDetail>(`/datasets/${datasetId}/doc-masking-tasks/${taskId}`)
}

export function deleteDocMaskingTask(
  datasetId: string,
  taskId: string,
): Promise<{ success: boolean }> {
  return del<{ success: boolean }>(`/datasets/${datasetId}/doc-masking-tasks/${taskId}`)
}

export function batchDeleteDocMaskingTasks(
  datasetId: string,
  taskIds: string[],
): Promise<{ success: boolean, deleted_count: number }> {
  return post<{ success: boolean, deleted_count: number }>(`/datasets/${datasetId}/doc-masking-tasks/batch-delete`, { body: { task_ids: taskIds } })
}

/**
 * 删除单个脱敏副本（文件清单里的橙色历史版本行）。
 *
 * 后端会同时删除该版本的任务文件行（含实体明细 / 转写 / 用量等 JSON 列）
 * 和产物本体（storage 对象或旧本地模式的磁盘文件），并重算所属任务的计数。
 * ``artifact_deleted`` 为 false 表示产物清理失败（数据库行已删除）。
 */
export function deleteDocMaskingTaskFile(
  datasetId: string,
  taskFileId: string,
): Promise<{ success: boolean, task_file_id: string, task_id: string, artifact_deleted: boolean }> {
  return del<{ success: boolean, task_file_id: string, task_id: string, artifact_deleted: boolean }>(
    `/datasets/${datasetId}/doc-masking-task-files/${taskFileId}`,
  )
}

export function runDocMaskingTask(
  datasetId: string,
  taskId: string,
): Promise<DocMaskingTask> {
  return post<DocMaskingTask>(`/datasets/${datasetId}/doc-masking-tasks/${taskId}/run`, { body: {} })
}

export function getDocMaskingTaskProgress(
  datasetId: string,
  taskId: string,
): Promise<DocMaskingTaskProgressResponse> {
  return get<DocMaskingTaskProgressResponse>(`/datasets/${datasetId}/doc-masking-tasks/${taskId}/progress`)
}

export function stopDocMaskingTask(
  datasetId: string,
  taskId: string,
): Promise<DocMaskingTask> {
  return post<DocMaskingTask>(`/datasets/${datasetId}/doc-masking-tasks/${taskId}/stop`, { body: {} })
}

/**
 * Find the latest masked task file for a given original file path.
 *
 * The backend reads the stored ``output_path`` from the latest ``masked``
 * task-file row matching the original path (case-insensitive for Windows
 * drive letters). Returns the task file row or null when no completed
 * masked copy exists.
 */
export function getMaskedFileByOriginalPath(
  datasetId: string,
  filePath: string,
  taskFileId?: string | null,
): Promise<{ file: DocMaskingTaskFile | null }> {
  const sp = new URLSearchParams({ file_path: filePath })
  // 传入 task_file_id 时后端精确返回该历史版本，否则返回最新版本。
  if (taskFileId)
    sp.set('task_file_id', taskFileId)
  return get<{ file: DocMaskingTaskFile | null }>(`/datasets/${datasetId}/doc-masking-tasks/by-file?${sp.toString()}`)
}

/**
 * One masked output of a green source file.  A source can be masked
 * repeatedly across tasks, each successful run producing one version.
 */
export type MaskingMappingOutput = {
  task_file_id: string
  task_id: string
  task_name: string
  mode: string
  // 该版本脱敏时实际使用的 RaNER 槽位；null 表示历史数据或非 RaNER 模式。
  raner_model_key?: string | null
  // 该版本实际调用图像检测使用的引擎值；null 表示未调用图像检测或历史数据。
  image_engine?: string | null
  // 该版本实际走音频模型链路时记录的模型标识；null 表示未走音频链路或历史数据。
  audio_model?: string | null
  // 该版本实际调用人像检测模型时记录的标识；null 表示未调用或历史数据。
  face_model?: string | null
  output_path: string
  output_file_name: string | null
  file_size: number | null
  masked_at: string | null
  text_entities_count: number
  image_entities_count: number
}

/**
 * Map keyed by the normalised source file path (lowercased on Windows),
 * each value being every masked version in chronological (oldest-first)
 * order.
 */
export type MaskingMappingsResponse = {
  mappings: Record<string, MaskingMappingOutput[]>
}

/**
 * Batch-fetch every masked output for a list of green source file paths.
 * Feeds the file list's expandable masked-copy children and the model
 * comparison page.
 *
 * Uses POST with a JSON body: a GET query string overflows gunicorn's
 * default 4094-byte request-line limit once a folder holds ~30 library
 * paths (the path list is percent-encoded UTF-8).  The backend keeps the
 * GET variant for backwards compatibility.
 */
export function getMaskingMappings(
  datasetId: string,
  filePaths: string[],
): Promise<MaskingMappingsResponse> {
  return post<MaskingMappingsResponse>(
    `/datasets/${datasetId}/doc-masking-tasks/mappings`,
    { body: { file_paths: filePaths } },
  )
}

// ---- Detected-entity detail (feeds the masking type sidebar) -----------

/** docx location of a text entity (paragraph / table-row-column). */
export type MaskedTextEntityLocation = {
  paragraph_index: number
  in_table: boolean
  table_index?: number
  table_path?: number[]
  row_index?: number
  col_index?: number
  cell_paragraph_index?: number
  /** Audio masking alias: the VAD segment the entity was found in. */
  segment_index?: number
}

/**
 * One VAD sentence segment of a masked audio file (audio masking only).
 * ``start_ms`` / ``end_ms`` are absolute playback positions; ``text`` is
 * the SenseVoiceSmall transcript used for detection and token mapping.
 */
export type TranscriptSegment = {
  index: number
  start_ms: number
  end_ms: number
  text: string
}

/**
 * Complete OCR text of one stable picture (video masking only).
 * ``start_ms`` / ``end_ms`` are the picture's timeline range; ``text`` is
 * every OCR line of that picture joined with newlines — saved regardless of
 * whether the picture hit a sensitive entity.
 */
export type FrameOcrSegment = {
  index: number
  start_ms: number
  end_ms: number
  text: string
}

export type MaskedTextEntity = {
  kind: 'text'
  entity_text: string
  entity_type: string
  code?: string | null
  start: number
  end: number
  /**
   * Actual char offsets rewritten to star placeholders.  When a type's
   *  ``mask_char_rule`` masks only a sub-range of the entity, these differ
   *  from the original ``start``/``end``.  Fallback to ``start``/``end`` for
   *  files produced before this field existed.
   */
  mask_start?: number
  mask_end?: number
  prob?: number | null
  source?: string | null
  privacy_level?: string | null
  location: MaskedTextEntityLocation
  /** PDF text redaction: 0-based page index the entity was found on. */
  image_index?: number
  /**
   * PDF text redaction: 0–1000 normalised bbox quad ([[x,y]×4]) so the
   * compare view can highlight text entities the same way as image ones.
   */
  image_bbox?: number[] | number[][] | null
}

export type MaskedImageEntity = {
  kind: 'image'
  entity_text: string
  entity_type: string
  code?: string | null
  prob?: number | null
  source?: string | null
  image_index: number
  image_part: string
  /** Flat [x1,y1,x2,y2] (Qwen2-VL) or four-point polygon [[x,y] × 4] (PP-OCR), 0–1000. */
  image_bbox?: number[] | number[][] | null
  /**
   * OCR-only: one axis-aligned [x1,y1,x2,y2] (0–1000) box per character of
   * ``entity_text``. Absent for Qwen2-VL detections and for OCR rows whose
   * word output couldn't be aligned with the recognised text.
   */
  image_char_bboxes?: number[][] | null
  image_url?: string | null
  /**
   * Video frames only (方案A 画面文字报告): the stable picture's time range on
   * the timeline in ms.  Absent for embedded xlsx/docx images, whose location
   * is the document, not a timeline position.
   */
  frame_start_ms?: number
  frame_end_ms?: number
  /**
   * Video frames only: the model detected this entity but it matched no OCR
   * line (row filtered or mis-recognized) — no time anchor, no bbox, never
   * painted.  Kept in the report so the sidebar still lists it (「未定位」).
   */
  frame_unmatched?: boolean
}

export type MaskedTaskFileEntitiesResponse = {
  file_id: string
  task_id: string
  file_name: string
  status: DocMaskingTaskFileStatus
  text_entities: MaskedTextEntity[]
  image_entities: MaskedImageEntity[]
  text_entities_count: number
  image_entities_count: number
  /** Video only: how many picture entities were actually painted (0 when 画面涂抹 off). */
  images_masked_count?: number
  /** Audio masking only: VAD sentence segments (empty for other formats). */
  transcript_segments?: TranscriptSegment[]
  /** Video masking only: complete OCR text of every stable picture. */
  frame_ocr_segments?: FrameOcrSegment[]
}

export function getMaskedTaskFileEntities(
  datasetId: string,
  fileId: string,
): Promise<MaskedTaskFileEntitiesResponse> {
  return get<MaskedTaskFileEntitiesResponse>(
    `/datasets/${datasetId}/doc-masking-task-files/${fileId}/entities`,
  )
}

/**
 * Fetch a doc-masking html-preview document as text.
 *
 * The compare view needs same-origin DOM access (zoom fit, jump highlight,
 * scroll sync), so the HTML is fetched here with auth and loaded by the
 * component via a blob URL instead of a direct cross-origin iframe src.
 * The backend always re-serializes the document as UTF-8, so Response.text()
 * decodes it correctly.
 */
export async function fetchHtmlPreviewText(
  datasetId: string,
  path: string,
  panel: 'original' | 'masked',
  taskFileId: string | null,
  getAbortController?: (controller: AbortController) => void,
): Promise<string> {
  const sp = new URLSearchParams({ path, panel })
  if (taskFileId)
    sp.set('task_file_id', taskFileId)
  const res = await get<Response>(
    `/datasets/${datasetId}/doc-masking-tasks/html-preview?${sp.toString()}`,
    {},
    { needAllResponseContent: true, getAbortController },
  )
  return res.text()
}
