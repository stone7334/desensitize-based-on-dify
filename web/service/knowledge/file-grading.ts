// eslint-disable-next-line no-restricted-imports
import { get, post } from '../base'

// GB/T 42460-2023 levels, mirroring services/file_grading_service.py GB_LEVELS.
// 1级 = highest risk (direct identifiers) … 4级 = no identifiers.
export const GB_LEVELS = [1, 2, 3, 4] as const

export type GbLevel = (typeof GB_LEVELS)[number]

export type FileTypeDistributionItem = {
  entity_type: string
  count: number
}

export type TopRiskFile = {
  id: string
  file_name: string
  file_path: string
  ext: string
  gb_level: GbLevel
  entity_count: number
  top_types: FileTypeDistributionItem[]
}

// Per-extension grade composition (stacked bar, mirrors the analysis page).
export type ExtGradeRow = {
  ext: string
  1: number
  2: number
  3: number
  4: number
}

// One day of the 14-day grading trend, keyed by GB/T level.
export type TrendDayRow = {
  date: string
  L1: number
  L2: number
  L3: number
  L4: number
}

export type FileGradingSummaryResponse = {
  total_files: number
  /** GB/T level ("1"~"4") → file count. */
  grade_counts: Record<string, number>
  total_entities: number
  /** Share of 1级 files among all graded files (integer percent). */
  high_risk_ratio: number
  entity_type_distribution: FileTypeDistributionItem[]
  top_risk_files: TopRiskFile[]
  ext_grade_distribution: ExtGradeRow[]
  trend_14d: TrendDayRow[]
}

export type GradedFile = {
  id: string
  task_id: string
  file_name: string
  file_path: string
  ext: string
  file_size: number | null
  gb_level: GbLevel
  entity_count: number
  top_types: FileTypeDistributionItem[]
  detected_at: string | null
}

export type GradedFileListResponse = {
  data: GradedFile[]
  total: number
  page: number
  limit: number
}

export function getFileGradingSummary(datasetId: string): Promise<FileGradingSummaryResponse> {
  return get<FileGradingSummaryResponse>(`/datasets/${datasetId}/file-grading/summary`)
}

export function listGradedFiles(datasetId: string, params?: {
  page?: number
  limit?: number
  gbLevel?: GbLevel
  search?: string
}): Promise<GradedFileListResponse> {
  const sp = new URLSearchParams()
  if (params?.page)
    sp.set('page', String(params.page))
  if (params?.limit)
    sp.set('limit', String(params.limit))
  if (params?.gbLevel)
    sp.set('gb_level', String(params.gbLevel))
  if (params?.search)
    sp.set('search', params.search)
  const qs = sp.toString()
  return get<GradedFileListResponse>(`/datasets/${datasetId}/file-grading/files${qs ? `?${qs}` : ''}`)
}

// ---------------------------------------------------------------------------
// 文件定级工作台 (fileGradingFiles page) — records / grade-all APIs.
// ---------------------------------------------------------------------------

// One graded-file record row (records list).
export type FileGradingTypeDistributionItem = {
  type: string
  /** Legacy PL level tag kept in the persisted histogram (metadata only). */
  level: string
  count: number
}

export type FileGradingRecord = {
  /** Grading-record id; for not-yet-graded files it is the synthetic `file:<file_id>`. */
  id: string
  /** Uploaded file id inside the document library. */
  file_id: string | null
  file_name: string
  file_path: string
  ext: string
  /** GB/T 42460-2023 level; null = not graded yet (or legacy row). */
  gb_level: GbLevel | null
  entity_count: number
  type_distribution: FileGradingTypeDistributionItem[]
  report_no: string | null
  /** Grading source: "masking" (脱敏优先), "detection" (检测 only), or null (legacy). */
  data_source: 'masking' | 'detection' | null
  detected_at: string | null
  graded_at: string | null
  /** false = uploaded file without a grading record yet. */
  graded: boolean
}

export type FileGradingRecordListResponse = {
  data: FileGradingRecord[]
  total: number
  page: number
  limit: number
  has_more: boolean
}

export type GradeAllFilesResponse = {
  result: string
  graded: number
  total: number
}

export function gradeAllFiles(datasetId: string): Promise<GradeAllFilesResponse> {
  return post<GradeAllFilesResponse>(`/datasets/${datasetId}/file-grading/grade-all`, { body: {} })
}

export type GradeFileRecordsResponse = {
  result: string
  graded: number
  total: number
}

export function gradeFileRecords(datasetId: string, recordIds: string[], fileIds: string[] = []): Promise<GradeFileRecordsResponse> {
  return post<GradeFileRecordsResponse>(`/datasets/${datasetId}/file-grading/records/grade`, { body: { record_ids: recordIds, file_ids: fileIds } })
}

export function listFileGradingRecords(datasetId: string, params?: {
  page?: number
  limit?: number
  gbLevel?: GbLevel
  keyword?: string
  // 文档库目录过滤：只返回该目录（不含子目录）下的文件；未定级文件也会返回。
  folderId?: string
}): Promise<FileGradingRecordListResponse> {
  const sp = new URLSearchParams()
  if (params?.page)
    sp.set('page', String(params.page))
  if (params?.limit)
    sp.set('limit', String(params.limit))
  if (params?.gbLevel)
    sp.set('gb_level', String(params.gbLevel))
  if (params?.keyword)
    sp.set('keyword', params.keyword)
  if (params?.folderId)
    sp.set('folder_id', params.folderId)
  const qs = sp.toString()
  return get<FileGradingRecordListResponse>(`/datasets/${datasetId}/file-grading/records${qs ? `?${qs}` : ''}`)
}

/** Single persisted record — header info for the GB/T trace page. */
export function getFileGradingRecord(datasetId: string, recordId: string): Promise<FileGradingRecord> {
  return get<FileGradingRecord>(`/datasets/${datasetId}/file-grading/records/${recordId}`)
}
