// 文档上传管理 (file manager) service layer.
//
// Mirrors the backend endpoints in api/controllers/console/raner/file_manager.py:
// - folder tree CRUD
// - file list / direct upload / download / preview / delete
// - quota + the five uploadcfg limits
// - resumable chunked-upload session endpoints
//
// All endpoints are scoped to the current dataset via the URL path and to the
// current user via the session cookie (the backend resolves owner_id from the
// logged-in account).

// eslint-disable-next-line no-restricted-imports
import { del, get, patch, post, put } from '../base'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FolderNode = {
  id: string
  parent_id: string | null
  name: string
  kind: string
  is_system: boolean
  file_count: number
  total_bytes: number
  children: FolderNode[]
}

// kinds of the restricted system libraries (02 速检文档（系统库） /
// 03 脱敏后文档（系统库）): files are synced in by the pipeline, so manual
// uploads and sub-folder creation are rejected server-side. The 01
// 敏感文档（用户库） (kind 'system') stays a normal upload target.
export const RESTRICTED_SYSTEM_FOLDER_KINDS: readonly string[] = ['system_quick', 'system_masked']

// Return a copy of the tree without folders whose kind is in `hiddenKinds`
// (recursively). Used by the 批次 pages' read-only left panel, which only
// exposes 01 敏感文档（用户库）: 02/03 are pipeline-maintained libraries the
// user never picks a folder from there. Never mutates the cached tree.
export function filterFolderTree(tree: FolderNode[], hiddenKinds: readonly string[]): FolderNode[] {
  if (!hiddenKinds.length)
    return tree
  const walk = (nodes: FolderNode[]): FolderNode[] => nodes
    .filter(node => !hiddenKinds.includes(node.kind))
    .map(node => (node.children.length
      ? { ...node, children: walk(node.children) }
      : node))
  return walk(tree)
}

export type UserUploadFile = {
  id: string
  folder_id: string | null
  original_name: string
  ext: string
  size_bytes: number
  file_hash: string | null
  created_at: string | null
  updated_at: string | null
  // 来源标记：'user'（默认）= 真实上传行；'dataset' = 02 速检文档（系统库）
  // 虚拟行（数据集文档投影）；'masked' = 03 脱敏后文档（系统库）虚拟行
  // （doc_masking_task_files 输出）。虚拟行只读：不显示勾选框与删除按钮。
  source?: string
  // Masked outputs live in doc_masking_task_files (storage-only), so the
  // list marks a source row instead of listing them as uploads.
  masked?: boolean
  masked_at?: string | null
  // 该源文件已脱敏的版本数量（doc_masking_task_files MASKED 行数）。
  masked_version_count?: number
}

export type UploadSessionStatus
  = | 'pending'
    | 'uploading'
    | 'paused'
    | 'success'
    | 'failed'
    | 'canceled'

export type UserUploadSession = {
  id: string
  folder_id: string | null
  original_name: string
  ext: string
  size_bytes: number
  file_hash: string
  total_chunks: number
  uploaded_count: number
  status: UploadSessionStatus
  error_message: string | null
  storage_key: string | null
  created_at: string | null
  updated_at: string | null
  uploaded_chunk_indexes?: number[] | null
}

export type UploadLimits = {
  DOC_SIZE: number
  VIDEO_SIZE: number
  AUDIO_SIZE: number
  USER_QUOTA: number
  CHUNK_THRESHOLD: number
}

export type QuotaUsage = {
  used_bytes: number
  total_bytes: number
  remaining_bytes: number
}

// ---------------------------------------------------------------------------
// Folder endpoints
// ---------------------------------------------------------------------------

export function fetchFolderTree(datasetId: string): Promise<{ tree: FolderNode[] }> {
  return get<{ tree: FolderNode[] }>(`/datasets/${datasetId}/file-manager/tree`)
}

export function createFolder(
  datasetId: string,
  payload: { name: string, parent_id: string | null },
): Promise<{ id: string, parent_id: string | null, name: string }> {
  return post(`/datasets/${datasetId}/file-manager/folders`, { body: payload })
}

export function renameFolder(
  datasetId: string,
  folderId: string,
  name: string,
): Promise<{ id: string, name: string, parent_id: string | null }> {
  return patch(`/datasets/${datasetId}/file-manager/folders/${folderId}`, { body: { name } })
}

export function deleteFolder(datasetId: string, folderId: string): Promise<void> {
  return del(`/datasets/${datasetId}/file-manager/folders/${folderId}`)
}

/**
 * Ensure a nested path of folders exists under an optional starting parent.
 *
 * Used by the directory-upload flow to mirror the local sub-folder tree
 * server-side.  ``pathParts`` are the ordered folder names from parent to
 * deepest.  Folders that already exist are reused; missing ones are created.
 * Returns the deepest folder's id/name so callers can upload files into it
 * immediately.
 */
export function ensureFolderPath(
  datasetId: string,
  args: { parentId: string | null, pathParts: string[] },
): Promise<{ id: string, parent_id: string | null, name: string }> {
  return post(`/datasets/${datasetId}/file-manager/folders:ensurePath`, {
    body: { parent_id: args.parentId, path_parts: args.pathParts },
  })
}

// ---------------------------------------------------------------------------
// File endpoints
// ---------------------------------------------------------------------------

export function fetchFiles(
  datasetId: string,
  folderId: string | null,
  sortBy?: string,
  sortDir?: string,
): Promise<{ files: UserUploadFile[] }> {
  const params = new URLSearchParams()
  if (folderId)
    params.set('folder_id', folderId)
  if (sortBy)
    params.set('sort_by', sortBy)
  if (sortDir)
    params.set('sort_dir', sortDir)
  const qs = params.toString()
  return get<{ files: UserUploadFile[] }>(`/datasets/${datasetId}/file-manager/files${qs ? `?${qs}` : ''}`)
}

export type FetchFilesPagedParams = {
  folderId: string | null
  sortBy?: string
  sortDir?: string
  /** 1-based page number. */
  page?: number
  limit?: number
  /** Server-side case-insensitive file name filter. */
  keyword?: string
}

export type FetchFilesPagedResponse = {
  files: UserUploadFile[]
  total: number
  page: number
  limit: number
}

/**
 * Server-side paginated file list (脱敏页使用)。
 *
 * 后端仅在显式传 page/limit 时启用分页，未传时保持全量返回，因此
 * ``fetchFiles`` 的既有调用方不受影响。
 */
export function fetchFilesPaged(
  datasetId: string,
  params: FetchFilesPagedParams,
): Promise<FetchFilesPagedResponse> {
  const sp = new URLSearchParams()
  if (params.folderId)
    sp.set('folder_id', params.folderId)
  if (params.sortBy)
    sp.set('sort_by', params.sortBy)
  if (params.sortDir)
    sp.set('sort_dir', params.sortDir)
  if (params.page)
    sp.set('page', String(params.page))
  if (params.limit)
    sp.set('limit', String(params.limit))
  if (params.keyword)
    sp.set('keyword', params.keyword)
  return get<FetchFilesPagedResponse>(`/datasets/${datasetId}/file-manager/files?${sp.toString()}`)
}

export function deleteFile(datasetId: string, fileId: string): Promise<{ deleted: number }> {
  return del(`/datasets/${datasetId}/file-manager/files/${fileId}`)
}

export function batchDeleteFiles(
  datasetId: string,
  fileIds: string[],
): Promise<{ deleted: number }> {
  return post(`/datasets/${datasetId}/file-manager/files:batchDelete`, {
    body: { file_ids: fileIds },
  })
}

/** Build the URL used by <a download> / window.open for the download endpoint. */
export function buildDownloadUrl(datasetId: string, fileId: string): string {
  return `/console/api/datasets/${datasetId}/file-manager/files/${fileId}/download`
}

/** Build the URL used by preview iframes / <img> / <video> / <audio>. */
export function buildPreviewUrl(datasetId: string, fileId: string): string {
  return `/console/api/datasets/${datasetId}/file-manager/files/${fileId}/preview`
}

/**
 * Fetch a user-uploaded file's bytes through the authenticated console API
 * client (cookies / CORS handled by the shared base fetch). The fileManager
 * preview page uses this to feed the doc-masking compare renderers through
 * their optional ``dataLoader`` prop; ``getAbortController`` lets the caller
 * cancel the in-flight request on unmount.
 */
export async function fetchFileManagerPreviewArrayBuffer(
  datasetId: string,
  fileId: string,
  getAbortController?: (controller: AbortController) => void,
): Promise<ArrayBuffer> {
  const res = await get<Response>(
    `/datasets/${datasetId}/file-manager/files/${fileId}/preview`,
    {},
    { needAllResponseContent: true, getAbortController },
  )
  return res.arrayBuffer()
}

/**
 * Same endpoint as ``fetchFileManagerPreviewArrayBuffer``, decoded as text
 * for the txt/csv/html previews. The endpoint serves raw bytes; decoding
 * follows the response Content-Type charset (utf-8 for text types).
 */
export async function fetchFileManagerPreviewText(
  datasetId: string,
  fileId: string,
  getAbortController?: (controller: AbortController) => void,
): Promise<string> {
  const res = await get<Response>(
    `/datasets/${datasetId}/file-manager/files/${fileId}/preview`,
    {},
    { needAllResponseContent: true, getAbortController },
  )
  return res.text()
}

// ---------------------------------------------------------------------------
// Quota + limits
// ---------------------------------------------------------------------------

export function fetchQuota(datasetId: string): Promise<QuotaUsage> {
  return get<QuotaUsage>(`/datasets/${datasetId}/file-manager/quota`)
}

export type FileManagerSummary = {
  file_count: number
  folder_count: number
}

export function fetchSummary(datasetId: string): Promise<FileManagerSummary> {
  return get<FileManagerSummary>(`/datasets/${datasetId}/file-manager/summary`)
}

export function fetchLimits(datasetId: string): Promise<UploadLimits> {
  return get<UploadLimits>(`/datasets/${datasetId}/file-manager/limits`)
}

export function updateLimits(
  datasetId: string,
  updates: Partial<UploadLimits>,
): Promise<UploadLimits> {
  return put<UploadLimits>(`/datasets/${datasetId}/file-manager/limits`, { body: updates })
}

// ---------------------------------------------------------------------------
// Processable file types (allowed-extensions)
// ---------------------------------------------------------------------------

export type AllowedExtensionGates = {
  /** ffmpeg on PATH — required for audio/video detection. */
  ffmpeg: boolean
  /** soffice resolvable — required for legacy .doc/.xls. */
  libreoffice: boolean
  /** audiodetect toggle on + SenseVoiceSmall/fsmn-vad model dirs present. */
  audio_model: boolean
}

export type AllowedExtensions = {
  /** Master list grouped by category — the checkbox options. */
  groups: Record<string, string[]>
  /** Admin-checked subset (lower-cased, no dot) — the stored intent. */
  allowed: string[]
  /** Upload gate = allowed ∩ runtime capability. What enqueue/backend enforce. */
  effective: string[]
  /** Runtime capability probe results, for Settings hints. */
  gates: AllowedExtensionGates
}

export function fetchAllowedExtensions(datasetId: string): Promise<AllowedExtensions> {
  return get<AllowedExtensions>(`/datasets/${datasetId}/file-manager/allowed-extensions`)
}

export function updateAllowedExtensions(
  datasetId: string,
  allowed: string[],
): Promise<AllowedExtensions> {
  return put<AllowedExtensions>(`/datasets/${datasetId}/file-manager/allowed-extensions`, { body: { allowed } })
}

// ---------------------------------------------------------------------------
// Direct upload (small files)
// ---------------------------------------------------------------------------

export type DirectUploadResponse = {
  session: UserUploadSession
  file: UserUploadFile
}

export function directUpload(
  datasetId: string,
  args: {
    file: File
    folderId: string | null
    fileHash: string
  },
): Promise<DirectUploadResponse> {
  const form = new FormData()
  form.append('file', args.file)
  if (args.folderId)
    form.append('folder_id', args.folderId)
  form.append('file_hash', args.fileHash)
  // bodyStringify:false + deleteContentType — send the FormData as a real
  // multipart body (the default json: option would stringify it and the
  // backend would 400 with "缺少 file 字段").
  return post<DirectUploadResponse>(`/datasets/${datasetId}/file-manager/files`, {
    body: form,
  }, { bodyStringify: false, deleteContentType: true })
}

// ---------------------------------------------------------------------------
// Chunked (resumable) upload
// ---------------------------------------------------------------------------

export type InitUploadResponse = {
  session_id: string
  uploaded_chunk_indexes: number[]
  resumed: boolean
  session: UserUploadSession
}

export function initUpload(
  datasetId: string,
  payload: {
    original_name: string
    ext: string
    size_bytes: number
    file_hash: string
    total_chunks: number
    folder_id: string | null
  },
): Promise<InitUploadResponse> {
  return post<InitUploadResponse>(`/datasets/${datasetId}/file-manager/uploads/init`, {
    body: payload,
  })
}

export function failUpload(
  datasetId: string,
  sessionId: string,
  errorMessage: string,
): Promise<{ session: UserUploadSession }> {
  return post<{ session: UserUploadSession }>(
    `/datasets/${datasetId}/file-manager/uploads/${sessionId}/fail`,
    { body: { error_message: errorMessage } },
  )
}

export function uploadChunk(
  datasetId: string,
  args: {
    session_id: string
    chunk_index: number
    chunk: Blob
  },
): Promise<{
  session_id: string
  chunk_index: number
  uploaded_count: number
  total_chunks: number
  duplicate: boolean
}> {
  const form = new FormData()
  form.append('session_id', args.session_id)
  form.append('chunk_index', String(args.chunk_index))
  form.append('file', args.chunk, `chunk-${args.chunk_index}`)
  // Same multipart handling as directUpload (see comment there).
  return post(`/datasets/${datasetId}/file-manager/uploads/chunk`, { body: form }, { bodyStringify: false, deleteContentType: true })
}

export function mergeUpload(
  datasetId: string,
  sessionId: string,
  conflictPolicy: NameConflictPolicy = 'rename',
): Promise<{ file: UserUploadFile }> {
  return post(`/datasets/${datasetId}/file-manager/uploads/merge`, {
    body: { session_id: sessionId, conflict_policy: conflictPolicy },
  })
}

// ---------------------------------------------------------------------------
// Same-name conflicts
// ---------------------------------------------------------------------------

/** Same-name handling chosen by the user in the upload conflict dialog. */
export type NameConflictPolicy = 'reject' | 'overwrite' | 'rename'

export type NameConflictItem = {
  folder_id: string | null
  name: string
}

/** Ask the backend which of these names already exist in their target folders. */
export function checkNameConflicts(
  datasetId: string,
  items: NameConflictItem[],
): Promise<{ conflicts: NameConflictItem[] }> {
  return post(`/datasets/${datasetId}/file-manager/files:checkConflicts`, {
    body: { items },
  })
}

export function fetchUploadSessions(
  datasetId: string,
  filter?: { status?: UploadSessionStatus, name?: string, page?: number, limit?: number },
): Promise<{ sessions: UserUploadSession[], total: number, page: number, limit: number }> {
  const params = new URLSearchParams()
  if (filter?.status)
    params.set('status', filter.status)
  if (filter?.name)
    params.set('name', filter.name)
  if (filter?.page !== undefined)
    params.set('page', String(filter.page))
  if (filter?.limit !== undefined)
    params.set('limit', String(filter.limit))
  const qs = params.toString()
  return get<{ sessions: UserUploadSession[], total: number, page: number, limit: number }>(
    `/datasets/${datasetId}/file-manager/uploads${qs ? `?${qs}` : ''}`,
  )
}

export function fetchUploadSession(
  datasetId: string,
  sessionId: string,
): Promise<UserUploadSession> {
  return get<UserUploadSession>(`/datasets/${datasetId}/file-manager/uploads/${sessionId}`)
}

export function pauseUpload(
  datasetId: string,
  sessionId: string,
): Promise<{ session: UserUploadSession }> {
  return post(`/datasets/${datasetId}/file-manager/uploads/${sessionId}/pause`, { body: {} })
}

export function resumeUpload(
  datasetId: string,
  sessionId: string,
): Promise<{ session: UserUploadSession, uploaded_chunk_indexes: number[] }> {
  return post(`/datasets/${datasetId}/file-manager/uploads/${sessionId}/resume`, { body: {} })
}

export function cancelUpload(
  datasetId: string,
  sessionId: string,
): Promise<{ session: UserUploadSession }> {
  return post(`/datasets/${datasetId}/file-manager/uploads/${sessionId}/cancel`, { body: {} })
}

export function deleteUploadSessionRecord(
  datasetId: string,
  sessionId: string,
): Promise<void> {
  return del(`/datasets/${datasetId}/file-manager/uploads/${sessionId}`)
}

// ---------------------------------------------------------------------------
// Delete audit logs (数据审计 page)
// ---------------------------------------------------------------------------

export type DeleteAuditResult = 'success' | 'partial' | 'failed' | 'rejected'

export type DeleteAuditLog = {
  id: string
  batch_id: string | null
  tenant_id: string
  dataset_id: string
  operator_id: string
  operator_name: string
  operator_ip: string | null
  user_agent: string | null
  menu_code: string
  menu_name: string
  page_route: string | null
  system_method: string
  delete_mode: string
  operation_type: string
  api_method: string | null
  api_path: string | null
  table_name: string
  file_id: string | null
  file_name: string
  file_ext: string | null
  file_size_bytes: number | null
  file_hash: string | null
  folder_id: string | null
  folder_path: string | null
  storage_key: string | null
  deleted_rows: number
  storage_deleted: number
  affected_tables: { table: string, rows?: number, objects?: number }[] | null
  related_leftover: Record<string, number> | null
  result: DeleteAuditResult
  error_message: string | null
  request_id: string | null
  reason: string | null
  deleted_at: string | null
}

export type DeleteAuditLogListResponse = {
  data: DeleteAuditLog[]
  total: number
  page: number
  limit: number
}

export function fetchDeleteAuditLogs(
  datasetId: string,
  filter?: {
    keyword?: string
    result?: string
    sort?: string
    page?: number
    limit?: number
  },
): Promise<DeleteAuditLogListResponse> {
  const params = new URLSearchParams()
  if (filter?.keyword)
    params.set('keyword', filter.keyword)
  if (filter?.result)
    params.set('result', filter.result)
  if (filter?.sort)
    params.set('sort', filter.sort)
  if (filter?.page !== undefined)
    params.set('page', String(filter.page))
  if (filter?.limit !== undefined)
    params.set('limit', String(filter.limit))
  const qs = params.toString()
  return get<DeleteAuditLogListResponse>(
    `/datasets/${datasetId}/file-manager/delete-audits${qs ? `?${qs}` : ''}`,
  )
}
