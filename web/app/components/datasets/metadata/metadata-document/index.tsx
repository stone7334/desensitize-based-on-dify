'use client'
import type { FC } from 'react'
import type { FullDocumentDetail } from '@/models/datasets'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancelButton,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { toast } from '@langgenius/dify-ui/toast'
import { RiEditLine } from '@remixicon/react'
import { useQueryClient } from '@tanstack/react-query'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import Divider from '@/app/components/base/divider'
import SensitiveEntityList from '@/app/components/datasets/documents/detail/components/sensitive-entity-list'
import { useDetectionModeLabel } from '@/app/components/datasets/hooks/use-detection-mode-label'
import { clearDetectionResults, fetchCurrentImageDetectEngine, fetchCurrentPiiMode, ollamaModeModel, openAICompatibleModeModel } from '@/service/knowledge/ner'
import { useSegmentListKey } from '@/service/knowledge/use-segment'
import { useSensitiveDetectionSelector } from '../../documents/detail/hooks/sensitive-detection-context'
import useMetadataDocument from '../hooks/use-metadata-document'
import InfoGroup from './info-group'
import NoData from './no-data'

const i18nPrefix = 'metadata.documentMetadata'

// Mode display names
const MODE_LABELS: Record<string, string> = {
  1: '正则+RANER模型',
  2: 'Qwen3-4B-MemPrivacy-4B-RL',
  3: 'Qwen3-1.7B-MemPrivacy-1.7B-RL',
}

// Image detection engine display names
const IMAGE_ENGINE_LABELS: Record<string, string> = {
  vl: 'Qwen2-VL-2B',
  ocr: 'PP-OCRv6-medium + 文本检测',
}

type Props = {
  datasetId: string
  documentId: string
  className?: string
  docDetail: FullDocumentDetail
}
const MetadataDocument: FC<Props> = ({
  datasetId,
  documentId,
  className,
  docDetail,
}) => {
  const { t } = useTranslation()
  const formatModeLabel = useDetectionModeLabel()
  const runDetection = useSensitiveDetectionSelector(s => s.runDetection)
  const runDetectionAndSave = useSensitiveDetectionSelector(s => s.runDetectionAndSave)
  const resumeDocumentDetection = useSensitiveDetectionSelector(s => s.resumeDocumentDetection)
  const fetchAllEntities = useSensitiveDetectionSelector(s => s.fetchAllEntities)
  const isDetecting = useSensitiveDetectionSelector(s => s.isDetecting)
  const isSaving = useSensitiveDetectionSelector(s => s.isSaving)
  const isQueued = useSensitiveDetectionSelector(s => s.isQueued)
  const saveProgressCurrent = useSensitiveDetectionSelector(s => s.saveProgressCurrent)
  const saveProgressTotal = useSensitiveDetectionSelector(s => s.saveProgressTotal)
  const detectProgressCurrent = useSensitiveDetectionSelector(s => s.detectProgressCurrent)
  const detectProgressTotal = useSensitiveDetectionSelector(s => s.detectProgressTotal)
  const [currentMode, setCurrentMode] = React.useState<string>('1')
  const [imageEngine, setImageEngine] = React.useState<string>('vl')

  // Fetch current PII detection mode + image detect engine on mount
  React.useEffect(() => {
    fetchCurrentPiiMode().then(setCurrentMode)
    fetchCurrentImageDetectEngine().then(setImageEngine)
  }, [])

  // Reattach to an in-flight background detect-and-save (Celery) task so the
  // progress indicator resumes after a page refresh / navigation away.
  React.useEffect(() => {
    void resumeDocumentDetection(datasetId, documentId)
  }, [datasetId, documentId, resumeDocumentDetection])

  const detectProgressPercent = Math.round((detectProgressCurrent / Math.max(detectProgressTotal, 1)) * 100)
  const saveProgressPercent = Math.round((saveProgressCurrent / Math.max(saveProgressTotal, 1)) * 100)

  const modeLabel = formatModeLabel(
    currentMode,
    MODE_LABELS[currentMode] || openAICompatibleModeModel(currentMode) || ollamaModeModel(currentMode) || MODE_LABELS['1'] || '',
  )
  const imageEngineLabel = IMAGE_ENGINE_LABELS[imageEngine]
    || formatModeLabel(
      imageEngine,
      openAICompatibleModeModel(imageEngine) || ollamaModeModel(imageEngine) || imageEngine,
    )

  const handleStartDetection = React.useCallback(() => {
    runDetection(datasetId, documentId)
  }, [runDetection, datasetId, documentId])

  const handleDetectAndSave = React.useCallback(() => {
    runDetectionAndSave(datasetId, documentId)
  }, [runDetectionAndSave, datasetId, documentId])

  const queryClient = useQueryClient()
  const [confirmClearOpen, setConfirmClearOpen] = React.useState(false)
  const [clearing, setClearing] = React.useState(false)
  const handleClearResults = React.useCallback(async () => {
    if (clearing)
      return
    setClearing(true)
    try {
      await clearDetectionResults(datasetId, documentId)
      await queryClient.invalidateQueries({ queryKey: useSegmentListKey })
      // The entity panel reads its list from context state (fetched once on
      // mount), so refresh it explicitly or it keeps showing stale entries.
      await fetchAllEntities(datasetId, documentId)
      setConfirmClearOpen(false)
      toast.success(t('metadata.sensitiveDetection.clearSuccess', { ns: 'dataset' }))
    }
    catch {
      toast.error(t('metadata.sensitiveDetection.clearError', { ns: 'dataset' }))
    }
    finally {
      setClearing(false)
    }
  }, [clearing, datasetId, documentId, queryClient, fetchAllEntities, t])

  const {
    embeddingAvailable,
    isEdit,
    setIsEdit,
    list,
    tempList,
    setTempList,
    handleSelectMetaData,
    handleAddMetaData,
    hasData,
    builtList,
    builtInEnabled,
    startToEdit,
    handleSave,
    handleCancel,
    originInfo,
    technicalParameters,
  } = useMetadataDocument({ datasetId, documentId, docDetail })

  return (
    <div className={cn('flex h-full min-h-0 w-[388px] shrink-0 flex-col gap-y-4 overflow-y-auto pr-2', className)}>
      {(hasData || isEdit)
        ? (
            <div className="pl-2">
              <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
                <InfoGroup
                  title={t('metadata.metadata', { ns: 'dataset' })}
                  uppercaseTitle={false}
                  titleTooltip={t(`${i18nPrefix}.metadataToolTip`, { ns: 'dataset' })}
                  list={isEdit ? tempList : list}
                  dataSetId={datasetId}
                  headerRight={embeddingAvailable && (isEdit
                    ? (
                        <div className="flex space-x-1">
                          <Button variant="ghost" size="small" onClick={handleCancel}>
                            <div>{t('operation.cancel', { ns: 'common' })}</div>
                          </Button>
                          <Button variant="primary" size="small" onClick={handleSave}>
                            <div>{t('operation.save', { ns: 'common' })}</div>
                          </Button>
                        </div>
                      )
                    : (
                        <Button variant="ghost" size="small" onClick={startToEdit}>
                          <RiEditLine className="mr-1 size-3.5 cursor-pointer text-text-tertiary" />
                          <div>{t('operation.edit', { ns: 'common' })}</div>
                        </Button>
                      ))}
                  isEdit={isEdit}
                  contentClassName="mt-5"
                  onChange={(item) => {
                    const newList = tempList.map(i => (i.name === item.name ? item : i))
                    setTempList(newList)
                  }}
                  onDelete={(item) => {
                    const newList = tempList.filter(i => i.name !== item.name)
                    setTempList(newList)
                  }}
                  onAdd={handleAddMetaData}
                  onSelect={handleSelectMetaData}
                />
              </div>
            </div>
          )
        : (
            embeddingAvailable && (
              <div className="pl-2">
                <NoData onStart={() => setIsEdit(true)} />
              </div>
            )
          )}

      {/* Sensitive info detection panel */}
      <div className="pl-2">
        <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
          {/* Text detection row */}
          <div className="flex items-center justify-between">
            <div className="text-xs/5 font-semibold text-text-secondary">文本敏感信息检测</div>
            <span className="rounded bg-black/5 px-1.5 py-0.5 system-xs-medium text-text-tertiary">
              {modeLabel}
            </span>
          </div>
          {/* Image detection row */}
          <div className="mt-2 flex items-center justify-between">
            <div className="text-xs/5 font-semibold text-text-secondary">图像敏感信息检测</div>
            <span className="rounded bg-black/5 px-1.5 py-0.5 system-xs-medium text-text-tertiary">
              {imageEngineLabel}
            </span>
          </div>
          <div className="mt-2 system-xs-regular text-text-tertiary">{t('metadata.sensitiveDetection.description', { ns: 'dataset' })}</div>
          <div className="mt-2 flex items-center space-x-2">
            <Button variant="primary" size="small" onClick={handleStartDetection} disabled={isDetecting || isSaving} loading={isDetecting}>
              <div>{isDetecting ? t('metadata.sensitiveDetection.detecting', { ns: 'dataset' }) : t('metadata.sensitiveDetection.start', { ns: 'dataset' })}</div>
            </Button>
            <Button variant="primary" size="small" onClick={handleDetectAndSave} disabled={isDetecting || isSaving} loading={isSaving}>
              <div>{t('metadata.sensitiveDetection.detectAndSave', { ns: 'dataset' })}</div>
            </Button>
            <Button variant="primary" size="small" onClick={() => setConfirmClearOpen(true)} disabled={isDetecting || isSaving}>
              <div>{t('metadata.sensitiveDetection.clear', { ns: 'dataset' })}</div>
            </Button>
          </div>
          {isDetecting && (
            <div className="mt-2">
              <div className="flex items-center gap-1 system-xs-medium text-text-tertiary">
                <i className="i-ri-loader-2-line size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                {detectProgressTotal > 0
                  ? t('metadata.sensitiveDetection.progressDetecting', { ns: 'dataset', current: detectProgressCurrent, total: detectProgressTotal })
                  : t('metadata.sensitiveDetection.detecting', { ns: 'dataset' })}
              </div>
              <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                <div
                  className={cn('h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300', detectProgressTotal === 0 && 'w-full animate-pulse')}
                  style={detectProgressTotal > 0 ? { width: `${detectProgressPercent}%` } : undefined}
                />
              </div>
            </div>
          )}
          {isSaving && (
            <div className="mt-2">
              <div className="flex items-center gap-1 system-xs-medium text-text-tertiary">
                <i className="i-ri-loader-2-line size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                {isQueued
                  ? t('metadata.sensitiveDetection.queued', { ns: 'dataset' })
                  : saveProgressTotal > 0
                    ? t('metadata.sensitiveDetection.progressSaving', { ns: 'dataset', current: saveProgressCurrent, total: saveProgressTotal })
                    : t('metadata.sensitiveDetection.detecting', { ns: 'dataset' })}
              </div>
              <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                <div
                  className={cn('h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300', saveProgressTotal === 0 && 'w-full animate-pulse')}
                  style={saveProgressTotal > 0 ? { width: `${saveProgressPercent}%` } : undefined}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Sensitive entity detection result list */}
      <SensitiveEntityList className="mt-4" datasetId={datasetId} documentId={documentId} />

      {builtInEnabled && (
        <div className="pl-2">
          <Divider className="my-3" bgStyle="gradient" />
          <InfoGroup
            noHeader
            titleTooltip="Built-in metadata is system-generated metadata that is automatically added to the document. You can enable or disable built-in metadata here."
            list={builtList}
            dataSetId={datasetId}
          />
        </div>
      )}

      {/* Old Metadata */}
      <InfoGroup
        className="pl-2"
        title={t(`${i18nPrefix}.documentInformation`, { ns: 'dataset' })}
        list={originInfo}
        dataSetId={datasetId}
      />
      <InfoGroup
        className="pl-2"
        title={t(`${i18nPrefix}.technicalParameters`, { ns: 'dataset' })}
        list={technicalParameters}
        dataSetId={datasetId}
      />

      {/* Confirm-clear dialog */}
      <AlertDialog
        open={confirmClearOpen}
        onOpenChange={open => !open && setConfirmClearOpen(false)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('metadata.sensitiveDetection.clearConfirmTitle', { ns: 'dataset' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              {t('metadata.sensitiveDetection.clearConfirmDesc', { ns: 'dataset' })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>
              {t('operation.cancel', { ns: 'common' })}
            </AlertDialogCancelButton>
            <AlertDialogConfirmButton onClick={handleClearResults}>
              {t('metadata.sensitiveDetection.clear', { ns: 'dataset' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default React.memo(MetadataDocument)
