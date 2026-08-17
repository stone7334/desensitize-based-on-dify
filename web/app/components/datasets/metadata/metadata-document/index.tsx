'use client'
import type { FC } from 'react'
import type { FullDocumentDetail } from '@/models/datasets'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { RiEditLine } from '@remixicon/react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import Divider from '@/app/components/base/divider'
import SensitiveEntityList from '@/app/components/datasets/documents/detail/components/sensitive-entity-list'
import { fetchCurrentPiiMode } from '@/service/knowledge/ner'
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

  const runDetection = useSensitiveDetectionSelector(s => s.runDetection)
  const runDetectionAndSave = useSensitiveDetectionSelector(s => s.runDetectionAndSave)
  const isDetecting = useSensitiveDetectionSelector(s => s.isDetecting)
  const isSaving = useSensitiveDetectionSelector(s => s.isSaving)
  const saveProgressCurrent = useSensitiveDetectionSelector(s => s.saveProgressCurrent)
  const saveProgressTotal = useSensitiveDetectionSelector(s => s.saveProgressTotal)
  const detectProgressCurrent = useSensitiveDetectionSelector(s => s.detectProgressCurrent)
  const detectProgressTotal = useSensitiveDetectionSelector(s => s.detectProgressTotal)
  const [currentMode, setCurrentMode] = React.useState<string>('1')

  // Fetch current PII detection mode on mount
  React.useEffect(() => {
    fetchCurrentPiiMode().then(setCurrentMode)
  }, [])

  const modeLabel = MODE_LABELS[currentMode] || MODE_LABELS['1']

  const handleStartDetection = React.useCallback(() => {
    runDetection()
  }, [runDetection])

  const handleDetectAndSave = React.useCallback(() => {
    runDetectionAndSave(datasetId, documentId)
  }, [runDetectionAndSave, datasetId, documentId])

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
          <div className="flex items-center justify-between">
            <div className="text-xs/5 font-semibold text-text-secondary">{t('metadata.sensitiveDetection.title', { ns: 'dataset' })}</div>
            <span className="rounded bg-black/5 px-1.5 py-0.5 system-xs-medium text-text-tertiary">
              {modeLabel}
            </span>
          </div>
          <div className="mt-1 system-xs-regular text-text-tertiary">{t('metadata.sensitiveDetection.description', { ns: 'dataset' })}</div>
          <div className="mt-2 flex items-center space-x-2">
            <Button variant="primary" size="small" onClick={handleStartDetection} disabled={isDetecting || isSaving} loading={isDetecting}>
              <div>{isDetecting ? t('metadata.sensitiveDetection.detecting', { ns: 'dataset' }) : t('metadata.sensitiveDetection.start', { ns: 'dataset' })}</div>
            </Button>
            <Button variant="primary" size="small" onClick={handleDetectAndSave} disabled={isDetecting || isSaving} loading={isSaving}>
              <div>{t('metadata.sensitiveDetection.detectAndSave', { ns: 'dataset' })}</div>
            </Button>
            {isDetecting && detectProgressTotal > 0 && (
              <div className="system-xs-medium text-text-tertiary">
                {t('metadata.sensitiveDetection.progressDetecting', { ns: 'dataset', current: detectProgressCurrent, total: detectProgressTotal })}
              </div>
            )}
            {isSaving && saveProgressTotal > 0 && (
              <div className="system-xs-medium text-text-tertiary">
                {t('metadata.sensitiveDetection.progressSaving', { ns: 'dataset', current: saveProgressCurrent, total: saveProgressTotal })}
              </div>
            )}
          </div>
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
    </div>
  )
}

export default React.memo(MetadataDocument)
