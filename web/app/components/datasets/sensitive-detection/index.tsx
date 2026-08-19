'use client'
import type { FC } from 'react'
import type { LocalFilePerStage, LocalFileStage } from './components/local-file-list'
import type { LocalBatchDetectStreamEvent, LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import { toast } from '@langgenius/dify-ui/toast'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import { useRouter } from '@/next/navigation'
import {
  batchDetectLocalSaveStream,
  browseLocalDirectory,
  fetchSensitiveEntitiesSummary,

} from '@/service/knowledge/sensitive-detection'
import { useInvalidDocumentList } from '@/service/knowledge/use-document'
import LocalFileHeader from './components/local-file-header'
import LocalFileList from './components/local-file-list'
import LocalFileTree from './components/local-file-tree'
import SensitiveDetectionSummary from './components/sensitive-detection-summary'
import { useLocalFilePageState } from './hooks/use-local-file-page-state'

type ISensitiveDetectionProps = {
  datasetId: string
}

const SensitiveDetection: FC<ISensitiveDetectionProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()

  const dataset = useDatasetDetailContextWithSelector(s => s.dataset)
  const embeddingAvailable = !!dataset?.embedding_available

  // eslint-disable-next-line react/use-state -- object destructuring from custom hook uses wrapper fns instead of raw setters
  const {
    currentPath,
    setCurrentPath,
    currPage: localCurrPage,
    limit: localLimit,
    handlePageChange: handleLocalPageChange,
    handleLimitChange: handleLocalLimitChange,
    selectedPaths,
    setSelectedPaths,
    expandedFolders,
    toggleFolderExpanded,
    isDetecting: localIsDetectingFlag,
    setIsDetecting: setLocalIsDetecting,
  } = useLocalFilePageState('')

  const [localPathToDocumentId, setLocalPathToDocumentId] = useState<Record<string, string>>({})
  const [fileStage, setFileStage] = useState<LocalFilePerStage>({})

  const applyStageBatch = useCallback((paths: string[], stage: LocalFileStage) => {
    setFileStage((prev) => {
      const next = { ...prev }
      paths.forEach(p => (next[p] = stage))
      return next
    })
  }, [])

  const applyStageSingle = useCallback((path: string, stage: LocalFileStage) => {
    setFileStage(prev => ({ ...prev, [path]: stage }))
  }, [])

  // Right panel: files at currentPath
  const {
    data: localRes,
    isFetching: isLocalFetching,
    error: localBrowseQueryError,
  } = useQuery({
    queryKey: ['localBrowse', datasetId, currentPath, localCurrPage, localLimit],
    queryFn: () => browseLocalDirectory(datasetId, {
      path: currentPath,
      page: localCurrPage,
      limit: localLimit,
    }),
    retry: false,
    placeholderData: keepPreviousData,
  })

  // Tree root: drive folders from the same root-level browse call
  const { data: rootBrowseRes } = useQuery({
    queryKey: ['localBrowseRoot', datasetId],
    queryFn: () => browseLocalDirectory(datasetId, { path: '', page: 1, limit: 200 }),
    retry: false,
    staleTime: 30_000,
  })

  const rootFolders = rootBrowseRes?.folders ?? []

  const localBrowseError = useMemo<string | null>(() => {
    if (!localBrowseQueryError)
      return null
    const err = localBrowseQueryError as unknown as { message?: string }
    return err?.message || t('sensitiveDetection.localFile.notInWhitelist', { ns: 'datasetDocuments' })
  }, [localBrowseQueryError, t])

  const localFiles: LocalFileInfo[] = useMemo(() => localRes?.files.data ?? [], [localRes])
  const localTotal = localRes?.files.total ?? 0

  const invalidDocumentList = useInvalidDocumentList(datasetId)

  const { data: summaryRes, isFetching: isSummaryFetching, refetch: refetchSummary } = useQuery({
    queryKey: ['sensitiveEntitiesSummary', datasetId],
    queryFn: () => fetchSensitiveEntitiesSummary(datasetId),
  })

  const handleUpdate = useCallback(() => {
    invalidDocumentList()
  }, [invalidDocumentList])

  const handleDocumentClick = useCallback((documentId: string) => {
    router.push(`/datasets/${datasetId}/documents/${documentId}`)
  }, [datasetId, router])

  // -------------------------- Local mode batch detect ---------------------
  const currentBatchRef = useRef<{
    byIndex: Map<number, string>
    active: boolean
  }>({ byIndex: new Map(), active: false })

  const handleLocalBatchDetect = useCallback(async () => {
    if (selectedPaths.length === 0) {
      toast.error(t('sensitiveDetection.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setLocalIsDetecting(true)
    applyStageBatch(selectedPaths, 'pending')

    const orderedPaths = [...selectedPaths]
    const idxToPath = new Map<number, string>()
    orderedPaths.forEach((p, i) => idxToPath.set(i + 1, p))
    currentBatchRef.current = { byIndex: idxToPath, active: true }

    try {
      await batchDetectLocalSaveStream(
        datasetId,
        orderedPaths,
        (event: LocalBatchDetectStreamEvent) => {
          const { current_doc } = 'current_doc' in event ? event : { current_doc: 0 }
          const path = idxToPath.get(current_doc)

          if (event.event === 'upload_progress') {
            if (path)
              applyStageSingle(path, event.stage === 'uploading' ? 'uploading' : 'indexing')
          }
          else if (event.event === 'document_start') {
            if (path) {
              applyStageSingle(path, 'detecting')
              if (event.document_id) {
                setLocalPathToDocumentId(prev => ({ ...prev, [path]: event.document_id }))
              }
            }
          }
          else if (event.event === 'done') {
            if (path) {
              if (event.failed >= 0 && event.failed > event.total) {
                applyStageSingle(path, 'failed')
              }
              else {
                applyStageSingle(path, 'detected')
              }
            }
          }
          else if (event.event === 'batch_done') {
            currentBatchRef.current.active = false
            toast.success(
              t('sensitiveDetection.detectCompleted', {
                ns: 'datasetDocuments',
                updated: event.total_updated,
                failed: event.total_failed,
              }),
            )
            handleUpdate()
            refetchSummary()
          }
        },
      )
    }
    catch (e) {
      const err = e as unknown as { message?: string }
      toast.error(err?.message || t('sensitiveDetection.detectFailed', { ns: 'datasetDocuments' }))
      setFileStage((prev) => {
        const next = { ...prev }
        orderedPaths.forEach((p) => {
          if (next[p] === 'pending' || next[p] === 'uploading' || next[p] === 'indexing' || next[p] === 'detecting')
            next[p] = 'failed'
        })
        return next
      })
    }
    finally {
      currentBatchRef.current.active = false
      setLocalIsDetecting(false)
    }
  }, [
    datasetId,
    selectedPaths,
    t,
    setLocalIsDetecting,
    applyStageBatch,
    applyStageSingle,
    handleUpdate,
    refetchSummary,
  ])

  // -------------------------- Render --------------------------------------
  const renderLocalContent = () => {
    if (isLocalFetching && !localRes)
      return <Loading type="app" />

    if (localBrowseError) {
      return (
        <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
          {localBrowseError}
        </div>
      )
    }

    if (currentPath && localFiles.length === 0 && localTotal === 0) {
      return (
        <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
          {t('sensitiveDetection.localFile.emptyFolder', { ns: 'datasetDocuments' })}
        </div>
      )
    }

    return (
      <div className="flex h-full min-h-0 grow overflow-hidden border border-components-panel-border bg-components-panel-bg-blur">
        <div className="h-full w-60 shrink-0 overflow-x-hidden border-r border-divider-regular py-1">
          {localRes?.parent_path && (
            <button
              type="button"
              onClick={() => setCurrentPath(localRes.parent_path!)}
              disabled={localIsDetectingFlag}
              className="mb-1 ml-2 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-text-tertiary hover:bg-state-base-hover hover:text-text-primary disabled:opacity-50"
            >
              ↑
              {' '}
              {localRes.parent_path}
            </button>
          )}
          <LocalFileTree
            datasetId={datasetId}
            rootFolders={rootFolders}
            selectedPath={currentPath}
            expandedFolders={expandedFolders}
            onFolderSelect={(p) => {
              setCurrentPath(p)
            }}
            onToggleExpand={toggleFolderExpanded}
          />
        </div>

        <div className="flex h-full min-h-0 min-w-0 grow flex-col px-3 py-3">
          <LocalFileList
            files={localFiles}
            selectedPaths={selectedPaths}
            onSelectedPathsChange={setSelectedPaths}
            pagination={{
              total: localTotal,
              current: localCurrPage,
              limit: localLimit,
              onChange: handleLocalPageChange,
              onLimitChange: handleLocalLimitChange,
            }}
            pathToDocumentId={localPathToDocumentId}
            fileStage={fileStage}
            isDetecting={localIsDetectingFlag}
            onNavigateDocument={handleDocumentClick}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <LocalFileHeader
        onBatchDetect={handleLocalBatchDetect}
        isDetecting={localIsDetectingFlag}
        selectedCount={selectedPaths.length}
        embeddingAvailable={embeddingAvailable}
      />
      {summaryRes && !isSummaryFetching && (
        <SensitiveDetectionSummary summary={summaryRes} />
      )}
      <div className="flex h-0 grow flex-col px-6 pt-4">
        {renderLocalContent()}
      </div>
    </div>
  )
}

export default SensitiveDetection
