'use client'
import type { EChartsOption } from 'echarts'
import type { FC, ReactNode } from 'react'
import type { DetectionTask } from '@/service/knowledge/detection-tasks'
import type { DocMaskingTask } from '@/service/knowledge/doc-masking-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { SegmentedControl, SegmentedControlItem } from '@langgenius/dify-ui/segmented-control'
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectItemText, SelectTrigger } from '@langgenius/dify-ui/select'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import ReactECharts from 'echarts-for-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDetectionModeLabel } from '@/app/components/datasets/hooks/use-detection-mode-label'
import { useAppContext } from '@/context/app-context'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import { useRouter } from '@/next/navigation'
import { listDetectionTasks } from '@/service/knowledge/detection-tasks'
import { listDocMaskingTasks } from '@/service/knowledge/doc-masking-tasks'
import { ollamaModeModel, openAICompatibleModeModel } from '@/service/knowledge/ner'
import { fetchSensitiveEntitiesSummary } from '@/service/knowledge/sensitive-detection'

type CombinedTask = {
  id: string
  name: string
  status: string
  mode: string
  // RaNER 任务实际使用的模型槽位；null/undefined 表示历史任务或非 RaNER 模式。
  raner_model_key?: string | null
  kind: 'detection' | 'masking'
  total_files: number
  completed_files: number
  failed_files: number
  current_file_name: string | null
  created_at: string | null
  started_at: string | null
  completed_at: string | null
}

type RangeKey = 'all' | '7d' | '30d'
type TaskTab = 'all' | 'running' | 'failed' | 'completed'
type TrendDays = 30 | 60 | 90 | 180

const TREND_DAY_OPTIONS: TrendDays[] = [180, 90, 60, 30]

// The task list endpoints hard-cap `limit` at 100 per page
// (api/controllers/console/raner/detection_tasks.py, doc_masking_tasks.py),
// so the overview pages through the result set to keep its aggregates
// accurate. The page cap keeps a pathological task count from firing an
// unbounded number of requests.
const TASK_PAGE_LIMIT = 100
const MAX_TASK_PAGES = 20

const SKELETON_CARDS = ['card-1', 'card-2', 'card-3', 'card-4', 'card-5', 'card-6']

const STATUS_COLORS: Record<string, { bg: string, text: string, dot: string }> = {
  pending: { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
  not_started: { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
  running: { bg: 'bg-blue-50', text: 'text-blue-600', dot: 'bg-blue-500' },
  completed: { bg: 'bg-green-50', text: 'text-green-600', dot: 'bg-green-500' },
  failed: { bg: 'bg-red-50', text: 'text-red-600', dot: 'bg-red-500' },
  interrupted: { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
}

const STATUS_DONUT_COLORS: Record<string, string> = {
  completed: '#22c55e',
  running: '#3b82f6',
  failed: '#ef4444',
  pending: '#9ca3af',
  not_started: '#9ca3af',
  interrupted: '#f59e0b',
}

const formatNumber = (n: number): string => n.toLocaleString('zh-CN')

const pad2 = (n: number): string => String(n).padStart(2, '0')

const formatDuration = (seconds: number): string => {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`
}

/**
 * Fetch every page of a task list so dashboard aggregates are not truncated
 * by the API's per-page limit.
 */
async function fetchAllTaskPages<T>(
  fetchPage: (page: number) => Promise<{ tasks: T[], total: number }>,
): Promise<T[]> {
  const first = await fetchPage(1)
  const tasks = [...first.tasks]
  const pages = Math.min(Math.ceil(first.total / TASK_PAGE_LIMIT), MAX_TASK_PAGES)
  if (pages > 1) {
    const rest = await Promise.all(
      Array.from({ length: pages - 1 }, (_, index) => fetchPage(index + 2)),
    )
    for (const page of rest)
      tasks.push(...page.tasks)
  }
  return tasks
}

const StatCard: FC<{
  label: string
  value: number | string
  icon: ReactNode
  accent: string
  sub?: string
}> = ({ label, value, icon, accent, sub }) => (
  <div className="relative overflow-hidden rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm transition-shadow hover:shadow-md">
    <div className={cn('absolute top-0 right-0 h-20 w-20 rounded-full opacity-10', accent)} />
    <div className="relative flex items-start justify-between">
      <div className="min-w-0">
        <div className="system-xs-regular text-text-tertiary">{label}</div>
        <div className="mt-1 text-3xl font-bold text-text-primary">
          {typeof value === 'number' ? formatNumber(value) : value}
        </div>
        {sub && <div className="mt-0.5 system-xs-regular text-text-tertiary">{sub}</div>}
      </div>
      <div className={cn('flex h-9 w-9 items-center justify-center rounded-lg', accent)}>
        {icon}
      </div>
    </div>
  </div>
)

const SectionTitle: FC<{ icon: ReactNode, title: string, action?: ReactNode }> = ({ icon, title, action }) => (
  <div className="mb-3 flex items-center justify-between gap-3">
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-text-secondary">{icon}</span>
      <h3 className="system-sm-semibold text-text-secondary">{title}</h3>
    </div>
    {action}
  </div>
)

const DashboardSkeleton: FC = () => (
  <div>
    <div className="mb-4 h-9 animate-pulse rounded-lg bg-components-panel-bg" />
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      {SKELETON_CARDS.map(key => (
        <div key={key} className="h-[104px] animate-pulse rounded-xl border border-divider-subtle bg-components-panel-bg" />
      ))}
    </div>
    <div className="mt-4 h-[336px] animate-pulse rounded-xl border border-divider-subtle bg-components-panel-bg" />
    <div className="mt-4 h-[300px] animate-pulse rounded-xl border border-divider-subtle bg-components-panel-bg" />
    <div className="mt-4 h-[360px] animate-pulse rounded-xl border border-divider-subtle bg-components-panel-bg" />
  </div>
)

const Dashboard: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const { accessibleMenus } = useAppContext()
  const [range, setRange] = useState<RangeKey>('all')
  const [taskTab, setTaskTab] = useState<TaskTab>('all')
  const [trendDays, setTrendDays] = useState<TrendDays>(90)

  const modeDisplayLabel = useDetectionModeLabel()

  const modeLabel = useCallback((mode: string, ranerModelKey?: string | null): string => {
    const modelName = openAICompatibleModeModel(mode) ?? ollamaModeModel(mode)
    if (modelName)
      return modeDisplayLabel(mode, modelName)
    switch (mode) {
      case '1': return modeDisplayLabel(mode, t('dashboard.modeRaner', { ns: 'datasetDocuments' }), ranerModelKey)
      case '2': return modeDisplayLabel(mode, t('dashboard.modeMemprivacy4b', { ns: 'datasetDocuments' }))
      case '3': return modeDisplayLabel(mode, t('dashboard.modeMemprivacy17b', { ns: 'datasetDocuments' }))
      default: return mode
    }
  }, [t, modeDisplayLabel])

  const statusLabel = useCallback((status: string): string => {
    switch (status) {
      case 'not_started': return t('dashboard.statusPending', { ns: 'datasetDocuments' })
      case 'pending': return t('dashboard.statusPending', { ns: 'datasetDocuments' })
      case 'running': return t('dashboard.statusRunning', { ns: 'datasetDocuments' })
      case 'completed': return t('dashboard.statusCompleted', { ns: 'datasetDocuments' })
      case 'failed': return t('dashboard.statusFailed', { ns: 'datasetDocuments' })
      case 'interrupted': return t('dashboard.statusInterrupted', { ns: 'datasetDocuments' })
      default: return status
    }
  }, [t])
  const dataset = useDatasetDetailContextWithSelector(s => s.dataset)
  const canCreateTask = accessibleMenus.includes('local_doc_detection')

  const { data: detectionTasks, isLoading: detectionLoading, isFetching: detectionFetching, refetch: refetchDetection } = useQuery({
    queryKey: ['dashboard-detection-tasks', datasetId],
    queryFn: () => fetchAllTaskPages(page => listDetectionTasks(datasetId, { page, limit: TASK_PAGE_LIMIT })),
    placeholderData: keepPreviousData,
  })

  const { data: maskingTasks, isLoading: maskingLoading, isFetching: maskingFetching, refetch: refetchMasking } = useQuery({
    queryKey: ['dashboard-masking-tasks', datasetId],
    queryFn: () => fetchAllTaskPages(page => listDocMaskingTasks(datasetId, { page, limit: TASK_PAGE_LIMIT })),
    placeholderData: keepPreviousData,
  })

  const { data: entitySummary, isFetching: summaryFetching, refetch: refetchSummary } = useQuery({
    queryKey: ['dashboard-sensitive-summary', datasetId],
    queryFn: () => fetchSensitiveEntitiesSummary(datasetId),
    retry: false,
  })

  const combinedTasks = useMemo<CombinedTask[]>(() => {
    const detection = (detectionTasks ?? []).map((t: DetectionTask): CombinedTask => ({
      id: t.id,
      name: t.name,
      status: t.status,
      mode: t.mode,
      raner_model_key: t.raner_model_key,
      kind: 'detection',
      total_files: t.total_files,
      completed_files: t.completed_files,
      failed_files: t.failed_files,
      current_file_name: t.current_file_name,
      created_at: t.created_at,
      started_at: t.started_at,
      completed_at: t.completed_at,
    }))
    const masking = (maskingTasks ?? []).map((t: DocMaskingTask): CombinedTask => ({
      id: t.id,
      name: t.name,
      status: t.status,
      mode: t.mode,
      raner_model_key: t.raner_model_key,
      kind: 'masking',
      total_files: t.total_files,
      completed_files: t.completed_files,
      failed_files: t.failed_files,
      current_file_name: t.current_file_name,
      created_at: t.created_at,
      started_at: t.started_at,
      completed_at: t.completed_at,
    }))
    return [...detection, ...masking].sort((a, b) =>
      dayjs(b.created_at ?? 0).valueOf() - dayjs(a.created_at ?? 0).valueOf(),
    )
  }, [detectionTasks, maskingTasks])

  const filteredTasks = useMemo(() => {
    if (range === 'all')
      return combinedTasks
    const days = range === '7d' ? 7 : 30
    const from = dayjs().subtract(days - 1, 'day').startOf('day')
    return combinedTasks.filter(task => task.created_at && dayjs(task.created_at).isAfter(from))
  }, [combinedTasks, range])

  const stats = useMemo(() => {
    const total = filteredTasks.length
    const completed = filteredTasks.filter(t => t.status === 'completed').length
    const running = filteredTasks.filter(t => t.status === 'running').length
    const failed = filteredTasks.filter(t => t.status === 'failed').length
    const totalFiles = filteredTasks.reduce((s, t) => s + t.total_files, 0)
    const completedFiles = filteredTasks.reduce((s, t) => s + t.completed_files, 0)
    const failedFiles = filteredTasks.reduce((s, t) => s + t.failed_files, 0)
    const detectionFiles = filteredTasks.reduce((s, t) => (t.kind === 'detection' ? s + t.total_files : s), 0)
    const maskingFiles = filteredTasks.reduce((s, t) => (t.kind === 'masking' ? s + t.total_files : s), 0)
    const durations = filteredTasks
      .filter(t => t.started_at && t.completed_at)
      .map(t => Math.max(0, dayjs(t.completed_at).diff(dayjs(t.started_at), 'second')))
    const avgDuration = durations.length > 0
      ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
      : 0
    const detectionTaskCount = filteredTasks.filter(t => t.kind === 'detection').length
    return {
      total,
      completed,
      running,
      failed,
      totalFiles,
      completedFiles,
      failedFiles,
      detectionFiles,
      maskingFiles,
      avgDuration,
      detectionTaskCount,
      maskingTaskCount: total - detectionTaskCount,
    }
  }, [filteredTasks])

  const statusDist = useMemo(() => {
    const map: Record<string, number> = {}
    for (const t of filteredTasks)
      map[t.status] = (map[t.status] ?? 0) + 1
    return map
  }, [filteredTasks])

  const modeDist = useMemo(() => {
    const map: Record<string, number> = {}
    for (const t of filteredTasks) {
      // 按「模式 + 实际 RaNER 槽位」分桶：mode='1' 的三个变体各占一项，
      // 否则 base / large / 简历 会被合并成同一根柱子。
      const label = modeLabel(t.mode, t.raner_model_key)
      map[label] = (map[label] ?? 0) + 1
    }
    return map
  }, [filteredTasks, modeLabel])

  const trend = useMemo(() => {
    const emptyBucket = () => ({ detection: 0, masking: 0, completed: 0 })
    const buckets = new Map<string, ReturnType<typeof emptyBucket>>()
    for (const task of combinedTasks) {
      if (task.created_at) {
        const key = dayjs(task.created_at).format('YYYY-MM-DD')
        const bucket = buckets.get(key) ?? emptyBucket()
        if (task.kind === 'detection')
          bucket.detection += 1
        else
          bucket.masking += 1
        buckets.set(key, bucket)
      }
      if (task.completed_at) {
        const key = dayjs(task.completed_at).format('YYYY-MM-DD')
        const bucket = buckets.get(key) ?? emptyBucket()
        bucket.completed += 1
        buckets.set(key, bucket)
      }
    }
    return Array.from({ length: trendDays }, (_, index) => {
      const day = dayjs().subtract(trendDays - 1 - index, 'day')
      const bucket = buckets.get(day.format('YYYY-MM-DD')) ?? emptyBucket()
      return { label: day.format('MM-DD'), ...bucket }
    })
  }, [combinedTasks, trendDays])

  const trendSummary = useMemo(() => {
    const added = trend.reduce((sum, item) => sum + item.detection + item.masking, 0)
    const peak = trend.reduce((max, item) => Math.max(max, item.detection + item.masking), 0)
    return { added, peak, avg: Math.round((added / trendDays) * 10) / 10 }
  }, [trend, trendDays])

  const statusRows = useMemo(() => {
    const total = filteredTasks.length
    const pending = (statusDist.pending ?? 0) + (statusDist.not_started ?? 0)
    const rows: { key: string, value: number }[] = [
      { key: 'completed', value: statusDist.completed ?? 0 },
      { key: 'running', value: statusDist.running ?? 0 },
      { key: 'failed', value: statusDist.failed ?? 0 },
      { key: 'interrupted', value: statusDist.interrupted ?? 0 },
      { key: 'pending', value: pending },
    ]
    return rows
      .filter(row => row.value > 0)
      .map((row) => {
        const filterTab = row.key === 'completed' || row.key === 'running' || row.key === 'failed'
          ? row.key as TaskTab
          : null
        return {
          ...row,
          label: statusLabel(row.key),
          percent: total > 0 ? Math.round((row.value / total) * 100) : 0,
          color: STATUS_DONUT_COLORS[row.key] ?? '#9ca3af',
          filterTab,
        }
      })
  }, [filteredTasks.length, statusDist, statusLabel])

  const modeEntries = useMemo(() => {
    const total = filteredTasks.length
    return Object.entries(modeDist)
      .sort((a, b) => b[1] - a[1])
      .map(([name, value]) => ({
        name,
        value,
        percent: total > 0 ? Math.round((value / total) * 100) : 0,
      }))
  }, [filteredTasks.length, modeDist])

  const entityItems = useMemo(() => {
    const distribution = entitySummary?.entity_type_distribution ?? []
    if (distribution.length <= 5)
      return distribution.map(item => ({ name: item.entity_type, value: item.count }))
    const top = distribution.slice(0, 5).map(item => ({ name: item.entity_type, value: item.count }))
    const rest = distribution.slice(5).reduce((sum, item) => sum + item.count, 0)
    return [...top, { name: t('dashboard.entityOther', { ns: 'datasetDocuments' }), value: rest }]
  }, [entitySummary, t])

  const entityTotalHits = useMemo(
    () => entityItems.reduce((sum, item) => sum + item.value, 0),
    [entityItems],
  )

  const entityTop = useMemo(() => {
    const otherLabel = t('dashboard.entityOther', { ns: 'datasetDocuments' })
    return entityItems.find(item => item.name !== otherLabel) ?? entityItems[0]
  }, [entityItems, t])

  const entityMaxValue = useMemo(
    () => Math.max(...entityItems.map(item => item.value), 1),
    [entityItems],
  )

  const lastCompletedTask = useMemo(() => {
    return filteredTasks
      .filter(t => t.completed_at)
      .sort((a, b) => dayjs(b.completed_at).valueOf() - dayjs(a.completed_at).valueOf())[0]
  }, [filteredTasks])

  const taskCounts = useMemo(() => ({
    all: filteredTasks.length,
    running: stats.running,
    failed: stats.failed,
    completed: stats.completed,
  }), [filteredTasks.length, stats.running, stats.failed, stats.completed])

  const recentTasks = useMemo(() => {
    const list = taskTab === 'all' ? filteredTasks : filteredTasks.filter(t => t.status === taskTab)
    return list.slice(0, 8)
  }, [filteredTasks, taskTab])

  const donutOption: EChartsOption = useMemo(() => {
    const data = Object.entries(statusDist)
      .filter(([, v]) => v > 0)
      .map(([k, v]) => ({
        name: statusLabel(k),
        value: v,
        itemStyle: { color: STATUS_DONUT_COLORS[k] ?? '#9ca3af' },
      }))
    const completionRate = stats.total > 0 ? Math.round((stats.completed / stats.total) * 100) : 0
    return {
      tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
      title: {
        text: formatNumber(stats.total),
        subtext: t('dashboard.completionRate', { ns: 'datasetDocuments', rate: completionRate }),
        left: 'center',
        top: '43%',
        textAlign: 'center',
        textVerticalAlign: 'middle',
        itemGap: 2,
        textStyle: { fontSize: 26, fontWeight: 600, color: '#111827' },
        subtextStyle: { fontSize: 11, color: '#9ca3af' },
      },
      series: [{
        type: 'pie',
        radius: ['60%', '84%'],
        center: ['50%', '50%'],
        avoidLabelOverlap: false,
        itemStyle: { borderRadius: 6, borderColor: '#fff', borderWidth: 2 },
        label: { show: false },
        labelLine: { show: false },
        data,
      }],
    }
  }, [statusDist, stats.total, stats.completed, t, statusLabel])

  const trendOption: EChartsOption = useMemo(() => {
    const detectionLabel = t('dashboard.detection', { ns: 'datasetDocuments' })
    const maskingLabel = t('dashboard.masking', { ns: 'datasetDocuments' })
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: {
        data: [detectionLabel, maskingLabel, t('dashboard.trendCompleted', { ns: 'datasetDocuments' })],
        right: 0,
        top: 0,
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { fontSize: 12, color: '#6b7280' },
      },
      grid: { left: 8, right: 12, top: 38, bottom: 4, containLabel: true },
      xAxis: {
        type: 'category',
        data: trend.map(item => item.label),
        axisLabel: { fontSize: 11, color: '#9ca3af', interval: 'auto', hideOverlap: true },
        axisLine: { lineStyle: { color: '#e5e7eb' } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        axisLabel: { fontSize: 11, color: '#9ca3af' },
        splitLine: { lineStyle: { color: '#f3f4f6' } },
      },
      series: [
        {
          name: detectionLabel,
          type: 'bar',
          stack: 'tasks',
          data: trend.map(item => item.detection),
          barMaxWidth: 20,
          itemStyle: { color: '#6366f1' },
        },
        {
          name: maskingLabel,
          type: 'bar',
          stack: 'tasks',
          data: trend.map(item => item.masking),
          barMaxWidth: 20,
          itemStyle: { color: '#c7d2fe', borderRadius: [4, 4, 0, 0] },
          label: {
            // 天数越多柱子越密，30 天以上隐藏柱顶数字，避免标签重叠
            show: trendDays <= 30,
            position: 'top',
            fontSize: 11,
            color: '#6b7280',
            formatter: ({ dataIndex }: { dataIndex: number }) => {
              const item = trend[dataIndex]
              const total = (item?.detection ?? 0) + (item?.masking ?? 0)
              return total > 0 ? String(total) : ''
            },
          },
        },
        {
          name: t('dashboard.trendCompleted', { ns: 'datasetDocuments' }),
          type: 'line',
          data: trend.map(item => item.completed),
          smooth: true,
          symbol: 'circle',
          symbolSize: 6,
          lineStyle: { width: 2, color: '#10b981' },
          itemStyle: { color: '#10b981' },
        },
      ],
    }
  }, [trend, trendDays, t])

  const loading = detectionLoading || maskingLoading
  const refreshing = detectionFetching || maskingFetching || summaryFetching

  const rangeOptions: { value: RangeKey, label: string }[] = [
    { value: 'all', label: t('dashboard.rangeAll', { ns: 'datasetDocuments' }) },
    { value: '7d', label: t('dashboard.range7d', { ns: 'datasetDocuments' }) },
    { value: '30d', label: t('dashboard.range30d', { ns: 'datasetDocuments' }) },
  ]

  const tabOptions: { value: TaskTab, label: string }[] = [
    { value: 'all', label: `${t('dashboard.all', { ns: 'datasetDocuments' })} ${taskCounts.all}` },
    { value: 'running', label: `${t('dashboard.statusRunning', { ns: 'datasetDocuments' })} ${taskCounts.running}` },
    { value: 'failed', label: `${t('dashboard.statusFailed', { ns: 'datasetDocuments' })} ${taskCounts.failed}` },
    { value: 'completed', label: `${t('dashboard.statusCompleted', { ns: 'datasetDocuments' })} ${taskCounts.completed}` },
  ]

  const goToTasks = () => router.push(`/datasets/${datasetId}/detectionTasks`)
  const goToTask = (taskId: string) => router.push(`/datasets/${datasetId}/detectionTasks?taskId=${taskId}`)
  const goToCreateTask = () => router.push(`/datasets/${datasetId}/sensitiveDetection`)

  const handleRefresh = () => {
    void refetchDetection()
    void refetchMasking()
    void refetchSummary()
  }

  const recentTasksRef = useRef<HTMLDivElement>(null)

  const handleStatusFilter = (next: TaskTab) => {
    setTaskTab(next)
    recentTasksRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const rangeLabel = rangeOptions.find(option => option.value === range)?.label

  const taskDurationSeconds = (task: CombinedTask): number | null => {
    if (!task.started_at)
      return null
    const end = task.completed_at
      ? dayjs(task.completed_at)
      : task.status === 'running'
        ? dayjs()
        : null
    if (!end)
      return null
    return Math.max(0, end.diff(dayjs(task.started_at), 'second'))
  }

  const successRate = stats.totalFiles > 0 ? Math.round((stats.completedFiles / stats.totalFiles) * 100) : 0
  const failureRate = stats.totalFiles > 0 ? Math.round((stats.failedFiles / stats.totalFiles) * 100) : 0

  return (
    <div className="h-full overflow-y-auto bg-background-default-subtle">
      <div className="mx-auto max-w-[1400px] p-5">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h1 className="system-xl-semibold text-text-primary">
              {dataset?.name ?? t('datasetMenus.dashboard', { ns: 'common' })}
            </h1>
            <p className="mt-1 system-sm-regular text-text-tertiary">
              {t('dashboard.subtitle', { ns: 'datasetDocuments' })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={range}
              onValueChange={(value) => {
                if (value)
                  setRange(value as RangeKey)
              }}
            >
              <SelectTrigger className="w-[132px]" aria-label={t('dashboard.rangeAll', { ns: 'datasetDocuments' })}>
                {rangeOptions.find(option => option.value === range)?.label}
              </SelectTrigger>
              <SelectContent>
                {rangeOptions.map(option => (
                  <SelectItem key={option.value} value={option.value}>
                    <SelectItemText>{option.label}</SelectItemText>
                    <SelectItemIndicator />
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="secondary" size="small" onClick={handleRefresh} loading={refreshing}>
              <span className="i-ri-refresh-line size-4" />
              {t('dashboard.refresh', { ns: 'datasetDocuments' })}
            </Button>
            {canCreateTask && (
              <Button variant="primary" size="small" onClick={goToCreateTask}>
                <span className="i-ri-add-line size-4" />
                {t('dashboard.newDetectionTask', { ns: 'datasetDocuments' })}
              </Button>
            )}
            <Button variant="secondary" size="small" onClick={goToTasks}>
              <span className="i-ri-task-line size-4" />
              {t('datasetMenus.detectionTaskManagement', { ns: 'common' })}
            </Button>
          </div>
        </div>

        {loading
          ? <DashboardSkeleton />
          : combinedTasks.length === 0
            ? (
                <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-divider-subtle bg-components-panel-bg">
                  <span className="i-ri-inbox-line size-12 text-text-tertiary" />
                  <p className="mt-3 system-sm-regular text-text-tertiary">
                    {t('dashboard.empty', { ns: 'datasetDocuments' })}
                  </p>
                  {canCreateTask && (
                    <Button className="mt-3" variant="primary" size="small" onClick={goToCreateTask}>
                      <span className="i-ri-add-line size-4" />
                      {t('dashboard.newDetectionTask', { ns: 'datasetDocuments' })}
                    </Button>
                  )}
                </div>
              )
            : filteredTasks.length === 0
              ? (
                  <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-divider-subtle bg-components-panel-bg">
                    <span className="i-ri-filter-3-line size-12 text-text-tertiary" />
                    <p className="mt-3 system-sm-regular text-text-tertiary">
                      {t('dashboard.rangeEmpty', { ns: 'datasetDocuments' })}
                    </p>
                  </div>
                )
              : (
                  <>
                    {stats.failed > 0
                      ? (
                          <button
                            type="button"
                            onClick={goToTasks}
                            className="mb-4 flex w-full items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-left transition-colors hover:bg-amber-100"
                          >
                            <span className="i-ri-error-warning-line size-4 shrink-0 text-amber-600" />
                            <span className="flex-1 system-sm-regular text-amber-700">
                              {t('dashboard.failedAlert', {
                                ns: 'datasetDocuments',
                                tasks: stats.failed,
                                files: stats.failedFiles,
                              })}
                            </span>
                            <span className="system-xs-medium text-amber-700">
                              {t('dashboard.viewFailedTasks', { ns: 'datasetDocuments' })}
                              {' '}
                              →
                            </span>
                          </button>
                        )
                      : (
                          <div className="mb-4 flex items-center gap-2 rounded-lg border border-divider-subtle bg-components-panel-bg px-3 py-2">
                            <span className="i-ri-shield-check-line size-4 shrink-0 text-text-tertiary" />
                            <span className="system-sm-regular text-text-tertiary">
                              {lastCompletedTask
                                ? t('dashboard.lastDetection', {
                                    ns: 'datasetDocuments',
                                    time: dayjs(lastCompletedTask.completed_at).format('MM-DD HH:mm'),
                                    mode: modeLabel(lastCompletedTask.mode, lastCompletedTask.raner_model_key),
                                  })
                                : t('dashboard.noCompletedTask', { ns: 'datasetDocuments' })}
                            </span>
                          </div>
                        )}

                    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
                      <StatCard
                        label={t('dashboard.totalTasks', { ns: 'datasetDocuments' })}
                        value={stats.total}
                        accent="bg-indigo-100 text-indigo-600"
                        icon={<span className="i-ri-stack-line size-5" />}
                        sub={`${stats.totalFiles} ${t('dashboard.files', { ns: 'datasetDocuments' })}`}
                      />
                      <StatCard
                        label={t('dashboard.completedTasks', { ns: 'datasetDocuments' })}
                        value={stats.completed}
                        accent="bg-green-100 text-green-600"
                        icon={<span className="i-ri-checkbox-circle-line size-5" />}
                        sub={`${stats.completedFiles} ${t('dashboard.filesDone', { ns: 'datasetDocuments' })}`}
                      />
                      <StatCard
                        label={t('dashboard.runningTasks', { ns: 'datasetDocuments' })}
                        value={stats.running}
                        accent="bg-blue-100 text-blue-600"
                        icon={<span className="i-ri-loader-4-line size-5" />}
                      />
                      <StatCard
                        label={t('dashboard.failedTasks', { ns: 'datasetDocuments' })}
                        value={stats.failed}
                        accent="bg-red-100 text-red-600"
                        icon={<span className="i-ri-error-warning-line size-5" />}
                        sub={`${stats.failedFiles} ${t('dashboard.filesFailed', { ns: 'datasetDocuments' })}`}
                      />
                      <StatCard
                        label={t('dashboard.filesProcessed', { ns: 'datasetDocuments' })}
                        value={stats.totalFiles}
                        accent="bg-violet-100 text-violet-600"
                        icon={<span className="i-ri-file-text-line size-5" />}
                        sub={t('dashboard.processedSplit', {
                          ns: 'datasetDocuments',
                          detection: stats.detectionFiles,
                          masking: stats.maskingFiles,
                        })}
                      />
                      <StatCard
                        label={t('dashboard.successRate', { ns: 'datasetDocuments' })}
                        value={`${successRate}%`}
                        accent="bg-teal-100 text-teal-600"
                        icon={<span className="i-ri-shield-check-line size-5" />}
                        sub={t('dashboard.byFiles', { ns: 'datasetDocuments' })}
                      />
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 xl:grid-cols-3">
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm xl:col-span-2">
                        <SectionTitle
                          icon={<span className="i-ri-line-chart-line size-4" />}
                          title={t('dashboard.trendDays', { ns: 'datasetDocuments', days: trendDays })}
                          action={(
                            <div className="flex items-center gap-3">
                              <div className="flex items-center gap-0.5">
                                {TREND_DAY_OPTIONS.map(days => (
                                  <button
                                    key={days}
                                    type="button"
                                    onClick={() => setTrendDays(days)}
                                    className={cn(
                                      'rounded-md px-1.5 py-0.5 system-xs-medium transition-colors',
                                      trendDays === days
                                        ? 'bg-indigo-100 text-indigo-600'
                                        : 'text-text-tertiary hover:bg-state-base-hover',
                                    )}
                                  >
                                    {days}
                                  </button>
                                ))}
                              </div>
                              <span className="system-xs-regular text-text-tertiary">{t('dashboard.trendUnit', { ns: 'datasetDocuments' })}</span>
                            </div>
                          )}
                        />
                        <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 system-xs-regular text-text-tertiary">
                          <span>
                            {t('dashboard.trendSummary', {
                              ns: 'datasetDocuments',
                              added: trendSummary.added,
                              avg: trendSummary.avg,
                              peak: trendSummary.peak,
                            })}
                          </span>
                        </div>
                        <ReactECharts option={trendOption} style={{ height: 236 }} />
                      </div>

                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <SectionTitle
                          icon={<span className="i-ri-pie-chart-2-line size-4" />}
                          title={t('dashboard.taskStatus', { ns: 'datasetDocuments' })}
                          action={<span className="system-xs-regular text-text-tertiary">{rangeLabel}</span>}
                        />
                        <div className="flex items-center gap-4">
                          <ReactECharts option={donutOption} style={{ height: 160, width: 160, flexShrink: 0 }} />
                          <div className="min-w-0 flex-1 space-y-1">
                            {statusRows.map(row => (
                              <button
                                key={row.key}
                                type="button"
                                disabled={!row.filterTab}
                                onClick={() => row.filterTab && handleStatusFilter(row.filterTab)}
                                className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left transition-colors enabled:hover:bg-state-base-hover disabled:cursor-default"
                              >
                                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: row.color }} />
                                <span className="min-w-0 flex-1 truncate system-xs-regular text-text-secondary">{row.label}</span>
                                <span className="system-xs-medium text-text-primary">{row.value}</span>
                                <span className="w-9 shrink-0 text-right system-xs-regular text-text-tertiary">
                                  {row.percent}
                                  %
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-1 gap-3 xl:grid-cols-3">
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm xl:col-span-2">
                        <SectionTitle
                          icon={<span className="i-ri-shield-keyhole-line size-4" />}
                          title={t('dashboard.entityTypes', { ns: 'datasetDocuments' })}
                          action={entitySummary && (
                            <span className="system-xs-regular text-text-tertiary">
                              {t('dashboard.entityCoverage', {
                                ns: 'datasetDocuments',
                                detected: entitySummary.detected_count,
                                total: entitySummary.document_count,
                              })}
                            </span>
                          )}
                        />
                        {entityItems.length > 0
                          ? (
                              <div>
                                {entityTop && (
                                  <p className="mb-2 system-xs-regular text-text-tertiary">
                                    {t('dashboard.entityTop1', {
                                      ns: 'datasetDocuments',
                                      name: entityTop.name,
                                      count: formatNumber(entityTop.value),
                                    })}
                                  </p>
                                )}
                                <div className="space-y-2.5">
                                  {entityItems.map((item, index) => {
                                    const isOther = item.name === t('dashboard.entityOther', { ns: 'datasetDocuments' })
                                    const percent = entityTotalHits > 0
                                      ? Math.round((item.value / entityTotalHits) * 1000) / 10
                                      : 0
                                    return (
                                      <div key={item.name} className="flex items-center gap-3">
                                        <span
                                          className="w-20 shrink-0 truncate system-xs-regular text-text-secondary"
                                          title={item.name}
                                        >
                                          {item.name}
                                        </span>
                                        <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-divider-subtle">
                                          <div
                                            className={cn(
                                              'h-full rounded-full',
                                              isOther
                                                ? 'bg-gray-300'
                                                : index === 0
                                                  ? 'bg-indigo-500'
                                                  : 'bg-indigo-300',
                                            )}
                                            style={{ width: `${(item.value / entityMaxValue) * 100}%` }}
                                          />
                                        </div>
                                        <span className="w-10 shrink-0 text-right system-xs-medium text-text-primary">
                                          {formatNumber(item.value)}
                                        </span>
                                        <span className="w-11 shrink-0 text-right system-xs-regular text-text-tertiary">
                                          {percent}
                                          %
                                        </span>
                                      </div>
                                    )
                                  })}
                                </div>
                              </div>
                            )
                          : (
                              <div className="flex h-[200px] items-center justify-center system-sm-regular text-text-tertiary">
                                {t('dashboard.noEntity', { ns: 'datasetDocuments' })}
                              </div>
                            )}
                      </div>

                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <SectionTitle
                          icon={<span className="i-ri-bar-chart-2-line size-4" />}
                          title={t('dashboard.modeDistribution', { ns: 'datasetDocuments' })}
                          action={(
                            <span className="system-xs-regular text-text-tertiary">
                              {t('dashboard.modeUsage', { ns: 'datasetDocuments', count: modeEntries.length })}
                            </span>
                          )}
                        />
                        <div className="space-y-3.5">
                          {modeEntries.map(entry => (
                            <div key={entry.name}>
                              <div className="flex items-baseline justify-between gap-2">
                                <span
                                  className="min-w-0 flex-1 truncate system-xs-regular text-text-secondary"
                                  title={entry.name}
                                >
                                  {entry.name}
                                </span>
                                <span className="shrink-0 system-xs-medium text-text-primary">
                                  {formatNumber(entry.value)}
                                  {' '}
                                  {t('dashboard.tasksUnit', { ns: 'datasetDocuments' })}
                                </span>
                              </div>
                              <div className="mt-1.5 flex items-center gap-2">
                                <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-divider-subtle">
                                  <div
                                    className="h-full rounded-full bg-indigo-500"
                                    style={{ width: `${entry.percent}%` }}
                                  />
                                </div>
                                <span className="w-9 shrink-0 text-right system-xs-regular text-text-tertiary">
                                  {entry.percent}
                                  %
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                        <div className="mt-4 space-y-1.5 border-t border-divider-subtle pt-3">
                          <div className="flex items-center justify-between system-xs-regular">
                            <span className="text-text-tertiary">{t('dashboard.detection', { ns: 'datasetDocuments' })}</span>
                            <span className="text-text-secondary">
                              {formatNumber(stats.detectionTaskCount)}
                              {' '}
                              {t('dashboard.tasksUnit', { ns: 'datasetDocuments' })}
                            </span>
                          </div>
                          <div className="flex items-center justify-between system-xs-regular">
                            <span className="text-text-tertiary">{t('dashboard.masking', { ns: 'datasetDocuments' })}</span>
                            <span className="text-text-secondary">
                              {formatNumber(stats.maskingTaskCount)}
                              {' '}
                              {t('dashboard.tasksUnit', { ns: 'datasetDocuments' })}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div ref={recentTasksRef} className="mt-4 rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                      <SectionTitle
                        icon={<span className="i-ri-time-line size-4" />}
                        title={t('dashboard.recentTasks', { ns: 'datasetDocuments' })}
                        action={(
                          <button
                            type="button"
                            onClick={goToTasks}
                            className="system-xs-regular text-text-accent hover:underline"
                          >
                            {t('dashboard.viewAll', { ns: 'datasetDocuments' })}
                            {' '}
                            →
                          </button>
                        )}
                      />
                      <div className="mb-3 flex flex-wrap items-center gap-2">
                        <SegmentedControl<string>
                          value={[taskTab]}
                          onValueChange={(value) => {
                            const next = value[0]
                            if (next)
                              setTaskTab(next as TaskTab)
                          }}
                        >
                          {tabOptions.map(option => (
                            <SegmentedControlItem key={option.value} value={option.value}>
                              {option.label}
                            </SegmentedControlItem>
                          ))}
                        </SegmentedControl>
                      </div>
                      <div className="overflow-hidden rounded-lg border border-divider-subtle">
                        <table className="w-full text-left">
                          <thead className="bg-background-default-subtle">
                            <tr className="system-xs-semibold-uppercase text-text-tertiary">
                              <th className="px-3 py-2 font-medium">{t('dashboard.taskName', { ns: 'datasetDocuments' })}</th>
                              <th className="px-3 py-2 font-medium">{t('dashboard.type', { ns: 'datasetDocuments' })}</th>
                              <th className="px-3 py-2 font-medium">{t('dashboard.mode', { ns: 'datasetDocuments' })}</th>
                              <th className="px-3 py-2 font-medium">{t('dashboard.progress', { ns: 'datasetDocuments' })}</th>
                              <th className="px-3 py-2 font-medium">{t('dashboard.status', { ns: 'datasetDocuments' })}</th>
                              <th className="px-3 py-2 font-medium">{t('dashboard.time', { ns: 'datasetDocuments' })}</th>
                              <th className="px-3 py-2 font-medium">{t('dashboard.duration', { ns: 'datasetDocuments' })}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-divider-subtle">
                            {recentTasks.map((task) => {
                              const color = STATUS_COLORS[task.status] ?? STATUS_COLORS.pending!
                              const progress = task.total_files > 0
                                ? Math.round(((task.completed_files + task.failed_files) / task.total_files) * 100)
                                : 0
                              const duration = taskDurationSeconds(task)
                              return (
                                <tr
                                  key={task.id}
                                  onClick={() => goToTask(task.id)}
                                  className="cursor-pointer transition-colors hover:bg-state-base-hover"
                                >
                                  <td className="max-w-[240px] truncate px-3 py-2.5 system-sm-regular text-text-primary" title={task.name}>
                                    {task.name}
                                  </td>
                                  <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                    {task.kind === 'masking'
                                      ? t('dashboard.masking', { ns: 'datasetDocuments' })
                                      : t('dashboard.detection', { ns: 'datasetDocuments' })}
                                  </td>
                                  <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                    {modeLabel(task.mode, task.raner_model_key)}
                                  </td>
                                  <td className="px-3 py-2.5">
                                    <div className="flex items-center gap-2">
                                      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-divider-subtle">
                                        <div
                                          className="h-full rounded-full bg-indigo-500"
                                          style={{ width: `${progress}%` }}
                                        />
                                      </div>
                                      <span className="system-xs-regular text-text-tertiary">
                                        {progress}
                                        %
                                      </span>
                                    </div>
                                    {task.status === 'running' && task.current_file_name && (
                                      <div className="mt-1 max-w-[180px] truncate system-xs-regular text-text-tertiary" title={task.current_file_name}>
                                        {task.current_file_name}
                                      </div>
                                    )}
                                  </td>
                                  <td className="px-3 py-2.5">
                                    <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 system-xs-regular', color.bg, color.text)}>
                                      <span className={cn('h-1.5 w-1.5 rounded-full', color.dot)} />
                                      {statusLabel(task.status)}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                    {task.created_at ? dayjs(task.created_at).format('MM-DD HH:mm') : '-'}
                                  </td>
                                  <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                    {duration === null ? '-' : formatDuration(duration)}
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <div className="flex items-center gap-2 text-text-secondary">
                          <span className="i-ri-file-text-line size-4" />
                          <span className="system-sm-semibold">{t('dashboard.totalFiles', { ns: 'datasetDocuments' })}</span>
                        </div>
                        <div className="mt-2 flex items-baseline gap-1">
                          <span className="text-3xl font-bold text-text-primary">{formatNumber(stats.totalFiles)}</span>
                          <span className="system-xs-regular text-text-tertiary">{t('dashboard.files', { ns: 'datasetDocuments' })}</span>
                        </div>
                      </div>
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <div className="flex items-center gap-2 text-text-secondary">
                          <span className="i-ri-shield-check-line size-4" />
                          <span className="system-sm-semibold">{t('dashboard.successRate', { ns: 'datasetDocuments' })}</span>
                        </div>
                        <div className="mt-2 flex items-baseline gap-1">
                          <span className="text-3xl font-bold text-green-600">
                            {successRate}
                            %
                          </span>
                          <span className="system-xs-regular text-text-tertiary">
                            (
                            {stats.completedFiles}
                            /
                            {stats.totalFiles}
                            )
                          </span>
                        </div>
                      </div>
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <div className="flex items-center gap-2 text-text-secondary">
                          <span className="i-ri-alert-line size-4" />
                          <span className="system-sm-semibold">{t('dashboard.failureRate', { ns: 'datasetDocuments' })}</span>
                        </div>
                        <div className="mt-2 flex items-baseline gap-1">
                          <span className="text-3xl font-bold text-red-600">
                            {failureRate}
                            %
                          </span>
                          <span className="system-xs-regular text-text-tertiary">
                            (
                            {stats.failedFiles}
                            /
                            {stats.totalFiles}
                            )
                          </span>
                        </div>
                      </div>
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <div className="flex items-center gap-2 text-text-secondary">
                          <span className="i-ri-timer-line size-4" />
                          <span className="system-sm-semibold">{t('dashboard.avgDuration', { ns: 'datasetDocuments' })}</span>
                        </div>
                        <div className="mt-2 flex items-baseline gap-1">
                          <span className="text-3xl font-bold text-text-primary">
                            {stats.avgDuration > 0 ? formatDuration(stats.avgDuration) : '-'}
                          </span>
                          <span className="system-xs-regular text-text-tertiary">{t('dashboard.avgDurationSub', { ns: 'datasetDocuments' })}</span>
                        </div>
                      </div>
                    </div>
                  </>
                )}
      </div>
    </div>
  )
}

export default Dashboard
