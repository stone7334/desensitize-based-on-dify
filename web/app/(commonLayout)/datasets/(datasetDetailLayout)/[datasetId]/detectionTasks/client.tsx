'use client'
import type { TFunction } from 'i18next'
import type { FC } from 'react'
import type { DetectionTask, DetectionTaskFile } from '@/service/knowledge/detection-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { Input } from '@langgenius/dify-ui/input'
import { PaginationContent, PaginationNavigation, PaginationNext, PaginationPageJump, PaginationPageSize, PaginationPrevious, PaginationRoot } from '@langgenius/dify-ui/pagination'
import { toast } from '@langgenius/dify-ui/toast'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { usePathname, useRouter } from '@/next/navigation'

import {
  batchDeleteDetectionTasks,
  getDetectionTask,
  getDetectionTaskProgress,
  listDetectionTasks,
  runDetectionTask,
  stopDetectionTask,
} from '@/service/knowledge/detection-tasks'

type DetectionTasksProps = {
  datasetId: string
}

const TASK_POLL_INTERVAL = 2000

const TASK_LIST_WIDTH_KEY = 'detection-tasks-list-width'
const DEFAULT_TASK_LIST_WIDTH = 420
const MIN_TASK_LIST_WIDTH = 200
const MAX_TASK_LIST_RATIO = 0.7

const TaskRate: FC<{
  taskDetail: DetectionTask
  instantRate: number | null
  t: TFunction
}> = ({ taskDetail, instantRate, t }) => {
  const isRaneR = String(taskDetail.mode) === '1'
  if (isRaneR) {
    return (
      <span className="text-text-tertiary">
        {t('detectionTasks.detail.rate.na.ranerFull', { ns: 'dataset' })}
      </span>
    )
  }
  if (taskDetail.status === 'running') {
    if (!taskDetail.processing_started_at) {
      return (
        <span className="text-text-tertiary">
          {t('detectionTasks.detail.rate.queuing', { ns: 'dataset' })}
        </span>
      )
    }
    if (instantRate && instantRate > 0) {
      return (
        <span>
          {t('detectionTasks.detail.rate.instant', {
            ns: 'dataset',
            rate: instantRate.toLocaleString(),
          })}
          <span className="ml-1 text-text-tertiary">
            {t('detectionTasks.detail.rate.instantHint', { ns: 'dataset' })}
          </span>
        </span>
      )
    }
    return (
      <span className="text-text-tertiary">
        {t('detectionTasks.detail.rate.estimating', { ns: 'dataset' })}
      </span>
    )
  }
  // non-running: show final generation rate = completion_tokens / sum per-call latency
  // (conservative lower bound on true eval_rate; latency includes prefill + network).
  if (taskDetail.total_completion_tokens && taskDetail.total_llm_latency
    && taskDetail.total_llm_latency > 0) {
    const avg = Math.round(taskDetail.total_completion_tokens / taskDetail.total_llm_latency)
    return (
      <span>
        {t('detectionTasks.detail.rate.average', {
          ns: 'dataset',
          rate: avg.toLocaleString(),
        })}
        <span className="ml-1 text-text-tertiary">
          {t('detectionTasks.detail.rate.averageHint', { ns: 'dataset' })}
        </span>
      </span>
    )
  }
  return null
}

const getIndexingStatusLabel = (t: TFunction, status: string) => {
  const key = `sensitiveDetection.indexingStatus.${status}`
  return t(key, { ns: 'datasetDocuments' })
}

const getModeLabel = (mode: string, t?: TFunction) => {
  const fallback: Record<string, string> = {
    1: 'RaNER+正则',
    2: 'MemPrivacy-4B',
    3: 'MemPrivacy-1.7B',
  }
  if (!t)
    return fallback[mode] || mode
  const keyMap: Record<string, string> = {
    1: 'detectionTasks.mode.raner',
    2: 'detectionTasks.mode.memprivacy4b',
    3: 'detectionTasks.mode.memprivacy17b',
  }
  const key = keyMap[mode]
  if (!key)
    return fallback[mode] || mode
  const translated = t(key, { ns: 'dataset' })
  return translated === key ? fallback[mode] : translated
}

const DetectionTasks: FC<DetectionTasksProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const pathname = usePathname()

  const [taskListWidth, setTaskListWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(TASK_LIST_WIDTH_KEY)
      if (saved) {
        const w = Number.parseInt(saved, 10)
        if (!Number.isNaN(w) && w >= MIN_TASK_LIST_WIDTH)
          return w
      }
    }
    catch {}
    return DEFAULT_TASK_LIST_WIDTH
  })

  const [isDragging, setIsDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const [taskListHover, setTaskListHover] = useState(false)
  const [fileListHover, setFileListHover] = useState(false)
  const [instantRate, setInstantRate] = useState<number | null>(null)
  const rateWindowRef = useRef<{ at: number, tokens: number }[]>([])
  const dragStartXRef = useRef(0)
  const dragStartWidthRef = useRef(0)
  const taskListWidthRef = useRef(taskListWidth)

  useEffect(() => {
    taskListWidthRef.current = taskListWidth
  }, [taskListWidth])

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setIsDragging(true)
    dragStartXRef.current = e.clientX
    dragStartWidthRef.current = taskListWidthRef.current
  }, [])

  useEffect(() => {
    if (!isDragging)
      return
    const handleMove = (e: MouseEvent) => {
      const container = containerRef.current
      const delta = e.clientX - dragStartXRef.current
      let newWidth = dragStartWidthRef.current + delta
      if (container) {
        const maxWidth = container.clientWidth * MAX_TASK_LIST_RATIO
        newWidth = Math.min(newWidth, maxWidth)
      }
      newWidth = Math.max(newWidth, MIN_TASK_LIST_WIDTH)
      setTaskListWidth(newWidth)
    }
    const handleUp = () => {
      setIsDragging(false)
      try {
        localStorage.setItem(TASK_LIST_WIDTH_KEY, String(taskListWidthRef.current))
      }
      catch {}
    }
    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', handleUp)
    return () => {
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', handleUp)
    }
  }, [isDragging])

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [taskDetail, setTaskDetail] = useState<DetectionTask | null>(null)
  const [taskFiles, setTaskFiles] = useState<DetectionTaskFile[]>([])
  const [isRunning, setIsRunning] = useState(false)

  const [filterName, setFilterName] = useState('')
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [appliedFilters, setAppliedFilters] = useState<{ name?: string, dateFrom?: string, dateTo?: string }>({})
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set())

  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [filePage, setFilePage] = useState(1)
  const [filePageSize, setFilePageSize] = useState(20)
  const [filePagination, setFilePagination] = useState<{ total: number, page: number, limit: number } | null>(null)

  const queryParams = useMemo(() => ({
    ...appliedFilters,
    page: currentPage,
    limit: pageSize,
  }), [appliedFilters, currentPage, pageSize])

  const { data: taskListData, refetch: refetchTaskList, isFetching: isListFetching } = useQuery({
    queryKey: ['detectionTaskList', datasetId, queryParams],
    queryFn: () => listDetectionTasks(datasetId, queryParams),
    refetchOnMount: 'always', // 切回来组件 mount 时必重拉，不看缓存
    refetchOnWindowFocus: 'always', // 切回页面/tab 必重拉
    staleTime: 0,
  })

  const taskList = useMemo(() => taskListData?.tasks ?? [], [taskListData])

  // 再叠一层：路由切换（从别的页面点进来）或 tab 可见性变化时强制刷新，兜底所有跳回场景
  const lastRefreshKeyRef = useRef<string>('')
  useEffect(() => {
    const key = `${pathname}|${datasetId}|${Date.now()}`
    if (lastRefreshKeyRef.current.split('|').slice(0, 2).join('|') !== `${pathname}|${datasetId}`) {
      lastRefreshKeyRef.current = key
      void refetchTaskList().catch(() => {})
    }
    const onVis = () => {
      if (document.visibilityState === 'visible')
        void refetchTaskList().catch(() => {})
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
    // NOTE: deps intentionally limited to avoid re-wiring on every render
  }, [pathname, datasetId, refetchTaskList])

  const allNonRunningSelected = useMemo(() => {
    const nonRunningIds = taskList.filter(t => t.status !== 'running').map(t => t.id)
    return nonRunningIds.length > 0 && nonRunningIds.every(id => selectedTaskIds.has(id))
  }, [taskList, selectedTaskIds])

  useQuery({
    queryKey: ['detectionTaskDetail', datasetId, selectedTaskId],
    queryFn: () => getDetectionTask(datasetId, selectedTaskId!),
    enabled: !!selectedTaskId,
  })

  // Auto-select: prefer the ?taskId= query passed when navigating from
  // the detection sidebar (查看详情), otherwise fall back to the first
  // task in the list.
  useEffect(() => {
    if (!selectedTaskId && taskList.length > 0) {
      const urlTaskId = new URLSearchParams(window.location.search).get('taskId')
      const target = urlTaskId && taskList.some(t => t.id === urlTaskId) ? urlTaskId : taskList[0].id
      // eslint-disable-next-line react/set-state-in-effect
      setSelectedTaskId(target)
    }
  }, [taskList, selectedTaskId])

  // Reset file page when switching tasks
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect
    setFilePage(1)
    // 切换任务时清空速率窗口缓存和瞬时值
    rateWindowRef.current = []
    // eslint-disable-next-line react/set-state-in-effect
    setInstantRate(null)
  }, [selectedTaskId])

  // Adjust page if current page is empty after deletion
  useEffect(() => {
    if (taskListData && taskList.length === 0 && currentPage > 1) {
      // eslint-disable-next-line react/set-state-in-effect
      setCurrentPage(currentPage - 1)
    }
  }, [taskList, currentPage, taskListData])

  // Load selected task detail
  useEffect(() => {
    if (!selectedTaskId) {
      // eslint-disable-next-line react/set-state-in-effect
      setTaskDetail(null)
      // eslint-disable-next-line react/set-state-in-effect
      setTaskFiles([])
      // eslint-disable-next-line react/set-state-in-effect
      setFilePagination(null)
      return
    }

    getDetectionTask(datasetId, selectedTaskId, { page: filePage, limit: filePageSize })
      .then((data) => {
        setTaskDetail(data)
        setTaskFiles(data.files ?? [])
        setFilePagination(data.file_pagination ?? null)
      })
      .catch(() => {
        setTaskDetail(null)
        setTaskFiles([])
        setFilePagination(null)
      })
  }, [selectedTaskId, datasetId, filePage, filePageSize])

  // Poll running task progress
  useEffect(() => {
    if (!taskDetail || taskDetail.status !== 'running')
      return

    const interval = setInterval(async () => {
      try {
        const progress = await getDetectionTaskProgress(datasetId, taskDetail.id)
        setTaskDetail(progress.task)
        setTaskFiles(progress.files)

        // 方案 A：滑动窗口计算瞬时生成速率 (completion_tokens ÷ 单次调用墙钟, tok/s)
        const snapshotAt = progress.task.last_snapshot_at
          ? new Date(progress.task.last_snapshot_at).getTime()
          : Date.now()
        rateWindowRef.current.push({ at: snapshotAt, tokens: progress.task.live_completion_tokens || 0 })
        const cutoff = Date.now() - 15_000
        rateWindowRef.current = rateWindowRef.current.filter(s => s.at >= cutoff)
        if (rateWindowRef.current.length >= 2) {
          const first = rateWindowRef.current[0]
          const last = rateWindowRef.current[rateWindowRef.current.length - 1]
          const dt = Math.max(1, Math.round((last.at - first.at) / 1000))
          const dk = Math.max(0, last.tokens - first.tokens)
          if (progress.task.processing_started_at)
            setInstantRate(Math.round(dk / dt))
        }

        if (progress.task.status !== 'running') {
          setIsRunning(false)
          refetchTaskList()
          // 结束后清空滑动窗口
          rateWindowRef.current = []
          setInstantRate(null)
        }
      }
      catch {
        setIsRunning(false)
      }
    }, TASK_POLL_INTERVAL)

    return () => clearInterval(interval)
    // eslint-disable-next-line react/exhaustive-deps
  }, [taskDetail?.status, taskDetail?.id, datasetId])

  const handleRunTask = useCallback(async () => {
    if (!taskDetail)
      return
    setIsRunning(true)
    try {
      const updated = await runDetectionTask(datasetId, taskDetail.id)
      setTaskDetail(updated)
      toast.success(t('sensitiveDetection.taskStarted', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.taskStartFailed', { ns: 'datasetDocuments' }))
      setIsRunning(false)
    }
  }, [taskDetail, datasetId, t])

  const handleStopTask = useCallback(async () => {
    if (!taskDetail)
      return
    try {
      const updated = await stopDetectionTask(datasetId, taskDetail.id)
      setTaskDetail(updated)
      setIsRunning(false)
      toast.success(t('sensitiveDetection.taskStopped', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.stopTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [taskDetail, datasetId, t])

  const handleViewDocument = useCallback((documentId: string) => {
    router.push(`/datasets/${datasetId}/documents/${documentId}`)
  }, [datasetId, router])

  const handleApplyFilters = useCallback(() => {
    const filters: { name?: string, dateFrom?: string, dateTo?: string } = {}
    if (filterName.trim())
      filters.name = filterName.trim()
    if (filterDateFrom)
      filters.dateFrom = filterDateFrom
    if (filterDateTo)
      filters.dateTo = filterDateTo
    setAppliedFilters(filters)
    setSelectedTaskIds(new Set())
    setCurrentPage(1)
  }, [filterName, filterDateFrom, filterDateTo])

  const handleClearFilters = useCallback(() => {
    setFilterName('')
    setFilterDateFrom('')
    setFilterDateTo('')
    setAppliedFilters({})
    setSelectedTaskIds(new Set())
    setCurrentPage(1)
  }, [])

  const handleToggleTaskSelection = useCallback((taskId: string, checked: boolean) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev)
      if (checked)
        next.add(taskId)
      else
        next.delete(taskId)
      return next
    })
  }, [])

  const handleToggleSelectAll = useCallback((checked: boolean) => {
    const nonRunningIds = taskList
      .filter(t => t.status !== 'running')
      .map(t => t.id)
    if (checked) {
      setSelectedTaskIds(new Set(nonRunningIds))
    }
    else {
      setSelectedTaskIds(new Set())
    }
  }, [taskList])

  const handleBatchDelete = useCallback(async () => {
    if (selectedTaskIds.size === 0)
      return
    // eslint-disable-next-line no-alert
    if (!window.confirm(t('sensitiveDetection.confirmBatchDelete', { ns: 'datasetDocuments' })))
      return
    try {
      const result = await batchDeleteDetectionTasks(datasetId, Array.from(selectedTaskIds))
      if (result.deleted_count > 0) {
        toast.success(t('sensitiveDetection.batchDeleteSuccess', { ns: 'datasetDocuments', count: result.deleted_count }))
      }
      setSelectedTaskIds(new Set())
      if (selectedTaskId && selectedTaskIds.has(selectedTaskId)) {
        setSelectedTaskId(null)
      }
      refetchTaskList()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.deleteTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [selectedTaskIds, datasetId, t, selectedTaskId, refetchTaskList])

  const embeddingProgress = useMemo(() => {
    if (!taskDetail)
      return { isEmbeddingCompleted: false, completedSegments: 0, progressPercent: 0 }
    const isEmbeddingCompleted = taskDetail.current_file_indexing_status == null && taskDetail.current_file_total_segments > 0
    const completedSegments = isEmbeddingCompleted ? taskDetail.current_file_total_segments : taskDetail.current_file_completed_segments
    const progressPercent = isEmbeddingCompleted
      ? 100
      : Math.round((taskDetail.current_file_completed_segments / Math.max(taskDetail.current_file_total_segments, 1)) * 100)
    return { isEmbeddingCompleted, completedSegments, progressPercent }
  }, [taskDetail])

  const statusBadge = (status: string) => {
    switch (status) {
      case 'completed':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' })}
          >
            <span className="i-heroicons-check-circle-solid size-4 text-util-colors-green-green-500" />
            <span className="ml-2 text-xs text-util-colors-green-green-600">
              {t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'failed':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.failed', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-close-circle-fill size-4 text-util-colors-red-red-500" />
            <span className="ml-2 text-xs text-util-colors-red-red-600">
              {t('sensitiveDetection.taskStatus.failed', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'running':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-loader-2-line size-4 animate-spin text-text-accent" />
            <span className="ml-2 text-xs text-text-accent">
              {t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'pending':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' })}
          >
            <span className="i-heroicons-clock-solid size-4 text-text-accent" />
            <span className="ml-2 text-xs text-text-accent">
              {t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'interrupted':
      default:
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t(`sensitiveDetection.taskStatus.${status === 'interrupted' ? 'interrupted' : 'pending'}`, { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-file-search-line size-4 text-text-tertiary" />
            <span className="ml-2 text-xs text-text-tertiary">
              {t(`sensitiveDetection.taskStatus.${status === 'interrupted' ? 'interrupted' : 'pending'}`, { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
    }
  }

  const fileStatusIcon = (status: string) => {
    // 徽标：图标 + 中文，样式与左侧任务列表状态列一致
    const badgeMap: Record<string, { icon: string, text: string, label: string }> = {
      detected: {
        icon: 'i-heroicons-check-circle-solid text-util-colors-green-green-500',
        text: 'text-util-colors-green-green-600',
        label: t('sensitiveDetection.fileDone', { ns: 'datasetDocuments' }),
      },
      completed: {
        icon: 'i-heroicons-check-circle-solid text-util-colors-green-green-500',
        text: 'text-util-colors-green-green-600',
        label: t('sensitiveDetection.fileDone', { ns: 'datasetDocuments' }),
      },
      failed: {
        icon: 'i-ri-close-circle-fill text-util-colors-red-red-500',
        text: 'text-util-colors-red-red-600',
        label: t('sensitiveDetection.fileFailed', { ns: 'datasetDocuments' }),
      },
      uploading: {
        icon: 'i-ri-loader-2-line animate-spin text-text-accent',
        text: 'text-text-accent',
        label: t('sensitiveDetection.localFile.statusUploading', { ns: 'datasetDocuments' }),
      },
      indexing: {
        icon: 'i-ri-loader-2-line animate-spin text-text-accent',
        text: 'text-text-accent',
        label: t('sensitiveDetection.localFile.statusProcessing', { ns: 'datasetDocuments' }),
      },
      detecting: {
        icon: 'i-ri-loader-2-line animate-spin text-text-accent',
        text: 'text-text-accent',
        label: t('sensitiveDetection.statusDetecting', { ns: 'datasetDocuments' }),
      },
      pending: {
        icon: 'i-ri-file-search-line text-text-tertiary',
        text: 'text-text-tertiary',
        label: t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' }),
      },
    }
    const badge = badgeMap[status] ?? badgeMap.pending
    return (
      <span
        className="inline-flex items-center whitespace-nowrap"
        title={badge.label}
      >
        <span className={`${badge.icon} size-4`} />
        <span className={`ml-2 text-xs ${badge.text}`}>{badge.label}</span>
      </span>
    )
  }

  if (isListFetching && taskList.length === 0)
    return <Loading type="app" />

  return (
    <div
      ref={containerRef}
      className={`flex h-full gap-1 p-4 ${isDragging ? 'cursor-col-resize select-none' : ''}`}
    >
      {/* Left panel: task list */}
      <div
        className="flex h-full shrink-0 flex-col rounded-xl border border-components-panel-border bg-components-panel-bg"
        style={{ width: taskListWidth }}
      >
        <div className="border-b border-divider-subtle px-4 py-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-text-primary">
                {t('detectionTasks.title.withTotal', { ns: 'dataset', total: taskListData?.total ?? 0 })}
              </h2>
            </div>
            {selectedTaskIds.size > 0 && (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="primary"
                  size="small"
                  onClick={() => setSelectedTaskIds(new Set())}
                >
                  {t('operation.cancel', { ns: 'common' })}
                </Button>
                <Button
                  variant="secondary"
                  size="small"
                  onClick={handleBatchDelete}
                  disabled={true}
                >
                  {t('operation.delete', { ns: 'common' })}
                  (
                  {selectedTaskIds.size}
                  )
                </Button>
              </div>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium text-text-tertiary">
                {t('sensitiveDetection.columnTaskName', { ns: 'datasetDocuments' })}
              </label>
              <Input
                value={filterName}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFilterName(e.target.value)}
                placeholder={t('sensitiveDetection.searchTaskName', { ns: 'datasetDocuments' })}
                className="h-7 w-40 text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium text-text-tertiary">
                {t('sensitiveDetection.filterDateFrom', { ns: 'datasetDocuments' })}
              </label>
              <input
                type="date"
                value={filterDateFrom}
                onChange={e => setFilterDateFrom(e.target.value)}
                className="flex h-7 w-32 items-center rounded-md border border-components-input-border-active bg-components-input-bg-active px-2 text-xs text-text-primary outline-none placeholder:text-text-quaternary"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[10px] font-medium text-text-tertiary">
                {t('sensitiveDetection.filterDateTo', { ns: 'datasetDocuments' })}
              </label>
              <input
                type="date"
                value={filterDateTo}
                onChange={e => setFilterDateTo(e.target.value)}
                className="flex h-7 w-32 items-center rounded-md border border-components-input-border-active bg-components-input-bg-active px-2 text-xs text-text-primary outline-none placeholder:text-text-quaternary"
              />
            </div>
            <Button variant="primary" size="small" className="w-auto px-3" onClick={handleApplyFilters}>
              {t('operation.search', { ns: 'common' })}
            </Button>
            {(filterName || filterDateFrom || filterDateTo) && (
              <Button variant="primary" size="small" className="w-auto px-3" onClick={handleClearFilters}>
                {t('operation.reset', { ns: 'common' })}
              </Button>
            )}
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {taskList.length === 0
            ? (
                <div className="p-4 text-center text-xs text-text-tertiary">
                  {t('sensitiveDetection.noTasks', { ns: 'datasetDocuments' })}
                </div>
              )
            : (
                <>
                  <div
                    className={`dt-scroll min-h-0 flex-1 overflow-auto ${taskListHover ? 'dt-scroll-hover' : ''}`}
                    onMouseEnter={() => setTaskListHover(true)}
                    onMouseLeave={() => setTaskListHover(false)}
                  >
                    <table className="w-full min-w-[992px] border-collapse border-0 text-sm">
                      <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
                        <tr>
                          <td className="w-6 px-2">
                            <div className="flex items-center" onClick={e => e.stopPropagation()}>
                              <Checkbox
                                className="mr-2 shrink-0"
                                checked={allNonRunningSelected}
                                onCheckedChange={checked => handleToggleSelectAll(!!checked)}
                                aria-label={t('operation.selectAll', { ns: 'common' })}
                              />
                            </div>
                          </td>
                          <td className="w-8">#</td>
                          <td>
                            {t('sensitiveDetection.columnTaskName', { ns: 'datasetDocuments' })}
                          </td>
                          <td className="w-24">
                            {t('sensitiveDetection.columnStatus', { ns: 'datasetDocuments' })}
                          </td>
                          <td className="w-14">
                            {t('sensitiveDetection.columnProgress', { ns: 'datasetDocuments' })}
                          </td>
                          <td className="w-12">
                            {t('sensitiveDetection.columnMode', { ns: 'datasetDocuments' })}
                          </td>
                          <td className="w-16">{t('detectionTasks.col.tokens', { ns: 'dataset' })}</td>
                          <td className="w-20">{t('detectionTasks.col.startedAt', { ns: 'dataset' })}</td>
                          <td className="w-20">{t('detectionTasks.col.completedAt', { ns: 'dataset' })}</td>
                          <td className="w-16">{t('detectionTasks.col.durationSec', { ns: 'dataset' })}</td>
                          <td className="w-24">{t('detectionTasks.col.rate', { ns: 'dataset' })}</td>
                        </tr>
                      </thead>
                      <tbody className="text-text-secondary">
                        {taskList.map((task, index) => {
                          const isChecked = selectedTaskIds.has(task.id)
                          const isRunning = task.status === 'running'
                          const startedAt = task.started_at ? new Date(task.started_at) : null
                          const completedAt = task.completed_at ? new Date(task.completed_at) : null
                          const processingStartedAt = task.processing_started_at ? new Date(task.processing_started_at) : null
                          const elapsedSec = startedAt && completedAt
                            ? Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
                            : startedAt && task.status === 'running'
                              ? Math.max(0, Math.round((Date.now() - startedAt.getTime()) / 1000))
                              : null
                          // 左栏任务列表：生成速率列（completion_tokens / sum per-call latency)
                          let taskRateText: string = '-'
                          const isRaner = String(task.mode) === '1'
                          if (isRaner) {
                            taskRateText = t('detectionTasks.rate.na.raner', { ns: 'dataset' })
                          }
                          else if (task.status === 'running') {
                            // 左表不轮询，无瞬时速度；已进入 processing 阶段有 started 但未结束时提示进行中
                            taskRateText = processingStartedAt
                              ? t('detectionTasks.rate.running', { ns: 'dataset' })
                              : t('detectionTasks.rate.queuing', { ns: 'dataset' })
                          }
                          else if (task.total_completion_tokens != null && task.total_llm_latency != null && task.total_llm_latency > 0) {
                            taskRateText = Math.round(task.total_completion_tokens / task.total_llm_latency).toLocaleString()
                          }
                          else if (task.total_tokens > 0 && processingStartedAt && completedAt) {
                            // 历史数据缺生成速率聚合，降级用旧口径（加 '*' 标记）
                            const e = Math.max(1, Math.round((completedAt.getTime() - processingStartedAt.getTime()) / 1000))
                            taskRateText = `${Math.round(task.total_tokens / e).toLocaleString()}*`
                          }
                          else if (task.total_tokens > 0 && startedAt && completedAt) {
                            // 历史数据缺 processing_started_at + 生成速率聚合，双重降级
                            const e = Math.max(1, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
                            taskRateText = `${Math.round(task.total_tokens / e).toLocaleString()}*`
                          }
                          return (
                            <tr
                              key={task.id}
                              onClick={() => setSelectedTaskId(task.id)}
                              className={`cursor-pointer border-b border-divider-subtle ${
                                selectedTaskId === task.id
                                  ? 'bg-state-base-hover'
                                  : 'hover:bg-background-default-hover'
                              }`}
                            >
                              <td className="w-6 px-2 py-2">
                                <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                  <Checkbox
                                    className="mr-2 shrink-0"
                                    checked={isChecked}
                                    disabled={isRunning}
                                    onCheckedChange={checked => handleToggleTaskSelection(task.id, !!checked)}
                                    aria-label={t('operation.select', { ns: 'common' })}
                                  />
                                </div>
                              </td>
                              <td className="w-8 px-3 py-2 text-xs text-text-tertiary">{index + 1}</td>
                              <td className="px-3 py-2">
                                <div className="truncate text-text-primary" title={task.name}>
                                  {task.name}
                                </div>
                                {task.current_file_name && task.status === 'running' && (
                                  <div className="truncate text-[10px] text-text-accent">
                                    {task.current_file_name}
                                  </div>
                                )}
                              </td>
                              <td className="w-24 px-3 py-2">
                                {statusBadge(task.status)}
                              </td>
                              <td className="w-14 px-3 py-2 text-xs text-text-tertiary">
                                {task.completed_files}
                                /
                                {task.total_files}
                              </td>
                              <td className="w-12 px-3 py-2 text-xs text-text-tertiary">
                                {getModeLabel(task.mode, t)}
                              </td>
                              <td className="w-16 px-3 py-2 text-xs text-text-tertiary">
                                {task.total_tokens > 0
                                  ? task.total_tokens.toLocaleString()
                                  : '-'}
                              </td>
                              <td className="w-20 px-3 py-2 text-xs text-text-tertiary">
                                {startedAt
                                  ? startedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                  : '-'}
                              </td>
                              <td className="w-20 px-3 py-2 text-xs text-text-tertiary">
                                {completedAt
                                  ? completedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                  : task.status === 'running'
                                    ? t('detectionTasks.rate.running', { ns: 'dataset' })
                                    : '-'}
                              </td>
                              <td className="w-16 px-3 py-2 text-xs text-text-tertiary">
                                {elapsedSec != null
                                  ? elapsedSec.toLocaleString()
                                  : '-'}
                              </td>
                              <td className="w-24 px-3 py-2 text-xs text-text-secondary">
                                {taskRateText}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  {taskListData && taskListData.total > 0 && (
                    <div className="shrink-0 border-t border-divider-subtle px-4 py-2">
                      <PaginationRoot
                        className="justify-center"
                        page={currentPage}
                        totalPages={Math.ceil(taskListData.total / pageSize)}
                        onPageChange={page => setCurrentPage(page)}
                      >
                        <PaginationContent>
                          <PaginationNavigation>
                            <PaginationPrevious aria-label={t('pagination.previous', { ns: 'common' })} />
                            <PaginationPageJump
                              aria-label={t('pagination.editPageNumber', { ns: 'common', page: currentPage, totalPages: Math.ceil(taskListData.total / pageSize) })}
                              inputLabel={t('pagination.pageNumber', { ns: 'common' })}
                            />
                            <PaginationNext aria-label={t('pagination.next', { ns: 'common' })} />
                          </PaginationNavigation>
                          <PaginationPageSize
                            value={pageSize}
                            options={[10, 20, 50]}
                            onValueChange={(size) => {
                              setPageSize(size)
                              setCurrentPage(1)
                            }}
                            label={t('pagination.perPage', { ns: 'common' })}
                            aria-label={t('pagination.perPage', { ns: 'common' })}
                          />
                        </PaginationContent>
                      </PaginationRoot>
                    </div>
                  )}
                </>
              )}
        </div>
      </div>

      {/* Resizable divider */}
      <div
        onMouseDown={handleDragStart}
        className={`group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center ${
          isDragging ? 'bg-text-accent/30' : 'hover:bg-text-accent/20'
        }`}
      >
        <div className={`h-8 w-0.5 rounded-full transition-colors ${
          isDragging ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent'
        }`}
        />
      </div>

      {/* Right panel: task detail */}
      <div className="flex h-full min-w-0 flex-1 flex-col rounded-xl border border-components-panel-border bg-components-panel-bg">
        {!taskDetail
          ? (
              <div className="flex flex-1 items-center justify-center text-sm text-text-tertiary">
                {t('sensitiveDetection.selectTaskHint', { ns: 'datasetDocuments' })}
              </div>
            )
          : (
              <>
                {/* Task header */}
                <div className="flex items-start justify-between border-b border-divider-subtle px-6 py-4">
                  <div>
                    <h2 className="text-base font-semibold text-text-primary">
                      {t('detectionTasks.detail.title', { ns: 'dataset', taskName: taskDetail.name })}
                    </h2>
                    {taskDetail.description && (
                      <p className="mt-1 text-xs text-text-tertiary">
                        {taskDetail.description}
                      </p>
                    )}
                    <div className="mt-2 flex items-center gap-3 text-xs text-text-tertiary">
                      {statusBadge(taskDetail.status)}
                      <span>
                        {t('detectionTasks.detail.fileProgress', {
                          ns: 'dataset',
                          progress: `${taskDetail.completed_files}/${taskDetail.total_files}`,
                        })}
                      </span>
                      <span>
                        {t('detectionTasks.detail.failedFiles', { ns: 'dataset', failed: taskDetail.failed_files })}
                      </span>
                      <span>
                        {t('detectionTasks.detail.mode', { ns: 'dataset', mode: getModeLabel(taskDetail.mode, t) })}
                      </span>
                      {taskDetail.total_tokens > 0 && (
                        <span>
                          {t('detectionTasks.detail.tokens', {
                            ns: 'dataset',
                            tokens: taskDetail.total_tokens.toLocaleString(),
                          })}
                        </span>
                      )}
                      {taskDetail.started_at && (
                        <span>
                          {t('detectionTasks.detail.startedAt', {
                            ns: 'dataset',
                            time: new Date(taskDetail.started_at).toLocaleString('zh-CN'),
                          })}
                        </span>
                      )}
                      {taskDetail.completed_at && (
                        <span>
                          {t('detectionTasks.detail.completedAt', {
                            ns: 'dataset',
                            time: new Date(taskDetail.completed_at).toLocaleString('zh-CN'),
                          })}
                        </span>
                      )}
                      {/* rate: running → instant tok/s / queuing; completed → avg tok/s using processing_started_at to skip queuing */}
                      <TaskRate taskDetail={taskDetail} instantRate={instantRate} t={t} />
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {taskDetail.status === 'running'
                      ? (
                          <Button
                            variant="secondary"
                            size="small"
                            onClick={handleStopTask}
                          >
                            {t('sensitiveDetection.stopTask', { ns: 'datasetDocuments' })}
                          </Button>
                        )
                      : (taskDetail.status === 'pending' || taskDetail.status === 'failed' || taskDetail.status === 'interrupted') && (
                          <Button
                            variant="primary"
                            size="small"
                            onClick={handleRunTask}
                            loading={isRunning}
                            disabled={isRunning}
                          >
                            {t('sensitiveDetection.batchDetect', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
                  </div>
                </div>

                {/* Progress section */}
                {taskDetail.status === 'running' && (
                  <div className="border-b border-divider-subtle px-6 py-4">
                    <div className="space-y-2">
                      <div>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>
                            {t('sensitiveDetection.progressFile', { ns: 'datasetDocuments' })}
                            :
                            {' '}
                            {taskDetail.current_file_index + 1}
                            /
                            {taskDetail.total_files}
                          </span>
                          <span>
                            {Math.round((taskDetail.current_file_index / Math.max(taskDetail.total_files, 1)) * 100)}
                            %
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                          <div
                            className="h-full rounded-full bg-util-colors-blue-blue-500 transition-all duration-300"
                            style={{ width: `${Math.round((taskDetail.current_file_index / Math.max(taskDetail.total_files, 1)) * 100)}%` }}
                          />
                        </div>
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>
                            {t('sensitiveDetection.progressEmbedding', { ns: 'datasetDocuments' })}
                            {' '}
                            {!embeddingProgress.isEmbeddingCompleted && taskDetail?.current_file_indexing_status
                              ? (
                                  <span className="text-text-accent">
                                    (
                                    {getIndexingStatusLabel(t, taskDetail.current_file_indexing_status)}
                                    )
                                  </span>
                                )
                              : null}
                            :
                            {' '}
                            {embeddingProgress.completedSegments}
                            /
                            {taskDetail?.current_file_total_segments ?? 0}
                          </span>
                          <span>
                            {embeddingProgress.progressPercent}
                            %
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${embeddingProgress.isEmbeddingCompleted ? 'bg-util-colors-green-green-500' : 'bg-util-colors-orange-orange-500'}`}
                            style={{ width: `${embeddingProgress.progressPercent}%` }}
                          />
                        </div>
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>
                            {t('sensitiveDetection.progressChunk', { ns: 'datasetDocuments' })}
                            :
                            {' '}
                            {taskDetail.current_chunk_index}
                            /
                            {taskDetail.current_chunk_total}
                          </span>
                        </div>
                        <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                          <div
                            className="h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300"
                            style={{ width: `${Math.round((taskDetail.current_chunk_index / Math.max(taskDetail.current_chunk_total, 1)) * 100)}%` }}
                          />
                        </div>
                      </div>
                      {taskDetail.current_file_name && (
                        <div className="text-xs text-text-secondary">
                          {t('sensitiveDetection.currentFile', { ns: 'datasetDocuments' })}
                          :
                          {' '}
                          <span className="text-text-primary">{taskDetail.current_file_name}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* File list */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div
                    className={`dt-scroll flex-1 overflow-auto px-6 py-4 ${fileListHover ? 'dt-scroll-hover' : ''}`}
                    onMouseEnter={() => setFileListHover(true)}
                    onMouseLeave={() => setFileListHover(false)}
                  >
                    <div className="mb-3 text-sm font-medium text-text-primary">
                      {t('detectionTasks.fileList.title.withCount', {
                        ns: 'dataset',
                        count: filePagination?.total ?? taskFiles.length,
                      })}
                    </div>
                    {taskFiles.length === 0
                      ? (
                          <div className="text-xs text-text-tertiary">
                            {t('sensitiveDetection.noFiles', { ns: 'datasetDocuments' })}
                          </div>
                        )
                      : (
                          <table className="w-full max-w-full min-w-[1392px] border-collapse border-0 text-sm">
                            <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
                              <tr>
                                <td className="w-10">#</td>
                                <td>
                                  {t('sensitiveDetection.columnFileName', { ns: 'datasetDocuments' })}
                                </td>
                                <td className="w-24">
                                  {t('sensitiveDetection.columnFileSize', { ns: 'datasetDocuments' })}
                                </td>
                                <td className="w-20">
                                  {t('sensitiveDetection.columnCharCount', { ns: 'datasetDocuments' })}
                                </td>
                                <td className="w-24">
                                  {t('sensitiveDetection.columnStatus', { ns: 'datasetDocuments' })}
                                </td>
                                <td className="w-24">
                                  {t('detectionTasks.fileList.col.tokens', { ns: 'dataset' })}
                                </td>
                                <td className="w-24">
                                  {t('detectionTasks.fileList.col.startedAt', { ns: 'dataset' })}
                                </td>
                                <td className="w-24">
                                  {t('detectionTasks.fileList.col.completedAt', { ns: 'dataset' })}
                                </td>
                                <td className="w-20">
                                  {t('detectionTasks.fileList.col.durationSec', { ns: 'dataset' })}
                                </td>
                                <td className="w-24">
                                  {t('detectionTasks.fileList.col.rate', { ns: 'dataset' })}
                                </td>
                                <td className="w-24" title={t('detectionTasks.fileList.col.generationRateHint', { ns: 'dataset' })}>
                                  {t('detectionTasks.fileList.col.generationRate', { ns: 'dataset' })}
                                </td>
                                <td className="w-28">
                                  {t('sensitiveDetection.columnError', { ns: 'datasetDocuments' })}
                                </td>
                                <td className="w-16">
                                  {t('list.table.header.action', { ns: 'datasetDocuments' })}
                                </td>
                              </tr>
                            </thead>
                            <tbody className="text-text-secondary">
                              {taskFiles.map((file, index) => {
                                const startedAt = file.started_at ? new Date(file.started_at) : null
                                const completedAt = file.completed_at ? new Date(file.completed_at) : null
                                const elapsedSec = startedAt && completedAt
                                  ? Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
                                  : startedAt && file.status === 'running'
                                    ? Math.max(0, Math.round((Date.now() - startedAt.getTime()) / 1000))
                                    : null
                                // 文件级速度：完成时 = total_tokens / max(elapsed,1)；RaNER 模式 = N/A；进行中 = 进行中；否则 -
                                let fileRateText: string = '—'
                                const fIsRaner = String(taskDetail?.mode) === '1'
                                if (fIsRaner) {
                                  fileRateText = t('detectionTasks.rate.na.raner', { ns: 'dataset' })
                                }
                                else if (file.total_tokens && file.total_tokens > 0 && startedAt && completedAt) {
                                  const fE = Math.max(1, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
                                  fileRateText = Math.round(file.total_tokens / fE).toLocaleString()
                                }
                                else if (file.status === 'running') {
                                  fileRateText = t('detectionTasks.rate.running', { ns: 'dataset' })
                                }
                                else if (!file.total_tokens) {
                                  fileRateText = '—'
                                }
                                return (
                                  <tr
                                    key={file.id}
                                    className="h-8 border-b border-divider-subtle hover:bg-background-default-hover"
                                  >
                                    <td className="text-left align-middle text-xs text-text-tertiary">
                                      <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                        <span className="mr-2 shrink-0">{index + 1}</span>
                                      </div>
                                    </td>
                                    <td>
                                      <div className="mr-6 flex max-w-[460px] items-center">
                                        <span
                                          className="grow cursor-pointer truncate text-sm text-text-primary hover:text-text-accent hover:underline"
                                          title={file.file_name}
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            if (file.document_id)
                                              handleViewDocument(file.document_id)
                                          }}
                                        >
                                          {file.file_name}
                                        </span>
                                      </div>
                                    </td>
                                    <td className="w-24 px-3 py-2 text-xs text-text-tertiary">
                                      {file.file_size != null
                                        ? `${(file.file_size / 1024).toFixed(1)} KB`
                                        : '-'}
                                    </td>
                                    <td className="w-20 px-3 py-2 text-xs text-text-tertiary">
                                      {file.char_count != null && file.char_count > 0
                                        ? file.char_count
                                        : '-'}
                                    </td>
                                    <td className="w-24 px-3 py-2 text-left">
                                      <div className="flex items-center">
                                        {fileStatusIcon(file.status)}
                                      </div>
                                    </td>
                                    <td className="w-24 px-3 py-2 text-xs text-text-tertiary">
                                      {file.total_tokens > 0
                                        ? file.total_tokens.toLocaleString()
                                        : '-'}
                                    </td>
                                    <td className="w-24 px-3 py-2 text-xs text-text-tertiary">
                                      {startedAt
                                        ? startedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                        : '-'}
                                    </td>
                                    <td className="w-24 px-3 py-2 text-xs text-text-tertiary">
                                      {completedAt
                                        ? completedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                        : file.status === 'running'
                                          ? t('detectionTasks.rate.running', { ns: 'dataset' })
                                          : '-'}
                                    </td>
                                    <td className="w-20 px-3 py-2 text-xs text-text-tertiary">
                                      {elapsedSec != null
                                        ? elapsedSec.toLocaleString()
                                        : '-'}
                                    </td>
                                    <td className="w-24 px-3 py-2 text-xs text-text-secondary">
                                      {fileRateText}
                                    </td>
                                    <td className="w-24 px-3 py-2 text-xs text-text-secondary" title={t('detectionTasks.fileList.col.generationRateHint', { ns: 'dataset' })}>
                                      {file.generation_rate != null
                                        ? `${file.generation_rate} tok/s`
                                        : '-'}
                                    </td>
                                    <td className="w-28 truncate px-3 py-2 text-xs text-text-destructive" title={file.error_message ?? ''}>
                                      {file.error_message || '-'}
                                    </td>
                                    <td>
                                      {file.document_id && (
                                        <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            aria-label={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                                            className="h-6 w-6 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover"
                                            onClick={() => handleViewDocument(file.document_id!)}
                                          >
                                            <span className="i-ri-more-fill inline-block size-4 align-middle text-components-button-secondary-text" />
                                          </button>
                                        </div>
                                      )}
                                    </td>
                                  </tr>
                                )
                              })}
                            </tbody>
                          </table>
                        )}
                  </div>
                  {filePagination && filePagination.total > 0 && (
                    <div className="shrink-0 border-t border-divider-subtle px-6 py-2">
                      <PaginationRoot
                        className="justify-center"
                        page={filePage}
                        totalPages={Math.ceil(filePagination.total / filePageSize)}
                        onPageChange={page => setFilePage(page)}
                      >
                        <PaginationContent>
                          <PaginationNavigation>
                            <PaginationPrevious aria-label={t('pagination.previous', { ns: 'common' })} />
                            <PaginationPageJump
                              aria-label={t('pagination.editPageNumber', { ns: 'common', page: filePage, totalPages: Math.ceil(filePagination.total / filePageSize) })}
                              inputLabel={t('pagination.pageNumber', { ns: 'common' })}
                            />
                            <PaginationNext aria-label={t('pagination.next', { ns: 'common' })} />
                          </PaginationNavigation>
                          <PaginationPageSize
                            value={filePageSize}
                            options={[10, 20, 50]}
                            onValueChange={(size) => {
                              setFilePageSize(size)
                              setFilePage(1)
                            }}
                            label={t('pagination.perPage', { ns: 'common' })}
                            aria-label={t('pagination.perPage', { ns: 'common' })}
                          />
                        </PaginationContent>
                      </PaginationRoot>
                    </div>
                  )}
                </div>
              </>
            )}
      </div>
    </div>
  )
}

export default DetectionTasks
