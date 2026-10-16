'use client'
import type { EChartsOption } from 'echarts'
import type { FC } from 'react'
import type { FileGrade } from '@/service/knowledge/file-grading'
import { cn } from '@langgenius/dify-ui/cn'
import { PaginationContent, PaginationNavigation, PaginationNext, PaginationPageJump, PaginationPageSize, PaginationPrevious, PaginationRoot } from '@langgenius/dify-ui/pagination'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import ReactECharts from 'echarts-for-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import { useRouter } from '@/next/navigation'
import { FILE_GRADES, getFileGradingSummary, listGradedFiles } from '@/service/knowledge/file-grading'

// Grade accents follow the design mockup: red (PL4) → orange → amber →
// blue (PL3-1) → green (PL2) → gray (PL1, nothing detected).
const GRADE_BADGE: Record<FileGrade, { bg: string, text: string, dot: string }> = {
  'PL4': { bg: 'bg-red-50', text: 'text-red-600', dot: 'bg-red-500' },
  'PL3-3': { bg: 'bg-orange-50', text: 'text-orange-600', dot: 'bg-orange-500' },
  'PL3-2': { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
  'PL3-1': { bg: 'bg-blue-50', text: 'text-blue-600', dot: 'bg-blue-500' },
  'PL2': { bg: 'bg-green-50', text: 'text-green-600', dot: 'bg-green-500' },
  'PL1': { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
}

const GRADE_DONUT_COLORS: Record<FileGrade, string> = {
  'PL4': '#ef4444',
  'PL3-3': '#f97316',
  'PL3-2': '#eab308',
  'PL3-1': '#3b82f6',
  'PL2': '#22c55e',
  'PL1': '#9ca3af',
}

const formatNumber = (n: number): string => n.toLocaleString('zh-CN')

const StatCard: FC<{
  label: string
  value: string
  icon: React.ReactNode
  accent: string
}> = ({ label, value, icon, accent }) => (
  <div className="relative overflow-hidden rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm transition-shadow hover:shadow-md">
    <div className={cn('absolute top-0 right-0 h-20 w-20 rounded-full opacity-10', accent)} />
    <div className="relative flex items-start justify-between">
      <div>
        <div className="system-xs-regular text-text-tertiary">{label}</div>
        <div className="mt-1 text-3xl font-bold text-text-primary">{value}</div>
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

const FileGrading: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const dataset = useDatasetDetailContextWithSelector(s => s.dataset)

  const [selectedGrade, setSelectedGrade] = useState<FileGrade | ''>('')
  const [selectedExt, setSelectedExt] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)

  const { data: summary, isLoading: summaryLoading } = useQuery({
    queryKey: ['file-grading-summary', datasetId],
    queryFn: () => getFileGradingSummary(datasetId),
  })

  const { data: fileListData, isLoading: filesLoading } = useQuery({
    queryKey: ['file-grading-files', datasetId, selectedGrade, page, pageSize],
    queryFn: () => listGradedFiles(datasetId, {
      page,
      limit: pageSize,
      grade: selectedGrade || undefined,
    }),
    placeholderData: keepPreviousData,
  })

  const gradeLabel = (grade: FileGrade): string => t(`grade.${grade}`, { ns: 'fileGrading' })
  const gradeRule = (grade: FileGrade): string => t(`rule.${grade}`, { ns: 'fileGrading' })

  const gradeCounts = summary?.grade_counts

  const donutOption: EChartsOption = useMemo(() => {
    if (!gradeCounts)
      return {}
    const data = FILE_GRADES
      .filter(g => (gradeCounts[g] ?? 0) > 0)
      .map(g => ({ name: t(`grade.${g}`, { ns: 'fileGrading' }), value: gradeCounts[g] ?? 0, itemStyle: { color: GRADE_DONUT_COLORS[g] } }))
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
  }, [gradeCounts, t])

  const typeOption: EChartsOption = useMemo(() => {
    const entries = (summary?.entity_type_distribution ?? [])
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 10, right: 30, top: 10, bottom: 10, containLabel: true },
      xAxis: {
        type: 'value',
        axisLabel: { fontSize: 11, color: '#9ca3af' },
        splitLine: { lineStyle: { color: '#f3f4f6' } },
      },
      yAxis: {
        type: 'category',
        data: entries.map(e => e.entity_type),
        axisLabel: { fontSize: 12, color: '#6b7280' },
        axisLine: { show: false },
        axisTick: { show: false },
      },
      series: [{
        type: 'bar',
        data: entries.map(e => e.count),
        barWidth: 14,
        itemStyle: {
          borderRadius: [0, 6, 6, 0],
          color: { type: 'linear', x: 0, y: 0, x2: 1, y2: 0, colorStops: [{ offset: 0, color: '#93c5fd' }, { offset: 1, color: '#3b82f6' }] },
        },
        label: { show: true, position: 'right', fontSize: 11, color: '#4b5563' },
      }],
    }
  }, [summary])

  const selectGrade = (grade: FileGrade | '') => {
    setSelectedGrade(grade)
    setPage(1)
  }

  const openPreview = (file: { file_path: string, file_name: string }) => {
    router.push(`/datasets/${datasetId}/offlineDetection/preview?path=${encodeURIComponent(file.file_path || file.file_name)}`)
  }

  const topRiskFiles = useMemo(() => summary?.top_risk_files ?? [], [summary])
  const extTabs = useMemo(() => {
    const counts = new Map<string, number>()
    for (const file of topRiskFiles)
      counts.set(file.ext, (counts.get(file.ext) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [topRiskFiles])
  const visibleTopRisk = selectedExt
    ? topRiskFiles.filter(f => f.ext === selectedExt)
    : topRiskFiles

  const loading = summaryLoading
  const totalPages = fileListData ? Math.max(Math.ceil(fileListData.total / pageSize), 1) : 1

  return (
    <div className="h-full overflow-y-auto bg-background-default-subtle">
      <div className="mx-auto max-w-[1400px] p-5">
        {/* Header */}
        <div className="mb-5">
          <h1 className="system-xl-semibold text-text-primary">
            {dataset?.name ?? t('datasetMenus.fileGrading', { ns: 'common' })}
          </h1>
          <p className="mt-1 system-sm-regular text-text-tertiary">
            {t('subtitle', { ns: 'fileGrading' })}
          </p>
        </div>

        {loading
          ? (
              <div className="flex h-64 items-center justify-center">
                <Loading type="area" />
              </div>
            )
          : !summary || summary.total_files === 0
              ? (
                  <div className="flex h-64 flex-col items-center justify-center rounded-xl border border-dashed border-divider-subtle bg-components-panel-bg">
                    <span className="i-ri-inbox-line size-12 text-text-tertiary" />
                    <p className="mt-3 system-sm-regular text-text-tertiary">
                      {t('empty', { ns: 'fileGrading' })}
                    </p>
                  </div>
                )
              : (
                  <>
                    {/* Top stat cards */}
                    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                      <StatCard
                        label={t('stats.totalFiles', { ns: 'fileGrading' })}
                        value={formatNumber(summary.total_files)}
                        accent="bg-indigo-100 text-indigo-600"
                        icon={<span className="i-ri-file-chart-line size-5" />}
                      />
                      <StatCard
                        label={t('stats.pl4Files', { ns: 'fileGrading' })}
                        value={formatNumber(gradeCounts?.PL4 ?? 0)}
                        accent="bg-red-100 text-red-600"
                        icon={<span className="i-ri-alarm-warning-line size-5" />}
                      />
                      <StatCard
                        label={t('stats.totalEntities', { ns: 'fileGrading' })}
                        value={formatNumber(summary.total_entities)}
                        accent="bg-blue-100 text-blue-600"
                        icon={<span className="i-ri-search-eye-line size-5" />}
                      />
                      <StatCard
                        label={t('stats.highRiskRatio', { ns: 'fileGrading' })}
                        value={`${summary.high_risk_ratio}%`}
                        accent="bg-amber-100 text-amber-600"
                        icon={<span className="i-ri-pie-chart-2-line size-5" />}
                      />
                    </div>

                    {/* Charts row */}
                    <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <SectionTitle
                          icon={<span className="i-ri-pie-chart-2-line size-4" />}
                          title={t('gradeDistribution', { ns: 'fileGrading' })}
                        />
                        <ReactECharts option={donutOption} style={{ height: 240 }} />
                      </div>
                      <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <SectionTitle
                          icon={<span className="i-ri-bar-chart-2-line size-4" />}
                          title={t('typeDistribution', { ns: 'fileGrading' })}
                        />
                        {summary.entity_type_distribution.length === 0
                          ? (
                              <div className="flex h-[240px] items-center justify-center system-sm-regular text-text-tertiary">
                                {t('noTypeData', { ns: 'fileGrading' })}
                              </div>
                            )
                          : <ReactECharts option={typeOption} style={{ height: 240 }} />}
                      </div>
                    </div>

                    {/* Top-risk files */}
                    {topRiskFiles.length > 0 && (
                      <div className="mt-4 rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                        <SectionTitle
                          icon={<span className="i-ri-fire-line size-4" />}
                          title={t('topRisk.title', { ns: 'fileGrading' })}
                          action={(
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setSelectedExt('')}
                                className={cn(
                                  'rounded-full border px-2.5 py-0.5 system-xs-regular transition-colors',
                                  selectedExt === ''
                                    ? 'border-text-accent text-text-accent'
                                    : 'border-divider-subtle text-text-tertiary hover:bg-state-base-hover',
                                )}
                              >
                                {t('filter.all', { ns: 'fileGrading' })}
                              </button>
                              {extTabs.map(([ext, count]) => (
                                <button
                                  key={ext}
                                  type="button"
                                  onClick={() => setSelectedExt(selectedExt === ext ? '' : ext)}
                                  className={cn(
                                    'rounded-full border px-2.5 py-0.5 font-mono text-[11px] uppercase transition-colors',
                                    selectedExt === ext
                                      ? 'border-text-accent text-text-accent'
                                      : 'border-divider-subtle text-text-tertiary hover:bg-state-base-hover',
                                  )}
                                >
                                  .
                                  {ext}
                                  {' '}
                                  {count}
                                </button>
                              ))}
                            </div>
                          )}
                        />
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                          {visibleTopRisk.map((file) => {
                            const badge = GRADE_BADGE[file.grade]
                            return (
                              <div key={file.id} className="rounded-lg border border-divider-subtle p-3 transition-colors hover:bg-state-base-hover">
                                <div className="flex items-center gap-2">
                                  <span className="shrink-0 rounded bg-background-default-subtle px-1.5 py-0.5 font-mono text-[11px] text-text-tertiary uppercase">
                                    {file.ext}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => openPreview(file)}
                                    title={file.file_path || file.file_name}
                                    className="min-w-0 flex-1 cursor-pointer truncate text-left system-sm-medium text-text-accent hover:underline"
                                  >
                                    {file.file_name}
                                  </button>
                                  <span
                                    title={gradeRule(file.grade)}
                                    className={cn(
                                      'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 system-xs-regular',
                                      badge.bg,
                                      badge.text,
                                    )}
                                  >
                                    <span className={cn('h-1.5 w-1.5 rounded-full', badge.dot)} />
                                    {gradeLabel(file.grade)}
                                  </span>
                                </div>
                                <div className="mt-2 flex items-center justify-between gap-2">
                                  <div className="flex min-w-0 flex-wrap gap-1.5">
                                    {file.top_types.map(x => (
                                      <span
                                        key={x.entity_type}
                                        className="rounded-full bg-background-default-subtle px-2 py-0.5 system-xs-regular text-text-tertiary"
                                      >
                                        {x.entity_type}
                                        {' ×'}
                                        {x.count}
                                      </span>
                                    ))}
                                  </div>
                                  <span className="shrink-0 system-xs-regular text-text-secondary">
                                    {t('topRisk.entities', { ns: 'fileGrading', count: file.entity_count })}
                                  </span>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {/* Grade filter chips */}
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => selectGrade('')}
                        className={cn(
                          'rounded-full border px-3 py-1 system-xs-regular transition-colors',
                          selectedGrade === ''
                            ? 'border-text-accent bg-components-button-primary-bg text-text-primary-on-surface'
                            : 'border-divider-subtle bg-components-panel-bg text-text-secondary hover:bg-state-base-hover',
                        )}
                      >
                        {t('filter.all', { ns: 'fileGrading' })}
                        {' '}
                        {formatNumber(summary.total_files)}
                      </button>
                      {FILE_GRADES.map((g) => {
                        const count = gradeCounts?.[g] ?? 0
                        const active = selectedGrade === g
                        return (
                          <button
                            key={g}
                            type="button"
                            title={gradeRule(g)}
                            onClick={() => selectGrade(g)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 system-xs-regular transition-colors',
                              active
                                ? 'border-text-accent bg-components-button-primary-bg text-text-primary-on-surface'
                                : 'border-divider-subtle bg-components-panel-bg text-text-secondary hover:bg-state-base-hover',
                            )}
                          >
                            <span className={cn('h-1.5 w-1.5 rounded-full', GRADE_BADGE[g].dot)} />
                            {gradeLabel(g)}
                            {' '}
                            {formatNumber(count)}
                          </button>
                        )
                      })}
                    </div>

                    {/* Graded file table */}
                    <div className="mt-3 rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
                      <SectionTitle
                        icon={<span className="i-ri-file-list-3-line size-4" />}
                        title={t('fileList', { ns: 'fileGrading' })}
                        action={selectedGrade
                          ? (
                              <button
                                type="button"
                                onClick={() => selectGrade('')}
                                className="system-xs-regular text-text-accent hover:underline"
                              >
                                {t('filter.clear', { ns: 'fileGrading' })}
                              </button>
                            )
                          : undefined}
                      />
                      <div className="overflow-x-auto rounded-lg border border-divider-subtle">
                        <table className="w-full text-left">
                          <thead className="bg-background-default-subtle">
                            <tr className="system-xs-semibold-uppercase text-text-tertiary">
                              <th className="px-3 py-2 font-medium">{t('file.fileName', { ns: 'fileGrading' })}</th>
                              <th className="px-3 py-2 font-medium">{t('file.grade', { ns: 'fileGrading' })}</th>
                              <th className="px-3 py-2 font-medium">{t('file.entityCount', { ns: 'fileGrading' })}</th>
                              <th className="px-3 py-2 font-medium">{t('file.topTypes', { ns: 'fileGrading' })}</th>
                              <th className="px-3 py-2 font-medium">{t('file.detectedAt', { ns: 'fileGrading' })}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-divider-subtle">
                            {filesLoading
                              ? (
                                  <tr>
                                    <td colSpan={5} className="px-3 py-8 text-center system-sm-regular text-text-tertiary">
                                      <Loading type="area" />
                                    </td>
                                  </tr>
                                )
                              : (fileListData?.data ?? []).length === 0
                                  ? (
                                      <tr>
                                        <td colSpan={5} className="px-3 py-8 text-center system-sm-regular text-text-tertiary">
                                          {t('file.empty', { ns: 'fileGrading' })}
                                        </td>
                                      </tr>
                                    )
                                  : (fileListData?.data ?? []).map(file => (
                                      <tr key={file.id} className="transition-colors hover:bg-state-base-hover">
                                        <td className="max-w-[320px] px-3 py-2.5">
                                          <button
                                            type="button"
                                            onClick={() => openPreview(file)}
                                            title={file.file_path || file.file_name}
                                            className="max-w-full cursor-pointer truncate system-sm-regular text-text-accent hover:underline"
                                          >
                                            {file.file_name}
                                          </button>
                                        </td>
                                        <td className="px-3 py-2.5">
                                          <span
                                            title={gradeRule(file.grade)}
                                            className={cn(
                                              'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 system-xs-regular',
                                              GRADE_BADGE[file.grade].bg,
                                              GRADE_BADGE[file.grade].text,
                                            )}
                                          >
                                            <span className={cn('h-1.5 w-1.5 rounded-full', GRADE_BADGE[file.grade].dot)} />
                                            {gradeLabel(file.grade)}
                                          </span>
                                        </td>
                                        <td className="px-3 py-2.5 system-sm-regular text-text-secondary">
                                          {formatNumber(file.entity_count)}
                                        </td>
                                        <td className="max-w-[240px] truncate px-3 py-2.5 system-xs-regular text-text-tertiary" title={file.top_types.map(x => x.entity_type).join('、')}>
                                          {file.top_types.map(x => x.entity_type).join('、') || '-'}
                                        </td>
                                        <td className="px-3 py-2.5 system-xs-regular text-text-tertiary">
                                          {file.detected_at ? dayjs(file.detected_at).format('MM-DD HH:mm') : '-'}
                                        </td>
                                      </tr>
                                    ))}
                          </tbody>
                        </table>
                      </div>
                      <PaginationRoot
                        className="mt-3 justify-center"
                        page={page}
                        totalPages={totalPages}
                        onPageChange={p => setPage(p)}
                      >
                        <PaginationContent>
                          <PaginationNavigation>
                            <PaginationPrevious aria-label={t('pagination.previous', { ns: 'common' })} />
                            <PaginationPageJump
                              aria-label={t('pagination.editPageNumber', { ns: 'common', page, totalPages })}
                              inputLabel={t('pagination.pageNumber', { ns: 'common' })}
                            />
                            <PaginationNext aria-label={t('pagination.next', { ns: 'common' })} />
                          </PaginationNavigation>
                          <PaginationPageSize
                            value={pageSize}
                            options={[10, 20, 50]}
                            onValueChange={(size) => {
                              setPageSize(size)
                              setPage(1)
                            }}
                          />
                        </PaginationContent>
                      </PaginationRoot>
                    </div>
                  </>
                )}
      </div>
    </div>
  )
}

export default FileGrading
