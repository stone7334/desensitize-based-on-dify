'use client'
import type { FC } from 'react'
import type { ConflictDecision, SubmitOptions } from './hooks/upload-pump'
import type { NameConflictItem, UserUploadFile } from '@/service/knowledge/file-manager'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useDebounce } from 'ahooks'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import Sort from '@/app/components/base/sort'
import { useRouter } from '@/next/navigation'
import {
  fetchFiles,
  fetchFolderTree,
  fetchQuota,
  fetchSummary,
  RESTRICTED_SYSTEM_FOLDER_KINDS,
} from '@/service/knowledge/file-manager'
import ConflictDialog from './conflict-dialog'
import FileList from './file-list'
import FolderTree from './folder-tree'
import { getUploadProgress, onPumpChange, reportSubmitResult, submitUploadFiles } from './hooks/upload-pump'
import QuotaBar from './quota-bar'
import UploadSplitButton from './upload-split-button'

type IFileManagerProps = {
  datasetId: string
}

const PAGE_SIZE = 50

const FileManager: FC<IFileManagerProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()

  // Left panel resizable
  const RESIZE_STORAGE_KEY = 'file-manager-left-panel-width'
  const DEFAULT_LEFT_WIDTH = 300
  const MIN_LEFT_WIDTH = 200
  const MIN_RIGHT_WIDTH = 300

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

  // Folder tree state
  const FOLDER_STORAGE_KEY = `file-manager-folder-${datasetId}`
  const EXPANDED_STORAGE_KEY = `file-manager-expanded-${datasetId}`

  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(FOLDER_STORAGE_KEY)
      return saved || null
    }
    return null
  })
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

  // Persist folder selection & expanded state per dataset
  useEffect(() => {
    if (typeof window !== 'undefined') {
      if (selectedFolderId)
        localStorage.setItem(FOLDER_STORAGE_KEY, selectedFolderId)
      else
        localStorage.removeItem(FOLDER_STORAGE_KEY)
    }
  }, [selectedFolderId, FOLDER_STORAGE_KEY])

  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(EXPANDED_STORAGE_KEY, JSON.stringify([...expandedIds]))
    }
  }, [expandedIds, EXPANDED_STORAGE_KEY])

  // File list state — declared early so useQuery below can reference them.
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [page, setPage] = useState(1)
  const [sortBy, setSortBy] = useState<string>('created_at')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  // Header toolbar: keyword search (debounced like 上传检测文档清单) + sort dropdown.
  const [keyword, setKeyword] = useState('')
  const debouncedKeyword = useDebounce(keyword, { wait: 500 })

  const sortItems = useMemo(() => [
    { value: 'original_name', name: t('fileManager.fileName', { ns: 'datasetDocuments' }) as string },
    { value: 'size_bytes', name: t('fileManager.fileSize', { ns: 'datasetDocuments' }) as string },
    { value: 'created_at', name: t('fileManager.uploadTime', { ns: 'datasetDocuments' }) as string },
  ], [t])

  const handleKeywordChange = useCallback((value: string) => {
    setKeyword(value)
    setPage(1)
  }, [])

  // Queries
  const {
    data: treeRes,
    isFetching: isTreeFetching,
    refetch: refetchTree,
  } = useQuery({
    queryKey: ['fileManagerTree', datasetId],
    queryFn: () => fetchFolderTree(datasetId),
    staleTime: 30_000,
  })

  const {
    data: filesRes,
    isFetching: isFilesFetching,
    refetch: refetchFiles,
  } = useQuery({
    queryKey: ['fileManagerFiles', datasetId, selectedFolderId, sortBy, sortDir],
    queryFn: () => fetchFiles(datasetId, selectedFolderId, sortBy, sortDir),
    // No root/all-files view: a concrete folder must be selected first.
    enabled: !!selectedFolderId,
    placeholderData: keepPreviousData,
    staleTime: 0,
  })

  const {
    data: quotaRes,
    isFetching: isQuotaFetching,
    refetch: refetchQuota,
  } = useQuery({
    queryKey: ['fileManagerQuota', datasetId],
    queryFn: () => fetchQuota(datasetId),
    staleTime: 30_000,
  })

  const {
    data: summaryRes,
    // eslint-disable-next-line unused-imports/no-unused-vars -- 汇总接口加载态暂未展示
    isFetching: isSummaryFetching,
    refetch: refetchSummary,
  } = useQuery({
    queryKey: ['fileManagerSummary', datasetId],
    queryFn: () => fetchSummary(datasetId),
    staleTime: 30_000,
  })

  const files = useMemo(() => filesRes?.files ?? [], [filesRes])
  const quota = quotaRes ?? null
  const summary = summaryRes ?? null
  const tree = useMemo(() => treeRes?.tree ?? [], [treeRes])

  // Ensure ancestors of the selected folder are expanded (so it stays visible after reload)
  useEffect(() => {
    if (!selectedFolderId || tree.length === 0)
      return
    const pathMap = new Map<string, string[]>()
    const walk = (nodes: typeof tree, ancestors: string[]) => {
      nodes.forEach((node) => {
        pathMap.set(node.id, ancestors)
        walk(node.children, [...ancestors, node.id])
      })
    }
    walk(tree, [])
    const ancestors = pathMap.get(selectedFolderId)
    if (!ancestors || ancestors.length === 0)
      return
    const needed = new Set([...ancestors, ...expandedIds])
    if (needed.size !== expandedIds.size) {
      // eslint-disable-next-line react/set-state-in-effect -- 选中文件夹变化时需同步展开其祖先节点
      setExpandedIds(needed)
    }
  }, [tree, selectedFolderId])

  // Name of the folder new uploads will land in (null = no folder selected yet).
  const selectedFolderName = useMemo(() => {
    if (!selectedFolderId)
      return null
    const stack = [...tree]
    while (stack.length > 0) {
      const node = stack.pop()
      if (node?.id === selectedFolderId)
        return node.name
      if (node)
        stack.push(...node.children)
    }
    return null
  }, [tree, selectedFolderId])

  // kind of the selected folder — gates the upload button: the restricted
  // system libraries (02 速检 / 03 脱敏) are pipeline-synced, manual uploads
  // are rejected server-side, so hide the entry up front.
  const selectedFolderKind = useMemo(() => {
    if (!selectedFolderId)
      return null
    const stack = [...tree]
    while (stack.length > 0) {
      const node = stack.pop()
      if (node?.id === selectedFolderId)
        return node.kind
      if (node)
        stack.push(...node.children)
    }
    return null
  }, [tree, selectedFolderId])
  const uploadDisabled = !selectedFolderId
    || (selectedFolderKind != null && RESTRICTED_SYSTEM_FOLDER_KINDS.includes(selectedFolderKind))

  // File list state — keyed remount on folder switch resets selection & page

  const handleSortChange = useCallback((field: string) => {
    if (sortBy === field) {
      setSortDir(prev => prev === 'desc' ? 'asc' : 'desc')
    }
    else {
      setSortBy(field)
      setSortDir('desc')
    }
    setPage(1)
  }, [sortBy])

  // Sort dropdown (base <Sort>) emits '-field' for desc and 'field' for asc.
  const handleSortSelect = useCallback((value: string) => {
    if (value.startsWith('-')) {
      setSortBy(value.slice(1))
      setSortDir('desc')
    }
    else {
      setSortBy(value)
      setSortDir('asc')
    }
    setPage(1)
  }, [])

  // Folder switch also clears the header search keyword.
  const handleSelectFolder = useCallback((id: string | null) => {
    setSelectedFolderId(id)
    setKeyword('')
  }, [])

  const handleRefresh = useCallback(() => {
    refetchTree()
    refetchFiles()
    refetchQuota()
    refetchSummary()
  }, [refetchTree, refetchFiles, refetchQuota, refetchSummary])

  const handlePreviewFile = useCallback((file: UserUploadFile) => {
    router.push(`/datasets/${datasetId}/fileManager/preview?fileId=${file.id}&name=${encodeURIComponent(file.original_name)}`)
  }, [datasetId, router])

  // Upload pump — the global singleton owns the queue; the 上传历史 page is
  // the single source of truth for progress/status.  Here we only submit
  // files and refresh the file list when the pump finishes items.
  useEffect(() => {
    return onPumpChange(handleRefresh)
  }, [handleRefresh])

  // In-flight upload progress — module-level snapshot so switching back to
  // this page while the pump is running restores the text.
  const uploadProgress = useSyncExternalStore(onPumpChange, getUploadProgress, () => null)

  // Same-name prompt: the pump calls back once per batch, we hold the promise
  // open until the dialog resolves it.
  const [conflictRequest, setConflictRequest] = useState<{
    conflicts: NameConflictItem[]
    resolve: (decision: ConflictDecision) => void
  } | null>(null)

  const submitOptions = useMemo<SubmitOptions>(() => ({
    resolveConflicts: conflicts => new Promise<ConflictDecision>((resolve) => {
      setConflictRequest({ conflicts, resolve })
    }),
  }), [])

  const handleResolveConflict = useCallback((decision: ConflictDecision) => {
    conflictRequest?.resolve(decision)
    setConflictRequest(null)
  }, [conflictRequest])

  const handleUploadFiles = useCallback((fileList: File[]) => {
    submitUploadFiles(datasetId, fileList, selectedFolderId, undefined, submitOptions)
      .then(res => reportSubmitResult(t, res))
  }, [datasetId, selectedFolderId, submitOptions, t])

  const handleUploadFolder = useCallback((fileList: File[]) => {
    // webkitdirectory fallback — no empty-dir info available, files still
    // carry webkitRelativePath which the pump uses to mirror sub-folders.
    submitUploadFiles(datasetId, fileList, selectedFolderId, undefined, submitOptions)
      .then(res => reportSubmitResult(t, res))
  }, [datasetId, selectedFolderId, submitOptions, t])

  const handleUploadFolderTree = useCallback((fileList: File[], emptyDirs: string[][]) => {
    // FSA path — we also have the explicit empty-directory list.
    submitUploadFiles(datasetId, fileList, selectedFolderId, emptyDirs, submitOptions)
      .then(res => reportSubmitResult(t, res))
  }, [datasetId, selectedFolderId, submitOptions, t])

  const isLoading = isTreeFetching && tree.length === 0

  if (isLoading)
    return <Loading type="app" />

  return (
    <div className="flex h-full flex-col">
      {/* Header area: title + description + summary cards + action buttons */}
      <div className="px-6 pt-4">
        <div className="flex flex-col justify-center gap-1">
          <h1 className="text-base font-semibold text-text-primary">
            {t('fileManager.pageTitle', { ns: 'datasetDocuments' })}
          </h1>
          <div className="text-sm font-normal text-text-tertiary">
            {t('fileManager.pageDesc1', { ns: 'datasetDocuments' })}
          </div>
        </div>

        {/* Summary cards */}
        <div className="flex flex-wrap gap-3 pt-3">
          <div className="flex min-w-[140px] flex-1 items-center gap-3 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 px-4 py-3">
            <div className="text-2xl font-bold text-text-primary">{summary?.file_count ?? 0}</div>
            <div className="text-xs text-text-secondary">
              {t('fileManager.cardFileCount', { ns: 'datasetDocuments' })}
              {selectedFolderName && (
                <div className="truncate text-text-tertiary">
                  {t('fileManager.cardInFolder', { ns: 'datasetDocuments', name: selectedFolderName })}
                </div>
              )}
            </div>
          </div>

          <div className="flex min-w-[140px] flex-1 items-center gap-3 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 px-4 py-3">
            <div className="text-2xl font-bold text-text-primary">{summary?.folder_count ?? 0}</div>
            <div className="text-xs text-text-secondary">
              {t('fileManager.cardFolderCount', { ns: 'datasetDocuments' })}
              <div className="text-text-tertiary">
                {t('fileManager.cardSystemFolder', { ns: 'datasetDocuments' })}
              </div>
            </div>
          </div>

          <div className="flex min-w-[140px] flex-1 items-center gap-3 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 px-4 py-3">
            <div className="text-2xl font-bold text-text-primary">
              {quota ? `${Math.round((quota.used_bytes / quota.total_bytes) * 100)}%` : '—'}
            </div>
            <div className="text-xs text-text-secondary">
              {t('fileManager.cardQuotaUsage', { ns: 'datasetDocuments' })}
              {quota && (
                <div className="text-text-tertiary">
                  {Math.round(quota.used_bytes / 1024 / 1024)}
                  {' '}
                  /
                  {Math.round(quota.total_bytes / 1024 / 1024)}
                  {' '}
                  MB
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Action row */}
        <div className="flex items-center justify-between pt-3 pb-1">
          {/* Left: keyword search + sort dropdown (mirrors 上传检测文档清单) */}
          <div className="flex items-center gap-2">
            {/* Search-input composition replicates the deprecated base Input's
                left-icon / clear-icon layout on the dify-ui Input primitive. */}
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

          <div className="flex h-8! items-center justify-center gap-2">
            {uploadProgress && (
              <div className="flex max-w-[360px] items-center gap-1 text-xs text-text-accent">
                <span className="i-ri-loader-4-line size-3.5 shrink-0 animate-spin" />
                <span className="shrink-0">
                  {t('fileManager.uploadingProgress', {
                    ns: 'datasetDocuments',
                    current: uploadProgress.current,
                    total: uploadProgress.total,
                  })}
                </span>
                {uploadProgress.fileName && (
                  <span className="truncate" title={uploadProgress.fileName}>
                    {uploadProgress.fileName}
                  </span>
                )}
              </div>
            )}
            <Button
              variant="secondary"
              onClick={() => router.push(`/datasets/${datasetId}/fileManager/uploads`)}
            >
              <span className="mr-1 i-ri-file-list-3-line size-4" />
              {t('fileManager.uploadList', { ns: 'datasetDocuments' })}
            </Button>
            <UploadSplitButton
              onUploadFiles={handleUploadFiles}
              onUploadFolder={handleUploadFolder}
              onUploadFolderTree={handleUploadFolderTree}
              disabled={uploadDisabled}
            />
            <button
              type="button"
              onClick={handleRefresh}
              disabled={isFilesFetching}
              className="cursor-pointer rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg p-2 shadow-xs shadow-shadow-shadow-3 hover:border-components-button-secondary-border-hover hover:bg-components-button-secondary-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className={`i-ri-refresh-line size-4 text-components-button-secondary-text ${isFilesFetching ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="flex h-0 grow flex-row px-6 pt-2 pb-2">
        <div className="flex min-h-0 min-w-0 grow flex-col pb-3">
          <div
            ref={containerRef}
            className={`flex h-full min-h-0 grow gap-1 rounded-xl bg-background-default-subtle ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
          >
            {/* Left panel: folder tree */}
            <div
              className="flex h-full shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg"
              style={{ width: `${leftWidth}px` }}
            >
              <FolderTree
                datasetId={datasetId}
                tree={tree}
                selectedFolderId={selectedFolderId}
                expandedIds={expandedIds}
                onToggleExpand={toggleExpand}
                onSelect={handleSelectFolder}
                onRefresh={handleRefresh}
              />
              <QuotaBar quota={quota} loading={isQuotaFetching} />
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
            <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg">
              {!selectedFolderId
                ? (
                    <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                      {t('fileManager.selectFolderHint', { ns: 'datasetDocuments' })}
                    </div>
                  )
                : (
                    <FileList
                      key={selectedFolderId}
                      datasetId={datasetId}
                      files={files}
                      selectedIds={selectedIds}
                      onSelectedIdsChange={setSelectedIds}
                      onPreviewFile={handlePreviewFile}
                      onRefresh={handleRefresh}
                      page={page}
                      pageSize={PAGE_SIZE}
                      onPageChange={setPage}
                      sortBy={sortBy}
                      sortDir={sortDir}
                      onSortChange={handleSortChange}
                      keyword={debouncedKeyword}
                    />
                  )}
            </div>
          </div>
        </div>
      </div>

      {conflictRequest && (
        <ConflictDialog conflicts={conflictRequest.conflicts} onResolve={handleResolveConflict} />
      )}
    </div>
  )
}

export default FileManager
