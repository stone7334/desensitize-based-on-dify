'use client'
import type { FC } from 'react'
import type { LocalFilePerStage, LocalFileStage } from '../sensitive-detection/components/local-file-list'
import type { DetectionTask, DetectionTaskFile } from '@/service/knowledge/detection-tasks'
import type { LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useBoolean } from 'ahooks'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ErrorBoundary from '@/app/components/base/error-boundary'
import FloatRightContainer from '@/app/components/base/float-right-container'
import Loading from '@/app/components/base/loading'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import useBreakpoints, { MediaType } from '@/hooks/use-breakpoints'
import { useRouter } from '@/next/navigation'
import {
  createDetectionTask,
  getDetectionTask,
  getDetectionTaskProgress,
  listDetectedFilePaths,
  listDetectionTasks,
  runDetectionTask,
  stopDetectionTask,
  TASK_KIND_OFFLINE_BATCH,
} from '@/service/knowledge/detection-tasks'
import {
  browseLocalDirectory,
  fetchSensitiveEntitiesSummary,
} from '@/service/knowledge/sensitive-detection'
import { useInvalidDocumentList } from '@/service/knowledge/use-document'
import DetectionSidebar from '../sensitive-detection/components/detection-sidebar'
import LocalFileList from '../sensitive-detection/components/local-file-list'
import LocalFileTree from '../sensitive-detection/components/local-file-tree'
import SensitiveDetectionSummary from '../sensitive-detection/components/sensitive-detection-summary'
import { useLocalFilePageState } from '../sensitive-detection/hooks/use-local-file-page-state'
import OfflineFileHeader from './components/offline-file-header'

type IOfflineDetectionProps = {
  datasetId: string
}

const TASK_POLL_INTERVAL = 2000

const OfflineDetection: FC<IOfflineDetectionProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()

  const dataset = useDatasetDetailContextWithSelector(s => s.dataset)
  const embeddingAvailable = !!dataset?.embedding_available

  const media = useBreakpoints()
  const isMobile = media === MediaType.mobile
  const [showSidebar, setShowSidebar] = useState(false)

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
    resetInvalidLocalState,
    isDetecting: localIsDetectingFlag,
    setIsDetecting: setLocalIsDetecting,
  } = useLocalFilePageState('', `offline-detection-state-${datasetId}`)

  const [fileStage, setFileStage] = useState<LocalFilePerStage>({})

  // Already-detected paths (kind=3, status=detected) — drives the green
  // 已检测 rows in the file list.  Refetched when a task finishes so rows
  // turn green right after detection completes.
  const [detectedPaths, setDetectedPaths] = useState<Set<string>>(() => new Set())
  const refreshDetectedPaths = useCallback(() => {
    listDetectedFilePaths(datasetId)
      .then(res => setDetectedPaths(new Set(res.paths || [])))
      .catch(() => {})
  }, [datasetId])

  useEffect(() => {
    refreshDetectedPaths()
  }, [refreshDetectedPaths])

  // ---- Task state ----
  const [currentTask, setCurrentTask] = useState<DetectionTask | null>(null)
  const [taskFiles, setTaskFiles] = useState<DetectionTaskFile[]>([])
  const [_taskList, setTaskList] = useState<DetectionTask[]>([])
  const [showCreateTaskDialog, setShowCreateTaskDialog] = useState(false)
  const [newTaskName, setNewTaskName] = useState('')
  const [newTaskDesc, setNewTaskDesc] = useState('')
  const [createTaskLoading, {
    setTrue: setCreateTaskLoadingTrue,
    setFalse: setCreateTaskLoadingFalse,
  }] = useBoolean(false)
  const taskPollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Load existing tasks from DB
  const { refetch: refetchTaskList } = useQuery({
    queryKey: ['detectionTaskList', datasetId],
    queryFn: () => listDetectionTasks(datasetId),
    enabled: false,
  })

  useEffect(() => {
    refetchTaskList().then(async (res) => {
      // 文档禁传检测（批量任务）页面只挂 kind=3 的任务——文档上传检测
      // （kind=2）等任务在管理页查看，不混入本页侧边栏。
      const tasks = (res.tasks || []).filter(t => t.kind === TASK_KIND_OFFLINE_BATCH)
      const safeTasks = Array.isArray(tasks) ? tasks : []
      setTaskList(safeTasks)
      const runningTask = safeTasks.find(t => t.status === 'running')
      const pendingTask = safeTasks.find(t => t.status === 'pending')
      const targetTask = runningTask || pendingTask
      if (targetTask) {
        setCurrentTask(targetTask)
        setShowSidebar(true)
        // Load task files for pending/running tasks
        try {
          const detail = await getDetectionTask(datasetId, targetTask.id)
          if (detail.files) {
            setTaskFiles(detail.files)
          }
        }
        catch {
          // Ignore error, files will be loaded during progress polling
        }
      }
    }).catch(() => {})
  }, [datasetId, refetchTaskList])

  // Poll task progress when running
  useEffect(() => {
    if (!currentTask || currentTask.status !== 'running') {
      if (taskPollRef.current) {
        clearInterval(taskPollRef.current)
        taskPollRef.current = null
      }
      return
    }

    taskPollRef.current = setInterval(async () => {
      try {
        const progress = await getDetectionTaskProgress(datasetId, currentTask.id)
        setCurrentTask(progress.task)
        setTaskFiles(progress.files)

        if (progress.task.status !== 'running') {
          if (taskPollRef.current) {
            clearInterval(taskPollRef.current)
            taskPollRef.current = null
          }
          setLocalIsDetecting(false)
          refetchTaskList()
          // 任务结束（完成/失败/中断）后刷新已检测路径集合，文件行即时变绿。
          refreshDetectedPaths()
          if (progress.task.status === 'completed') {
            toast.success(t('sensitiveDetection.detectCompleted', {
              ns: 'datasetDocuments',
              updated: progress.task.completed_files,
              failed: progress.task.failed_files,
            }))
          }
          else if (progress.task.status === 'failed') {
            toast.error(t('sensitiveDetection.detectFailed', { ns: 'datasetDocuments' }))
          }
        }
      }
      catch {
        if (taskPollRef.current) {
          clearInterval(taskPollRef.current)
          taskPollRef.current = null
        }
        setLocalIsDetecting(false)
      }
    }, TASK_POLL_INTERVAL)

    return () => {
      if (taskPollRef.current) {
        clearInterval(taskPollRef.current)
        taskPollRef.current = null
      }
    }
    // eslint-disable-next-line react/exhaustive-deps
  }, [currentTask?.status, currentTask?.id, datasetId, refetchTaskList, setLocalIsDetecting, t])

  // Auto-open sidebar when files are selected
  const handleSelectedPathsChange = useCallback((paths: string[]) => {
    setSelectedPaths(paths)
    if (paths.length > 0) {
      setShowSidebar(true)
    }
  }, [setSelectedPaths])

  const handleClearAllSelected = useCallback(() => {
    setSelectedPaths([])
  }, [setSelectedPaths])

  const handleRemoveSelectedFile = useCallback((path: string) => {
    setSelectedPaths((prev) => {
      const next = prev.filter(p => p !== path)
      return next
    })
  }, [setSelectedPaths])

  // Resizable left panel
  const RESIZE_STORAGE_KEY = 'offline-detection-left-panel-width'
  const DEFAULT_LEFT_WIDTH = 240
  const MIN_LEFT_WIDTH = 150
  const MIN_RIGHT_WIDTH = 200

  const containerRef = useRef<HTMLDivElement>(null)
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(RESIZE_STORAGE_KEY)
      if (saved) {
        const parsed = Number.parseInt(saved, 10)
        if (Number.isFinite(parsed) && parsed >= MIN_LEFT_WIDTH)
          return parsed
      }
    }
    return DEFAULT_LEFT_WIDTH
  })
  const isDraggingRef = useRef(false)
  const startXRef = useRef(0)
  const startWidthRef = useRef(0)
  const leftWidthRef = useRef(leftWidth)

  useEffect(() => {
    leftWidthRef.current = leftWidth
  }, [leftWidth])

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isDraggingRef.current = true
    startXRef.current = e.clientX
    startWidthRef.current = leftWidthRef.current
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current || !containerRef.current)
        return
      const containerWidth = containerRef.current.offsetWidth
      const delta = e.clientX - startXRef.current
      let newWidth = startWidthRef.current + delta
      const maxLeft = containerWidth - MIN_RIGHT_WIDTH
      newWidth = Math.max(MIN_LEFT_WIDTH, Math.min(newWidth, maxLeft))
      setLeftWidth(newWidth)
    }

    const handleMouseUp = () => {
      if (!isDraggingRef.current)
        return
      isDraggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      localStorage.setItem(RESIZE_STORAGE_KEY, String(leftWidthRef.current))
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  const _applyStageBatch = useCallback((paths: string[], stage: LocalFileStage) => {
    setFileStage((prev) => {
      const next = { ...prev }
      paths.forEach(p => (next[p] = stage))
      return next
    })
  }, [])

  const _applyStageSingle = useCallback((path: string, stage: LocalFileStage) => {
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

  // The directory remembered in localStorage was renamed/moved on disk and
  // browse-local 404s (baseFetch rethrows non-2xx as a raw Response object).
  // Reset to the drive-root view and clear stale selections so the page
  // recovers instead of staying stuck on the error.
  useEffect(() => {
    const err = localBrowseQueryError as unknown
    if (!(err instanceof Response) || err.status !== 404)
      return
    resetInvalidLocalState()
    toast.error(t('sensitiveDetection.localFile.pathMovedOrDeleted', { ns: 'datasetDocuments' }))
  }, [localBrowseQueryError, resetInvalidLocalState, t])

  const localFiles: LocalFileInfo[] = useMemo(() => localRes?.files.data ?? [], [localRes])
  const localTotal = localRes?.files.total ?? 0

  const selectedFileDetails = useMemo(() => {
    if (selectedPaths.length === 0)
      return []
    const pathMap = new Map(localFiles.map(f => [f.absolute_path, f]))
    return selectedPaths.map((path) => {
      const file = pathMap.get(path)
      if (file)
        return { name: file.name, path }
      const parts = path.replace(/\\/g, '/').split('/')
      return { name: parts[parts.length - 1] || path, path }
    })
  }, [selectedPaths, localFiles])

  const invalidDocumentList = useInvalidDocumentList(datasetId)

  const { data: summaryRes, isFetching: isSummaryFetching } = useQuery({
    queryKey: ['sensitiveEntitiesSummary', datasetId],
    queryFn: () => fetchSensitiveEntitiesSummary(datasetId),
  })

  const _handleUpdate = useCallback(() => {
    invalidDocumentList()
  }, [invalidDocumentList])

  const handleDocumentClick = useCallback((documentId: string) => {
    router.push(`/datasets/${datasetId}/documents/${documentId}`)
  }, [datasetId, router])

  // 已检测文件 → 打开检测预览窗口（单栏原文 + 敏感标注 + 实体侧边栏）。
  const handleFilePreview = useCallback((path: string) => {
    router.push(`/datasets/${datasetId}/offlineDetection/preview?path=${encodeURIComponent(path)}`)
  }, [datasetId, router])

  // -------------------------- Task create & run ----------------------------

  const handleOpenCreateTask = useCallback(() => {
    if (selectedPaths.length === 0) {
      toast.error(t('sensitiveDetection.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setNewTaskName(`文档禁传检测（批量任务） ${new Date().toLocaleString()}`)
    setNewTaskDesc('')
    setCreateTaskLoadingFalse()
    setShowCreateTaskDialog(true)
  }, [selectedPaths, t, setCreateTaskLoadingFalse])

  const handleConfirmCreateTask = useCallback(async () => {
    if (!newTaskName.trim()) {
      toast.error(t('sensitiveDetection.taskNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    if (selectedPaths.length === 0) {
      toast.error(t('sensitiveDetection.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }

    setCreateTaskLoadingTrue()
    try {
      const task = await createDetectionTask(datasetId, {
        name: newTaskName.trim(),
        description: newTaskDesc.trim() || undefined,
        file_paths: selectedPaths,
        // 文档禁传检测（批量任务）：独立流水线，不建文档、不产脱敏文件
        kind: TASK_KIND_OFFLINE_BATCH,
      })

      setCurrentTask(task)
      setTaskList((prev) => {
        const prevArray = Array.isArray(prev) ? prev : []
        return [task, ...prevArray]
      })
      setShowCreateTaskDialog(false)
      setNewTaskName('')
      setNewTaskDesc('')
      setShowSidebar(true)

      // Load task files immediately after creation
      try {
        const detail = await getDetectionTask(datasetId, task.id)
        if (detail.files) {
          setTaskFiles(detail.files)
        }
      }
      catch {
        // Ignore error
      }

      toast.success(t('sensitiveDetection.taskCreated', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.createTaskFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setCreateTaskLoadingFalse()
    }
  }, [datasetId, newTaskName, newTaskDesc, selectedPaths, t, setCreateTaskLoadingTrue, setCreateTaskLoadingFalse])

  const handleRunTask = useCallback(async () => {
    if (!currentTask) {
      toast.error(t('sensitiveDetection.noTask', { ns: 'datasetDocuments' }))
      return
    }

    setLocalIsDetecting(true)

    // Clear existing file stage for the task files
    setFileStage({})

    try {
      const updatedTask = await runDetectionTask(datasetId, currentTask.id)
      setCurrentTask(updatedTask)
      setTaskList(prev => Array.isArray(prev) ? prev.map(tk => tk.id === updatedTask.id ? updatedTask : tk) : [])
      toast.success(t('sensitiveDetection.taskStarted', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.taskStartFailed', { ns: 'datasetDocuments' }))
      setLocalIsDetecting(false)
    }
  }, [currentTask, datasetId, t, setLocalIsDetecting])

  const handleStopTask = useCallback(async () => {
    if (!currentTask)
      return
    try {
      const updatedTask = await stopDetectionTask(datasetId, currentTask.id)
      setCurrentTask(updatedTask)
      setTaskList(prev => Array.isArray(prev) ? prev.map(tk => tk.id === updatedTask.id ? updatedTask : tk) : [])
      if (taskPollRef.current) {
        clearInterval(taskPollRef.current)
        taskPollRef.current = null
      }
      setLocalIsDetecting(false)
      toast.success(t('sensitiveDetection.taskStopped', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.stopTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [currentTask, datasetId, t, setLocalIsDetecting])

  // Legacy direct detect (creates task automatically then runs)
  const _handleLocalBatchDetect = useCallback(async () => {
    if (selectedPaths.length === 0) {
      toast.error(t('sensitiveDetection.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }

    // If no current task, create one automatically
    if (!currentTask) {
      try {
        const task = await createDetectionTask(datasetId, {
          name: `文档禁传检测（批量任务） ${new Date().toLocaleString()}`,
          file_paths: selectedPaths,
          kind: TASK_KIND_OFFLINE_BATCH,
        })
        setCurrentTask(task)
        setTaskList((prev) => {
          const prevArray = Array.isArray(prev) ? prev : []
          return [task, ...prevArray]
        })
        setShowSidebar(true)

        // Load task files immediately
        try {
          const detail = await getDetectionTask(datasetId, task.id)
          if (detail.files) {
            setTaskFiles(detail.files)
          }
        }
        catch {
          // Ignore error
        }

        // Now run the task
        setLocalIsDetecting(true)
        try {
          const updatedTask = await runDetectionTask(datasetId, task.id)
          setCurrentTask(updatedTask)
          setTaskList(prev => Array.isArray(prev) ? prev.map(tk => tk.id === updatedTask.id ? updatedTask : tk) : [])
        }
        catch (e: unknown) {
          toast.error((e as Error)?.message || t('sensitiveDetection.taskStartFailed', { ns: 'datasetDocuments' }))
          setLocalIsDetecting(false)
        }
      }
      catch (e: unknown) {
        toast.error((e as Error)?.message || t('sensitiveDetection.createTaskFailed', { ns: 'datasetDocuments' }))
      }
      return
    }

    // If task already exists, just run it
    if (currentTask.status === 'pending' || currentTask.status === 'failed' || currentTask.status === 'interrupted') {
      handleRunTask()
    }
  }, [selectedPaths, t, currentTask, datasetId, handleRunTask, setLocalIsDetecting])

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

    const isEmptyFolder = !!currentPath && localFiles.length === 0 && localTotal === 0

    return (
      <div
        ref={containerRef}
        className={`flex h-full min-h-0 grow gap-1 rounded-xl bg-background-default-subtle ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
      >
        {/* Left panel: directory tree */}
        <div
          className="flex h-full shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg"
          style={{ width: `${leftWidth}px` }}
        >
          {localRes?.parent_path && (
            <button
              type="button"
              onClick={() => setCurrentPath(localRes.parent_path!)}
              disabled={localIsDetectingFlag}
              className="mt-2 mb-1 ml-2 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-text-tertiary hover:bg-state-base-hover hover:text-text-primary disabled:opacity-50"
            >
              ↑
              {' '}
              {localRes.parent_path}
            </button>
          )}
          <div className="min-h-0 flex-1 overflow-auto py-1">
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
        </div>

        {/* Resizable divider */}
        <div
          onMouseDown={handleResizeStart}
          className={`group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center ${
            isDraggingRef.current ? 'bg-text-accent/30' : 'hover:bg-text-accent/20'
          }`}
        >
          <div className={`h-8 w-0.5 rounded-full transition-colors ${
            isDraggingRef.current ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent'
          }`}
          />
        </div>

        {/* Right panel: file list */}
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col rounded-xl border border-divider-intense bg-components-panel-bg">
          <div className="flex h-full min-h-0 flex-col px-3 py-3">
            {isEmptyFolder
              ? (
                  <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                    {t('sensitiveDetection.localFile.emptyFolder', { ns: 'datasetDocuments' })}
                  </div>
                )
              : (
                  <LocalFileList
                    files={localFiles}
                    selectedPaths={selectedPaths}
                    onSelectedPathsChange={handleSelectedPathsChange}
                    pagination={{
                      total: localTotal,
                      current: localCurrPage,
                      limit: localLimit,
                      onChange: handleLocalPageChange,
                      onLimitChange: handleLocalLimitChange,
                    }}
                    fileStage={fileStage}
                    isDetecting={localIsDetectingFlag}
                    onNavigateDocument={handleDocumentClick}
                    // 文档禁传检测（批量任务）：已检测行置绿 +「已检测」，
                    // 点击文件名打开检测预览窗口
                    detectedPaths={detectedPaths}
                    onFilePreview={handleFilePreview}
                  />
                )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <OfflineFileHeader
        onCreateTask={handleOpenCreateTask}
        isDetecting={localIsDetectingFlag}
        hasTask={!!currentTask && (currentTask.status === 'pending' || currentTask.status === 'running')}
        selectedCount={selectedPaths.length}
        embeddingAvailable={embeddingAvailable}
        showSidebar={showSidebar}
        onToggleSidebar={() => setShowSidebar(!showSidebar)}
      />
      {summaryRes && !isSummaryFetching && summaryRes.entity_type_distribution !== undefined && (
        <ErrorBoundary
          customTitle="摘要渲染错误"
          customMessage="敏感实体摘要渲染时发生了错误。"
        >
          <SensitiveDetectionSummary summary={summaryRes} />
        </ErrorBoundary>
      )}
      <div className="flex h-0 grow flex-row px-6 pt-4">
        <div className="flex min-h-0 min-w-0 grow flex-col pr-3 pb-3">
          {renderLocalContent()}
        </div>
        <FloatRightContainer
          showClose
          isOpen={showSidebar}
          onClose={() => setShowSidebar(false)}
          isMobile={isMobile}
          panelClassName="justify-start!"
        >
          <ErrorBoundary
            showDetails
            customTitle="侧边栏渲染错误"
            customMessage="检测任务侧边栏渲染时发生了错误，请查看详情或重试。"
          >
            <DetectionSidebar
              className="mt-3"
              task={currentTask}
              files={taskFiles}
              datasetId={datasetId}
              onRunTask={handleRunTask}
              onStopTask={handleStopTask}
              isRunning={localIsDetectingFlag}
              selectedFiles={selectedFileDetails}
              onClearAllSelected={handleClearAllSelected}
              onRemoveSelectedFile={handleRemoveSelectedFile}
            />
          </ErrorBoundary>
        </FloatRightContainer>
      </div>

      {/* Create Task Dialog */}
      <Dialog
        open={showCreateTaskDialog}
        onOpenChange={(open) => {
          if (!open)
            setShowCreateTaskDialog(false)
        }}
      >
        <DialogContent className="w-full max-w-[480px]! overflow-hidden! border-none text-left align-middle">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('sensitiveDetection.createTaskTitle', { ns: 'datasetDocuments' })}
          </DialogTitle>
          <div className="mt-6 space-y-4">
            <div>
              <div className="mb-1 text-sm text-text-secondary">
                {t('sensitiveDetection.taskName', { ns: 'datasetDocuments' })}
                <span className="text-text-destructive"> *</span>
              </div>
              <Input
                value={newTaskName}
                onChange={e => setNewTaskName(e.target.value)}
                placeholder={t('sensitiveDetection.taskNamePlaceholder', { ns: 'datasetDocuments' })}
              />
            </div>
            <div>
              <div className="mb-1 text-sm text-text-secondary">
                {t('sensitiveDetection.taskDesc', { ns: 'datasetDocuments' })}
              </div>
              <Textarea
                value={newTaskDesc}
                onValueChange={(value) => {
                  setNewTaskDesc(value)
                }}
                className="resize-none"
                rows={3}
                placeholder={t('sensitiveDetection.taskDescPlaceholder', { ns: 'datasetDocuments' })}
              />
            </div>
            <div className="text-xs text-text-tertiary">
              {t('sensitiveDetection.taskFileCount', { ns: 'datasetDocuments' })}
              :
              {' '}
              <span className="font-medium text-text-primary">{selectedPaths.length}</span>
              {' '}
              {t('sensitiveDetection.files', { ns: 'datasetDocuments' })}
            </div>
            <div className="text-[11px] leading-relaxed text-text-destructive">
              {t('sensitiveDetection.createTaskWarning', { ns: 'datasetDocuments' })}
            </div>
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <Button
              variant="secondary"
              onClick={() => setShowCreateTaskDialog(false)}
              disabled={createTaskLoading}
            >
              {t('operation.cancel', { ns: 'common' })}
            </Button>
            <Button
              variant="primary"
              onClick={handleConfirmCreateTask}
              loading={createTaskLoading}
            >
              {t('sensitiveDetection.confirmCreateTask', { ns: 'datasetDocuments' })}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default OfflineDetection
