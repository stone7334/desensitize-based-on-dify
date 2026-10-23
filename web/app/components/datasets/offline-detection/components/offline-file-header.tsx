'use client'
import type { FC } from 'react'
import { Button } from '@langgenius/dify-ui/button'
import { useTranslation } from 'react-i18next'
import style from './style.module.css'

// 标题区与操作区分开导出：文档禁传检测（批次）页需要把三个统计卡片放在
// 标题与操作按钮之间（与文档管理页的上下顺序一致）。
const OfflineFileHeader: FC = () => {
  const { t } = useTranslation()

  return (
    <div className="flex flex-col justify-center gap-1 px-6 pt-4">
      <h1 className="text-base font-semibold text-text-primary">
        {t('sensitiveDetection.localFile.title', { ns: 'datasetDocuments' })}
      </h1>
      <div className="flex items-center space-x-0.5 text-sm font-normal text-text-tertiary">
        <span>{t('offlineDetection.localFile.desc', { ns: 'datasetDocuments' })}</span>
      </div>
    </div>
  )
}

type OfflineFileHeaderActionsProps = {
  onCreateTask: () => void
  isDetecting: boolean
  hasTask: boolean
  selectedCount: number
  embeddingAvailable: boolean
  showSidebar: boolean
  onToggleSidebar: () => void
}

export const OfflineFileHeaderActions: FC<OfflineFileHeaderActionsProps> = ({
  onCreateTask,
  isDetecting,
  hasTask,
  selectedCount,
  embeddingAvailable,
  showSidebar,
  onToggleSidebar,
}) => {
  const { t } = useTranslation()

  return (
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
        {t('sensitiveDetection.createTask', { ns: 'datasetDocuments' })}
        {selectedCount > 0 && !isDetecting && !hasTask && (
          <span className="ml-1 rounded-full bg-white/20 px-1.5 py-0.5 text-xs">
            {selectedCount}
          </span>
        )}
      </Button>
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
  )
}

export default OfflineFileHeader
