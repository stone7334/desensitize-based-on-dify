'use client'
import type { FC } from 'react'
import type { LocalFileDetectionTime, LocalFilePerStage, LocalFileSortDir, LocalFileSortField, LocalFileStage } from '../sensitive-detection/components/local-file-list'
import type { DetectionTask, DetectionTaskFile } from '@/service/knowledge/detection-tasks'
import type { FolderNode } from '@/service/knowledge/file-manager'
import type { LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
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
import Sort from '@/app/components/base/sort'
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
  fetchFiles,
  fetchFolderTree,
  filterFolderTree,
  RESTRICTED_SYSTEM_FOLDER_KINDS,
} from '@/service/knowledge/file-manager'
import { fetchSensitiveEntitiesSummary } from '@/service/knowledge/sensitive-detection'
import { useInvalidDocumentList } from '@/service/knowledge/use-document'
import FolderTree from '../file-manager/folder-tree'
import DetectionSidebar from '../sensitive-detection/components/detection-sidebar'
import LocalFileList from '../sensitive-detection/components/local-file-list'
import SensitiveDetectionSummary from '../sensitive-detection/components/sensitive-detection-summary'
import { useLocalFilePageState } from '../sensitive-detection/hooks/use-local-file-page-state'
import FileHistoryModal from './components/file-history-modal'
import OfflineFileHeader, { OfflineFileHeaderActions } from './components/offline-file-header'

type IOfflineDetectionProps = {
  datasetId: string
}

const TASK_POLL_INTERVAL = 2000

// 检测预览页能渲染的扩展名（与后端 LOCAL_FILE_ALLOWED_EXTENSIONS +
// LOCAL_FILE_DETECTION_EXTRA_EXTENSIONS 对齐：kind=3 管线支持 pptx 与独立图片，
// pptx 复用脱敏侧 pptx→pdf 通道，图片复用 ImageFileCompare 的 detectionOnly
// 模式）。
const DETECTION_PREVIEW_EXTS = new Set([
  'doc',
  'docx',
  'pdf',
  'txt',
  'csv',
  'xls',
  'xlsx',
  'html',
  'htm',
  'pptx',
  'jpg',
  'jpeg',
  'png',
  'bmp',
  'webp',
  'tif',
  'tiff',
  // Audio containers (mirror backend AUDIO_EXTENSIONS; AudioFileCompare + mediaKind='audio')
  'wav',
  'mp3',
  'flac',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'amr',
  // Video containers (mirror backend VIDEO_EXTENSIONS; AudioFileCompare + mediaKind='video')
  'mp4',
  'mov',
  'm4v',
  'mkv',
  'avi',
  'webm',
  'flv',
  'wmv',
  'mpg',
  'mpeg',
  'ts',
])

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
    isDetecting: localIsDetectingFlag,
    setIsDetecting: setLocalIsDetecting,
  } = useLocalFilePageState('', `offline-detection-library-state-${datasetId}`)

  const [fileStage, setFileStage] = useState<LocalFilePerStage>({})

  // Already-detected paths (kind=3, status=detected) — drives the green
  // 已检测 rows in the file list.  Refetched when a task finishes so rows
  // turn green right after detection completes.
  const [detectedPaths, setDetectedPaths] = useState<Set<string>>(() => new Set())
  // 每个文件的检测起止时间（kind=3 任务明细的 started_at / completed_at）。
  const [detectionTimes, setDetectionTimes] = useState<Map<string, LocalFileDetectionTime>>(() => new Map())
  // 每个文件的历史检测次数，供状态列显示「已检测 X 次」。
  const [detectedFileCounts, setDetectedFileCounts] = useState<Map<string, number>>(() => new Map())
  const refreshDetectedPaths = useCallback(() => {
    listDetectedFilePaths(datasetId)
      .then((res) => {
        const items = res.items || []
        setDetectedPaths(new Set(res.paths || []))
        setDetectionTimes(new Map(items.map(item => [
          item.path,
          { startedAt: item.started_at, completedAt: item.completed_at },
        ])))
        setDetectedFileCounts(new Map(items.map(item => [item.path, item.detection_count])))
      })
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
  const [openHistoryPath, setOpenHistoryPath] = useState<string | null>(null)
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
  // 轮询任务进度：running 与 pending（排队等待 worker 抢占）都要轮询。
  // run 接口返回的是 pending，若只认 running 则轮询不会启动，worker 转成
  // running 后页面收不到任何更新，状态停在「未检测」、进度条不动。
  const isActiveTaskStatus = (status: string) => status === 'running' || status === 'pending'

  useEffect(() => {
    if (!currentTask || !isActiveTaskStatus(currentTask.status)) {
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

        // 仅在终态（完成/失败/中断）停止轮询；pending → running 时继续。
        if (!isActiveTaskStatus(progress.task.status)) {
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

  // Right panel: files directly under the selected folder. The tree/folder
  // UI is folder-scoped exactly like 文档管理 (no "all files" root view).
  const { data: filesRes, isFetching: isFilesFetching } = useQuery({
    queryKey: ['offlineDetectionFiles', datasetId, currentPath],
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

  // 工具条（参考文档管理页）：关键词搜索 + 排序下拉 + 列头排序。
  // 数据源已是当前文件夹的全量文档（前端分页），因此过滤/排序都在前端完成。
  const [keyword, setKeyword] = useState('')
  const debouncedKeyword = useDebounce(keyword, { wait: 500 })
  const [sortBy, setSortBy] = useState<LocalFileSortField>('upload_time')
  const [sortDir, setSortDir] = useState<LocalFileSortDir>('desc')

  const sortItems = useMemo(() => [
    { value: 'name', name: t('fileManager.fileName', { ns: 'datasetDocuments' }) as string },
    { value: 'size', name: t('fileManager.fileSize', { ns: 'datasetDocuments' }) as string },
    { value: 'upload_time', name: t('fileManager.uploadTime', { ns: 'datasetDocuments' }) as string },
  ], [t])

  const handleKeywordChange = useCallback((value: string) => {
    setKeyword(value)
    handleLocalPageChange(0)
  }, [handleLocalPageChange])

  // Sort 组件输出 '-field'（降序）或 'field'（升序）。
  const handleSortSelect = useCallback((value: string) => {
    if (value.startsWith('-')) {
      setSortBy(value.slice(1) as LocalFileSortField)
      setSortDir('desc')
    }
    else {
      setSortBy(value as LocalFileSortField)
      setSortDir('asc')
    }
    handleLocalPageChange(0)
  }, [handleLocalPageChange])

  // 点击列头：同列切换升降序，换列时按默认降序（与文档管理页一致）。
  const handleColumnSort = useCallback((field: LocalFileSortField) => {
    if (sortBy === field) {
      setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'))
    }
    else {
      setSortBy(field)
      setSortDir('desc')
    }
    handleLocalPageChange(0)
  }, [sortBy, handleLocalPageChange])

  // 点击状态列「已检测 X 次」超链接 → 打开历史检测记录弹窗。
  const handleOpenFileHistory = useCallback((path: string) => {
    setOpenHistoryPath(path)
  }, [])

  const filteredFiles = useMemo(() => {
    const kw = debouncedKeyword.trim().toLowerCase()
    if (!kw)
      return allFiles
    return allFiles.filter(f => f.name.toLowerCase().includes(kw))
  }, [allFiles, debouncedKeyword])

  const sortedFiles = useMemo(() => {
    const direction = sortDir === 'desc' ? -1 : 1
    const sorted = [...filteredFiles]
    sorted.sort((a, b) => {
      let diff = 0
      switch (sortBy) {
        case 'name':
          diff = a.name.localeCompare(b.name)
          break
        case 'size':
          diff = a.size - b.size
          break
        case 'mtime':
          diff = a.mtime - b.mtime
          break
        case 'upload_time':
          diff = (a.upload_time ?? 0) - (b.upload_time ?? 0)
          break
      }
      return diff * direction
    })
    return sorted
  }, [filteredFiles, sortBy, sortDir])

  const localTotal = sortedFiles.length
  // Client-side pagination keeps the original 10/25/50 page-size control.
  const localFiles = useMemo(
    () => sortedFiles.slice(localCurrPage * localLimit, (localCurrPage + 1) * localLimit),
    [sortedFiles, localCurrPage, localLimit],
  )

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
  // 文档库左栏会列出检测不支持的格式（图片/音视频等）：这类文件没有检测
  // 结果，改走文档管理现成的通用预览，避免用文档渲染器打开二进制文件。
  const handleFilePreview = useCallback((path: string) => {
    const libraryMatch = /^filemanager:\/\/([^/]+)\/(.+)$/.exec(path)
    if (libraryMatch) {
      const [, fileId, name] = libraryMatch
      const ext = name.split('.').pop()?.toLowerCase() ?? ''
      if (!DETECTION_PREVIEW_EXTS.has(ext)) {
        router.push(`/datasets/${datasetId}/fileManager/preview?fileId=${encodeURIComponent(fileId)}&name=${encodeURIComponent(name)}`)
        return
      }
    }
    router.push(`/datasets/${datasetId}/offlineDetection/preview?path=${encodeURIComponent(path)}`)
  }, [datasetId, router])

  // -------------------------- Task create & run ----------------------------

  const handleOpenCreateTask = useCallback(() => {
    if (selectedPaths.length === 0) {
      toast.error(t('sensitiveDetection.selectDocuments', { ns: 'datasetDocuments' }))
      return
    }
    setNewTaskName(`文档敏感信息检测 ${new Date().toLocaleString()}`)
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
          name: `文档敏感信息检测 ${new Date().toLocaleString()}`,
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
              // 切换文件夹时清空查询关键词（与文档管理页一致）
              setKeyword('')
            }}
            onRefresh={() => {
              refetchTree()
            }}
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
                        sortBy={sortBy}
                        sortDir={sortDir}
                        onSortChange={handleColumnSort}
                        showCharCount={false}
                        showDetectionColumns
                        detectionTimes={detectionTimes}
                        detectedFileCounts={detectedFileCounts}
                        onOpenFileHistory={handleOpenFileHistory}
                      />
                    )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <OfflineFileHeader />
      {summaryRes && !isSummaryFetching && summaryRes.entity_type_distribution !== undefined && (
        <ErrorBoundary
          customTitle="摘要渲染错误"
          customMessage="敏感实体摘要渲染时发生了错误。"
        >
          <SensitiveDetectionSummary summary={summaryRes} />
        </ErrorBoundary>
      )}
      {/* 操作行：左侧查询框 + 排序框，右侧建立任务/侧边栏按钮（与文档管理页一致） */}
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
        <OfflineFileHeaderActions
          onCreateTask={handleOpenCreateTask}
          isDetecting={localIsDetectingFlag}
          hasTask={!!currentTask && (currentTask.status === 'pending' || currentTask.status === 'running')}
          selectedCount={selectedPaths.length}
          embeddingAvailable={embeddingAvailable}
          showSidebar={showSidebar}
          onToggleSidebar={() => setShowSidebar(!showSidebar)}
        />
      </div>
      <div className="flex h-0 grow flex-row px-6 pt-2">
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
      {/* 文件历史检测记录弹窗 */}
      <FileHistoryModal
        datasetId={datasetId}
        path={openHistoryPath}
        onClose={() => setOpenHistoryPath(null)}
      />
    </div>
  )
}

export default OfflineDetection
