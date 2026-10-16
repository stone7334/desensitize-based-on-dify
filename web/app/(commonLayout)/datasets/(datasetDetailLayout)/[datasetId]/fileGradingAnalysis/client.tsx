'use client'
import type { EChartsOption } from 'echarts'
import type { FC } from 'react'
import type { FileGrade } from '@/service/knowledge/file-grading'
import { cn } from '@langgenius/dify-ui/cn'
import { PaginationContent, PaginationNavigation, PaginationNext, PaginationPageJump, PaginationPageSize, PaginationPrevious, PaginationRoot } from '@langgenius/dify-ui/pagination'
import dayjs from 'dayjs'
import ReactECharts from 'echarts-for-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MOCK_EXT_GRADE, MOCK_FILES, MOCK_SUMMARY, MOCK_TOP_RISK_FILES, MOCK_TREND } from './mock-data'

// Grade palette mirrors the 文件定级 overview page so both stay visually aligned.
const GRADES: FileGrade[] = ['PL4', 'PL3-3', 'PL3-2', 'PL3-1', 'PL2', 'PL1']

const GRADE_BADGE: Record<FileGrade, { bg: string, text: string, dot: string }> = {
  'PL4': { bg: 'bg-red-50', text: 'text-red-600', dot: 'bg-red-500' },
  'PL3-3': { bg: 'bg-orange-50', text: 'text-orange-600', dot: 'bg-orange-500' },
  'PL3-2': { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
  'PL3-1': { bg: 'bg-blue-50', text: 'text-blue-600', dot: 'bg-blue-500' },
  'PL2': { bg: 'bg-green-50', text: 'text-green-600', dot: 'bg-green-500' },
  'PL1': { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
}

const GRADE_COLORS: Record<FileGrade, string> = {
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

const FileGradingAnalysis: FC<{ datasetId: string }> = () => {
  const { t } = useTranslation()

  const [selectedExt, setSelectedExt] = useState('')
  const [selectedGrade, setSelectedGrade] = useState<FileGrade | ''>('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)

  const gradeLabel = (grade: FileGrade): string => t(`grade.${grade}`, { ns: 'fileGrading' })
  const gradeRule = (grade: FileGrade): string => t(`rule.${grade}`, { ns: 'fileGrading' })

  // ---- Chart 1: grade distribution (donut) --------------------------------
  const donutOption: EChartsOption = useMemo(() => ({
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
      data: GRADES
        .filter(g => (MOCK_SUMMARY.grade_counts[g] ?? 0) > 0)
        .map(g => ({
          name: t(`grade.${g}`, { ns: 'fileGrading' }),
          value: MOCK_SUMMARY.grade_counts[g] ?? 0,
          itemStyle: { color: GRADE_COLORS[g] },
        })),
    }],
  }), [t])

  // ---- Chart 2: sensitive entity type distribution (horizontal bar) -------
  const typeOption: EChartsOption = useMemo(() => {
    const entries = MOCK_SUMMARY.entity_type_distribution
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 10, right: 40, top: 10, bottom: 10, containLabel: true },
      xAxis: {
        type: 'value',
        axisLabel: { fontSize: 11, color: '#9ca3af' },
        splitLine: { lineStyle: { color: '#f3f4f6' } },
      },
      yAxis: {
        type: 'category',
        data: entries.map(e => e.entity_type).reverse(),
        axisLabel: { fontSize: 12, color: '#6b7280' },
        axisLine: { show: false },
        axisTick: { show: false },
      },
      series: [{
        type: 'bar',
        data: entries.map(e => e.count).reverse(),
        barWidth: 12,
        itemStyle: {
          borderRadius: [0, 6, 6, 0],
          color: { type: 'linear', x: 0, y: 0, x2: 1, y2: 0, colorStops: [{ offset: 0, color: '#93c5fd' }, { offset: 1, color: '#3b82f6' }] },
        },
        label: { show: true, position: 'right', fontSize: 11, color: '#4b5563' },
      }],
    }
  }, [])

  // ---- Chart 3: grade composition per file type (stacked bar) -------------
  const extOption: EChartsOption = useMemo(() => ({
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: {
      top: 0,
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { fontSize: 12, color: '#6b7280' },
    },
    grid: { left: 10, right: 20, top: 40, bottom: 10, containLabel: true },
    xAxis: {
      type: 'category',
      data: MOCK_EXT_GRADE.map(r => `.${r.ext}`),
      axisLabel: { fontSize: 11, color: '#6b7280' },
      axisLine: { lineStyle: { color: '#e5e7eb' } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      axisLabel: { fontSize: 11, color: '#9ca3af' },
      splitLine: { lineStyle: { color: '#f3f4f6' } },
    },
    series: (['PL4', 'PL3-3', 'PL3-2', 'PL3-1', 'PL2'] as FileGrade[]).map(g => ({
      name: t(`grade.${g}`, { ns: 'fileGrading' }),
      type: 'bar' as const,
      stack: 'total',
      barWidth: 26,
      itemStyle: { color: GRADE_COLORS[g] },
      emphasis: { focus: 'series' as const },
      data: MOCK_EXT_GRADE.map(r => r[g as 'PL4']),
    })),
  }), [t])

  // ---- Chart 4: 14-day grading trend (line) -------------------------------
  const trendOption: EChartsOption = useMemo(() => ({
    tooltip: { trigger: 'axis' },
    legend: {
      top: 0,
      itemWidth: 12,
      itemHeight: 8,
      textStyle: { fontSize: 12, color: '#6b7280' },
    },
    grid: { left: 10, right: 20, top: 40, bottom: 10, containLabel: true },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: MOCK_TREND.map(r => r.date),
      axisLabel: { fontSize: 11, color: '#9ca3af' },
      axisLine: { lineStyle: { color: '#e5e7eb' } },
    },
    yAxis: {
      type: 'value',
      axisLabel: { fontSize: 11, color: '#9ca3af' },
      splitLine: { lineStyle: { color: '#f3f4f6' } },
    },
    series: [
      {
        name: t('grade.PL4', { ns: 'fileGrading' }),
        type: 'line',
        smooth: true,
        symbolSize: 5,
        itemStyle: { color: GRADE_COLORS.PL4 },
        data: MOCK_TREND.map(r => r.PL4),
      },
      {
        name: t('analysis.trendPL3', { ns: 'fileGrading' }),
        type: 'line',
        smooth: true,
        symbolSize: 5,
        itemStyle: { color: GRADE_COLORS['PL3-2'] },
        data: MOCK_TREND.map(r => r.PL3),
      },
      {
        name: t('grade.PL2', { ns: 'fileGrading' }),
        type: 'line',
        smooth: true,
        symbolSize: 5,
        itemStyle: { color: GRADE_COLORS.PL2 },
        data: MOCK_TREND.map(r => r.PL2),
      },
    ],
  }), [t])

  // ---- Top-risk cards: filter by file extension ---------------------------
  const extTabs = useMemo(() => {
    const counts = new Map<string, number>()
    for (const file of MOCK_TOP_RISK_FILES)
      counts.set(file.ext, (counts.get(file.ext) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [])
  const visibleTopRisk = selectedExt
    ? MOCK_TOP_RISK_FILES.filter(f => f.ext === selectedExt)
    : MOCK_TOP_RISK_FILES

  // ---- File list: local search + grade filter + pagination ----------------
  const filteredFiles = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return MOCK_FILES.filter((file) => {
      if (selectedGrade && file.grade !== selectedGrade)
        return false
      if (keyword && !`${file.file_name}\n${file.file_path}`.toLowerCase().includes(keyword))
        return false
      return true
    })
  }, [search, selectedGrade])

  const totalPages = Math.max(Math.ceil(filteredFiles.length / pageSize), 1)
  const pagedFiles = useMemo(
    () => filteredFiles.slice((page - 1) * pageSize, page * pageSize),
    [filteredFiles, page, pageSize],
  )

  const selectGrade = (grade: FileGrade | '') => {
    setSelectedGrade(grade)
    setPage(1)
  }

  return (
    <div className="h-full overflow-y-auto bg-background-default-subtle">
      <div className="mx-auto max-w-[1400px] p-5">
        {/* Header */}
        <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="system-xl-semibold text-text-primary">
              {t('datasetMenus.fileGradingAnalysis', { ns: 'common' })}
            </h1>
            <p className="mt-1 system-sm-regular text-text-tertiary">
              {t('analysis.subtitle', { ns: 'fileGrading' })}
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-divider-subtle bg-components-panel-bg px-3 py-1 system-xs-regular text-text-tertiary">
            <span className="i-ri-database-2-line size-3.5" />
            {t('analysis.demoBadge', { ns: 'fileGrading' })}
          </span>
        </div>

        {/* KPI cards */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          <StatCard
            label={t('stats.totalFiles', { ns: 'fileGrading' })}
            value={formatNumber(MOCK_SUMMARY.total_files)}
            accent="bg-indigo-100 text-indigo-600"
            icon={<span className="i-ri-file-chart-line size-5" />}
          />
          <StatCard
            label={t('stats.pl4Files', { ns: 'fileGrading' })}
            value={formatNumber(MOCK_SUMMARY.grade_counts.PL4)}
            accent="bg-red-100 text-red-600"
            icon={<span className="i-ri-alarm-warning-line size-5" />}
          />
          <StatCard
            label={t('stats.totalEntities', { ns: 'fileGrading' })}
            value={formatNumber(MOCK_SUMMARY.total_entities)}
            accent="bg-blue-100 text-blue-600"
            icon={<span className="i-ri-search-eye-line size-5" />}
          />
          <StatCard
            label={t('stats.highRiskRatio', { ns: 'fileGrading' })}
            value={`${MOCK_SUMMARY.high_risk_ratio}%`}
            accent="bg-amber-100 text-amber-600"
            icon={<span className="i-ri-pie-chart-2-line size-5" />}
          />
          <StatCard
            label={t('analysis.avgPerFile', { ns: 'fileGrading' })}
            value={MOCK_SUMMARY.avg_entities_per_file.toFixed(2)}
            accent="bg-violet-100 text-violet-600"
            icon={<span className="i-ri-bar-chart-box-line size-5" />}
          />
        </div>

        {/* Charts: distribution + entity types */}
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
            <ReactECharts option={typeOption} style={{ height: 240 }} />
          </div>
        </div>

        {/* Charts: per-extension composition + trend */}
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
            <SectionTitle
              icon={<span className="i-ri-stack-line size-4" />}
              title={t('analysis.gradeByExt', { ns: 'fileGrading' })}
            />
            <ReactECharts option={extOption} style={{ height: 260 }} />
          </div>
          <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
            <SectionTitle
              icon={<span className="i-ri-line-chart-line size-4" />}
              title={t('analysis.trend', { ns: 'fileGrading' })}
            />
            <ReactECharts option={trendOption} style={{ height: 260 }} />
          </div>
        </div>

        {/* Top-risk files */}
        <div className="mt-3 rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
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
                    <span
                      title={file.file_path}
                      className="min-w-0 flex-1 truncate system-sm-medium text-text-primary"
                    >
                      {file.file_name}
                    </span>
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

        {/* Grading rule reference */}
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
          <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm lg:col-span-2">
            <SectionTitle
              icon={<span className="i-ri-scales-3-line size-4" />}
              title={t('analysis.ruleTitle', { ns: 'fileGrading' })}
            />
            <div className="overflow-x-auto rounded-lg border border-divider-subtle">
              <table className="w-full text-left">
                <thead className="bg-background-default-subtle">
                  <tr className="system-xs-semibold-uppercase text-text-tertiary">
                    <th className="px-3 py-2 font-medium">{t('analysis.ruleGrade', { ns: 'fileGrading' })}</th>
                    <th className="px-3 py-2 font-medium">{t('analysis.ruleCondition', { ns: 'fileGrading' })}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('analysis.ruleCount', { ns: 'fileGrading' })}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-divider-subtle">
                  {GRADES.filter(g => g !== 'PL1').map(g => (
                    <tr key={g}>
                      <td className="px-3 py-2">
                        <span className={cn(
                          'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 system-xs-regular',
                          GRADE_BADGE[g].bg,
                          GRADE_BADGE[g].text,
                        )}
                        >
                          <span className={cn('h-1.5 w-1.5 rounded-full', GRADE_BADGE[g].dot)} />
                          {gradeLabel(g)}
                        </span>
                      </td>
                      <td className="px-3 py-2 system-xs-regular text-text-tertiary">{gradeRule(g)}</td>
                      <td className="px-3 py-2 text-right system-sm-medium text-text-secondary">
                        {formatNumber(MOCK_SUMMARY.grade_counts[g])}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Coverage summary */}
          <div className="rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
            <SectionTitle
              icon={<span className="i-ri-shield-check-line size-4" />}
              title={t('analysis.coverageTitle', { ns: 'fileGrading' })}
            />
            <div className="space-y-3">
              {([
                { label: t('analysis.coverageHigh', { ns: 'fileGrading' }), value: MOCK_SUMMARY.grade_counts.PL4 + MOCK_SUMMARY.grade_counts['PL3-3'] + MOCK_SUMMARY.grade_counts['PL3-2'], color: 'bg-red-500' },
                { label: t('analysis.coverageMid', { ns: 'fileGrading' }), value: MOCK_SUMMARY.grade_counts['PL3-1'], color: 'bg-blue-500' },
                { label: t('analysis.coverageLow', { ns: 'fileGrading' }), value: MOCK_SUMMARY.grade_counts.PL2, color: 'bg-green-500' },
              ]).map(row => (
                <div key={row.label}>
                  <div className="mb-1 flex items-center justify-between system-xs-regular">
                    <span className="text-text-tertiary">{row.label}</span>
                    <span className="text-text-secondary">{formatNumber(row.value)}</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-background-default-subtle">
                    <div
                      className={cn('h-full rounded-full', row.color)}
                      style={{ width: `${Math.round(row.value / MOCK_SUMMARY.total_files * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* File details */}
        <div className="mt-3 rounded-xl border border-divider-subtle bg-components-panel-bg p-4 shadow-sm">
          <SectionTitle
            icon={<span className="i-ri-file-list-3-line size-4" />}
            title={t('fileList', { ns: 'fileGrading' })}
            action={(
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <span className="pointer-events-none absolute top-1/2 left-2.5 i-ri-search-line size-4 -translate-y-1/2 text-text-tertiary" />
                  <input
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value)
                      setPage(1)
                    }}
                    placeholder={t('analysis.searchPlaceholder', { ns: 'fileGrading' })}
                    className="h-8 w-[200px] rounded-lg border border-divider-subtle bg-components-panel-bg pr-2 pl-8 system-xs-regular text-text-primary outline-none placeholder:text-text-quaternary focus:border-text-accent"
                  />
                </div>
                <span className="system-xs-regular text-text-tertiary">
                  {t('analysis.fileCount', { ns: 'fileGrading', count: filteredFiles.length })}
                </span>
              </div>
            )}
          />

          {/* Grade filter chips */}
          <div className="mb-3 flex flex-wrap items-center gap-2">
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
            </button>
            {GRADES.map(g => (
              <button
                key={g}
                type="button"
                title={gradeRule(g)}
                onClick={() => selectGrade(selectedGrade === g ? '' : g)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 system-xs-regular transition-colors',
                  selectedGrade === g
                    ? 'border-text-accent bg-components-button-primary-bg text-text-primary-on-surface'
                    : 'border-divider-subtle bg-components-panel-bg text-text-secondary hover:bg-state-base-hover',
                )}
              >
                <span className={cn('h-1.5 w-1.5 rounded-full', GRADE_BADGE[g].dot)} />
                {gradeLabel(g)}
              </button>
            ))}
          </div>

          <div className="overflow-x-auto rounded-lg border border-divider-subtle">
            <table className="w-full text-left">
              <thead className="bg-background-default-subtle">
                <tr className="system-xs-semibold-uppercase text-text-tertiary">
                  <th className="px-3 py-2 font-medium">{t('file.fileName', { ns: 'fileGrading' })}</th>
                  <th className="px-3 py-2 font-medium">{t('analysis.colExt', { ns: 'fileGrading' })}</th>
                  <th className="px-3 py-2 font-medium">{t('file.grade', { ns: 'fileGrading' })}</th>
                  <th className="px-3 py-2 font-medium">{t('file.entityCount', { ns: 'fileGrading' })}</th>
                  <th className="px-3 py-2 font-medium">{t('file.topTypes', { ns: 'fileGrading' })}</th>
                  <th className="px-3 py-2 font-medium">{t('file.detectedAt', { ns: 'fileGrading' })}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-divider-subtle">
                {pagedFiles.length === 0
                  ? (
                      <tr>
                        <td colSpan={6} className="px-3 py-8 text-center system-sm-regular text-text-tertiary">
                          {t('file.empty', { ns: 'fileGrading' })}
                        </td>
                      </tr>
                    )
                  : pagedFiles.map(file => (
                      <tr key={file.id} className="transition-colors hover:bg-state-base-hover">
                        <td className="max-w-[320px] px-3 py-2.5">
                          <span title={file.file_path} className="block max-w-full truncate system-sm-regular text-text-primary">
                            {file.file_name}
                          </span>
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="rounded bg-background-default-subtle px-1.5 py-0.5 font-mono text-[11px] text-text-tertiary uppercase">
                            {file.ext}
                          </span>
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
                          {dayjs(file.detected_at).format('MM-DD HH:mm')}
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
      </div>
    </div>
  )
}

export default FileGradingAnalysis
