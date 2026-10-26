// eslint-disable-next-line no-restricted-imports
import { get } from '../base'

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
