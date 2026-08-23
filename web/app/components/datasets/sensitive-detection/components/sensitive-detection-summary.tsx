'use client'
import type { FC } from 'react'
import type { SensitiveEntitiesSummaryResponse } from '@/service/knowledge/sensitive-detection'
import { useTranslation } from 'react-i18next'

type SensitiveDetectionSummaryProps = {
  summary: SensitiveEntitiesSummaryResponse
}

const SensitiveDetectionSummary: FC<SensitiveDetectionSummaryProps> = ({ summary }) => {
  const { t } = useTranslation()

  const {
    document_count,
    detected_count,
    hit_count,
    entity_type_distribution,
  } = summary

  const detectionRate = document_count > 0
    ? Math.round((detected_count / document_count) * 100)
    : 0

  const topTypes = (entity_type_distribution ?? []).slice(0, 5)

  return (
    <div className="flex flex-wrap gap-3 px-6 pt-3">
      {/* Stat cards */}
      <div className="flex min-w-[140px] flex-1 items-center gap-3 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 px-4 py-3">
        <div className="text-2xl font-bold text-text-primary">{detected_count}</div>
        <div className="text-xs text-text-secondary">
          {t('sensitiveDetection.detectedDocs', { ns: 'datasetDocuments' })}
          <div className="text-text-tertiary">
            {t('sensitiveDetection.totalDocs', { ns: 'datasetDocuments' })}
            :
            {document_count}
          </div>
        </div>
      </div>

      <div className="flex min-w-[140px] flex-1 items-center gap-3 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 px-4 py-3">
        <div className="text-2xl font-bold text-text-primary">{hit_count}</div>
        <div className="text-xs text-text-secondary">
          {t('sensitiveDetection.totalEntities', { ns: 'datasetDocuments' })}
          <div className="text-text-tertiary">
            {t('sensitiveDetection.hitRate', { ns: 'datasetDocuments' })}
            :
            {detectionRate}
            %
          </div>
        </div>
      </div>

      <div className="flex min-w-[140px] flex-1 items-center gap-3 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 px-4 py-3">
        <div className="text-2xl font-bold text-text-primary">{topTypes.length}</div>
        <div className="text-xs text-text-secondary">
          {t('sensitiveDetection.entityTypes', { ns: 'datasetDocuments' })}
          {topTypes.length > 0 && (
            <div className="max-w-[120px] truncate text-text-tertiary">
              {topTypes.map(item => item.entity_type || item.type || 'unknown').join(', ')}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default SensitiveDetectionSummary
