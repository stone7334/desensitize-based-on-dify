'use client'
import type { EChartsOption } from 'echarts'
import type { FC } from 'react'
import type { DetectionTask } from '@/service/knowledge/detection-tasks'
import type { DocMaskingTask } from '@/service/knowledge/doc-masking-tasks'
import { cn } from '@langgenius/dify-ui/cn'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import ReactECharts from 'echarts-for-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import { useRouter } from '@/next/navigation'
import { listDetectionTasks } from '@/service/knowledge/detection-tasks'
import { listDocMaskingTasks } from '@/service/knowledge/doc-masking-tasks'

type CombinedTask = {
  id: string
  name: string
  status: string
  mode: string
  kind: 'detection' | 'masking'
  total_files: number
  completed_files: number
  failed_files: number
  current_file_name: string | null
  created_at: string | null
  completed_at: string | null
}

const STATUS_COLORS: Record<string, { bg: string, text: string, dot: string }> = {
  pending: { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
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
  interrupted: '#f59e0b',
}

const formatNumber = (n: number): string => n.toLocaleString('zh-CN')

const StatCard: FC<{
  label: string
  value: number
  icon: React.ReactNode
  accent: string
  sub?: string
}> = ({ label, value, icon, accent, sub }) => (
  <div className="relative overflow-hidden rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm transition-shadow hover:shadow-md">
    <div className={cn('absolute top-0 right-0 h-20 w-20 rounded-full opacity-10', accent)} />
    <div className="relative flex items-start justify-between">
      <div>
        <div className="system-xs-regular text-text-tertiary">{label}</div>
        <div className="mt-1 text-3xl font-bold text-text-primary">{formatNumber(value)}</div>
        {sub && <div className="mt-0.5 system-xs-regular text-text-tertiary">{sub}</div>}
      </div>
      <div className={cn('flex h-9 w-9 items-center justify-center rounded-lg', accent)}>
        {icon}
      </div>
    </div>
  </div>
)

const SectionTitle: FC<{ icon: React.ReactNode, title: string, action?: React.ReactNode }> = ({ icon, title, action }) => (
  <div className="mb-3 flex items-center justify-between">
    <div className="flex items-center gap-2">
      <span className="text-text-secondary">{icon}</span>
      <h3 className="system-sm-semibold text-text-secondary">{title}</h3>
    </div>
    {action}
  </div>
)

const Dashboard: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()

  const modeLabel = (mode: string): string => {
    switch (mode) {
      case '1': return t('dashboard.modeRaner', { ns: 'datasetDocuments' })
      case '2': return t('dashboard.modeMemprivacy4b', { ns: 'datasetDocuments' })
      case '3': return t('dashboard.modeMemprivacy17b', { ns: 'datasetDocuments' })
      default: return mode
    }
  }

  const statusLabel = (status: string): string => {
    switch (status) {
      case 'pending': return t('dashboard.statusPending', { ns: 'datasetDocuments' })
      case 'running': return t('dashboard.statusRunning', { ns: 'datasetDocuments' })
      case 'completed': return t('dashboard.statusCompleted', { ns: 'datasetDocuments' })
      case 'failed': return t('dashboard.statusFailed', { ns: 'datasetDocuments' })
      case 'interrupted': return t('dashboard.statusInterrupted', { ns: 'datasetDocuments' })
      default: return status
    }
  }
  const dataset = useDatasetDetailContextWithSelector(s => s.dataset)

  const { data: detectionData, isLoading: detectionLoading } = useQuery({
    queryKey: ['dashboard-detection-tasks', datasetId],
    queryFn: () => listDetectionTasks(datasetId, { limit: 200 }),
    placeholderData: keepPreviousData,
  })

  const { data: maskingData, isLoading: maskingLoading } = useQuery({
    queryKey: ['dashboard-masking-tasks', datasetId],
    queryFn: () => listDocMaskingTasks(datasetId, { limit: 200 }),
    placeholderData: keepPreviousData,
  })

  const combinedTasks = useMemo<CombinedTask[]>(() => {
    const detection = (detectionData?.tasks ?? []).map((t: DetectionTask): CombinedTask => ({
      id: t.id,
      name: t.name,
      status: t.status,
      mode: t.mode,
      kind: 'detection',
      total_files: t.total_files,
      completed_files: t.completed_files,
      failed_files: t.failed_files,
      current_file_name: t.current_file_name,
      created_at: t.created_at,
      completed_at: t.completed_at,
    }))
    const masking = (maskingData?.tasks ?? []).map((t: DocMaskingTask): CombinedTask => ({
      id: t.id,
      name: t.name,
      status: t.status,
      mode: t.mode,
      kind: 'masking',
      total_files: t.total_files,
      completed_files: t.completed_files,
      failed_files: t.failed_files,
      current_file_name: t.current_file_name,
      created_at: t.created_at,
      completed_at: t.completed_at,
    }))
    return [...detection, ...masking].sort((a, b) =>
      dayjs(b.created_at ?? 0).valueOf() - dayjs(a.created_at ?? 0).valueOf(),
    )
  }, [detectionData, maskingData])

  const stats = useMemo(() => {
    const total = combinedTasks.length
    const completed = combinedTasks.filter(t => t.status === 'completed').length
    const running = combinedTasks.filter(t => t.status === 'running').length
    const failed = combinedTasks.filter(t => t.status === 'failed').length
    const totalFiles = combinedTasks.reduce((s, t) => s + t.total_files, 0)
    const completedFiles = combinedTasks.reduce((s, t) => s + t.completed_files, 0)
    const failedFiles = combinedTasks.reduce((s, t) => s + t.failed_files, 0)
    return { total, completed, running, failed, totalFiles, completedFiles, failedFiles }
  }, [combinedTasks])

  const statusDist = useMemo(() => {
    const map: Record<string, number> = {}
    for (const t of combinedTasks)
      map[t.status] = (map[t.status] ?? 0) + 1
    return map
  }, [combinedTasks])

  const modeDist = useMemo(() => {
    const map: Record<string, number> = {}
    for (const t of combinedTasks) {
      const label = modeLabel(t.mode)
      map[label] = (map[label] ?? 0) + 1
    }
    return map
  }, [combinedTasks])

  const recentTasks = useMemo(() => combinedTasks.slice(0, 6), [combinedTasks])

  const donutOption: EChartsOption = useMemo(() => {
    const data = Object.entries(statusDist)
      .filter(([, v]) => v > 0)
      .map(([k, v]) => ({ name: statusLabel(k), value: v, itemStyle: { color: STATUS_DONUT_COLORS[k] ?? '#9ca3af' } }))
    return {
      tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
      legend: {
        orient: 'vertical',
        right: 10,
        top: 'center',
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { fontSize: 12, color: '#6b7280' },
      },
      series: [{
        type: 'pie',
        radius: ['55%', '80%'],
        center: ['35%', '50%'],
        avoidLabelOverlap: false,
        itemStyle: { borderRadius: 6, borderColor: '#fff', borderWidth: 2 },
        label: { show: false },
        labelLine: { show: false },
        data,
      }],
    }
  }, [statusDist])

  const modeOption: EChartsOption = useMemo(() => {
    const entries = Object.entries(modeDist).sort((a, b) => b[1] - a[1])
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 10, right: 20, top: 20, bottom: 10, containLabel: true },
      xAxis: {
        type: 'value',
        axisLabel: { fontSize: 11, color: '#9ca3af' },
        splitLine: { lineStyle: { color: '#f3f4f6' } },
      },
      yAxis: {
        type: 'category',
        data: entries.map(([k]) => k),
        axisLabel: { fontSize: 12, color: '#6b7280' },
        axisLine: { show: false },
        axisTick: { show: false },
      },
      series: [{
        type: 'bar',
        data: entries.map(([, v]) => v),
        barWidth: 18,
        itemStyle: {
          borderRadius: [0, 6, 6, 0],
          color: { type: 'linear', x: 0, y: 0, x2: 1, y2: 0, colorStops: [{ offset: 0, color: '#a5b4fc' }, { offset: 1, color: '#6366f1' }] },
        },
        label: { show: true, position: 'right', fontSize: 12, color: '#4b5563' },
      }],
    }
  }, [modeDist])

  const loading = detectionLoading || maskingLoading

  return (
    <div className="h-full overflow-y-auto bg-background-default-subtle">
      <div className="mx-auto max-w-[1400px] p-5">
        {/* Header */}
        <div className="mb-5 flex items-end justify-between">
          <div>
            <h1 className="system-xl-semibold text-text-primary">
              {dataset?.name ?? t('datasetMenus.dashboard', { ns: 'common' })}
            </h1>
            <p className="mt-1 system-sm-regular text-text-tertiary">
              {t('dashboard.subtitle', { ns: 'datasetDocuments' })}
            </p>
          </div>
          <button
            type="button"
            onClick={() => router.push(`/datasets/${datasetId}/detectionTasks`)}
            className="flex h-8 items-center gap-1 rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg px-3 text-sm text-text-secondary hover:bg-components-button-secondary-bg-hover"
          >
            <span className="i-ri-task-line size-4" />
            {t('datasetMenus.detectionTaskManagement', { ns: 'common' })}
          </button>
        </div>

        {loading
          ? (
              <div className="flex h-64 items-center justify-center">
                <Loading type="area" />
              </div>
            )
          : combinedTasks.length === 0
            ? (
                <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-divider-subtle bg-components-panel-bg">
                  <span className="i-ri-inbox-line size-12 text-text-tertiary" />
                  <p className="mt-3 system-sm-regular text-text-tertiary">
                    {t('dashboard.empty', { ns: 'datasetDocuments' })}
                  </p>
                </div>
              )
            : (
                <>
                  {/* Top stat cards */}
                  <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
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
                  </div>

                  {/* Charts row */}
                  <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                      <SectionTitle
                        icon={<span className="i-ri-pie-chart-2-line size-4" />}
                        title={t('dashboard.taskStatus', { ns: 'datasetDocuments' })}
                      />
                      <ReactECharts option={donutOption} style={{ height: 220 }} />
                    </div>
                    <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                      <SectionTitle
                        icon={<span className="i-ri-bar-chart-2-line size-4" />}
                        title={t('dashboard.modeDistribution', { ns: 'datasetDocuments' })}
                      />
                      <ReactECharts option={modeOption} style={{ height: 220 }} />
                    </div>
                  </div>

                  {/* Recent tasks */}
                  <div className="mt-4 rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                    <SectionTitle
                      icon={<span className="i-ri-time-line size-4" />}
                      title={t('dashboard.recentTasks', { ns: 'datasetDocuments' })}
                      action={(
                        <button
                          type="button"
                          onClick={() => router.push(`/datasets/${datasetId}/detectionTasks`)}
                          className="system-xs-regular text-text-accent hover:underline"
                        >
                          {t('dashboard.viewAll', { ns: 'datasetDocuments' })}
                          {' '}
                          →
                        </button>
                      )}
                    />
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
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-divider-subtle">
                          {recentTasks.map((task) => {
                            const color = STATUS_COLORS[task.status] ?? STATUS_COLORS.pending!
                            const progress = task.total_files > 0
                              ? Math.round(((task.completed_files + task.failed_files) / task.total_files) * 100)
                              : 0
                            return (
                              <tr key={task.id} className="transition-colors hover:bg-state-base-hover">
                                <td className="max-w-[220px] truncate px-3 py-2.5 system-sm-regular text-text-primary" title={task.name}>
                                  {task.name}
                                </td>
                                <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                  {task.kind === 'masking'
                                    ? t('dashboard.masking', { ns: 'datasetDocuments' })
                                    : t('dashboard.detection', { ns: 'datasetDocuments' })}
                                </td>
                                <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                  {modeLabel(task.mode)}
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
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Summary footer */}
                  <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
                    <div className="rounded-xl border border-divider-subtle bg-gradient-to-br from-indigo-50 to-white p-4 shadow-sm">
                      <div className="flex items-center gap-2 text-text-secondary">
                        <span className="i-ri-file-text-line size-4" />
                        <span className="system-sm-semibold">{t('dashboard.totalFiles', { ns: 'datasetDocuments' })}</span>
                      </div>
                      <div className="mt-2 flex items-baseline gap-1">
                        <span className="text-3xl font-bold text-indigo-600">{formatNumber(stats.totalFiles)}</span>
                        <span className="system-xs-regular text-text-tertiary">{t('dashboard.files', { ns: 'datasetDocuments' })}</span>
                      </div>
                    </div>
                    <div className="rounded-xl border border-divider-subtle bg-gradient-to-br from-green-50 to-white p-4 shadow-sm">
                      <div className="flex items-center gap-2 text-text-secondary">
                        <span className="i-ri-shield-check-line size-4" />
                        <span className="system-sm-semibold">{t('dashboard.successRate', { ns: 'datasetDocuments' })}</span>
                      </div>
                      <div className="mt-2 flex items-baseline gap-1">
                        <span className="text-3xl font-bold text-green-600">
                          {stats.totalFiles > 0 ? Math.round((stats.completedFiles / stats.totalFiles) * 100) : 0}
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
                    <div className="rounded-xl border border-divider-subtle bg-gradient-to-br from-red-50 to-white p-4 shadow-sm">
                      <div className="flex items-center gap-2 text-text-secondary">
                        <span className="i-ri-alert-line size-4" />
                        <span className="system-sm-semibold">{t('dashboard.failureRate', { ns: 'datasetDocuments' })}</span>
                      </div>
                      <div className="mt-2 flex items-baseline gap-1">
                        <span className="text-3xl font-bold text-red-600">
                          {stats.totalFiles > 0 ? Math.round((stats.failedFiles / stats.totalFiles) * 100) : 0}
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
                  </div>
                </>
              )}
      </div>
    </div>
  )
}

export default Dashboard
