'use client'
import type { FC } from 'react'
import { Button } from '@langgenius/dify-ui/button'
import { useTranslation } from 'react-i18next'

type LocalFileHeaderProps = {
  onBatchDetect: () => void
  isDetecting: boolean
  selectedCount: number
  embeddingAvailable: boolean
}

const LocalFileHeader: FC<LocalFileHeaderProps> = ({
  onBatchDetect,
  isDetecting,
  selectedCount,
  embeddingAvailable,
}) => {
  const { t } = useTranslation()

  return (
    <>
      <div className="flex flex-col justify-center gap-1 px-6 pt-4">
        <h1 className="text-base font-semibold text-text-primary">
          {t('sensitiveDetection.localFile.title', { ns: 'datasetDocuments' })}
        </h1>
        <div className="flex items-center space-x-0.5 text-sm font-normal text-text-tertiary">
          <span>{t('sensitiveDetection.localFile.desc', { ns: 'datasetDocuments' })}</span>
        </div>
      </div>

      <div className="flex items-center justify-end px-6 pt-4">
        <div className="flex h-8! items-center justify-center gap-2">
          {!embeddingAvailable && (
            <div className="text-xs text-text-warning">
              {t('embeddingModelNotAvailable', { ns: 'dataset' })}
            </div>
          )}
          <Button
            variant="primary"
            onClick={onBatchDetect}
            className="shrink-0"
            disabled={isDetecting || selectedCount === 0}
            isLoading={isDetecting}
          >
            {t('sensitiveDetection.batchDetect', { ns: 'datasetDocuments' })}
            {selectedCount > 0 && !isDetecting && (
              <span className="ml-1 rounded-full bg-white/20 px-1.5 py-0.5 text-xs">
                {selectedCount}
              </span>
            )}
          </Button>
        </div>
      </div>
    </>
  )
}

export default LocalFileHeader
