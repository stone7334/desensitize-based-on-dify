import type {
  ClusterFilter,
  ClusterMember,
  ComparisonLocation,
  ComparisonResult,
  ComparisonRun,
  ConsensusBucket,
  EntityCluster,
  EntityStatus,
  ModelScore,
  TypeMatrixRow,
} from './types'
import type { MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'

/** 聚类键分隔符：用不可见字符避免实体文本里的标点撞键。 */
const CLUSTER_SEPARATOR = '\u0000'

const UNKNOWN_TYPE_KEY = 'unknown'
const UNKNOWN_POSITION = 'unknown'

/**
 * 模型在紧凑视图里的数字代号：1、2、3……
 *
 * 徽标、类型矩阵列头、实体行点阵三处共用一个代号，保证同一模型在
 * 页面任何位置都是同一个数字。用数字而不是字母：模型数量本来就少，
 * 数字更容易和「第几个模型」对应，单字符在方形徽标里也更居中。
 */
export function modelBadgeLabel(index: number): string {
  return String(index + 1)
}

/**
 * 模型徽标的配色：按模型序号轮换主题色。
 *
 * 采用「实心彩色圆 + 白字」的头像式观感（和系统里的用户头像同一套视觉），
 * 比浅底深字对比度更高，在实体明细的密集点阵里更容易一眼认出同一个模型。
 */
const MODEL_BADGE_TONES = [
  'bg-util-colors-blue-light-blue-light-700 text-white',
  'bg-util-colors-violet-violet-700 text-white',
  'bg-util-colors-orange-orange-700 text-white',
  'bg-util-colors-green-green-700 text-white',
  'bg-util-colors-red-red-700 text-white',
]

export function modelBadgeTone(index: number): string {
  return MODEL_BADGE_TONES[index % MODEL_BADGE_TONES.length]
}

/**
 * 实体文本归一化：去掉全部空白并转小写。
 *
 * 不同模型对同一串数字/地址的切分经常只差空格或大小写，
 * 不做归一化会把它们判成两个实体，导致一致率虚低。
 */
export function normalizeEntityText(text: string): string {
  return (text ?? '').replace(/\s+/gu, '').toLowerCase()
}

/**
 * 跨模型对齐用的类型键。
 *
 * 优先使用稳定的 taxonomy code（设置页「敏感检测范围」改名不影响比对），
 * 只有老数据没有 code 时才退化到类型原文，此时同名不同义的误判风险由
 * ``conflictTypeKey`` 显性暴露出来。
 */
export function entityTypeKey(entity: MaskedTextEntity): string {
  return entity.code || entity.entity_type || UNKNOWN_TYPE_KEY
}

function entityRange(entity: MaskedTextEntity): [number, number] | null {
  const { start, end } = entity
  if (typeof start !== 'number' || typeof end !== 'number' || end < start)
    return null
  return [start, end]
}

/** 结构坐标优先（docx 段落/表格、音视频分段），没有时才退回字符偏移。 */
function structuralKey(entity: MaskedTextEntity): string | null {
  const loc = entity.location
  if (loc) {
    if (typeof loc.segment_index === 'number')
      return `seg:${loc.segment_index}`
    if (loc.in_table && typeof loc.row_index === 'number' && typeof loc.col_index === 'number') {
      const tablePath = (loc.table_path ?? []).join('.')
      return `tbl:${loc.table_index ?? 0}:${tablePath}:${loc.row_index}:${loc.col_index}:${loc.cell_paragraph_index ?? 0}`
    }
    if (typeof loc.paragraph_index === 'number')
      return `par:${loc.paragraph_index}`
  }
  if (typeof entity.image_index === 'number')
    return `img:${entity.image_index}`
  return null
}

function positionKey(entity: MaskedTextEntity): string {
  const structural = structuralKey(entity)
  if (structural)
    return structural
  const range = entityRange(entity)
  if (range)
    return `off:${range[0]}-${range[1]}`
  return UNKNOWN_POSITION
}

/** 位置描述，文案由 UI 按 i18n 渲染。 */
export function describeLocation(entity: MaskedTextEntity): ComparisonLocation {
  const loc = entity.location
  if (loc) {
    if (typeof loc.segment_index === 'number')
      return { kind: 'segment', segmentIndex: loc.segment_index }
    if (loc.in_table && typeof loc.row_index === 'number' && typeof loc.col_index === 'number')
      return { kind: 'table', tableIndex: loc.table_index ?? 0, rowIndex: loc.row_index, colIndex: loc.col_index }
    if (typeof loc.paragraph_index === 'number')
      return { kind: 'paragraph', paragraphIndex: loc.paragraph_index }
  }
  if (typeof entity.image_index === 'number')
    return { kind: 'page', pageIndex: entity.image_index }
  return { kind: 'none' }
}

type ClusterDraft = {
  key: string
  typeKey: string
  text: string
  members: ClusterMember[]
  hitRunKeys: string[]
  range: [number, number] | null
}

/**
 * 把各次检测的实体明细聚成「同一实体」。
 *
 * 键 = 类型 + 归一化文本 + 位置。位置用结构坐标而不是字符偏移，
 * 因为不同模型（甚至同一模型两次运行）对同一段落给出的 start/end
 * 常常差一两个字符（边界差异），用偏移做键会把它们拆开。
 */
function buildClusters(runs: ComparisonRun[]): ClusterDraft[] {
  const drafts = new Map<string, ClusterDraft>()

  for (const run of runs) {
    for (const entity of run.textEntities) {
      const text = (entity.entity_text ?? '').trim()
      if (!text)
        continue

      const typeKey = entityTypeKey(entity)
      const key = [typeKey, normalizeEntityText(text), positionKey(entity)].join(CLUSTER_SEPARATOR)

      let draft = drafts.get(key)
      if (!draft) {
        draft = { key, typeKey, text, members: [], hitRunKeys: [], range: null }
        drafts.set(key, draft)
      }

      draft.members.push({ taskFileId: run.taskFileId, entity })
      if (!draft.hitRunKeys.includes(run.taskFileId))
        draft.hitRunKeys.push(run.taskFileId)

      const range = entityRange(entity)
      if (range) {
        draft.range = draft.range
          ? [Math.min(draft.range[0], range[0]), Math.max(draft.range[1], range[1])]
          : range
      }
    }
  }

  return [...drafts.values()]
}

/**
 * 检测区间重叠造成的两类分歧。
 *
 * - 同位置、不同类型 → 类型冲突（谁把手机号判成了账号 ID）
 * - 同类型、重叠但文本不同 → 边界差异（实体切分起止不一致）
 *
 * 按 start 排序后单向前扫，遇到 ``b.start >= a.end`` 即断开，
 * 因此非重叠数据是 O(n)，只有真重叠的簇才多比较几次。
 */
function detectOverlaps(drafts: ClusterDraft[]) {
  const conflicts = new Map<string, string>()
  const boundaries = new Set<string>()

  const ranged: Array<{ draft: ClusterDraft, range: [number, number] }> = []
  for (const draft of drafts) {
    if (draft.range)
      ranged.push({ draft, range: draft.range })
  }
  ranged.sort((a, b) => a.range[0] - b.range[0])

  for (let i = 0; i < ranged.length; i++) {
    const current = ranged[i]
    if (!current)
      continue
    for (let j = i + 1; j < ranged.length; j++) {
      const next = ranged[j]
      if (!next)
        continue
      if (next.range[0] >= current.range[1])
        break

      const overlap = Math.min(current.range[1], next.range[1]) - Math.max(current.range[0], next.range[0])
      if (overlap <= 0)
        continue

      if (current.draft.typeKey !== next.draft.typeKey) {
        conflicts.set(current.draft.key, next.draft.typeKey)
        conflicts.set(next.draft.key, current.draft.typeKey)
      }
      else if (normalizeEntityText(current.draft.text) !== normalizeEntityText(next.draft.text)) {
        boundaries.add(current.draft.key)
        boundaries.add(next.draft.key)
      }
    }
  }

  return { conflicts, boundaries }
}

function resolveStatus(
  draft: ClusterDraft,
  runCount: number,
  conflicts: Map<string, string>,
  boundaries: Set<string>,
): EntityStatus {
  if (conflicts.has(draft.key))
    return 'conflict'
  if (boundaries.has(draft.key))
    return 'boundary'
  if (runCount <= 1 || draft.hitRunKeys.length >= runCount)
    return 'consistent'
  if (draft.hitRunKeys.length === 1)
    return 'exclusive'
  return 'partial'
}

/**
 * 每次检测一张记分卡。
 *
 * 不做「同模型合并」：同一模型跑两次也是两次独立检测，结果可能不同，
 * 各自成列才看得出差异。「与基准一致」以设为基准的那次检测为参照。
 */
function computeScores(
  runs: ComparisonRun[],
  runLabels: Record<string, string>,
  clusters: EntityCluster[],
  keysByRun: Map<string, Set<string>>,
  baselineRunKey: string | null,
): ModelScore[] {
  const emptyKeys = new Set<string>()
  const baselineKeys = baselineRunKey ? (keysByRun.get(baselineRunKey) ?? emptyKeys) : null

  return runs.map((run) => {
    const present = keysByRun.get(run.taskFileId) ?? emptyKeys
    let consistentCount = 0
    let missingCount = 0
    let uniqueCount = 0
    let conflictCount = 0
    let boundaryCount = 0

    for (const cluster of clusters) {
      if (!present.has(cluster.key)) {
        missingCount++
        continue
      }
      if (cluster.hitRunKeys.length === 1)
        uniqueCount++
      if (cluster.status === 'consistent')
        consistentCount++
      else if (cluster.status === 'conflict')
        conflictCount++
      else if (cluster.status === 'boundary')
        boundaryCount++
    }

    let agreement: number | null = null
    if (baselineKeys && baselineKeys.size > 0) {
      let intersection = 0
      for (const key of baselineKeys) {
        if (present.has(key))
          intersection++
      }
      agreement = intersection / baselineKeys.size
    }

    return {
      runKey: run.taskFileId,
      runLabel: runLabels[run.taskFileId] ?? run.modelLabel,
      maskedAt: run.maskedAt,
      entityCount: run.textEntities.length,
      coverage: clusters.length > 0 ? present.size / clusters.length : 0,
      consistentCount,
      missingCount,
      uniqueCount,
      conflictCount,
      boundaryCount,
      agreement,
    }
  })
}

function computeTypeMatrix(
  runKeys: string[],
  clusters: EntityCluster[],
  runCount: number,
): TypeMatrixRow[] {
  const typeKeys: string[] = []
  for (const cluster of clusters) {
    if (!typeKeys.includes(cluster.typeKey))
      typeKeys.push(cluster.typeKey)
  }

  const rows = typeKeys.map((typeKey) => {
    const typeClusters = clusters.filter(cluster => cluster.typeKey === typeKey)
    const counts: Record<string, number> = {}
    for (const runKey of runKeys)
      counts[runKey] = 0

    let consensusCount = 0
    for (const cluster of typeClusters) {
      for (const runKey of cluster.hitRunKeys)
        counts[runKey] = (counts[runKey] ?? 0) + 1
      if (cluster.hitRunKeys.length >= runCount)
        consensusCount++
    }

    return { typeKey, counts, consensusCount, total: typeClusters.length }
  })

  return rows.sort((a, b) => b.total - a.total || a.typeKey.localeCompare(b.typeKey))
}

/**
 * 构建整页比对结果。
 *
 * 一次检测一列，同模型多次检测不合并（结果可能不同，合并会掩盖差异）。
 * 不假设「基准」是正确答案：主指标是每个实体被多少次检测检出（k/N），
 * 基准只用于算「与基准一致」这一列，可随时切换。
 */
export function buildComparison(
  runs: ComparisonRun[],
  baselineRunKey?: string | null,
): ComparisonResult {
  const runKeys: string[] = []
  const runLabels: Record<string, string> = {}
  for (const run of runs) {
    if (!runKeys.includes(run.taskFileId))
      runKeys.push(run.taskFileId)
    runLabels[run.taskFileId] = run.modelLabel
  }

  const drafts = buildClusters(runs)
  const { conflicts, boundaries } = detectOverlaps(drafts)
  const runCount = runKeys.length

  const clusters: EntityCluster[] = drafts.map((draft) => {
    const first = draft.members[0]
    return {
      key: draft.key,
      typeKey: draft.typeKey,
      text: draft.text,
      status: resolveStatus(draft, runCount, conflicts, boundaries),
      hitRunKeys: draft.hitRunKeys,
      members: draft.members,
      location: first ? describeLocation(first.entity) : { kind: 'none' },
      conflictTypeKey: conflicts.get(draft.key) ?? null,
      range: draft.range,
    }
  })

  clusters.sort((a, b) => {
    const left = a.range ? a.range[0] : Number.MAX_SAFE_INTEGER
    const right = b.range ? b.range[0] : Number.MAX_SAFE_INTEGER
    if (left !== right)
      return left - right
    return a.typeKey.localeCompare(b.typeKey) || a.text.localeCompare(b.text)
  })

  // 每次检测命中了哪些实体：评分、类型矩阵都从这里取。
  const keysByRun = new Map<string, Set<string>>()
  for (const cluster of clusters) {
    for (const member of cluster.members) {
      const set = keysByRun.get(member.taskFileId) ?? new Set<string>()
      set.add(cluster.key)
      keysByRun.set(member.taskFileId, set)
    }
  }

  const consensus: ConsensusBucket[] = []
  for (let hit = 1; hit <= runCount; hit++)
    consensus.push({ hit, count: clusters.filter(cluster => cluster.hitRunKeys.length === hit).length })

  return {
    runKeys,
    runLabels,
    clusters,
    scores: computeScores(runs, runLabels, clusters, keysByRun, baselineRunKey ?? null),
    typeMatrix: computeTypeMatrix(runKeys, clusters, runCount),
    consensus,
    total: clusters.length,
    baselineRunKey: baselineRunKey ?? null,
    hasPositionData: clusters.some(cluster => cluster.range !== null),
  }
}

/** 按状态页签 + 实体文本关键字过滤。 */
export function filterClusters(
  clusters: EntityCluster[],
  filter: ClusterFilter,
  search: string,
): EntityCluster[] {
  const keyword = normalizeEntityText(search)
  return clusters.filter((cluster) => {
    if (keyword && !normalizeEntityText(cluster.text).includes(keyword))
      return false
    if (filter === 'all')
      return true
    if (filter === 'diff')
      return cluster.status !== 'consistent'
    return cluster.status === filter
  })
}
