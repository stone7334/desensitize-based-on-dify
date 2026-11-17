'use client'
import type { FC } from 'react'
import type { GbLevel } from '@/service/knowledge/file-grading'
import type { FolderNode } from '@/service/knowledge/file-manager'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectItemText, SelectTrigger } from '@langgenius/dify-ui/select'
import { toast } from '@langgenius/dify-ui/toast'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import FileTypeIcon from '@/app/components/base/file-uploader/file-type-icon'
import { FileAppearanceTypeEnum } from '@/app/components/base/file-uploader/types'
import FloatRightContainer from '@/app/components/base/float-right-container'
import Loading from '@/app/components/base/loading'
import FolderTree from '@/app/components/datasets/file-manager/folder-tree'
import useBreakpoints, { MediaType } from '@/hooks/use-breakpoints'
import { useRouter } from '@/next/navigation'
import { GB_LEVELS, gradeFileRecords, listFileGradingRecords } from '@/service/knowledge/file-grading'
import { fetchFolderTree, filterFolderTree, RESTRICTED_SYSTEM_FOLDER_KINDS } from '@/service/knowledge/file-manager'
import { buildGbtTraceUrl } from './gbt/trace-url'
import GradeStamp from './grade-stamp'

// Badge palette for the GB/T levels (1级 highest risk … 4级 no identifier).
const GB_LEVEL_BADGE: Record<GbLevel, { bg: string, text: string, dot: string }> = {
  1: { bg: 'bg-red-50', text: 'text-red-600', dot: 'bg-red-500' },
  2: { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
  3: { bg: 'bg-green-50', text: 'text-green-600', dot: 'bg-green-500' },
  4: { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
}

// Top-5 type bars use a single accent color (PL coloring removed).
const TOP_TYPE_BAR_COLOR = '#3b82f6'

const GRADE_FILTER_ALL = 'ALL'
const PAGE_SIZE = 20

// Left folder tree panel: resizable and remembered per browser.
const RESIZE_STORAGE_KEY = 'file-grading-left-panel-width'
const DEFAULT_LEFT_WIDTH = 260
const MIN_LEFT_WIDTH = 180
const MIN_RIGHT_WIDTH = 320

// Queue table file-type icons — same mapping as the batch detection file list.
const EXT_TO_FILE_TYPE: Record<string, FileAppearanceTypeEnum> = {
  pdf: FileAppearanceTypeEnum.pdf,
  docx: FileAppearanceTypeEnum.word,
  doc: FileAppearanceTypeEnum.word,
  txt: FileAppearanceTypeEnum.document,
  md: FileAppearanceTypeEnum.markdown,
  xlsx: FileAppearanceTypeEnum.excel,
  xls: FileAppearanceTypeEnum.excel,
  csv: FileAppearanceTypeEnum.excel,
}

const fileExt = (name: string): string => {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : ''
}

// Right column split: file queue (top) vs. grading ID card (bottom).
const QUEUE_RATIO_STORAGE_KEY = 'file-grading-queue-ratio'
const DEFAULT_QUEUE_RATIO = 40
const MIN_QUEUE_RATIO = 20
const MAX_QUEUE_RATIO = 80

// Remember the folder picked on this page, per dataset.
const folderStorageKey = (datasetId: string) => `file-grading-folder-${datasetId}`

// 未定级行由后端生成的合成 id（file:<file_id>），批量定级时需还原成文件 id。
const FILE_ROW_PREFIX = 'file:'

// 返回从根到目标目录的 id 路径；目录不在树中时返回 null。
const findFolderPath = (nodes: FolderNode[], id: string, trail: string[] = []): string[] | null => {
  for (const node of nodes) {
    const path = [...trail, node.id]
    if (node.id === id)
      return path
    const found = findFolderPath(node.children, id, path)
    if (found)
      return found
  }
  return null
}

const formatTime = (v: string | null): string => (v ? dayjs(v).format('MM-DD HH:mm') : '-')

const GradeBadge: FC<{ level: GbLevel, label: string }> = ({ level, label }) => (
  <span
    className={cn(
      'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 system-xs-regular whitespace-nowrap',
      GB_LEVEL_BADGE[level].bg,
      GB_LEVEL_BADGE[level].text,
    )}
  >
    <span className={cn('h-1.5 w-1.5 rounded-full', GB_LEVEL_BADGE[level].dot)} />
    {label}
  </span>
)

const FileGradingCenter: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const media = useBreakpoints()
  const isMobile = media === MediaType.mobile

  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [gbLevel, setGbLevel] = useState<GbLevel | ''>('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // 当前选中的目录；null = 尚未确定（目录树加载后恢复上次选择，否则落到第一个目录）。
  const [folderId, setFolderId] = useState<string | null>(() => {
    if (typeof window === 'undefined')
      return null
    return localStorage.getItem(folderStorageKey(datasetId))
  })
  // 右侧信息侧栏默认收起（与批次/脱敏页一致）。
  const [showSidebar, setShowSidebar] = useState(false)
  // 表格多选框：记录 id 集合。
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())

  const queryClient = useQueryClient()

  const gradeMutation = useMutation({
    mutationFn: (ids: string[]) => {
      const recordIds: string[] = []
      const fileIds: string[] = []
      ids.forEach((id) => {
        if (id.startsWith(FILE_ROW_PREFIX))
          fileIds.push(id.slice(FILE_ROW_PREFIX.length))
        else
          recordIds.push(id)
      })
      return gradeFileRecords(datasetId, recordIds, fileIds)
    },
    onSuccess: (res) => {
      toast.success(t('center.gradeRecordsDone', { graded: res.graded, total: res.total, ns: 'fileGrading' }))
      setSelectedIds(new Set())
      queryClient.invalidateQueries({ queryKey: ['file-grading-records'] })
    },
    onError: () => {
      toast.error(t('center.gradeRecordsFailed', { ns: 'fileGrading' }))
    },
  })

  // Debounce the search keyword.
  useEffect(() => {
    const timer = setTimeout(() => setKeyword(keywordInput.trim()), 400)
    return () => clearTimeout(timer)
  }, [keywordInput])

  // ---- Document library folder tree (01 敏感文档 only, read-only) ----
  const EXPANDED_STORAGE_KEY = `file-grading-expanded-${datasetId}`
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(EXPANDED_STORAGE_KEY)
      if (saved) {
        try {
          return new Set(JSON.parse(saved) as string[])
        }
        catch {
          // ignore corrupt data
        }
      }
    }
    return new Set()
  })
  const seededExpandRef = useRef(false)

  const toggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id))
        next.delete(id)
      else
        next.add(id)
      return next
    })
  }, [])

  useEffect(() => {
    if (typeof window !== 'undefined')
      localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify([...expandedIds]))
  }, [expandedIds, EXPANDED_STORAGE_KEY])

  const { data: treeRes, isFetching: isTreeFetching, refetch: refetchTree } = useQuery({
    queryKey: ['fileManagerTree', datasetId],
    queryFn: () => fetchFolderTree(datasetId),
    staleTime: 30_000,
  })
  const rawTree = useMemo(() => treeRes?.tree ?? [], [treeRes])
  // 只有 01 敏感文档（用户库）参与定级工作台，02/03 系统库由流水线维护。
  const tree = useMemo(() => filterFolderTree(rawTree, RESTRICTED_SYSTEM_FOLDER_KINDS), [rawTree])

  // 目录树就绪后恢复上次选中的目录；无历史记录或目录已被删除时落到树的第一个目录。
  const seededFolderRef = useRef(false)
  useEffect(() => {
    if (seededFolderRef.current || tree.length === 0)
      return
    seededFolderRef.current = true
    const restoredPath = folderId ? findFolderPath(tree, folderId) : null
    if (restoredPath) {
      // eslint-disable-next-line react/set-state-in-effect -- 展开到上次选中的目录
      setExpandedIds(prev => new Set([...prev, ...restoredPath]))
      return
    }
    const fallbackId = tree[0]?.id ?? null
    if (fallbackId) {
      // eslint-disable-next-line react/set-state-in-effect -- 首次加载默认落到第一个目录
      setFolderId(fallbackId)
      localStorage.setItem(folderStorageKey(datasetId), fallbackId)
    }
  }, [tree, folderId, datasetId])

  // 首次拿到目录树时默认展开一级目录，避免用户看不到子目录。
  useEffect(() => {
    if (seededExpandRef.current || tree.length === 0)
      return
    seededExpandRef.current = true
    if (expandedIds.size === 0)
      // eslint-disable-next-line react/set-state-in-effect -- 首次加载默认展开一级目录
      setExpandedIds(new Set(tree.map(node => node.id)))
  }, [tree, expandedIds.size])

  const handleSelectFolder = useCallback((id: string | null) => {
    setFolderId(id)
    if (typeof window !== 'undefined' && id)
      localStorage.setItem(folderStorageKey(datasetId), id)
    setKeywordInput('')
    setKeyword('')
  }, [datasetId])

  // ---- Left panel resize ----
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

  // ---- Right column split: queue height vs. grading ID card ----
  const rightColumnRef = useRef<HTMLDivElement>(null)
  const [queueRatio, setQueueRatio] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(QUEUE_RATIO_STORAGE_KEY)
      if (saved) {
        const parsed = Number.parseFloat(saved)
        if (Number.isFinite(parsed))
          return Math.min(Math.max(parsed, MIN_QUEUE_RATIO), MAX_QUEUE_RATIO)
      }
    }
    return DEFAULT_QUEUE_RATIO
  })
  const queueRatioRef = useRef(queueRatio)
  const isVerticalDraggingRef = useRef(false)
  const startYRef = useRef(0)
  const startRatioRef = useRef(0)

  useEffect(() => {
    queueRatioRef.current = queueRatio
  }, [queueRatio])

  const handleQueueResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isVerticalDraggingRef.current = true
    startYRef.current = e.clientY
    startRatioRef.current = queueRatioRef.current
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
  }, [])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isVerticalDraggingRef.current || !rightColumnRef.current)
        return
      const height = rightColumnRef.current.offsetHeight
      if (height <= 0)
        return
      const ratio = startRatioRef.current + ((e.clientY - startYRef.current) / height) * 100
      setQueueRatio(Math.min(Math.max(ratio, MIN_QUEUE_RATIO), MAX_QUEUE_RATIO))
    }

    const handleMouseUp = () => {
      if (!isVerticalDraggingRef.current)
        return
      isVerticalDraggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      localStorage.setItem(QUEUE_RATIO_STORAGE_KEY, String(queueRatioRef.current))
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  // ---- Grading records (分页样式与「文档敏感信息脱敏」页一致：0-based 页码 + Pagination 组件) ----
  const [currPage, setCurrPage] = useState(0)
  const [limit, setLimit] = useState(PAGE_SIZE)

  const { data: recordsData, isLoading: recordsLoading } = useQuery({
    queryKey: ['file-grading-records', datasetId, gbLevel, keyword, folderId, currPage, limit],
    queryFn: () => listFileGradingRecords(datasetId, {
      page: currPage + 1,
      limit,
      gbLevel: gbLevel || undefined,
      keyword: keyword || undefined,
      folderId: folderId || undefined,
    }),
    // 目录未确定前不请求，避免先按"全部目录"取一次再切换。
    enabled: folderId !== null,
  })

  const records = useMemo(() => recordsData?.data ?? [], [recordsData])
  const recordsTotal = recordsData?.total ?? 0

  const handlePageChange = useCallback((page: number) => setCurrPage(page), [])
  const handleLimitChange = useCallback((newLimit: number) => {
    setLimit(newLimit)
    setCurrPage(0)
  }, [])

  // Selection falls back to the first record when the current one is not in
  // the (filtered) list — no effect needed.
  const selectedRecord = records.find(r => r.id === selectedId) ?? records[0] ?? null
  const selectedIdResolved = selectedRecord?.id ?? null

  // ---- Multi-select helpers ----
  // 未定级文件也可以勾选，批量定级时按文件 id 处理。
  const visibleRecordIds = useMemo(() => records.map(r => r.id), [records])
  const allSelected = visibleRecordIds.length > 0 && visibleRecordIds.every(id => selectedIds.has(id))

  const handleToggleSelectAll = useCallback((checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked)
        visibleRecordIds.forEach(id => next.add(id))
      else
        visibleRecordIds.forEach(id => next.delete(id))
      return next
    })
  }, [visibleRecordIds])

  const handleToggleSelectOne = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked)
        next.add(id)
      else
        next.delete(id)
      return next
    })
  }, [])

  // 切换筛选 / 目录时清空多选并回到第一页，避免跨筛选条件误定级。
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- 筛选条件变化时重置派生选择状态
    setSelectedIds(new Set())
    // eslint-disable-next-line react/set-state-in-effect -- 筛选条件变化时回到第一页
    setCurrPage(0)
  }, [gbLevel, keyword, folderId])

  const gbLevelLabel = (level: GbLevel): string => t(`gbLevel.${level}`, { ns: 'fileGrading' })

  const topTypes = useMemo(
    () => [...(selectedRecord?.type_distribution ?? [])].sort((a, b) => b.count - a.count).slice(0, 5),
    [selectedRecord],
  )
  const topTypeMax = topTypes[0]?.count ?? 0

  // 与「开始定级」共用同一定级逻辑：已定级按记录 id，未定级按文件 id。
  const handleGradeSelectedRecord = () => {
    if (selectedRecord)
      gradeMutation.mutate([selectedRecord.id])
  }

  const handleOpenTraceInNewTab = () => {
    if (selectedRecord?.graded)
      window.open(buildGbtTraceUrl(selectedRecord, datasetId, selectedRecord.id), '_blank', 'noopener,noreferrer')
  }

  // 「报告预览」改为跳转应用内详细报告页（GB/T 定级过程报告）。
  const handleOpenDetailReport = () => {
    if (selectedRecord?.graded)
      router.push(`/datasets/${datasetId}/fileGradingFiles/gbt?recordId=${selectedRecord.id}`)
  }

  return (
    <div className="flex h-full flex-col bg-background-default-subtle">
      {/* Header: title left, all function buttons in one row at the top right */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-divider-subtle px-6 py-4">
        <div className="min-w-0">
          <h1 className="system-xl-semibold text-text-primary">
            {t('center.title', { ns: 'fileGrading' })}
          </h1>
          <p className="mt-0.5 truncate system-sm-regular text-text-tertiary">
            {t('center.subtitle', { ns: 'fileGrading' })}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            variant="primary"
            disabled
            title="暂不可用，定级已迁移至 GB/T 口径（一键全库定级 / 选中定级）"
          >
            {t('center.gradeAll', { ns: 'fileGrading' })}
          </Button>
          <Button
            variant="primary"
            disabled={!selectedRecord || gradeMutation.isPending}
            onClick={handleGradeSelectedRecord}
          >
            {t('center.gbtReport', { ns: 'fileGrading' })}
          </Button>
          <Button
            variant="secondary"
            disabled={!selectedRecord?.graded}
            onClick={handleOpenDetailReport}
          >
            {t('center.reportPreview', { ns: 'fileGrading' })}
          </Button>
          <Button
            variant="primary"
            disabled
            title="暂不可用，请从「敏感信息检测」菜单发起检测任务"
          >
            {t('center.recheck', { ns: 'fileGrading' })}
          </Button>
          <button
            type="button"
            aria-label={showSidebar ? t('operation.close', { ns: 'common' }) : t('operation.view', { ns: 'common' })}
            aria-pressed={showSidebar}
            onClick={() => setShowSidebar(v => !v)}
            className="cursor-pointer rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg p-2 shadow-xs shadow-shadow-shadow-3 hover:border-components-button-secondary-border-hover hover:bg-components-button-secondary-bg-hover"
          >
            {showSidebar
              ? <span className="i-ri-layout-left-2-line size-4 text-components-button-secondary-text" aria-hidden="true" />
              : <span className="i-ri-layout-right-2-line size-4 text-components-button-secondary-text" aria-hidden="true" />}
          </button>
        </div>
      </div>

      {/* Body: folder tree | (file queue / grading ID card) | collapsible sidebar */}
      <div className="flex h-0 grow flex-row px-4 pt-3 pb-3">
        <div className="flex min-h-0 min-w-0 grow flex-col pr-3">
          <div
            ref={containerRef}
            className={cn(
              'flex h-full min-h-0 grow gap-1 rounded-xl bg-background-default-subtle',
              isDraggingRef.current && 'cursor-col-resize select-none',
            )}
          >
            {/* Left: document library folder tree */}
            <div
              className="flex h-full shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg"
              style={{ width: `${leftWidth}px` }}
            >
              {isTreeFetching && tree.length === 0
                ? (
                    <div className="flex h-full items-center justify-center">
                      <Loading type="area" />
                    </div>
                  )
                : (
                    <FolderTree
                      datasetId={datasetId}
                      tree={tree}
                      selectedFolderId={folderId}
                      expandedIds={expandedIds}
                      onToggleExpand={toggleExpand}
                      onSelect={handleSelectFolder}
                      onRefresh={() => {
                        refetchTree()
                      }}
                      readOnly
                    />
                  )}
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

            {/* Right column: queue on top, grading ID card below */}
            <div ref={rightColumnRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-1">
              {/* Upper: file queue */}
              <div
                className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg"
                style={{ height: `${queueRatio}%` }}
              >
                <div className="shrink-0 border-b border-divider-subtle p-2">
                  <div className="flex items-center gap-2">
                    <div className="relative w-28 shrink-0">
                      <span className="pointer-events-none absolute top-1/2 left-2 i-ri-search-line size-3.5 -translate-y-1/2 text-text-tertiary" aria-hidden="true" />
                      <Input
                        size="small"
                        value={keywordInput}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeywordInput(e.target.value)}
                        placeholder={t('center.searchPlaceholder', { ns: 'fileGrading' })}
                        className="pr-6 pl-7"
                      />
                      {keywordInput && (
                        <button
                          type="button"
                          aria-label={t('operation.clear', { ns: 'common' })}
                          className="absolute top-1/2 right-1.5 flex size-3.5 -translate-y-1/2 cursor-pointer items-center justify-center text-text-quaternary hover:text-text-tertiary"
                          onClick={() => setKeywordInput('')}
                        >
                          <span className="i-custom-vender-solid-general-x-circle size-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    <Select
                      value={gbLevel === '' ? GRADE_FILTER_ALL : String(gbLevel)}
                      onValueChange={(value) => {
                        if (value != null)
                          setGbLevel(value === GRADE_FILTER_ALL ? '' : Number(value) as GbLevel)
                      }}
                    >
                      <SelectTrigger
                        size="small"
                        aria-label={t('center.filterAll', { ns: 'fileGrading' })}
                        className="w-[150px] shrink-0"
                      >
                        {gbLevel !== '' ? gbLevelLabel(gbLevel) : t('center.filterAll', { ns: 'fileGrading' })}
                      </SelectTrigger>
                      <SelectContent popupClassName="w-[220px]">
                        <SelectItem value={GRADE_FILTER_ALL}>
                          <SelectItemText>{t('center.filterAll', { ns: 'fileGrading' })}</SelectItemText>
                          <SelectItemIndicator />
                        </SelectItem>
                        {GB_LEVELS.map(level => (
                          <SelectItem key={level} value={String(level)}>
                            <SelectItemText>{gbLevelLabel(level)}</SelectItemText>
                            <SelectItemIndicator />
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {selectedIds.size > 0 && (
                      <Button
                        variant="primary"
                        size="small"
                        disabled={gradeMutation.isPending}
                        onClick={() => gradeMutation.mutate([...selectedIds])}
                      >
                        {gradeMutation.isPending && <span className="i-ri-loader-4-line size-3.5 animate-spin" aria-hidden="true" />}
                        {t('center.gradeRecords', { count: selectedIds.size, ns: 'fileGrading' })}
                      </Button>
                    )}
                  </div>
                </div>

                {/* Queue table: header / row style mirrors the batch detection file list */}
                {recordsLoading
                  ? (
                      <div className="flex h-40 flex-1 items-center justify-center">
                        <Loading type="area" />
                      </div>
                    )
                  : records.length === 0
                    ? (
                        <div className="flex h-full flex-1 flex-col items-center justify-center px-6 text-center">
                          <span className="i-ri-inbox-line size-12 text-text-tertiary" aria-hidden="true" />
                          <p className="mt-3 system-sm-regular text-text-tertiary">
                            {t('center.empty', { ns: 'fileGrading' })}
                          </p>
                        </div>
                      )
                    : (
                        <>
                          <div className="relative flex min-h-0 flex-1 flex-col">
                            {/* Table fills the panel width; columns keep their proportions so every
                                column grows evenly. minWidth keeps horizontal scroll on narrow panels. */}
                            <div className="dt-scroll relative h-0 grow overflow-x-auto">
                              <table className="table-fixed border-collapse border-0 text-sm" style={{ width: '100%', minWidth: '808px' }}>
                                <thead className="sticky top-0 z-10 h-8 border-b border-divider-subtle bg-components-panel-bg text-xs/8 font-medium text-text-tertiary uppercase">
                                  <tr>
                                    <td className="w-8">
                                      <div className="flex items-center justify-center" onClick={e => e.stopPropagation()}>
                                        <Checkbox
                                          className="shrink-0"
                                          checked={allSelected}
                                          onCheckedChange={handleToggleSelectAll}
                                          aria-label={t('operation.selectAll', { ns: 'common' })}
                                        />
                                      </div>
                                    </td>
                                    <td className="w-[50%]">{t('center.columns.fileName', { ns: 'fileGrading' })}</td>
                                    <td className="w-[22%]">{t('center.columns.grade', { ns: 'fileGrading' })}</td>
                                    <td className="w-[9%]">{t('center.columns.entities', { ns: 'fileGrading' })}</td>
                                    <td className="w-[9%]">{t('center.columns.source', { ns: 'fileGrading' })}</td>
                                    <td className="w-[10%] pr-3">{t('center.columns.gradedAt', { ns: 'fileGrading' })}</td>
                                  </tr>
                                </thead>
                                <tbody className="text-text-secondary">
                                  {records.map((record) => {
                                    const active = record.id === selectedIdResolved
                                    const checked = selectedIds.has(record.id)
                                    return (
                                      <tr
                                        key={record.id}
                                        onClick={() => setSelectedId(record.id)}
                                        className={cn(
                                          'h-8 cursor-pointer border-b border-divider-subtle',
                                          active
                                            ? 'bg-[rgba(0,0,0,0.1)]'
                                            : 'hover:bg-[rgba(0,0,0,0.07)]',
                                          checked && 'bg-[rgba(59,130,246,0.08)]',
                                        )}
                                      >
                                        <td className="w-8" onClick={e => e.stopPropagation()}>
                                          <div className="flex items-center justify-center">
                                            <Checkbox
                                              className="shrink-0"
                                              checked={checked}
                                              onCheckedChange={c => handleToggleSelectOne(record.id, !!c)}
                                              aria-label={record.file_name}
                                            />
                                          </div>
                                        </td>
                                        <td>
                                          <div
                                            className="mr-4 flex items-center"
                                            title={record.file_path || record.file_name}
                                          >
                                            <FileTypeIcon
                                              type={EXT_TO_FILE_TYPE[fileExt(record.file_name)] ?? FileAppearanceTypeEnum.document}
                                              size="sm"
                                            />
                                            <span className="grow truncate text-xs">
                                              {record.file_name}
                                            </span>
                                          </div>
                                        </td>
                                        <td>
                                          {record.gb_level != null
                                            ? <GradeBadge level={record.gb_level} label={gbLevelLabel(record.gb_level)} />
                                            : <span className="text-xs text-gray-400">{record.graded ? '-' : t('center.ungraded', { ns: 'fileGrading' })}</span>}
                                        </td>
                                        <td className="text-xs text-text-tertiary">
                                          {record.entity_count}
                                        </td>
                                        <td className="text-xs text-text-tertiary">
                                          {record.data_source === 'masking'
                                            ? (
                                                <span className="inline-flex items-center gap-1 text-green-600">
                                                  <span className="i-ri-shield-check-size-3 text-green-600" />
                                                  {t('center.sourceMasking', { ns: 'fileGrading' })}
                                                </span>
                                              )
                                            : record.data_source === 'detection'
                                              ? (
                                                  <span className="inline-flex items-center gap-1 text-blue-600">
                                                    <span className="i-ri-search-eye-line size-3 text-blue-600" />
                                                    {t('center.sourceDetection', { ns: 'fileGrading' })}
                                                  </span>
                                                )
                                              : <span className="text-gray-400">-</span>}
                                        </td>
                                        <td className="pr-3 text-xs text-text-tertiary">
                                          {formatTime(record.graded_at)}
                                        </td>
                                      </tr>
                                    )
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                          {recordsTotal > 0 && (
                            <Pagination
                              className="shrink-0"
                              page={currPage + 1}
                              totalPages={Math.max(Math.ceil(recordsTotal / limit), 1)}
                              onPageChange={page => handlePageChange(page - 1)}
                              labels={{
                                previous: t('pagination.previous', { ns: 'common' }),
                                next: t('pagination.next', { ns: 'common' }),
                                editPageNumber: (page, totalPages) => t('pagination.editPageNumber', { ns: 'common', page, totalPages }),
                                pageNumberInput: t('pagination.pageNumber', { ns: 'common' }),
                              }}
                              pageSize={{
                                value: limit,
                                options: [10, 20, 50],
                                onValueChange: handleLimitChange,
                                label: t('pagination.perPage', { ns: 'common' }),
                                ariaLabel: t('pagination.perPage', { ns: 'common' }),
                              }}
                            />
                          )}
                        </>
                      )}
              </div>

              {/* Horizontal resize handle between queue and grading ID card */}
              <div
                onMouseDown={handleQueueResizeStart}
                className={`group flex h-1 w-full shrink-0 cursor-row-resize items-center justify-center ${
                  isVerticalDraggingRef.current ? 'bg-text-accent/30' : 'hover:bg-text-accent/20'
                }`}
              >
                <div className={`h-0.5 w-8 rounded-full transition-colors ${
                  isVerticalDraggingRef.current ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent'
                }`}
                />
              </div>

              {/* Lower: grading ID card */}
              <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto rounded-xl border border-divider-intense bg-components-panel-bg p-5">
                {!selectedRecord
                  ? (
                      <div className="flex flex-col items-center justify-center text-center">
                        <span className="i-ri-fingerprint-line size-12 text-text-tertiary" aria-hidden="true" />
                        <p className="mt-3 max-w-[280px] system-sm-regular text-text-tertiary">
                          {t('center.selectPlaceholder', { ns: 'fileGrading' })}
                        </p>
                      </div>
                    )
                  : selectedRecord.gb_level == null
                    ? (
                        <div className="flex w-full max-w-[560px] flex-col items-center rounded-2xl border border-divider-subtle bg-background-default-subtle p-8 text-center shadow-md">
                          <span className="i-ri-file-unknow-line size-12 text-text-tertiary" aria-hidden="true" />
                          <div
                            className="mt-3 max-w-full truncate text-lg font-semibold text-text-primary"
                            title={selectedRecord.file_path || selectedRecord.file_name}
                          >
                            {selectedRecord.file_name}
                          </div>
                          <p className="mt-2 system-sm-regular text-text-tertiary">
                            {t('center.ungradedHint', { ns: 'fileGrading' })}
                          </p>
                        </div>
                      )
                    : (
                        <div className="relative w-full max-w-[560px] rounded-2xl border border-divider-subtle bg-background-default-subtle p-6 shadow-md">
                          <button
                            type="button"
                            onClick={handleOpenTraceInNewTab}
                            title={t('gbt.openInNewTab', { ns: 'fileGrading' })}
                            aria-label={t('gbt.openInNewTab', { ns: 'fileGrading' })}
                            className="absolute top-3 right-3 flex size-7 cursor-pointer items-center justify-center rounded-md border border-divider-subtle bg-components-panel-bg text-text-secondary shadow-sm transition-colors hover:bg-state-base-hover hover:text-text-accent"
                          >
                            <span className="i-ri-external-link-line size-4" aria-hidden="true" />
                          </button>
                          <div className="flex flex-col items-center">
                            <GradeStamp
                              level={selectedRecord.gb_level}
                              arcText={t('center.stampText', { ns: 'fileGrading' })}
                              size={168}
                            />
                            <div
                              className="mt-4 max-w-full truncate text-lg font-semibold text-text-primary"
                              title={selectedRecord.file_path || selectedRecord.file_name}
                            >
                              {selectedRecord.file_name}
                            </div>
                            <div className="mt-1 font-mono text-xs text-text-tertiary">
                              {t('center.reportNo', { ns: 'fileGrading' })}
                              :
                              {' '}
                              {selectedRecord.report_no || '-'}
                            </div>
                          </div>

                          {/* Stats row: 敏感信息总数 only (PL 口径已停用) */}
                          <div className="mt-5">
                            <div className="rounded-lg border border-divider-subtle bg-components-panel-bg p-2.5 text-center">
                              <div className="text-xl font-bold text-text-primary">{selectedRecord.entity_count}</div>
                              <div className="mt-0.5 system-xs-regular text-text-tertiary">{t('center.stats.entities', { ns: 'fileGrading' })}</div>
                            </div>
                          </div>

                          {/* Top 5 sensitive types */}
                          {topTypes.length > 0 && (
                            <div className="mt-5">
                              <div className="mb-2 system-xs-semibold-uppercase text-text-tertiary">
                                {t('center.topTypes', { ns: 'fileGrading' })}
                              </div>
                              <div className="space-y-1.5">
                                {topTypes.map(item => (
                                  <div key={item.type} className="flex items-center gap-2">
                                    <span className="w-28 shrink-0 truncate system-xs-regular text-text-secondary" title={item.type}>
                                      {item.type}
                                    </span>
                                    <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-background-default">
                                      <div
                                        className="h-full rounded-full"
                                        style={{
                                          width: `${topTypeMax > 0 ? Math.max(Math.round(item.count / topTypeMax * 100), 4) : 0}%`,
                                          backgroundColor: TOP_TYPE_BAR_COLOR,
                                        }}
                                      />
                                    </div>
                                    <span className="w-8 shrink-0 text-right system-xs-regular text-text-tertiary">{item.count}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Times */}
                          <div className="mt-5 flex items-center justify-between border-t border-divider-subtle pt-3 system-xs-regular text-text-tertiary">
                            <span>
                              {t('center.detectedAt', { ns: 'fileGrading' })}
                              :
                              {' '}
                              {formatTime(selectedRecord.detected_at)}
                            </span>
                            <span>
                              {t('center.gradedAt', { ns: 'fileGrading' })}
                              :
                              {' '}
                              {formatTime(selectedRecord.graded_at)}
                            </span>
                          </div>
                        </div>
                      )}
              </div>
            </div>
          </div>
        </div>

        {/* Collapsible right sidebar (placeholder for now, closed by default) */}
        <FloatRightContainer
          isOpen={showSidebar}
          onClose={() => setShowSidebar(false)}
          isMobile={isMobile}
        >
          <div className="flex h-full w-[320px] max-w-full shrink-0 flex-col rounded-xl border border-divider-intense bg-components-panel-bg p-4">
            <div className="flex shrink-0 items-center justify-between">
              <span className="system-sm-semibold text-text-secondary">
                {t('center.sidebarTitle', { ns: 'fileGrading' })}
              </span>
              <button
                type="button"
                aria-label={t('operation.close', { ns: 'common' })}
                className="flex size-7 cursor-pointer items-center justify-center rounded-md text-text-tertiary hover:bg-state-base-hover hover:text-text-secondary"
                onClick={() => setShowSidebar(false)}
              >
                <span className="i-ri-close-line size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 text-center">
              <span className="i-ri-side-bar-line size-10 text-text-tertiary" aria-hidden="true" />
              <p className="mt-3 system-sm-regular text-text-tertiary">
                {t('center.sidebarPlaceholder', { ns: 'fileGrading' })}
              </p>
            </div>
          </div>
        </FloatRightContainer>
      </div>
    </div>
  )
}

export default FileGradingCenter
