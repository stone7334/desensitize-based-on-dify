'use client'
import type { FC } from 'react'
import type { SensitiveEntitiesSummaryResponse } from '@/service/knowledge/sensitive-detection'
import { useTranslation } from 'react-i18next'

type DetectionSidebarProps = {
  summary: SensitiveEntitiesSummaryResponse
  className?: string
}

const DetectionSidebar: FC<DetectionSidebarProps> = ({
  summary,
  className,
}) => {
  const { t } = useTranslation()

  const {
    hit_count,
    entity_type_distribution,
  } = summary

  const maxCount = entity_type_distribution.length > 0
    ? Math.max(...entity_type_distribution.map(e => e.count))
    : 0

  return (
    <div className={`flex h-full min-h-0 w-[320px] shrink-0 flex-col gap-y-3 overflow-y-auto pr-2 ${className || ''}`}>
      <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
        <div className="mb-3 flex items-center justify-between">
          <div className="text-sm font-semibold text-text-primary">
            {t('sensitiveDetection.entityTypeDistribution', { ns: 'datasetDocuments' })}
          </div>
          <span className="rounded bg-black/5 px-1.5 py-0.5 system-xs-medium text-text-tertiary">
            {t('sensitiveDetection.totalEntities', { ns: 'datasetDocuments' })}
            :
            {hit_count}
          </span>
        </div>
        {entity_type_distribution.length === 0
          ? (
              <div className="text-xs text-text-tertiary">
                {t('sensitiveDetection.noEntities', { ns: 'datasetDocuments' })}
              </div>
            )
          : (
              <div className="space-y-2">
                {entity_type_distribution.map((item) => {
                  const percentage = hit_count > 0 ? Math.round((item.count / hit_count) * 100) : 0
                  const barWidth = maxCount > 0 ? (item.count / maxCount) * 100 : 0
                  return (
                    <div key={item.entity_type}>
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-text-secondary">{item.entity_type}</span>
                        <span className="text-text-tertiary">
                          {item.count}
                          {' '}
                          (
                          {percentage}
                          %)
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                        <div
                          className="h-full rounded-full bg-util-colors-blue-blue-500"
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
      </div>
    </div>
  )
}

export default DetectionSidebar
