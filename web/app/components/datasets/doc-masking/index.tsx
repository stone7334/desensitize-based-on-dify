'use client'
import type { FC } from 'react'
import type { DocMaskingSettings, DocMaskingTask, DocMaskingTaskFile } from '@/service/knowledge/doc-masking-tasks'
import type { FolderNode } from '@/service/knowledge/file-manager'
import type { LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { useBoolean, useDebounce } from 'ahooks'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ErrorBoundary from '@/app/components/base/error-boundary'
import FloatRightContainer from '@/app/components/base/float-right-container'
import Loading from '@/app/components/base/loading'
import Sort from '@/app/components/base/sort'
import { useDatasetDetailContextWithSelector } from '@/context/dataset-detail'
import useBreakpoints, { MediaType } from '@/hooks/use-breakpoints'
import { useRouter } from '@/next/navigation'
import {
  createDocMaskingTask,
  getDocMaskingGlobalParams,
  getDocMaskingTask,
  getDocMaskingTaskParams,
  getDocMaskingTaskProgress,
  listDocMaskingTasks,
  runDocMaskingTask,
  stopDocMaskingTask,
} from '@/service/knowledge/doc-masking-tasks'
import {
  fetchFilesPaged,
  fetchFolderTree,
  filterFolderTree,
  RESTRICTED_SYSTEM_FOLDER_KINDS,
} from '@/service/knowledge/file-manager'
import FolderTree from '../file-manager/folder-tree'
import { useLocalFilePageState } from '../sensitive-detection/hooks/use-local-file-page-state'
import DocMaskingHeader, { DocMaskingHeaderActions } from './components/doc-masking-header'
import DocMaskingSidebar from './components/doc-masking-sidebar'
import MaskingLocalFileList from './components/masking-local-file-list'
import CustomParamsDrawer from './custom-params'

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
  const queryClient = useQueryClient()

  // 排序状态：值直接使用后端白名单列名（original_name / size_bytes /
  // created_at / updated_at），排序由后端完成。
  const [sortBy, setSortBy] = useState('created_at')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  // eslint-disable-next-line react/use-state -- object destructuring from custom hook uses wrapper fns instead of raw setters
  const {
    currentPath,
    setCurrentPath,
    currPage,
    limit,
    handlePageChange,
    handleLimitChange,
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
  const [createParamsSource, setCreateParamsSource] = useState<'global' | 'custom'>('global')
  const [showCustomParamsDrawer, setShowCustomParamsDrawer] = useState(false)
  // 橘色版本行「查看参数」：只读抽屉展示该版本所属任务的参数快照（自定义/基础参数）。
  const [viewParamsOpen, setViewParamsOpen] = useState(false)
  const [viewParamsTaskId, setViewParamsTaskId] = useState<string | null>(null)
  const [viewParamsSettings, setViewParamsSettings] = useState<DocMaskingSettings | null>(null)
  const [viewParamsLoading, setViewParamsLoading] = useState(false)
  const [viewParamsFrozenAt, setViewParamsFrozenAt] = useState<string | null>(null)
  const [viewParamsSource, setViewParamsSource] = useState<'global' | 'custom' | undefined>(undefined)
  const [customParamsInitialSettings, setCustomParamsInitialSettings] = useState<DocMaskingSettings | null>(null)
  const [customParamsLoading, setCustomParamsLoading] = useState(false)
  const [customParamsSaving, setCustomParamsSaving] = useState(false)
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
    // 橘色历史版本子行会携带 masking_task_file_id，预览页据此展示
    // 指定版本而非最新版本。
    const versionParam = file.masking_task_file_id
      ? `&task_file_id=${encodeURIComponent(file.masking_task_file_id)}`
      : ''
    router.push(`/datasets/${datasetId}/docMasking/preview?path=${encodeURIComponent(file.absolute_path)}${versionParam}`)
  }, [datasetId, router])

  const handleViewCustomParams = useCallback(async (taskId: string) => {
    setViewParamsTaskId(taskId)
    setViewParamsOpen(true)
    setViewParamsLoading(true)
    setViewParamsSettings(null)
    try {
      const res = await getDocMaskingTaskParams(datasetId, taskId)
      setViewParamsSettings(res.settings)
      setViewParamsFrozenAt(res.frozen_at)
      setViewParamsSource(res.source)
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || '读取任务参数失败')
      setViewParamsOpen(false)
    }
    finally {
      setViewParamsLoading(false)
    }
  }, [datasetId])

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
  const rawTree = useMemo(() => treeRes?.tree ?? [], [treeRes])
  // 批次页左栏只展示 01 敏感文档（用户库）：02 速检文档 / 03 脱敏后文档
  // 由流水线维护，用户不会在这里选它们。
  const tree = useMemo(() => filterFolderTree(rawTree, RESTRICTED_SYSTEM_FOLDER_KINDS), [rawTree])

  // 上次记住的目录若正好是被隐藏的系统库，清空选择，避免右栏继续展示它。
  useEffect(() => {
    if (!currentPath || !rawTree.length)
      return
    const findKind = (nodes: FolderNode[]): string | undefined => {
      for (const node of nodes) {
        if (node.id === currentPath)
          return node.kind
        const hit = node.children.length ? findKind(node.children) : undefined
        if (hit)
          return hit
      }
      return undefined
    }
    const kind = findKind(rawTree)
    if (kind && RESTRICTED_SYSTEM_FOLDER_KINDS.includes(kind))
      // eslint-disable-next-line react/set-state-in-effect -- 清理指向已隐藏目录的历史选择
      setCurrentPath('')
  }, [currentPath, rawTree, setCurrentPath])

  // 关键字搜索：交给后端过滤（服务端分页后只能对当前页筛选是不对的）。
  const [keyword, setKeyword] = useState('')
  const debouncedKeyword = useDebounce(keyword, { wait: 500 })

  // Right panel: files directly under the selected folder. The tree/folder
  // UI is folder-scoped exactly like 文档管理 (no "all files" root view).
  // 服务端分页（page/limit）与关键字过滤：大目录只返回当前页，版本数量
  // 角标由列表接口的 masked_version_count 聚合返回。
  const { data: filesRes, isFetching: isFilesFetching } = useQuery({
    queryKey: ['docMaskingFiles', datasetId, currentPath, sortBy, sortDir, currPage, limit, debouncedKeyword],
    queryFn: () => fetchFilesPaged(datasetId, {
      folderId: currentPath,
      sortBy,
      sortDir,
      page: currPage + 1,
      limit,
      keyword: debouncedKeyword.trim() || undefined,
    }),
    enabled: !!currentPath,
    placeholderData: keepPreviousData,
    staleTime: 0,
  })

  // 顶部刷新按钮：目录树、右侧文件列表、脱敏子文件映射各自是独立查询，
  // 必须一起失效，否则右栏会继续展示缓存数据。
  const handleRefresh = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['fileManagerTree', datasetId] })
    queryClient.invalidateQueries({ queryKey: ['docMaskingFiles', datasetId] })
    queryClient.invalidateQueries({ queryKey: ['doc-masking-mappings', datasetId] })
  }, [datasetId, queryClient])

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
    // The library list marks sources that already produced a masked copy;
    // the copies themselves are storage-only task rows rendered as
    // expandable children from the mappings endpoint.
    masked: !!f.masked,
    masked_at: f.masked_at ? Math.floor(new Date(f.masked_at).getTime() / 1000) : null,
    masked_version_count: f.masked_version_count ?? 0,
  })), [filesRes])

  const sortItems = useMemo(() => [
    { value: 'original_name', name: t('fileManager.fileName', { ns: 'datasetDocuments' }) as string },
    { value: 'size_bytes', name: t('fileManager.fileSize', { ns: 'datasetDocuments' }) as string },
    { value: 'created_at', name: t('fileManager.uploadTime', { ns: 'datasetDocuments' }) as string },
    // 文件修改时间列头也可排序，下拉里保留对应项，避免排序后触发框显示为空。
    { value: 'updated_at', name: t('sensitiveDetection.localFile.columnModTime', { ns: 'datasetDocuments' }) as string },
  ], [t])

  const handleKeywordChange = useCallback((value: string) => {
    setKeyword(value)
    handlePageChange(0)
  }, [handlePageChange])

  // 点击列头：同列切换升降序，换列时按默认降序（与文档管理页一致）。
  const handleColumnSort = useCallback((field: string) => {
    if (sortBy === field) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'))
    }
    else {
      setSortBy(field)
      setSortDir('desc')
    }
    handlePageChange(0)
  }, [sortBy, handlePageChange])

  // Sort 下拉输出 '-field'（降序）或 'field'（升序）。
  const handleSortSelect = useCallback((value: string) => {
    if (value.startsWith('-')) {
      setSortBy(value.slice(1))
      setSortDir('desc')
    }
    else {
      setSortBy(value)
      setSortDir('asc')
    }
    handlePageChange(0)
  }, [handlePageChange])

  const localTotal = filesRes?.total ?? 0

  const selectedFileDetails = useMemo(() => {
    if (selectedPaths.length === 0)
      return []
    const pathMap = new Map(allFiles.map(f => [f.absolute_path, f]))
    return selectedPaths.map((path) => {
      const file = pathMap.get(path)
      if (file)
        return { name: file.name, path }
      const parts = path.replace(/\\/g, '/').split('/')
      return { name: parts[parts.length - 1] || path, path }
    })
  }, [selectedPaths, allFiles])

  // -------------------------- Task create & run ----------------------------

  const handleOpenCreateTask = useCallback(() => {
    if (selectedPaths.length === 0) {
      toast.error(t('docMasking.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setNewTaskName(`${t('docMasking.defaultTaskName', { ns: 'datasetDocuments' })} ${new Date().toLocaleString()}`)
    setNewTaskDesc('')
    setCreateParamsSource('global')
    setShowCustomParamsDrawer(false)
    setCustomParamsInitialSettings(null)
    setCreateTaskLoadingFalse()
    setShowCreateTaskDialog(true)
  }, [selectedPaths, t, setCreateTaskLoadingFalse])

  const afterTaskCreated = useCallback(async (task: DocMaskingTask) => {
    setCurrentTask(task)
    setTaskList((prev) => {
      const prevArray = Array.isArray(prev) ? prev : []
      return [task, ...prevArray]
    })
    setShowCreateTaskDialog(false)
    setShowCustomParamsDrawer(false)
    setNewTaskName('')
    setNewTaskDesc('')
    setCreateParamsSource('global')
    setCustomParamsInitialSettings(null)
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
  }, [datasetId, t])

  const openCustomCreateParamsDrawer = useCallback(async () => {
    if (!newTaskName.trim()) {
      toast.error(t('docMasking.taskNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    if (selectedPaths.length === 0) {
      toast.error(t('docMasking.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setCustomParamsLoading(true)
    try {
      const res = await getDocMaskingGlobalParams(datasetId)
      setCustomParamsInitialSettings(res.settings)
      setShowCreateTaskDialog(false)
      setShowCustomParamsDrawer(true)
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || '读取系统当前设置失败')
    }
    finally {
      setCustomParamsLoading(false)
    }
  }, [datasetId, newTaskName, selectedPaths, t])

  const handleConfirmCreateTask = useCallback(async () => {
    if (!newTaskName.trim()) {
      toast.error(t('docMasking.taskNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    if (selectedPaths.length === 0) {
      toast.error(t('docMasking.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }

    // 自定义参数：先打开大抽屉调整参数，在抽屉内点击“保存并创建任务”后提交
    if (createParamsSource === 'custom') {
      await openCustomCreateParamsDrawer()
      return
    }

    setCreateTaskLoadingTrue()
    try {
      const task = await createDocMaskingTask(datasetId, {
        name: newTaskName.trim(),
        description: newTaskDesc.trim() || undefined,
        file_paths: selectedPaths,
        params_source: 'global',
      })
      await afterTaskCreated(task)
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('docMasking.createTaskFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setCreateTaskLoadingFalse()
    }
  }, [datasetId, newTaskName, newTaskDesc, selectedPaths, createParamsSource, openCustomCreateParamsDrawer, afterTaskCreated, t, setCreateTaskLoadingTrue, setCreateTaskLoadingFalse])

  const handleCustomCreateSave = useCallback(async (settings: DocMaskingSettings) => {
    if (!newTaskName.trim()) {
      toast.error(t('docMasking.taskNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    if (selectedPaths.length === 0) {
      toast.error(t('docMasking.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setCreateTaskLoadingTrue()
    setCustomParamsSaving(true)
    try {
      const task = await createDocMaskingTask(datasetId, {
        name: newTaskName.trim(),
        description: newTaskDesc.trim() || undefined,
        file_paths: selectedPaths,
        params_source: 'custom',
        params: settings,
      })
      await afterTaskCreated(task)
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('docMasking.createTaskFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setCreateTaskLoadingFalse()
      setCustomParamsSaving(false)
    }
  }, [afterTaskCreated, datasetId, newTaskName, newTaskDesc, selectedPaths, t, setCreateTaskLoadingTrue, setCreateTaskLoadingFalse])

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
              handlePageChange(0)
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
                        files={allFiles}
                        selectedPaths={selectedPaths}
                        onSelectedPathsChange={handleSelectedPathsChange}
                        isDetecting={localIsDetectingFlag}
                        onPreviewFile={handlePreviewFile}
                        onViewCustomParams={handleViewCustomParams}
                        sortBy={sortBy}
                        sortDir={sortDir}
                        onSortChange={handleColumnSort}
                        pagination={{
                          total: localTotal,
                          current: currPage,
                          limit,
                          onChange: handlePageChange,
                          onLimitChange: handleLimitChange,
                        }}
                      />
                    )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <DocMaskingHeader />
      {/* 左侧搜索/排序与右侧操作按钮同一行（样式对齐「敏感信息检测（批次）」页） */}
      <div className="flex items-center justify-between px-6 pt-3 pb-1">
        <div className="flex items-center gap-2">
          <div className="relative w-[200px]">
            <span className="absolute top-1/2 left-2 i-ri-search-line size-4 -translate-y-1/2 text-components-input-text-placeholder" />
            <Input
              className={cn('pl-[26px]', keyword && 'pr-[26px]')}
              value={keyword}
              onChange={e => handleKeywordChange(e.target.value)}
              placeholder={t('operation.search', { ns: 'common' })}
            />
            {!!keyword && (
              <button
                type="button"
                aria-label={t('operation.clear', { ns: 'common' })}
                className="group absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer border-none bg-transparent p-px"
                onClick={() => handleKeywordChange('')}
              >
                <span className="i-ri-close-circle-fill size-3.5 cursor-pointer text-text-quaternary group-hover:text-text-tertiary" aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="h-3.5 w-px bg-divider-regular"></div>
          <Sort
            order={sortDir === 'desc' ? '-' : ''}
            value={sortBy}
            items={sortItems}
            onSelect={handleSortSelect}
          />
        </div>
        <DocMaskingHeaderActions
          onCreateTask={handleOpenCreateTask}
          isDetecting={localIsDetectingFlag}
          hasTask={!!currentTask && (currentTask.status === 'pending' || currentTask.status === 'queued' || currentTask.status === 'running')}
          selectedCount={selectedPaths.length}
          embeddingAvailable={embeddingAvailable}
          showSidebar={showSidebar}
          onToggleSidebar={() => setShowSidebar(!showSidebar)}
          onRefresh={handleRefresh}
          refreshing={isTreeFetching || isFilesFetching}
        />
      </div>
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
        <DialogContent className="w-full max-w-[560px]! overflow-hidden! border-none text-left align-middle">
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
            <div>
              <div className="mb-1 text-sm text-text-secondary">参数来源</div>
              <RadioGroup
                value={createParamsSource}
                onValueChange={value => setCreateParamsSource(value as 'global' | 'custom')}
                className="flex flex-col items-start gap-2"
              >
                <label className="flex cursor-pointer items-start gap-2">
                  <Radio value="global" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm leading-5 text-text-secondary">基础参数（跟随系统当前设置）</span>
                    <span className="block text-xs leading-4 text-text-tertiary">
                      不保存创建时快照；首次开始执行时读取系统当前设置并保存任务级快照，重跑沿用该快照。
                    </span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-2">
                  <Radio value="custom" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm leading-5 text-text-secondary">自定义参数（任务级快照）</span>
                    <span className="block text-xs leading-4 text-text-tertiary">
                      打开大抽屉逐项调整文本/图像/敏感信息范围/Excel/Word-PDF/人脸/音频/视频参数，随任务保存一份快照并同步检测模式。
                    </span>
                  </span>
                </label>
              </RadioGroup>
              {createParamsSource === 'custom' && (
                <div className="mt-2 flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="small"
                    onClick={() => {
                      void openCustomCreateParamsDrawer()
                    }}
                    loading={customParamsLoading}
                  >
                    {customParamsInitialSettings ? '重新打开自定义参数设置' : '打开自定义参数设置'}
                  </Button>
                  <span className="text-xs text-text-tertiary">
                    {customParamsInitialSettings ? '已载入参数，确认提交后在抽屉内保存' : '确认创建时将自动打开'}
                  </span>
                </div>
              )}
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
              {createParamsSource === 'custom' ? '下一步：配置参数' : t('docMasking.confirmCreateTask', { ns: 'datasetDocuments' })}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <CustomParamsDrawer
        open={showCustomParamsDrawer}
        datasetId={datasetId}
        mode="create"
        initialSettings={customParamsInitialSettings}
        editable
        loading={customParamsLoading}
        saving={customParamsSaving || createTaskLoading}
        onClose={() => {
          if (!customParamsSaving) {
            setShowCustomParamsDrawer(false)
            setShowCreateTaskDialog(true)
          }
        }}
        onSave={handleCustomCreateSave}
      />

      {/* 橘色版本行的参数只读查看（自定义/基础参数执行时冻结的快照），仅可浏览不可修改。 */}
      <CustomParamsDrawer
        open={viewParamsOpen}
        datasetId={datasetId}
        mode="edit"
        taskId={viewParamsTaskId ?? undefined}
        initialSettings={viewParamsSettings}
        editable={false}
        loading={viewParamsLoading}
        frozenAt={viewParamsFrozenAt}
        source={viewParamsSource}
        onClose={() => {
          if (!viewParamsLoading)
            setViewParamsOpen(false)
        }}
        onSave={() => undefined}
      />
    </div>
  )
}

export default DocMasking
