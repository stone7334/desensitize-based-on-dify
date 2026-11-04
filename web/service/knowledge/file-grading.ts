// eslint-disable-next-line no-restricted-imports
import { get, post } from '../base'

// Grade keys mirror services/file_grading_service.py ALL_GRADES.
// PL4 > PL3-3 > PL3-2 > PL3-1 > PL2, PL1 = detected but nothing found.
export const FILE_GRADES = ['PL4', 'PL3-3', 'PL3-2', 'PL3-1', 'PL2', 'PL1'] as const

export type FileGrade = (typeof FILE_GRADES)[number]

export type FileTypeDistributionItem = {
  entity_type: string
  count: number
}

export type TopRiskFile = {
  id: string
  file_name: string
  file_path: string
  ext: string
  grade: FileGrade
  entity_count: number
  pl4_count: number
  pl3_count: number
  pl2_count: number
  top_types: FileTypeDistributionItem[]
}

// Per-extension grade composition (stacked bar, mirrors the analysis page).
export type ExtGradeRow = {
  'ext': string
  'PL4': number
  'PL3-3': number
  'PL3-2': number
  'PL3-1': number
  'PL2': number
}

// One day of the 14-day grading trend (PL3 sub-grades merged server-side).
export type TrendDayRow = {
  date: string
  PL4: number
  PL3: number
  PL2: number
}

export type FileGradingSummaryResponse = {
  total_files: number
  grade_counts: Record<FileGrade, number>
  total_entities: number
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
  grade: FileGrade
  entity_count: number
  pl4_count: number
  pl3_count: number
  pl2_count: number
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
  grade?: FileGrade
  search?: string
}): Promise<GradedFileListResponse> {
  const sp = new URLSearchParams()
  if (params?.page)
    sp.set('page', String(params.page))
  if (params?.limit)
    sp.set('limit', String(params.limit))
  if (params?.grade)
    sp.set('grade', params.grade)
  if (params?.search)
    sp.set('search', params.search)
  const qs = sp.toString()
  return get<GradedFileListResponse>(`/datasets/${datasetId}/file-grading/files${qs ? `?${qs}` : ''}`)
}

// ---------------------------------------------------------------------------
// 文件定级工作台 (fileGradingFiles page) — records / grade-all / report APIs.
// ---------------------------------------------------------------------------

// One graded-file record row (records list).
export type FileGradingTypeDistributionItem = {
  type: string
  level: string
  count: number
}

export type FileGradingRecord = {
  id: string
  file_name: string
  file_path: string
  ext: string
  grade: FileGrade
  entity_count: number
  pl4_count: number
  pl3_count: number
  pl2_count: number
  type_distribution: FileGradingTypeDistributionItem[]
  report_no: string
  detected_at: string | null
  graded_at: string | null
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

export type FileGradingReportDetailItem = {
  type: string
  level: string
  count: number
  sample: string
}

export type FileGradingReportRule = {
  grade: FileGrade
  description: string
}

export type FileGradingReport = {
  report_no: string
  file_name: string
  file_path: string
  ext: string
  grade: FileGrade
  entity_count: number
  pl4_count: number
  pl3_count: number
  pl2_count: number
  type_distribution: FileGradingTypeDistributionItem[]
  detail: FileGradingReportDetailItem[]
  detected_at: string | null
  graded_at: string | null
  /** Real-time source tag: "masking" = sensitive-info masking, "detection" = sensitive-info detection. */
  data_source: 'masking' | 'detection'
  rules: FileGradingReportRule[]
  suggestion: string
}

export function gradeAllFiles(datasetId: string): Promise<GradeAllFilesResponse> {
  return post<GradeAllFilesResponse>(`/datasets/${datasetId}/file-grading/grade-all`, { body: {} })
}

export function listFileGradingRecords(datasetId: string, params?: {
  page?: number
  limit?: number
  grade?: FileGrade
  keyword?: string
  // 文档库目录过滤：只返回该目录（含子目录）下文件的定级记录。
  folderId?: string
}): Promise<FileGradingRecordListResponse> {
  const sp = new URLSearchParams()
  if (params?.page)
    sp.set('page', String(params.page))
  if (params?.limit)
    sp.set('limit', String(params.limit))
  if (params?.grade)
    sp.set('grade', params.grade)
  if (params?.keyword)
    sp.set('keyword', params.keyword)
  if (params?.folderId)
    sp.set('folder_id', params.folderId)
  const qs = sp.toString()
  return get<FileGradingRecordListResponse>(`/datasets/${datasetId}/file-grading/records${qs ? `?${qs}` : ''}`)
}

export function getFileGradingReport(datasetId: string, recordId: string): Promise<FileGradingReport> {
  return get<FileGradingReport>(`/datasets/${datasetId}/file-grading/records/${recordId}/report`)
}

/** Build the URL used by <a href download> for the PDF report endpoint. */
export function buildFileGradingReportPdfUrl(datasetId: string, recordId: string): string {
  return `/console/api/datasets/${datasetId}/file-grading/records/${recordId}/report.pdf`
}
