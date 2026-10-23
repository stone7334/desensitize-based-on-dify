'use client'
import type { FC } from 'react'
import type { DocMaskingTask, DocMaskingTaskFile } from '@/service/knowledge/doc-masking-tasks'
import type { LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useBoolean, useDebounce } from 'ahooks'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ErrorBoundary from '@/app/components/base/error-boundary'
import FloatRightContainer from '@/app/components/base/float-right-container'
import Loading from '@/app/components/base/loading'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import useBreakpoints, { MediaType } from '@/hooks/use-breakpoints'
import { useRouter } from '@/next/navigation'
import {
  createDocMaskingTask,
  getDocMaskingTask,
  getDocMaskingTaskProgress,
  listDocMaskingTasks,
  runDocMaskingTask,
  stopDocMaskingTask,
} from '@/service/knowledge/doc-masking-tasks'
import {
  fetchFiles,
  fetchFolderTree,
} from '@/service/knowledge/file-manager'
import FolderTree from '../file-manager/folder-tree'
import { useLocalFilePageState } from '../sensitive-detection/hooks/use-local-file-page-state'
import DocMaskingHeader from './components/doc-masking-header'
import DocMaskingSidebar from './components/doc-masking-sidebar'
import MaskingLocalFileList from './components/masking-local-file-list'

type IDocMaskingProps = {
  datasetId: string
}

const TASK_POLL_INTERVAL = 2000

const DocMasking: FC<IDocMaskingProps> = ({ datasetId }) => {
  const { t } = useTranslation()

  const dataset = useDatasetDetailContextWithSelector(s => s.dataset)
  const embeddingAvailable = !!dataset?.embedding_available

  const media = useBreakpoints()
  const isMobile = media === MediaType.mobile
  const [showSidebar, setShowSidebar] = useState(false)
  const router = useRouter()

  // eslint-disable-next-line react/use-state -- object destructuring from custom hook uses wrapper fns instead of raw setters
  const {
    currentPath,
    setCurrentPath,
    selectedPaths,
    setSelectedPaths,
    expandedFolders,
    toggleFolderExpanded,
    isDetecting: localIsDetectingFlag,
    setIsDetecting: setLocalIsDetecting,
  } = useLocalFilePageState('', `doc-masking-state-${datasetId}`)

  // ---- Task state ----
  const [currentTask, setCurrentTask] = useState<DocMaskingTask | null>(null)
  const [taskFiles, setTaskFiles] = useState<DocMaskingTaskFile[]>([])
  const [_taskList, setTaskList] = useState<DocMaskingTask[]>([])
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
    queryKey: ['docMaskingTaskList', datasetId],
    queryFn: () => listDocMaskingTasks(datasetId),
    enabled: false,
  })

  useEffect(() => {
    refetchTaskList().then(async (res) => {
      const tasks = res.tasks
      const safeTasks = Array.isArray(tasks) ? tasks : []
      setTaskList(safeTasks)
      const runningTask = safeTasks.find(t => t.status === 'running')
      const queuedTask = safeTasks.find(t => t.status === 'queued')
      const pendingTask = safeTasks.find(t => t.status === 'pending')
      const targetTask = runningTask || queuedTask || pendingTask
      if (targetTask) {
        setCurrentTask(targetTask)
        setShowSidebar(true)
        // Load task files for pending/running tasks
        try {
          const detail = await getDocMaskingTask(datasetId, targetTask.id)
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

  // Poll task progress when running or queued (waiting behind the executing task)
  useEffect(() => {
    if (!currentTask || (currentTask.status !== 'running' && currentTask.status !== 'queued')) {
      if (taskPollRef.current) {
        clearInterval(taskPollRef.current)
        taskPollRef.current = null
      }
      return
    }

    taskPollRef.current = setInterval(async () => {
      try {
        const progress = await getDocMaskingTaskProgress(datasetId, currentTask.id)
        setCurrentTask(progress.task)
        setTaskFiles(progress.files)

        if (progress.task.status !== 'running' && progress.task.status !== 'queued') {
          if (taskPollRef.current) {
            clearInterval(taskPollRef.current)
            taskPollRef.current = null
          }
          setLocalIsDetecting(false)
          refetchTaskList()
          if (progress.task.status === 'completed') {
            toast.success(t('docMasking.maskCompleted', {
              ns: 'datasetDocuments',
              updated: progress.task.completed_files,
              failed: progress.task.failed_files,
            }))
          }
          else if (progress.task.status === 'failed') {
            toast.error(t('docMasking.maskFailed', { ns: 'datasetDocuments' }))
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

  const handlePreviewFile = useCallback((file: LocalFileInfo) => {
    router.push(`/datasets/${datasetId}/docMasking/preview?path=${encodeURIComponent(file.absolute_path)}`)
  }, [datasetId, router])

  // Resizable left panel
  // v2: bump the key so the wider default (300px) replaces any previously
  // remembered narrower width; dragging the divider still persists anew.
  const RESIZE_STORAGE_KEY = 'doc-masking-left-panel-width-v2'
  const DEFAULT_LEFT_WIDTH = 300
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

  // Left panel: the same document-library folder tree 文档管理 uses.
  const { data: treeRes, isFetching: isTreeFetching, refetch: refetchTree } = useQuery({
    queryKey: ['fileManagerTree', datasetId],
    queryFn: () => fetchFolderTree(datasetId),
    staleTime: 30_000,
  })
  const tree = treeRes?.tree ?? []

  // Right panel: files directly under the selected folder. The tree/folder
  // UI is folder-scoped exactly like 文档管理 (no "all files" root view).
  const { data: filesRes, isFetching: isFilesFetching } = useQuery({
    queryKey: ['docMaskingFiles', datasetId, currentPath],
    queryFn: () => fetchFiles(datasetId, currentPath),
    enabled: !!currentPath,
    placeholderData: keepPreviousData,
    staleTime: 0,
  })

  // Map document-library rows onto the existing local-file row model so the
  // table columns / styles / interactions stay untouched. `absolute_path`
  // carries the stable identifier the backend understands.
  const allFiles: LocalFileInfo[] = useMemo(() => (filesRes?.files ?? []).map(f => ({
    name: f.original_name,
    absolute_path: `filemanager://${f.id}/${f.original_name}`,
    extension: f.ext,
    size: f.size_bytes,
    mtime: (() => {
      const ts = f.updated_at || f.created_at
      return ts ? Math.floor(new Date(ts).getTime() / 1000) : 0
    })(),
    upload_time: f.created_at ? Math.floor(new Date(f.created_at).getTime() / 1000) : null,
    char_count: null,
    document_id: null,
  })), [filesRes])

  // Simple front-end keyword filter + sort (same pattern as offline-detection).
  const [keyword, setKeyword] = useState('')
  const debouncedKeyword = useDebounce(keyword, { wait: 500 })

  const localFiles: LocalFileInfo[] = useMemo(() => {
    const kw = debouncedKeyword.trim().toLowerCase()
    if (!kw)
      return allFiles
    return allFiles.filter(f => f.name.toLowerCase().includes(kw))
  }, [allFiles, debouncedKeyword])
  const localTotal = localFiles.length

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

  // -------------------------- Task create & run ----------------------------

  const handleOpenCreateTask = useCallback(() => {
    if (selectedPaths.length === 0) {
      toast.error(t('docMasking.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setNewTaskName(`${t('docMasking.defaultTaskName', { ns: 'datasetDocuments' })} ${new Date().toLocaleString()}`)
    setNewTaskDesc('')
    setCreateTaskLoadingFalse()
    setShowCreateTaskDialog(true)
  }, [selectedPaths, t, setCreateTaskLoadingFalse])

  const handleConfirmCreateTask = useCallback(async () => {
    if (!newTaskName.trim()) {
      toast.error(t('docMasking.taskNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    if (selectedPaths.length === 0) {
      toast.error(t('docMasking.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }

    setCreateTaskLoadingTrue()
    try {
      const task = await createDocMaskingTask(datasetId, {
        name: newTaskName.trim(),
        description: newTaskDesc.trim() || undefined,
        file_paths: selectedPaths,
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
        const detail = await getDocMaskingTask(datasetId, task.id)
        if (detail.files) {
          setTaskFiles(detail.files)
        }
      }
      catch {
        // Ignore error
      }

      toast.success(t('docMasking.taskCreated', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('docMasking.createTaskFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setCreateTaskLoadingFalse()
    }
  }, [datasetId, newTaskName, newTaskDesc, selectedPaths, t, setCreateTaskLoadingTrue, setCreateTaskLoadingFalse])

  const handleRunTask = useCallback(async () => {
    if (!currentTask) {
      toast.error(t('docMasking.noTask', { ns: 'datasetDocuments' }))
      return
    }

    setLocalIsDetecting(true)

    try {
      const updatedTask = await runDocMaskingTask(datasetId, currentTask.id)
      setCurrentTask(updatedTask)
      setTaskList(prev => Array.isArray(prev) ? prev.map(tk => tk.id === updatedTask.id ? updatedTask : tk) : [])
      toast.success(t('docMasking.taskStarted', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('docMasking.taskStartFailed', { ns: 'datasetDocuments' }))
      setLocalIsDetecting(false)
    }
  }, [currentTask, datasetId, t, setLocalIsDetecting])

  const handleStopTask = useCallback(async () => {
    if (!currentTask)
      return
    try {
      const updatedTask = await stopDocMaskingTask(datasetId, currentTask.id)
      setCurrentTask(updatedTask)
      setTaskList(prev => Array.isArray(prev) ? prev.map(tk => tk.id === updatedTask.id ? updatedTask : tk) : [])
      if (taskPollRef.current) {
        clearInterval(taskPollRef.current)
        taskPollRef.current = null
      }
      setLocalIsDetecting(false)
      toast.success(t('docMasking.taskStopped', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('docMasking.stopTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [currentTask, datasetId, t, setLocalIsDetecting])

  // -------------------------- Render --------------------------------------
  const renderLocalContent = () => {
    if (isTreeFetching && tree.length === 0)
      return <Loading type="app" />

    const isEmptyFolder = !!currentPath && !isFilesFetching && localTotal === 0

    return (
      <div
        ref={containerRef}
        className={`flex h-full min-h-0 grow gap-1 rounded-xl bg-background-default-subtle ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
      >
        {/* Left panel: 文档库目录树（只读，和文档管理的左栏一致） */}
        <div
          className="flex h-full shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg"
          style={{ width: `${leftWidth}px` }}
        >
          <FolderTree
            datasetId={datasetId}
            tree={tree}
            selectedFolderId={currentPath || null}
            expandedIds={expandedFolders}
            onToggleExpand={toggleFolderExpanded}
            onSelect={(id) => {
              setCurrentPath(id ?? '')
              setKeyword('')
            }}
            onRefresh={() => refetchTree()}
            readOnly
          />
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
            {!currentPath
              ? (
                  <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                    {t('fileManager.selectFolderHint', { ns: 'datasetDocuments' })}
                  </div>
                )
              : isFilesFetching && !filesRes
                ? <Loading type="app" />
                : isEmptyFolder
                  ? (
                      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                        {t('docMasking.emptyFolder', { ns: 'datasetDocuments' })}
                      </div>
                    )
                  : (
                      <MaskingLocalFileList
                        datasetId={datasetId}
                        files={localFiles}
                        selectedPaths={selectedPaths}
                        onSelectedPathsChange={handleSelectedPathsChange}
                        isDetecting={localIsDetectingFlag}
                        onPreviewFile={handlePreviewFile}
                      />
                    )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <DocMaskingHeader
        onCreateTask={handleOpenCreateTask}
        isDetecting={localIsDetectingFlag}
        hasTask={!!currentTask && (currentTask.status === 'pending' || currentTask.status === 'queued' || currentTask.status === 'running')}
        selectedCount={selectedPaths.length}
        embeddingAvailable={embeddingAvailable}
        showSidebar={showSidebar}
        onToggleSidebar={() => setShowSidebar(!showSidebar)}
        onRefresh={() => { refetchTree() }}
        refreshing={isTreeFetching}
      />
      {currentPath && (
        <div className="flex items-center gap-2 px-6 pb-1">
          <div className="relative w-[200px]">
            <span className="absolute top-1/2 left-2 i-ri-search-line size-4 -translate-y-1/2 text-components-input-text-placeholder" />
            <Input
              className="pl-[26px]"
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder={t('operation.search', { ns: 'common' })}
            />
          </div>
        </div>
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
            customMessage="脱敏任务侧边栏渲染时发生了错误，请查看详情或重试。"
          >
            <DocMaskingSidebar
              className="mt-3"
              task={currentTask}
              files={taskFiles}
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
            {t('docMasking.createTaskTitle', { ns: 'datasetDocuments' })}
          </DialogTitle>
          <div className="mt-6 space-y-4">
            <div>
              <div className="mb-1 text-sm text-text-secondary">
                {t('docMasking.taskName', { ns: 'datasetDocuments' })}
                <span className="text-text-destructive"> *</span>
              </div>
              <Input
                value={newTaskName}
                onChange={e => setNewTaskName(e.target.value)}
                placeholder={t('docMasking.taskNamePlaceholder', { ns: 'datasetDocuments' })}
              />
            </div>
            <div>
              <div className="mb-1 text-sm text-text-secondary">
                {t('docMasking.taskDesc', { ns: 'datasetDocuments' })}
              </div>
              <Textarea
                value={newTaskDesc}
                onValueChange={(value) => {
                  setNewTaskDesc(value)
                }}
                className="resize-none"
                rows={3}
                placeholder={t('docMasking.taskDescPlaceholder', { ns: 'datasetDocuments' })}
              />
            </div>
            <div className="text-xs text-text-tertiary">
              {t('docMasking.taskFileCount', { ns: 'datasetDocuments' })}
              :
              {' '}
              <span className="font-medium text-text-primary">{selectedPaths.length}</span>
              {' '}
              {t('docMasking.files', { ns: 'datasetDocuments' })}
            </div>
            <div className="text-[11px] leading-relaxed text-text-destructive">
              {t('docMasking.createTaskWarning', { ns: 'datasetDocuments' })}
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
              {t('docMasking.confirmCreateTask', { ns: 'datasetDocuments' })}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default DocMasking
