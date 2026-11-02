'use client'
import type { FC } from 'react'
import type { FileGrade } from '@/service/knowledge/file-grading'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectItemText, SelectTrigger } from '@langgenius/dify-ui/select'
import { toast } from '@langgenius/dify-ui/toast'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
import { FILE_GRADES, gradeAllFiles, listFileGradingRecords } from '@/service/knowledge/file-grading'
import { fetchFolderTree, filterFolderTree, RESTRICTED_SYSTEM_FOLDER_KINDS } from '@/service/knowledge/file-manager'
import { buildGbtTraceUrl } from './gbt/trace-url'
import GradeStamp from './grade-stamp'

// Badge palette mirrors the fileGrading analysis page exactly.
const GRADE_BADGE: Record<FileGrade, { bg: string, text: string, dot: string }> = {
  'PL4': { bg: 'bg-red-50', text: 'text-red-600', dot: 'bg-red-500' },
  'PL3-3': { bg: 'bg-orange-50', text: 'text-orange-600', dot: 'bg-orange-500' },
  'PL3-2': { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
  'PL3-1': { bg: 'bg-blue-50', text: 'text-blue-600', dot: 'bg-blue-500' },
  'PL2': { bg: 'bg-green-50', text: 'text-green-600', dot: 'bg-green-500' },
  'PL1': { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
}

const GRADE_BAR_COLORS: Record<string, string> = {
  PL4: '#dc2626',
  PL3: '#f97316',
  PL2: '#22c55e',
}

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

const formatTime = (v: string | null): string => (v ? dayjs(v).format('MM-DD HH:mm') : '-')

const GradeBadge: FC<{ grade: FileGrade, label: string }> = ({ grade, label }) => (
  <span
    className={cn(
      'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 system-xs-regular whitespace-nowrap',
      GRADE_BADGE[grade].bg,
      GRADE_BADGE[grade].text,
    )}
  >
    <span className={cn('h-1.5 w-1.5 rounded-full', GRADE_BADGE[grade].dot)} />
    {label}
  </span>
)

const FileGradingCenter: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const queryClient = useQueryClient()
  const media = useBreakpoints()
  const isMobile = media === MediaType.mobile

  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [grade, setGrade] = useState<FileGrade | ''>('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // null = 全部目录；否则只显示该目录（含子目录）下的定级记录。
  const [folderId, setFolderId] = useState<string | null>(null)
  // 右侧信息侧栏默认收起（与批次/脱敏页一致）。
  const [showSidebar, setShowSidebar] = useState(false)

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
    setKeywordInput('')
    setKeyword('')
  }, [])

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

  // ---- Grading records ----
  const {
    data: recordsData,
    isLoading: recordsLoading,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useInfiniteQuery({
    queryKey: ['file-grading-records', datasetId, grade, keyword, folderId],
    queryFn: ({ pageParam }) => listFileGradingRecords(datasetId, {
      page: pageParam,
      limit: PAGE_SIZE,
      grade: grade || undefined,
      keyword: keyword || undefined,
      folderId: folderId || undefined,
    }),
    initialPageParam: 1,
    getNextPageParam: lastPage => (lastPage.has_more ? lastPage.page + 1 : undefined),
  })

  const records = useMemo(
    () => (recordsData?.pages ?? []).flatMap(p => p.data),
    [recordsData],
  )

  // Selection falls back to the first record when the current one is not in
  // the (filtered) list — no effect needed.
  const selectedRecord = records.find(r => r.id === selectedId) ?? records[0] ?? null
  const selectedIdResolved = selectedRecord?.id ?? null

  const gradeAllMutation = useMutation({
    mutationFn: () => gradeAllFiles(datasetId),
    onSuccess: (res) => {
      toast.success(t('center.gradeAllDone', { ns: 'fileGrading', graded: res.graded, total: res.total }))
      queryClient.invalidateQueries({ queryKey: ['file-grading-records', datasetId] })
    },
    onError: (e: Error) => {
      toast.error(e?.message || t('center.gradeAllFailed', { ns: 'fileGrading' }))
    },
  })

  const gradeLabel = (g: FileGrade): string => t(`grade.${g}`, { ns: 'fileGrading' })

  const topTypes = useMemo(
    () => [...(selectedRecord?.type_distribution ?? [])].sort((a, b) => b.count - a.count).slice(0, 5),
    [selectedRecord],
  )
  const topTypeMax = topTypes[0]?.count ?? 0

  const handleViewReport = () => {
    if (selectedRecord)
      router.push(`/datasets/${datasetId}/fileGradingFiles/report?recordId=${selectedRecord.id}`)
  }

  const handleGbtTrace = () => {
    if (selectedRecord)
      router.push(`/datasets/${datasetId}/fileGradingFiles/gbt?recordId=${selectedRecord.id}`)
  }

  const handleOpenTraceInNewTab = () => {
    if (selectedRecord)
      window.open(buildGbtTraceUrl(selectedRecord), '_blank', 'noopener,noreferrer')
  }

  const handleRecheck = () => {
    router.push(`/datasets/${datasetId}/offlineDetection`)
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
            disabled={gradeAllMutation.isPending}
            onClick={() => gradeAllMutation.mutate()}
          >
            {gradeAllMutation.isPending && <span className="i-ri-loader-4-line size-4 animate-spin" aria-hidden="true" />}
            {gradeAllMutation.isPending
              ? t('center.grading', { ns: 'fileGrading' })
              : t('center.gradeAll', { ns: 'fileGrading' })}
          </Button>
          <Button
            variant="secondary"
            disabled={!selectedRecord}
            onClick={handleViewReport}
          >
            {t('center.viewReport', { ns: 'fileGrading' })}
            <span className="i-ri-arrow-right-line size-4" aria-hidden="true" />
          </Button>
          <Button
            variant="secondary"
            disabled={!selectedRecord}
            onClick={handleGbtTrace}
          >
            <span className="i-ri-file-chart-line size-4" aria-hidden="true" />
            {t('center.gbtReport', { ns: 'fileGrading' })}
          </Button>
          <Button variant="secondary" onClick={handleRecheck}>
            <span className="i-ri-refresh-line size-4" aria-hidden="true" />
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
                      value={grade || GRADE_FILTER_ALL}
                      onValueChange={(value) => {
                        if (value != null)
                          setGrade(value === GRADE_FILTER_ALL ? '' : value as FileGrade)
                      }}
                    >
                      <SelectTrigger
                        size="small"
                        aria-label={t('center.filterAll', { ns: 'fileGrading' })}
                        className="w-[150px] shrink-0"
                      >
                        {grade ? gradeLabel(grade) : t('center.filterAll', { ns: 'fileGrading' })}
                      </SelectTrigger>
                      <SelectContent popupClassName="w-[220px]">
                        <SelectItem value={GRADE_FILTER_ALL}>
                          <SelectItemText>{t('center.filterAll', { ns: 'fileGrading' })}</SelectItemText>
                          <SelectItemIndicator />
                        </SelectItem>
                        {FILE_GRADES.map(g => (
                          <SelectItem key={g} value={g}>
                            <SelectItemText>{gradeLabel(g)}</SelectItemText>
                            <SelectItemIndicator />
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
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
                          <div className="dt-scroll min-h-0 flex-1 overflow-auto">
                            {/* Fixed total width: name column takes the remainder (~432px);
                                horizontal scroll kicks in when the panel is narrower. */}
                            <table className="table-fixed border-collapse border-0 text-sm" style={{ width: '808px', minWidth: '808px' }}>
                              <thead className="sticky top-0 z-10 h-8 border-b border-divider-subtle bg-components-panel-bg text-xs/8 font-medium text-text-tertiary uppercase">
                                <tr>
                                  <td className="pl-3">{t('center.columns.fileName', { ns: 'fileGrading' })}</td>
                                  <td className="w-[200px]">{t('center.columns.grade', { ns: 'fileGrading' })}</td>
                                  <td className="w-20">{t('center.columns.entities', { ns: 'fileGrading' })}</td>
                                  <td className="w-24 pr-3">{t('center.columns.gradedAt', { ns: 'fileGrading' })}</td>
                                </tr>
                              </thead>
                              <tbody className="text-text-secondary">
                                {records.map((record) => {
                                  const active = record.id === selectedIdResolved
                                  return (
                                    <tr
                                      key={record.id}
                                      onClick={() => setSelectedId(record.id)}
                                      className={cn(
                                        'h-8 cursor-pointer border-b border-divider-subtle',
                                        active
                                          ? 'bg-background-default-subtle'
                                          : 'hover:bg-background-default-hover',
                                      )}
                                    >
                                      <td className="pl-3">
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
                                        <GradeBadge grade={record.grade} label={gradeLabel(record.grade)} />
                                      </td>
                                      <td className="text-xs text-text-tertiary">
                                        {record.entity_count}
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
                          {hasNextPage && (
                            <div className="shrink-0 py-2 text-center">
                              <Button
                                variant="secondary"
                                size="small"
                                disabled={isFetchingNextPage}
                                onClick={() => fetchNextPage()}
                              >
                                {isFetchingNextPage && <span className="i-ri-loader-4-line size-3.5 animate-spin" aria-hidden="true" />}
                                {t('center.loadMore', { ns: 'fileGrading' })}
                              </Button>
                            </div>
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
                            grade={selectedRecord.grade}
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

                        {/* Stats row */}
                        <div className="mt-5 grid grid-cols-4 gap-2">
                          {[
                            { label: t('center.stats.entities', { ns: 'fileGrading' }), value: selectedRecord.entity_count, accent: 'text-text-primary' },
                            { label: t('center.stats.pl4', { ns: 'fileGrading' }), value: selectedRecord.pl4_count, accent: 'text-red-600' },
                            { label: t('center.stats.pl3', { ns: 'fileGrading' }), value: selectedRecord.pl3_count, accent: 'text-orange-600' },
                            { label: t('center.stats.pl2', { ns: 'fileGrading' }), value: selectedRecord.pl2_count, accent: 'text-green-600' },
                          ].map(item => (
                            <div key={item.label} className="rounded-lg border border-divider-subtle bg-components-panel-bg p-2.5 text-center">
                              <div className={cn('text-xl font-bold', item.accent)}>{item.value}</div>
                              <div className="mt-0.5 system-xs-regular text-text-tertiary">{item.label}</div>
                            </div>
                          ))}
                        </div>

                        {/* Top 5 sensitive types */}
                        {topTypes.length > 0 && (
                          <div className="mt-5">
                            <div className="mb-2 system-xs-semibold-uppercase text-text-tertiary">
                              {t('center.topTypes', { ns: 'fileGrading' })}
                            </div>
                            <div className="space-y-1.5">
                              {topTypes.map(item => (
                                <div key={`${item.type}-${item.level}`} className="flex items-center gap-2">
                                  <span className="w-28 shrink-0 truncate system-xs-regular text-text-secondary" title={item.type}>
                                    {item.type}
                                  </span>
                                  <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-background-default">
                                    <div
                                      className="h-full rounded-full"
                                      style={{
                                        width: `${topTypeMax > 0 ? Math.max(Math.round(item.count / topTypeMax * 100), 4) : 0}%`,
                                        backgroundColor: GRADE_BAR_COLORS[item.level] ?? '#3b82f6',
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
