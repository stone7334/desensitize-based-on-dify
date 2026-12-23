'use client'
import type { FC } from 'react'
import type { UserUploadFile } from '@/service/knowledge/file-manager'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancelButton,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { cn } from '@langgenius/dify-ui/cn'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { toast } from '@langgenius/dify-ui/toast'
import { memo, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import FileTypeIcon from '@/app/components/base/file-uploader/file-type-icon'
import { FileAppearanceTypeEnum } from '@/app/components/base/file-uploader/types'
import { deleteDocMaskingTaskFile } from '@/service/knowledge/doc-masking-tasks'
import { batchDeleteFiles, buildDownloadUrl, deleteFile } from '@/service/knowledge/file-manager'
import { formatTime } from '@/utils/time'

const EXT_TO_FILE_TYPE: Record<string, FileAppearanceTypeEnum> = {
  pdf: FileAppearanceTypeEnum.pdf,
  docx: FileAppearanceTypeEnum.word,
  doc: FileAppearanceTypeEnum.word,
  txt: FileAppearanceTypeEnum.document,
  md: FileAppearanceTypeEnum.markdown,
  xlsx: FileAppearanceTypeEnum.excel,
  xls: FileAppearanceTypeEnum.excel,
  csv: FileAppearanceTypeEnum.excel,
  pptx: FileAppearanceTypeEnum.ppt,
  jpg: FileAppearanceTypeEnum.image,
  jpeg: FileAppearanceTypeEnum.image,
  png: FileAppearanceTypeEnum.image,
  bmp: FileAppearanceTypeEnum.image,
  webp: FileAppearanceTypeEnum.image,
  tif: FileAppearanceTypeEnum.image,
  tiff: FileAppearanceTypeEnum.image,
  wav: FileAppearanceTypeEnum.audio,
  mp3: FileAppearanceTypeEnum.audio,
  flac: FileAppearanceTypeEnum.audio,
  m4a: FileAppearanceTypeEnum.audio,
  aac: FileAppearanceTypeEnum.audio,
  ogg: FileAppearanceTypeEnum.audio,
  opus: FileAppearanceTypeEnum.audio,
  amr: FileAppearanceTypeEnum.audio,
  mp4: FileAppearanceTypeEnum.video,
  mov: FileAppearanceTypeEnum.video,
  m4v: FileAppearanceTypeEnum.video,
  mkv: FileAppearanceTypeEnum.video,
  avi: FileAppearanceTypeEnum.video,
  webm: FileAppearanceTypeEnum.video,
  flv: FileAppearanceTypeEnum.video,
  wmv: FileAppearanceTypeEnum.video,
  mpg: FileAppearanceTypeEnum.video,
  mpeg: FileAppearanceTypeEnum.video,
  ts: FileAppearanceTypeEnum.video,
  html: FileAppearanceTypeEnum.document,
  htm: FileAppearanceTypeEnum.document,
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0)
    return '-'
  const KB = 1024
  if (bytes < KB)
    return `${bytes} B`
  const MB = KB * KB
  if (bytes < MB)
    return `${(bytes / KB).toFixed(1)} KB`
  const GB = MB * KB
  if (bytes < GB)
    return `${(bytes / MB).toFixed(1)} MB`
  return `${(bytes / GB).toFixed(2)} GB`
}

// Extensions the preview page can actually render.
//
// 直出 file-manager preview 接口（原路径）：
//   docx-preview (docx) / Univer (xlsx) / PdfLoader (pdf) /
//   plain text (txt/csv) / iframe (html) / <img> (raster) /
//   <audio>/<video> (browser-native media)
//
// 走服务端转换（新增）：
//   doc → 后端 LibreOffice 转 docx，前端复用 docx 预览渲染；
//   pptx → 后端 LibreOffice 转 PDF，前端复用 PdfFileCompare 渲染；
//   tif/tiff → 后端转 PNG，前端复用图片预览渲染。
//
// 仍然不可预览的格式：
//   xls（需另一种转换、暂未接入 filemanager 路径）、
//   amr、mkv/avi/flv/wmv/mpg/mpeg/ts（浏览器原生不支持）。
const PREVIEWABLE_EXTS = new Set([
  'doc',
  'docx',
  'xlsx',
  'pdf',
  'txt',
  'csv',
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
  'wav',
  'mp3',
  'flac',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'mp4',
  'mov',
  'm4v',
  'webm',
])

type DeleteTarget
  = | { kind: 'single', file: UserUploadFile }
    | { kind: 'masked', file: UserUploadFile }
    | { kind: 'batch' }
    | null

/**
 * 02/03 系统库的虚拟行（source 'dataset' / 'masked'）：不可勾选（不参与批量
 * 删除）。02 速检文档只读；03 脱敏后文档支持单行删除（走 doc-masking 的
 * 脱敏副本删除接口，连同产物一起清理）。预览与下载由后端按 id 前缀
 * （ds-/msk-）解析原始存储对象。
 */
const isSystemRow = (file: UserUploadFile): boolean => !!file.source && file.source !== 'user'
const isMaskedRow = (file: UserUploadFile): boolean => file.source === 'masked'

// eslint-disable-next-line unused-imports/no-unused-vars -- 预留的排序字段类型，暂未使用
type SortField = 'original_name' | 'size_bytes' | 'created_at' | null
type SortOrder = 'asc' | 'desc'

type FileListProps = {
  datasetId: string
  files: UserUploadFile[]
  selectedIds: string[]
  onSelectedIdsChange: (ids: string[]) => void
  onPreviewFile: (file: UserUploadFile) => void
  onRefresh: () => void
  page: number
  pageSize: number
  onPageChange: (page: number) => void
  sortBy: string
  sortDir: SortOrder
  onSortChange: (field: string) => void
  // Debounced keyword from the header toolbar; filters files by name.
  keyword: string
}

const FileList: FC<FileListProps> = memo(({
  datasetId,
  files,
  selectedIds,
  onSelectedIdsChange,
  onPreviewFile,
  onRefresh,
  page,
  pageSize,
  onPageChange,
  sortBy,
  sortDir,
  onSortChange,
  keyword,
}) => {
  const { t } = useTranslation()
  const [deleting, setDeleting] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null)
  const [scrollHover, setScrollHover] = useState(false)

  // Client-side name filter; the keyword arrives already debounced from the
  // header toolbar in index.tsx.
  const filteredFiles = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    if (!kw)
      return files
    return files.filter(f => f.original_name.toLowerCase().includes(kw))
  }, [files, keyword])

  const totalPages = Math.max(1, Math.ceil(filteredFiles.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const pagedFiles = useMemo(() => {
    const start = (safePage - 1) * pageSize
    return filteredFiles.slice(start, start + pageSize)
  }, [filteredFiles, safePage, pageSize])

  const allIds = useMemo(
    () => pagedFiles.filter(f => !isSystemRow(f)).map(f => f.id),
    [pagedFiles],
  )
  const allSelected = allIds.length > 0 && allIds.every(id => selectedIds.includes(id))

  const handleSelectAll = useCallback((checked: boolean) => {
    if (checked) {
      const merged = Array.from(new Set([...selectedIds, ...allIds]))
      onSelectedIdsChange(merged)
    }
    else {
      onSelectedIdsChange(selectedIds.filter(id => !allIds.includes(id)))
    }
  }, [selectedIds, allIds, onSelectedIdsChange])

  const handleSelectOne = useCallback((id: string, checked: boolean) => {
    if (checked)
      onSelectedIdsChange([...selectedIds, id])
    else
      onSelectedIdsChange(selectedIds.filter(i => i !== id))
  }, [selectedIds, onSelectedIdsChange])

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget)
      return
    setDeleting(true)
    try {
      if (deleteTarget.kind === 'single') {
        await deleteFile(datasetId, deleteTarget.file.id)
        toast.success(t('fileManager.fileDeleted', { ns: 'datasetDocuments' }))
      }
      else if (deleteTarget.kind === 'masked') {
        // 03 脱敏后文档的虚拟行 id 形如 msk-<task_file_id>，删除走脱敏副本接口：
        // 任务文件行（含实体明细/用量）与产物本体一起清理。
        const taskFileId = deleteTarget.file.id.replace(/^msk-/, '')
        const res = await deleteDocMaskingTaskFile(datasetId, taskFileId)
        if (res.artifact_deleted)
          toast.success(t('docMasking.deleteVersionSuccess', { ns: 'datasetDocuments' }))
        else
          toast.warning(t('docMasking.deleteVersionArtifactFailed', { ns: 'datasetDocuments' }))
      }
      else {
        await batchDeleteFiles(datasetId, selectedIds)
        toast.success(t('fileManager.filesDeleted', { ns: 'datasetDocuments', count: selectedIds.length }))
        onSelectedIdsChange([])
      }
      onRefresh()
    }
    catch (e: unknown) {
      const fallback = deleteTarget.kind === 'masked'
        ? t('docMasking.deleteVersionFailed', { ns: 'datasetDocuments' })
        : t('fileManager.fileDeleteFailed', { ns: 'datasetDocuments' })
      toast.error((e as Error)?.message || fallback)
    }
    finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }, [datasetId, deleteTarget, selectedIds, onSelectedIdsChange, onRefresh, t])

  const isPreviewable = useCallback((file: UserUploadFile) => {
    return PREVIEWABLE_EXTS.has(file.ext.toLowerCase())
  }, [])

  const deleteDialogTitle = deleteTarget?.kind === 'single'
    ? t('fileManager.confirmDeleteFile', { ns: 'datasetDocuments', name: deleteTarget.file.original_name })
    : deleteTarget?.kind === 'masked'
      ? t('docMasking.deleteVersionConfirmDesc', { ns: 'datasetDocuments', name: deleteTarget.file.original_name })
      : deleteTarget?.kind === 'batch'
        ? t('fileManager.confirmBatchDelete', { ns: 'datasetDocuments', count: selectedIds.length })
        : ''
  const deleteDialogHeading = deleteTarget?.kind === 'masked'
    ? t('docMasking.deleteVersion', { ns: 'datasetDocuments' })
    : t('fileManager.delete', { ns: 'datasetDocuments' })

  return (
    <div className="flex h-full flex-col">
      {/* Batch action bar */}
      {selectedIds.length > 0 && (
        <div className="flex items-center gap-2 border-b border-divider-subtle px-3 py-2">
          <span className="text-xs text-text-tertiary">
            {t('fileManager.selectedCount', { ns: 'datasetDocuments', count: selectedIds.length })}
          </span>
          <Button
            variant="secondary"
            tone="destructive"
            size="small"
            onClick={() => setDeleteTarget({ kind: 'batch' })}
          >
            {t('fileManager.batchDelete', { ns: 'datasetDocuments' })}
          </Button>
          <Button
            variant="ghost"
            size="small"
            onClick={() => onSelectedIdsChange([])}
          >
            {t('operation.clear', { ns: 'common' })}
          </Button>
        </div>
      )}

      {/* Table */}
      <div
        className={cn('dt-scroll relative min-h-0 flex-1 overflow-auto', scrollHover && 'dt-scroll-hover')}
        onMouseEnter={() => setScrollHover(true)}
        onMouseLeave={() => setScrollHover(false)}
      >
        <table className="w-full min-w-[720px] table-fixed border-collapse border-0 text-sm">
          <thead className="sticky top-0 z-10 h-8 border-b border-divider-subtle bg-components-panel-bg text-xs/8 font-medium text-text-tertiary uppercase">
            <tr>
              <td className="w-10 pl-3">
                <div className="flex items-center" onClick={e => e.stopPropagation()}>
                  <Checkbox
                    className="shrink-0"
                    checked={allSelected}
                    onCheckedChange={handleSelectAll}
                    aria-label={t('operation.selectAll', { ns: 'common' })}
                  />
                </div>
              </td>
              <td className="w-auto">
                <button
                  type="button"
                  className="flex items-center bg-transparent p-0 text-left hover:text-text-secondary"
                  onClick={() => onSortChange('original_name')}
                >
                  {t('fileManager.fileName', { ns: 'datasetDocuments' })}
                  <span
                    className={cn(
                      'ml-0.5 i-ri-arrow-down-line size-3 transition-all',
                      sortBy === 'original_name' ? 'text-text-tertiary' : 'text-text-disabled',
                      sortBy === 'original_name' && sortDir !== 'desc' ? 'rotate-180' : '',
                    )}
                  />
                </button>
              </td>
              <td className="w-24">
                <button
                  type="button"
                  className="flex items-center bg-transparent p-0 text-left hover:text-text-secondary"
                  onClick={() => onSortChange('size_bytes')}
                >
                  {t('fileManager.fileSize', { ns: 'datasetDocuments' })}
                  <span
                    className={cn(
                      'ml-0.5 i-ri-arrow-down-line size-3 transition-all',
                      sortBy === 'size_bytes' ? 'text-text-tertiary' : 'text-text-disabled',
                      sortBy === 'size_bytes' && sortDir !== 'desc' ? 'rotate-180' : '',
                    )}
                  />
                </button>
              </td>
              <td className="w-40">
                <button
                  type="button"
                  className="flex items-center bg-transparent p-0 text-left hover:text-text-secondary"
                  onClick={() => onSortChange('created_at')}
                >
                  {t('fileManager.uploadTime', { ns: 'datasetDocuments' })}
                  <span
                    className={cn(
                      'ml-0.5 i-ri-arrow-down-line size-3 transition-all',
                      sortBy === 'created_at' ? 'text-text-tertiary' : 'text-text-disabled',
                      sortBy === 'created_at' && sortDir !== 'desc' ? 'rotate-180' : '',
                    )}
                  />
                </button>
              </td>
              <td className="w-24 pr-3 text-right">
                {t('fileManager.actions', { ns: 'datasetDocuments' })}
              </td>
            </tr>
          </thead>
          <tbody>
            {pagedFiles.map((file) => {
              const fileType = EXT_TO_FILE_TYPE[file.ext.toLowerCase()] || FileAppearanceTypeEnum.document
              const selected = selectedIds.includes(file.id)
              const isSystem = isSystemRow(file)
              return (
                <tr
                  key={file.id}
                  className={cn(
                    'h-10 border-b border-divider-subtle hover:bg-state-base-hover',
                    selected && 'bg-state-base-hover',
                  )}
                >
                  <td className="pl-3">
                    <div className="flex items-center" onClick={e => e.stopPropagation()}>
                      {isSystem
                        ? null
                        : (
                            <Checkbox
                              className="shrink-0"
                              checked={selected}
                              onCheckedChange={checked => handleSelectOne(file.id, checked as boolean)}
                            />
                          )}
                    </div>
                  </td>
                  <td>
                    <div className="flex items-center gap-2 overflow-hidden">
                      <FileTypeIcon type={fileType} className="size-4 shrink-0" />
                      {isPreviewable(file)
                        ? (
                            <button
                              type="button"
                              className="cursor-pointer truncate text-left text-sm text-text-primary hover:text-text-accent hover:underline"
                              onClick={() => onPreviewFile(file)}
                              title={file.original_name}
                            >
                              {file.original_name}
                            </button>
                          )
                        : (
                            <span className="truncate text-sm text-text-primary" title={file.original_name}>
                              {file.original_name}
                            </span>
                          )}
                    </div>
                  </td>
                  <td className="text-xs text-text-secondary">
                    {formatFileSize(file.size_bytes)}
                  </td>
                  <td className="text-xs text-text-secondary">
                    {file.created_at ? formatTime({ date: file.created_at, dateFormat: 'YYYY/MM/DD HH:mm' }) : '-'}
                  </td>
                  <td className="pr-3 text-right">
                    <div className="flex items-center justify-end gap-1">
                      <a
                        href={buildDownloadUrl(datasetId, file.id)}
                        download={file.original_name}
                        className="flex size-7 items-center justify-center rounded-md text-text-tertiary hover:bg-state-base-hover hover:text-text-primary"
                        title={t('fileManager.download', { ns: 'datasetDocuments' })}
                      >
                        <span className="i-ri-download-line size-4" />
                      </a>
                      {isSystemRow(file) && !isMaskedRow(file)
                        ? null
                        : (
                            <button
                              type="button"
                              className="flex size-7 items-center justify-center rounded-md text-text-tertiary hover:bg-state-base-hover hover:text-text-destructive"
                              title={t('fileManager.delete', { ns: 'datasetDocuments' })}
                              onClick={() => setDeleteTarget(isMaskedRow(file) ? { kind: 'masked', file } : { kind: 'single', file })}
                            >
                              <span className="i-ri-delete-bin-line size-4" />
                            </button>
                          )}
                    </div>
                  </td>
                </tr>
              )
            })}
            {pagedFiles.length === 0 && (
              <tr>
                <td colSpan={5} className="h-32 text-center text-sm text-text-tertiary">
                  {t('fileManager.noFiles', { ns: 'datasetDocuments' })}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {filteredFiles.length > 0 && (
        <Pagination
          className="shrink-0 border-t border-divider-subtle"
          page={safePage}
          totalPages={totalPages}
          onPageChange={onPageChange}
          visiblePageCount={8}
        />
      )}

      {/* Delete confirmation dialog */}
      <AlertDialog open={!!deleteTarget} onOpenChange={open => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {deleteDialogHeading}
            </AlertDialogTitle>
            <AlertDialogDescription className="w-full system-md-regular wrap-break-word whitespace-pre-wrap text-text-tertiary">
              {deleteDialogTitle}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>{t('operation.cancel', { ns: 'common' })}</AlertDialogCancelButton>
            <AlertDialogConfirmButton loading={deleting} disabled={deleting} onClick={handleConfirmDelete}>
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
})

FileList.displayName = 'FileList'

export default FileList
