'use client'

import type { ConsensusBucket } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { useTranslation } from 'react-i18next'

type Props = {
  consensus: ConsensusBucket[]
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
 * 主干指标是「每个实体被 k 次检测检出」，不依赖谁是基准，
 * 因此这是整页唯一不带主观假设的结论。
 */
function ModelComparisonConsensus({ consensus, runCount, total }: Props) {
  const { t } = useTranslation('dataset')
  const ordered = [...consensus].sort((a, b) => b.hit - a.hit)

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
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-components-progress-bar-bg">
        {ordered.map((bucket) => {
          const percent = total > 0 ? (bucket.count / total) * 100 : 0
          if (percent <= 0)
            return null
          return (
            <div
              key={bucket.hit}
              className={cn('h-full', bucketColor(bucket.hit, runCount))}
              style={{ width: `${percent}%` }}
            />
          )
        })}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {ordered.map(bucket => (
          <div key={bucket.hit} className="flex items-center gap-1.5">
            <span className={cn('size-2 shrink-0 rounded-full', bucketColor(bucket.hit, runCount))} />
            <span className="system-xs-regular text-text-tertiary tabular-nums">
              {bucket.hit}
              /
              {runCount}
            </span>
            <span className="system-xs-medium text-text-secondary tabular-nums">{bucket.count}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export default ModelComparisonConsensus
