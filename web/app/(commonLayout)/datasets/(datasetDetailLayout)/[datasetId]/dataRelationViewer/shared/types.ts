import type {
  DatasetSummary,
  DetectionTask,
  DetectionTaskFile,
  DetectionTaskWithCounts,
  DocumentSummary,
  FileChainEntry,
  SegmentSummary,
  TableCounts,
  UploadFileSummary,
} from '@/service/knowledge/detection-tasks'

export type SelectionNodeType = 'task' | 'file' | 'document' | 'segment' | 'upload' | 'child_chunk' | 'metadata' | 'dataset'

export type SelectionNode = {
  type: SelectionNodeType
  id: string
  data?: unknown
  tableName?: string
}

export type TableNameKey
  = | 'dataset'
    | 'detectionTask'
    | 'detectionTaskFile'
    | 'document'
    | 'documentSegment'
    | 'uploadFile'
    | 'childChunk'

export type FieldMeta = {
  name: string
  value: unknown
  kind: 'pk' | 'fk' | 'json' | 'normal'
  fkTarget?: SelectionNodeType
  fkTableName?: TableNameKey
}

export type TreeNodeType
  = | 'root'
    | 'task'
    | 'taskContainer'
    | 'file'
    | 'document'
    | 'segments'
    | 'segment'
    | 'upload'
    | 'childChunks'
    | 'child_chunk'
    | 'metadata'

export type TreeNode = {
  id: string
  type: TreeNodeType
  label: string
  children?: TreeNode[]
  status?: string
  count?: number
  refId?: string
  raw?: unknown
  subLabel?: string
  subStatus?: string
  docId?: string
}

export type OverviewData = {
  dataset: DatasetSummary
  counts: TableCounts
  tasks: DetectionTaskWithCounts[]
}

export type TaskDetailData = {
  task: DetectionTask
  dataset: DatasetSummary
  files_chain: FileChainEntry[]
}

export type SegmentsData = {
  document: DocumentSummary
  segments: SegmentSummary[]
  total: number
  limit: number
  offset: number
}

export type TableSummaryRow = {
  key: TableNameKey
  rowCount: number
  pk: string
  fkList: string[]
  relationText: string
}

export type ERCard = {
  key: TableNameKey
  labelZhEn: string
  icon: string
  color: string
  count: number
  pk: string
  fks: string[]
}

export type ChainCardData = {
  taskFile?: DetectionTaskFile
  document?: DocumentSummary | null
  uploadFile?: UploadFileSummary | null
  segmentsPreview?: SegmentSummary[]
  segmentsCount?: number
  childChunksCount?: number
  metadataBindingsCount?: number
}

export type SensitiveEntityRow = {
  type: string
  text: string
  start: number
  end: number
  source: string
  score?: number
}
