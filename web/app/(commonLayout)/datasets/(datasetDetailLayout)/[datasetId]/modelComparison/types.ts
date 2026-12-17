import type { MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

/**
 * 一次检测结果：某个模型对同一份源文件跑出的一份脱敏副本。
 * 同一模型可能被跑多次（截图里 MemPrivacy-4B-RL 就有两遍），每次都是独立一列；
 * ``modelKey`` 只用于生成展示名的「第 N 次」后缀，不参与比对合并。
 */
export type ComparisonRun = {
  taskFileId: string
  taskName: string
  /** 模型归一 key：mode + RaNER 槽位；同模型的多次运行共享。 */
  modelKey: string
  /** 展示名，如 ``Ollama · MemPrivacy-4B-RL``。 */
  modelLabel: string
  maskedAt: string | null
  textEntities: MaskedTextEntity[]
  /** 图片实体数：为 0 才代表该版本可用字符偏移做文本比对。 */
  imageEntityCount: number
}

/**
 * 实体在源文件中的位置。只做结构化描述，具体文案（「段落 12」等）
 * 由 UI 侧按 i18n 渲染，避免算法层产出硬编码中文。
 */
export type ComparisonLocation
  = | { kind: 'paragraph', paragraphIndex: number }
    | { kind: 'table', tableIndex: number, rowIndex: number, colIndex: number }
    | { kind: 'page', pageIndex: number }
    | { kind: 'segment', segmentIndex: number }
    | { kind: 'none' }

export type EntityStatus
  = | 'consistent'
    | 'partial'
    | 'exclusive'
    | 'boundary'
    | 'conflict'

/** 某次检测在这次比对中的一条原始命中。 */
export type ClusterMember = {
  taskFileId: string
  entity: MaskedTextEntity
}

/** 跨检测对齐后的同一个实体。 */
export type EntityCluster = {
  key: string
  /** 主类型键：同一处被多次检出时取出现次数最多的类型，优先 taxonomy code。 */
  typeKey: string
  text: string
  status: EntityStatus
  /** 命中的检测（task_file_id，去重，按首次出现顺序）。 */
  hitRunKeys: string[]
  members: ClusterMember[]
  location: ComparisonLocation
  /** 类型分歧的对照类型键：同一处被判成不同类型，或与重叠实体类型不一致。 */
  conflictTypeKey: string | null
  /** 字符偏移区间，无偏移数据时为 null。 */
  range: [number, number] | null
}

export type ModelScore = {
  /** 这张卡片对应的那次检测（task_file_id）。 */
  runKey: string
  /** 展示名：模型名；同模型多次检测时带「第 N 次」后缀。 */
  runLabel: string
  /** 本次检测的时间。 */
  maskedAt: string | null
  /** 本次检测的原始实体数，与文件列表「实体 70」口径一致。 */
  entityCount: number
  /** 命中实体数 / 全部实体数。 */
  coverage: number
  /** 完全一致（忽略分歧）：已选检测全部命中的实体数，不看类型冲突 / 边界差异。 */
  consistentCount: number
  missingCount: number
  uniqueCount: number
  conflictCount: number
  boundaryCount: number
  /** 相对基准检测的查全率（0..1）；基准自身为 1；无基准为 null。 */
  agreement: number | null
}

export type TypeMatrixRow = {
  typeKey: string
  counts: Record<string, number>
  /** 全部检测都命中的实体数。 */
  consensusCount: number
  total: number
}

export type ConsensusBucket = {
  hit: number
  count: number
}

export type ComparisonResult = {
  /** 参与比对的检测（一次检测一列），同模型多次检测也各占一列。 */
  runKeys: string[]
  runLabels: Record<string, string>
  clusters: EntityCluster[]
  scores: ModelScore[]
  typeMatrix: TypeMatrixRow[]
  consensus: ConsensusBucket[]
  total: number
  baselineRunKey: string | null
  /** 至少有一条实体带可用坐标时才为 true。 */
  hasPositionData: boolean
}

export type ClusterFilter
  = | 'all'
    | 'diff'
    /** 已选检测全部命中（不看类型是否一致）。 */
    | 'allhit'
    | 'exclusive'
    | 'conflict'
    | 'boundary'
    | 'consistent'

/** 左栏可参与比对的源文件（检测次数 ≥ 2）。 */
export type CandidateFile = {
  path: string
  name: string
  versionCount: number
  modelCount: number
  latestMaskedAt: string | null
}
