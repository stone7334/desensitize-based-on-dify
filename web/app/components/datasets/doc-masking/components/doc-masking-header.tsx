'use client'
import type { FC } from 'react'
import { Button } from '@langgenius/dify-ui/button'
import { useTranslation } from 'react-i18next'
import style from './style.module.css'

type DocMaskingHeaderProps = {
  onCreateTask: () => void
  isDetecting: boolean
  hasTask: boolean
  selectedCount: number
  embeddingAvailable: boolean
  showSidebar: boolean
  onToggleSidebar: () => void
  onRefresh: () => void
  refreshing: boolean
}

const DocMaskingHeader: FC<DocMaskingHeaderProps> = ({
  onCreateTask,
  isDetecting,
  hasTask,
  selectedCount,
  embeddingAvailable,
  showSidebar,
  onToggleSidebar,
  onRefresh,
  refreshing,
}) => {
  const { t } = useTranslation()

  return (
    <>
      <div className="flex flex-col justify-center gap-1 px-6 pt-4">
        <h1 className="text-base font-semibold text-text-primary">
          {t('docMasking.pageTitle', { ns: 'datasetDocuments' })}
        </h1>
        <div className="flex items-center space-x-0.5 text-sm font-normal text-text-tertiary">
          <span>{t('docMasking.pageDesc', { ns: 'datasetDocuments' })}</span>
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
            onClick={onCreateTask}
            className="shrink-0"
            disabled={selectedCount === 0 || isDetecting || hasTask}
          >
            <span className="mr-2 i-heroicons-plus-solid size-4" />
            {t('docMasking.createTask', { ns: 'datasetDocuments' })}
            {selectedCount > 0 && !isDetecting && !hasTask && (
              <span className="ml-1 rounded-full bg-white/20 px-1.5 py-0.5 text-xs">
                {selectedCount}
              </span>
            )}
          </Button>
          <button
            type="button"
            aria-label={t('docMasking.refresh', { ns: 'datasetDocuments' })}
            title={t('docMasking.refresh', { ns: 'datasetDocuments' })}
            disabled={refreshing}
            className={style.toggleSidebarIcon}
            onClick={onRefresh}
          >
            <span className={`i-ri-refresh-line size-4 text-components-button-secondary-text ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            aria-label={showSidebar ? t('operation.close', { ns: 'common' }) : t('operation.view', { ns: 'common' })}
            aria-pressed={showSidebar}
            className={style.toggleSidebarIcon}
            onClick={onToggleSidebar}
          >
            {showSidebar
              ? <span className="i-ri-layout-left-2-line size-4 text-components-button-secondary-text" />
              : <span className="i-ri-layout-right-2-line size-4 text-components-button-secondary-text" />}
          </button>
        </div>
      </div>
    </>
  )
}

export default DocMaskingHeader
