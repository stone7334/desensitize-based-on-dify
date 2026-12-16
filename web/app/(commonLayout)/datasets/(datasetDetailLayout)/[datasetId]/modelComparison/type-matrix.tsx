'use client'

import type { TypeMatrixRow } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { useTranslation } from 'react-i18next'
import { useSensitiveEntityLabel } from '@/app/components/datasets/documents/detail/hooks/use-sensitive-entity-label'
import { modelBadgeLabel, modelBadgeTone } from './comparison'

type Props = {
  rows: TypeMatrixRow[]
  runKeys: string[]
  runLabels: Record<string, string>
}

function cellTone(value: number, max: number): string {
  if (value <= 0)
    return 'bg-util-colors-red-red-100 text-util-colors-red-red-700'
  if (value < max)
    return 'bg-util-colors-orange-orange-100 text-util-colors-orange-orange-700'
  return 'bg-util-colors-green-green-100 text-util-colors-green-green-700'
}

/**
 * 类型 × 检测矩阵：一次检测一列，同模型多次检测各占一列。
 *
 * 格子为 0 直接标红——漏检是这张表最需要一眼看到的信息，
 * 用颜色而不是文字，避免用户逐格读数字。
 */
function ModelComparisonTypeMatrix({ rows, runKeys, runLabels }: Props) {
  const { t } = useTranslation('dataset')
  const entityLabel = useSensitiveEntityLabel()

  return (
    <div className="overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg shadow-xs">
      <div className="flex items-center justify-between border-b border-divider-subtle px-4 py-2.5">
        <div className="system-sm-semibold text-text-primary">
          {t('modelComparison.section.matrix')}
        </div>
        <div className="system-xs-regular text-text-tertiary">
          {t('modelComparison.section.matrixHint')}
        </div>
      </div>
      <div className="dt-scroll overflow-x-auto">
        <table className="w-full min-w-[560px] border-collapse">
          <thead>
            <tr className="border-b border-divider-subtle text-xs text-text-tertiary">
              <th className="sticky left-0 z-10 w-40 bg-components-panel-bg px-4 py-2 text-left font-medium">
                {t('modelComparison.matrix.type')}
              </th>
              {runKeys.map((runKey, index) => (
                <th key={runKey} className="px-2 py-2 text-center font-medium">
                  {/* 列头用和徽标一致的圆形数字，完整名称放在 title 里。 */}
                  <span
                    className={cn(
                      'inline-flex size-5 items-center justify-center rounded-full align-middle system-2xs-medium',
                      modelBadgeTone(index),
                    )}
                    title={runLabels[runKey] ?? runKey}
                  >
                    {modelBadgeLabel(index)}
                  </span>
                </th>
              ))}
              <th className="w-24 px-4 py-2 text-center font-medium">
                {t('modelComparison.matrix.consensus')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const max = Math.max(...runKeys.map(runKey => row.counts[runKey] ?? 0), 0)
              return (
                <tr key={row.typeKey} className="border-b border-divider-subtle last:border-b-0">
                  <td className="sticky left-0 z-10 max-w-40 truncate bg-components-panel-bg px-4 py-1.5 system-sm-regular text-text-secondary">
                    {entityLabel(row.typeKey)}
                  </td>
                  {runKeys.map((runKey) => {
                    const value = row.counts[runKey] ?? 0
                    return (
                      <td key={runKey} className="px-2 py-1.5 text-center">
                        <span className={cn(
                          'inline-flex h-5 min-w-8 items-center justify-center rounded-md px-1.5 system-xs-medium tabular-nums',
                          cellTone(value, max),
                        )}
                        >
                          {value}
                        </span>
                      </td>
                    )
                  })}
                  <td className="px-4 py-1.5 text-center system-xs-medium text-text-tertiary tabular-nums">
                    {row.consensusCount}
                    /
                    {row.total}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export default ModelComparisonTypeMatrix
