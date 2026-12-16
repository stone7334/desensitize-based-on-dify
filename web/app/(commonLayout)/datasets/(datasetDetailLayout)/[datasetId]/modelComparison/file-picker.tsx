'use client'

import type { CandidateFile } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import FileTypeIcon from '@/app/components/base/file-uploader/file-type-icon'
import { FileAppearanceTypeEnum } from '@/app/components/base/file-uploader/types'
import FolderTree from '@/app/components/datasets/file-manager/folder-tree'
import { formatTime } from '@/utils/time'
import { useFileManagerTree, useMaskedFileCandidates } from './use-comparison-data'

// 文件名前的类型图标口径与「文档速检」文件清单一致。
const EXT_TO_FILE_TYPE: Record<string, FileAppearanceTypeEnum> = {
  pdf: FileAppearanceTypeEnum.pdf,
  doc: FileAppearanceTypeEnum.word,
  docx: FileAppearanceTypeEnum.word,
  txt: FileAppearanceTypeEnum.document,
  md: FileAppearanceTypeEnum.markdown,
  xls: FileAppearanceTypeEnum.excel,
  xlsx: FileAppearanceTypeEnum.excel,
  csv: FileAppearanceTypeEnum.excel,
  ppt: FileAppearanceTypeEnum.ppt,
  pptx: FileAppearanceTypeEnum.ppt,
}

function fileTypeOf(name: string): FileAppearanceTypeEnum {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return EXT_TO_FILE_TYPE[ext] ?? FileAppearanceTypeEnum.document
}

type Props = {
  datasetId: string
  selectedPath: string | null
  onSelect: (path: string | null) => void
}

const PAGE_SIZE = 20
// 上下两个框体的最小高度：树再小就没法展开目录，列表再小就看不到文件。
const MIN_TREE_HEIGHT = 120
const MIN_LIST_HEIGHT = 200
// 与改造前的固定布局对齐：标题栏 48 + 目录树 200。
const DEFAULT_TREE_HEIGHT = 248

/** 左栏选择记忆：按数据集分别保存，换数据集不会串。 */
const PICKER_STORAGE_PREFIX = 'modelComparison.filePicker'

type PersistedPickerState = {
  folderId: string | null
  expandedIds: string[]
  filePath: string | null
}

function readPersistedPicker(datasetId: string): PersistedPickerState | null {
  if (typeof window === 'undefined')
    return null
  try {
    const raw = window.localStorage.getItem(`${PICKER_STORAGE_PREFIX}.${datasetId}`)
    if (!raw)
      return null
    const parsed = JSON.parse(raw) as Partial<PersistedPickerState>
    return {
      folderId: typeof parsed.folderId === 'string' ? parsed.folderId : null,
      expandedIds: Array.isArray(parsed.expandedIds)
        ? parsed.expandedIds.filter((id): id is string => typeof id === 'string')
        : [],
      filePath: typeof parsed.filePath === 'string' ? parsed.filePath : null,
    }
  }
  catch {
    return null
  }
}

function writePersistedPicker(datasetId: string, state: PersistedPickerState) {
  if (typeof window === 'undefined')
    return
  try {
    window.localStorage.setItem(`${PICKER_STORAGE_PREFIX}.${datasetId}`, JSON.stringify(state))
  }
  catch {
    // 隐私模式或存储写满时忽略，记忆失败不影响正常使用。
  }
}

/**
 * 左栏：目录树 + 可参与比对的源文件。
 *
 * 只列「已检测且检测次数 ≥ 2」的文件——单次检测没有对照物，
 * 列出来只会让用户白点一次。
 */
function ModelComparisonFilePicker({ datasetId, selectedPath, onSelect }: Props) {
  const { t } = useTranslation('dataset')
  const { t: tDocuments } = useTranslation('datasetDocuments')
  const { tree, isLoading: treeLoading, refetch: refetchTree } = useFileManagerTree(datasetId)
  // 首次渲染时读一次记忆（客户端），作为三个选择状态的初值。
  const persistedRef = useRef<PersistedPickerState | null | undefined>(undefined)
  if (persistedRef.current === undefined)
    persistedRef.current = readPersistedPicker(datasetId)

  const [folderId, setFolderId] = useState<string | null>(() => persistedRef.current?.folderId ?? null)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set(persistedRef.current?.expandedIds ?? []))
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  // 待恢复的文件选择：等文件列表加载完、确认文件仍在当前目录里再选中。
  const restorePathRef = useRef<string | null>(persistedRef.current?.filePath ?? null)

  // 上下框体高度：拖拽中间的分隔线时按鼠标位移调整，夹在上下限之间。
  const [treeHeight, setTreeHeight] = useState(DEFAULT_TREE_HEIGHT)
  const [isDragging, setIsDragging] = useState(false)
  const containerRef = useRef<HTMLElement | null>(null)
  const isDraggingRef = useRef(false)
  const startYRef = useRef(0)
  const startHeightRef = useRef(0)
  const treeHeightRef = useRef(treeHeight)

  useEffect(() => {
    treeHeightRef.current = treeHeight
  }, [treeHeight])

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isDraggingRef.current = true
    setIsDragging(true)
    startYRef.current = e.clientY
    startHeightRef.current = treeHeightRef.current
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
  }, [])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current || !containerRef.current)
        return
      const containerHeight = containerRef.current.offsetHeight
      const delta = e.clientY - startYRef.current
      const maxTree = Math.max(MIN_TREE_HEIGHT, containerHeight - MIN_LIST_HEIGHT)
      setTreeHeight(Math.max(MIN_TREE_HEIGHT, Math.min(startHeightRef.current + delta, maxTree)))
    }

    const handleMouseUp = () => {
      if (!isDraggingRef.current)
        return
      isDraggingRef.current = false
      setIsDragging(false)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  const { candidates, maskedFileCount, fileCount, isLoading, refetch } = useMaskedFileCandidates(datasetId, folderId)

  // 恢复上次选中的文件：等列表就绪并确认文件仍在当前目录的候选里，避免右栏指向已删除的文件。
  useEffect(() => {
    const path = restorePathRef.current
    if (!path || isLoading)
      return
    restorePathRef.current = null
    if (candidates.some(file => file.path === path))
      onSelect(path)
  }, [candidates, isLoading, onSelect])

  // 任何一项选择变化都写回记忆，下次进入直接落在同一个目录和文件上。
  // 恢复流程还没走完时（selectedPath 仍为空），沿用待恢复的文件路径，避免把它冲掉。
  useEffect(() => {
    writePersistedPicker(datasetId, {
      folderId,
      expandedIds: [...expandedIds],
      filePath: selectedPath ?? restorePathRef.current,
    })
  }, [datasetId, folderId, expandedIds, selectedPath])

  const visibleFiles = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    if (!keyword)
      return candidates
    return candidates.filter(file => file.name.toLowerCase().includes(keyword))
  }, [candidates, search])

  const totalPages = Math.max(1, Math.ceil(visibleFiles.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages - 1)
  const pagedFiles = visibleFiles.slice(currentPage * PAGE_SIZE, currentPage * PAGE_SIZE + PAGE_SIZE)

  const handleToggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id))
        next.delete(id)
      else
        next.add(id)
      return next
    })
  }

  const handleSelectFolder = (id: string | null) => {
    setFolderId(id)
    setPage(0)
    setSearch('')
    // 用户主动换目录时不再恢复上次的文件，避免在新目录里被自动选中。
    restorePathRef.current = null
    // 切目录后上一次选中的文件已不在列表里，清空避免右栏展示不属于本目录的结果。
    onSelect(null)
  }

  const renderEmpty = () => {
    if (!folderId)
      return t('modelComparison.selectFolder')
    if (isLoading)
      return t('modelComparison.loading')
    if (search.trim() && candidates.length > 0)
      return t('modelComparison.noResult')
    if (fileCount === 0)
      return t('modelComparison.emptyFolder')
    if (maskedFileCount === 0)
      return t('modelComparison.noMaskedFile')
    return t('modelComparison.noComparableFile')
  }

  return (
    <aside ref={containerRef} className="my-3 ml-3 flex w-[340px] shrink-0 flex-col gap-1">
      {/* 上框体：目录树，高度由中间的拖动条控制 */}
      <div
        className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg shadow-xs"
        style={{ height: treeHeight }}
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-divider-subtle px-4">
          <span className="system-sm-semibold text-text-primary">
            {t('modelComparison.fileTitle')}
          </span>
          <button
            type="button"
            aria-label={t('modelComparison.refresh')}
            title={t('modelComparison.refresh')}
            className="flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-state-base-hover"
            onClick={() => {
              void refetchTree()
              refetch()
            }}
          >
            <span className="i-ri-refresh-line size-4 text-text-tertiary" aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-hidden px-1 py-1">
          {treeLoading
            ? (
                <div className="px-3 py-4 text-center system-xs-regular text-text-tertiary">
                  {t('modelComparison.loading')}
                </div>
              )
            : (
                <FolderTree
                  datasetId={datasetId}
                  tree={tree}
                  selectedFolderId={folderId}
                  expandedIds={expandedIds}
                  onToggleExpand={handleToggleExpand}
                  onSelect={handleSelectFolder}
                  onRefresh={() => void refetchTree()}
                  readOnly
                />
              )}
        </div>
      </div>

      {/* 上下拖动条：风格与脱敏页左右分隔线一致（细线 + 中间握把 + hover 高亮） */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('modelComparison.resizeHint')}
        onMouseDown={handleResizeStart}
        className={cn(
          'group relative flex h-1 shrink-0 cursor-row-resize items-center justify-center rounded-full transition-colors',
          isDragging ? 'bg-text-accent/30' : 'hover:bg-text-accent/20',
        )}
      >
        <div className={cn(
          'h-0.5 w-8 rounded-full transition-colors',
          isDragging ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent',
        )}
        />
      </div>

      {/* 下框体：搜索 + 文件列表 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg shadow-xs">
        <div className="shrink-0 px-3 pt-2 pb-1">
          <div className="relative">
            <span className="absolute top-1/2 left-2 i-ri-search-line size-4 -translate-y-1/2 text-components-input-text-placeholder" />
            <Input
              className="w-full border border-transparent bg-components-input-bg-normal py-[6px] pr-[26px] pl-[26px] text-components-input-text-filled caret-primary-600 outline-hidden placeholder:text-components-input-text-placeholder hover:border-components-input-border-hover hover:bg-components-input-bg-hover focus:border-components-input-border-active focus:bg-components-input-bg-active focus:shadow-xs"
              value={search}
              onValueChange={(value) => {
                setSearch(value)
                setPage(0)
              }}
              placeholder={t('modelComparison.searchFile')}
            />
          </div>
        </div>

        <div className="dt-scroll min-h-0 flex-1 overflow-auto px-1">
          {visibleFiles.length === 0 && (
            <div className="px-3 py-6 text-center system-xs-regular text-text-tertiary">
              {renderEmpty()}
            </div>
          )}
          {pagedFiles.map((file: CandidateFile) => {
            const isSelected = file.path === selectedPath
            return (
              <button
                key={file.path}
                type="button"
                onClick={() => onSelect(file.path)}
                title={file.name}
                className={cn(
                  'flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left',
                  isSelected ? 'bg-components-input-bg-hover' : 'hover:bg-background-default-hover',
                )}
              >
                {/* 文件名前的类型图标沿用「文档速检」文件清单的样式；
                    文件名黑色，下方统计小字用主题蓝。 */}
                <span className="flex w-full min-w-0 items-center gap-1.5">
                  <FileTypeIcon type={fileTypeOf(file.name)} size="sm" />
                  <span className={cn(
                    'min-w-0 grow truncate system-xs-regular text-text-primary',
                    isSelected && 'font-medium',
                  )}
                  >
                    {file.name}
                  </span>
                </span>
                <span className="flex items-center gap-1 system-2xs-regular text-util-colors-green-green-600">
                  <span>{t('modelComparison.runCount', { count: file.versionCount })}</span>
                  <span>·</span>
                  <span>{t('modelComparison.modelCount', { count: file.modelCount })}</span>
                  {file.latestMaskedAt && (
                    <>
                      <span>·</span>
                      <span>
                        {formatTime({
                          date: file.latestMaskedAt,
                          dateFormat: tDocuments('segment.dateTimeFormat'),
                        })}
                      </span>
                    </>
                  )}
                </span>
              </button>
            )
          })}
        </div>

        {visibleFiles.length > PAGE_SIZE && (
          <div className="shrink-0 border-t border-divider-subtle py-1.5">
            <Pagination
              className="justify-center"
              page={currentPage + 1}
              totalPages={totalPages}
              onPageChange={next => setPage(next - 1)}
              labels={{
                previous: t('pagination.previous', { ns: 'common' }),
                next: t('pagination.next', { ns: 'common' }),
                editPageNumber: (current, total) => t('pagination.editPageNumber', { ns: 'common', page: current, totalPages: total }),
                pageNumberInput: t('pagination.pageNumber', { ns: 'common' }),
              }}
            />
          </div>
        )}
      </div>
    </aside>
  )
}

export default ModelComparisonFilePicker
