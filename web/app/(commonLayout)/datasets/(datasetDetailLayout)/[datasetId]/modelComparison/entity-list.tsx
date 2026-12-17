'use client'

import type { ClusterFilter, ComparisonLocation, EntityCluster, EntityStatus } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSensitiveEntityLabel } from '@/app/components/datasets/documents/detail/hooks/use-sensitive-entity-label'
import { entityTypeKey, filterClusters, modelBadgeLabel, modelBadgeTone } from './comparison'

type Props = {
  clusters: EntityCluster[]
  runKeys: string[]
  runLabels: Record<string, string>
  baselineRunKey: string | null
}

const statusTone: Record<EntityStatus, string> = {
  consistent: 'bg-util-colors-green-green-100 text-util-colors-green-green-700',
  partial: 'bg-util-colors-blue-light-blue-light-100 text-util-colors-blue-light-blue-light-700',
  exclusive: 'bg-util-colors-violet-violet-100 text-util-colors-violet-violet-700',
  boundary: 'bg-util-colors-orange-orange-100 text-util-colors-orange-orange-700',
  conflict: 'bg-util-colors-red-red-100 text-util-colors-red-red-700',
}

/** 同一处被各次检测判成了哪些类型：一次检测只投一票，按票数从多到少。 */
function typeVotes(cluster: EntityCluster): Array<{ typeKey: string, count: number }> {
  const typeByRun = new Map<string, string>()
  for (const member of cluster.members) {
    if (!typeByRun.has(member.taskFileId))
      typeByRun.set(member.taskFileId, entityTypeKey(member.entity))
  }

  const counts = new Map<string, number>()
  for (const typeKey of typeByRun.values())
    counts.set(typeKey, (counts.get(typeKey) ?? 0) + 1)

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([typeKey, count]) => ({ typeKey, count }))
}

/**
 * 实体明细：以「实体」而不是「样本」为单位。
 *
 * 原页面按样本展开一段原文，看不出分歧到底发生在哪个实体上；
 * 这里每行一个实体，右侧用数字点阵直接标出哪次检测命中、哪次漏检。
 */
function ModelComparisonEntityList({ clusters, runKeys, runLabels, baselineRunKey }: Props) {
  const { t } = useTranslation('dataset')
  const entityLabel = useSensitiveEntityLabel()
  const [filter, setFilter] = useState<ClusterFilter>('all')
  const [search, setSearch] = useState('')

  const runCount = runKeys.length

  const tabs = useMemo(() => [
    { key: 'all' as ClusterFilter, label: t('modelComparison.tab.all'), count: clusters.length },
    { key: 'diff' as ClusterFilter, label: t('modelComparison.tab.diff'), count: filterClusters(clusters, 'diff', '').length },
    { key: 'consistent' as ClusterFilter, label: t('modelComparison.tab.consistent'), count: filterClusters(clusters, 'consistent', '').length },
    // 完全一致（忽略分歧）：已选检测全部命中即列出，不看类型冲突 / 边界差异。
    { key: 'allhit' as ClusterFilter, label: t('modelComparison.tab.allhit'), count: filterClusters(clusters, 'allhit', '', runCount).length },
    { key: 'exclusive' as ClusterFilter, label: t('modelComparison.tab.exclusive'), count: filterClusters(clusters, 'exclusive', '').length },
    { key: 'conflict' as ClusterFilter, label: t('modelComparison.tab.conflict'), count: filterClusters(clusters, 'conflict', '').length },
    { key: 'boundary' as ClusterFilter, label: t('modelComparison.tab.boundary'), count: filterClusters(clusters, 'boundary', '').length },
  ], [clusters, runCount, t])

  const visible = useMemo(
    () => filterClusters(clusters, filter, search, runCount).sort((a, b) => a.text.localeCompare(b.text)),
    [clusters, filter, runCount, search],
  )

  function statusLabel(status: EntityStatus): string {
    switch (status) {
      case 'consistent':
        return t('modelComparison.status.consistent')
      case 'partial':
        return t('modelComparison.status.partial')
      case 'exclusive':
        return t('modelComparison.status.exclusive')
      case 'boundary':
        return t('modelComparison.status.boundary')
      case 'conflict':
        return t('modelComparison.status.conflict')
    }
  }

  function locationText(location: ComparisonLocation): string {
    switch (location.kind) {
      case 'paragraph':
        return t('modelComparison.location.paragraph', { index: location.paragraphIndex + 1 })
      case 'table':
        return t('modelComparison.location.table', {
          table: location.tableIndex + 1,
          row: location.rowIndex + 1,
          col: location.colIndex + 1,
        })
      case 'page':
        return t('modelComparison.location.page', { index: location.pageIndex + 1 })
      case 'segment':
        return t('modelComparison.location.segment', { index: location.segmentIndex + 1 })
      default:
        return t('modelComparison.location.none')
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg shadow-xs">
      {/* 表头（筛选 tab + 列标题）固定在框体内，只有下方实体行滚动。 */}
      <div className="shrink-0">
        <div className="flex flex-wrap items-center gap-2 border-b border-divider-subtle px-2 py-2">
          <div className="flex flex-1 flex-wrap items-center gap-0">
            {tabs.map((tab) => {
              const isActive = filter === tab.key
              return (
                <div
                  key={tab.key}
                  onClick={() => setFilter(tab.key)}
                  className={cn(
                    'flex h-8 cursor-pointer items-center gap-1.5 rounded-t-lg border-[0.5px] px-3 py-[7px] text-[13px] leading-[18px] font-medium',
                    isActive
                      ? 'border-components-main-nav-nav-button-border bg-[rgb(200_206_218_/_0.55)] font-semibold text-text-primary shadow-xs'
                      : 'border-transparent bg-components-input-bg-normal text-text-tertiary hover:bg-state-base-hover',
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-util-colors-blue-light-blue-light-400 px-1 text-[11px] leading-none font-medium text-text-primary">
                    {tab.count}
                  </span>
                </div>
              )
            })}
          </div>
          <div className="relative w-[240px] shrink-0">
            <span className="absolute top-1/2 left-2 i-ri-search-line size-4 -translate-y-1/2 text-components-input-text-placeholder" />
            <Input
              className="w-full border border-transparent bg-components-input-bg-normal py-[7px] pr-[26px] pl-[26px] text-components-input-text-filled caret-primary-600 outline-hidden placeholder:text-components-input-text-placeholder hover:border-components-input-border-hover hover:bg-components-input-bg-hover focus:border-components-input-border-active focus:bg-components-input-bg-active focus:shadow-xs"
              value={search}
              onValueChange={value => setSearch(value)}
              placeholder={t('modelComparison.searchEntity')}
            />
            {search && (
              <button
                type="button"
                className="group absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer border-none bg-transparent p-px"
                onClick={() => setSearch('')}
              >
                <span className="i-ri-close-circle-fill size-3.5 cursor-pointer text-text-quaternary group-hover:text-text-tertiary" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3 border-b border-divider-subtle px-4 py-2">
          <span className="w-16 shrink-0 system-2xs-medium text-text-tertiary">
            {t('modelComparison.hitType')}
          </span>
          <span className="min-w-0 flex-1 system-2xs-medium text-text-tertiary">
            {t('modelComparison.entityName')}
          </span>
          {runKeys.map(runKey => (
            <span
              key={runKey}
              className="line-clamp-4 w-14 shrink-0 text-center system-2xs-medium leading-tight break-all text-text-tertiary"
              title={runLabels[runKey] ?? runKey}
            >
              {runLabels[runKey] ?? runKey}
            </span>
          ))}
          <span className="w-16 shrink-0 text-right system-2xs-medium whitespace-nowrap text-text-tertiary">
            {t('modelComparison.modelHitRate')}
          </span>
        </div>
      </div>

      <div className="dt-scroll min-h-0 flex-1 divide-y divide-divider-subtle overflow-auto">
        {visible.map((cluster) => {
          const votes = typeVotes(cluster)
          const voteDetail = votes.map(vote => `${entityLabel(vote.typeKey)} ×${vote.count}`).join(' · ')

          return (
            <div key={cluster.key} className="flex items-start gap-3 px-4 py-2.5">
              <span className={cn(
                'mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 system-2xs-medium whitespace-nowrap',
                statusTone[cluster.status],
              )}
              >
                {statusLabel(cluster.status)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 truncate system-sm-regular text-text-primary" title={cluster.text}>
                    {cluster.text}
                  </span>
                  <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 system-2xs-medium text-text-tertiary">
                    {entityLabel(cluster.typeKey)}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 system-2xs-regular text-text-quaternary">
                  <span>{locationText(cluster.location)}</span>
                  {cluster.range && (
                    <span className="tabular-nums">
                      {t('modelComparison.location.range', { start: cluster.range[0], end: cluster.range[1] })}
                    </span>
                  )}
                  {votes.length > 1
                    ? (
                        <span className="text-util-colors-orange-orange-700">
                          {t('modelComparison.typeSplit', { detail: voteDetail })}
                        </span>
                      )
                    : cluster.conflictTypeKey && (
                      <span className="text-util-colors-orange-orange-700">
                        {t('modelComparison.conflictWith', { type: entityLabel(cluster.conflictTypeKey) })}
                      </span>
                    )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-3 pt-0.5">
                {runKeys.map((runKey, index) => {
                  const hit = cluster.hitRunKeys.includes(runKey)
                  const isBaseline = runKey === baselineRunKey
                  return (
                    <span
                      key={runKey}
                      title={`${runLabels[runKey] ?? runKey}${hit ? ' ✓' : ' —'}`}
                      className="flex w-14 justify-center"
                    >
                      <span
                        className={cn(
                          'flex size-5 items-center justify-center rounded-full system-2xs-medium',
                          hit
                            ? modelBadgeTone(index)
                            : 'bg-black/5 text-text-quaternary',
                          isBaseline && hit && 'ring-2 ring-black/20',
                        )}
                      >
                        {modelBadgeLabel(index)}
                      </span>
                    </span>
                  )
                })}
              </div>
              <div className="w-16 shrink-0 pt-0.5 text-right system-xs-medium text-text-secondary tabular-nums">
                {cluster.hitRunKeys.length}
                /
                {runKeys.length}
              </div>
            </div>
          )
        })}
        {visible.length === 0 && (
          <div className="px-4 py-8 text-center system-sm-regular text-text-tertiary">
            {t('modelComparison.noResult')}
          </div>
        )}
      </div>
    </div>
  )
}

export default ModelComparisonEntityList
