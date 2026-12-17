'use client'

import type { ConsensusBucket, EntityCluster } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSensitiveEntityLabel } from '@/app/components/datasets/documents/detail/hooks/use-sensitive-entity-label'

type Props = {
  consensus: ConsensusBucket[]
  clusters: EntityCluster[]
  runCount: number
  total: number
}

function bucketColor(hit: number, runCount: number): string {
  if (runCount <= 1 || hit >= runCount)
    return 'bg-util-colors-green-green-400'
  if (hit === 1)
    return 'bg-util-colors-violet-violet-300'
  return 'bg-util-colors-blue-light-blue-light-300'
}

/**
 * 共识分布：一眼看出各次检测之间的分歧有多大。
 *
 * 主干指标是「每个实体至少被 k 次检测检出」（累计口径），不依赖谁是基准，
 * 因此这是整页唯一不带主观假设的结论。
 */
function ModelComparisonConsensus({ consensus, clusters, runCount, total }: Props) {
  const { t } = useTranslation('dataset')
  const entityLabel = useSensitiveEntityLabel()
  // 同时只展开一行，避免整段列表把页面拉得过长。
  const [expandedHit, setExpandedHit] = useState<number | null>(null)
  const ordered = [...consensus].sort((a, b) => b.hit - a.hit)
  const expandedEntities = expandedHit === null
    ? []
    : clusters.filter(cluster => cluster.hitRunKeys.length >= expandedHit)

  return (
    <div className="rounded-xl border border-divider-intense bg-components-panel-bg px-4 py-3 shadow-xs">
      <div className="mb-2 flex items-center justify-between">
        <div className="system-sm-semibold text-text-primary">
          {t('modelComparison.section.consensus')}
        </div>
        <div className="system-xs-regular text-text-tertiary">
          {t('modelComparison.totalEntities', { count: total })}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        {ordered.map((bucket) => {
          const hint = bucket.count > 0
            ? t('modelComparison.consensusRow.some', { runs: runCount, hit: bucket.hit, count: bucket.count })
            : t('modelComparison.consensusRow.none', { runs: runCount, hit: bucket.hit })
          const percent = total > 0 ? (bucket.count / total) * 100 : 0
          const expandable = bucket.count > 0
          const expanded = expandedHit === bucket.hit

          return (
            <div key={bucket.hit}>
              <div
                className={cn('flex items-start gap-3', expandable && 'cursor-pointer')}
                onClick={expandable
                  ? () => setExpandedHit(prev => (prev === bucket.hit ? null : bucket.hit))
                  : undefined}
              >
                <div className="flex w-16 shrink-0 items-center gap-1.5 pt-0.5">
                  <span className={cn('size-2 shrink-0 rounded-full', bucketColor(bucket.hit, runCount))} />
                  <span className="system-xs-regular text-text-tertiary tabular-nums">
                    {bucket.hit}
                    /
                    {runCount}
                  </span>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="system-xs-regular text-text-tertiary">{hint}</div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-components-progress-bar-bg">
                    <div
                      className={cn('h-full rounded-full', bucketColor(bucket.hit, runCount))}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                </div>
                {expandable
                  ? (
                      <span
                        className={cn(
                          'mt-0.5 size-4 shrink-0 text-text-tertiary',
                          expanded ? 'i-ri-arrow-down-s-line' : 'i-ri-arrow-right-s-line',
                        )}
                      />
                    )
                  : <span className="mt-0.5 size-4 shrink-0" />}
              </div>

              {expanded && (
                <div className="mt-1 ml-[76px] max-h-[240px] overflow-auto rounded-lg border border-divider-subtle px-3 py-1">
                  {expandedEntities.map((cluster, index) => (
                    <div key={cluster.key} className="flex items-start gap-2 py-1">
                      {/* 序号：按当前展开清单的顺序从 1 开始，右对齐便于对位。 */}
                      <span className="w-6 shrink-0 text-right system-2xs-regular text-text-quaternary tabular-nums">
                        {index + 1}
                      </span>
                      <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 system-2xs-medium whitespace-nowrap text-text-tertiary">
                        {entityLabel(cluster.typeKey)}
                      </span>
                      <span className="min-w-0 system-xs-regular break-all text-text-secondary">
                        {cluster.text}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export default ModelComparisonConsensus
