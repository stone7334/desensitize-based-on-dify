'use client'
import type { FC } from 'react'
import type { LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { CheckboxGroup } from '@langgenius/dify-ui/checkbox-group'
import { cn } from '@langgenius/dify-ui/cn'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import FileTypeIcon from '@/app/components/base/file-uploader/file-type-icon'
import { FileAppearanceTypeEnum } from '@/app/components/base/file-uploader/types'
import { formatNumber } from '@/utils/format'
import { formatTime } from '@/utils/time'

type PaginationProps = {
  className?: string
  current: number
  total: number
  limit?: number
  onChange: (page: number) => void
  onLimitChange?: (limit: number) => void
}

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

function formatCharCount(count: number | null | undefined): string {
  if (count == null || count <= 0)
    return '-'
  if (count < 1000)
    return String(count)
  return `${formatNumber((count / 1000).toFixed(1))}k`
}

export type LocalFileStage
  = | 'pending'
    | 'uploading'
    | 'indexing'
    | 'detecting'
    | 'detected'
    | 'failed'

export type LocalFilePerStage = Record<string, LocalFileStage>

type LocalFileListProps = {
  files: LocalFileInfo[]
  selectedPaths: string[]
  onSelectedPathsChange: (next: string[]) => void
  pagination: PaginationProps
  fileStage?: LocalFilePerStage
  isDetecting: boolean
  onNavigateDocument: (documentId: string) => void
  /**
   * 文档禁传检测（批量任务）optional wiring — both props are additive and
   * default to the legacy behaviour when omitted (the 文档上传检测 page
   * passes neither):
   * - `detectedPaths`: paths with a DETECTED offline-batch result → the
   *   whole row's text turns green and the status cell shows the green
   *   status dot + 已检测 (same styling as masking-local-file-list).
   * - `onFilePreview`: opens the detection-result preview window for the
   *   path (file name becomes clickable with the hand cursor / hover
   *   underline).
   */
  detectedPaths?: Set<string>
  onFilePreview?: (path: string) => void
}

const LocalFileList: FC<LocalFileListProps> = ({
  files = [],
  selectedPaths,
  onSelectedPathsChange,
  pagination,
  isDetecting,
  onNavigateDocument,
  detectedPaths,
  onFilePreview,
}) => {
  const { t } = useTranslation()
  const pageSize = pagination.limit ?? 50
  const totalPages = Math.max(Math.ceil(pagination.total / pageSize), 1)

  const allPaths = useMemo(() => files.map(f => f.absolute_path), [files])

  const handleSelectAll = useCallback((checked: boolean) => {
    if (checked) {
      const merged = Array.from(new Set([...selectedPaths, ...allPaths]))
      onSelectedPathsChange(merged)
    }
    else {
      onSelectedPathsChange(selectedPaths.filter(id => !allPaths.includes(id)))
    }
  }, [selectedPaths, allPaths, onSelectedPathsChange])

  const handleSelectOne = useCallback((path: string, checked: boolean) => {
    if (checked)
      onSelectedPathsChange([...selectedPaths, path])
    else
      onSelectedPathsChange(selectedPaths.filter(id => id !== path))
  }, [selectedPaths, onSelectedPathsChange])

  const allSelected = allPaths.length > 0 && allPaths.every(p => selectedPaths.includes(p))

  // 临时占位：批量任务文件列表的状态列暂不展示具体状态，统一显示"-"。
  // 原状态渲染逻辑（按 fileStage/document_id/available 判定 已检测/失败/
  // 检测中/未检测）已移除，需要恢复时从 git 历史找回。
  // 文档禁传检测（批量任务）传入了 detectedPaths 时改为绿色状态点 + 已检测。
  const renderStatus = (file: LocalFileInfo) => {
    if (detectedPaths?.has(file.absolute_path)) {
      return (
        <span
          className="inline-flex items-center"
          title={t('sensitiveDetection.localFile.statusAvailable', { ns: 'datasetDocuments' })}
        >
          <StatusDot status="success" className="mr-2" />
          <span className="text-xs text-util-colors-green-green-600">
            {t('sensitiveDetection.localFile.statusAvailable', { ns: 'datasetDocuments' })}
          </span>
        </span>
      )
    }
    return (
      <span className="text-xs text-text-tertiary">-</span>
    )
  }

  return (
    <div className="relative mt-3 flex size-full flex-col">
      <CheckboxGroup
        value={selectedPaths}
        onValueChange={nextSelectedPaths => onSelectedPathsChange(nextSelectedPaths)}
        allValues={allPaths}
        className={cn('dt-scroll relative h-0 grow overflow-x-auto')}
      >
        {/* 固定总宽 + table-fixed（与 masking-local-file-list 一致）：侧边栏
            打开挤压容器时列宽不变，容器出横向滚动条而非压缩表头换行。
            48+460+96+96+128+128+128+80 = 1164px，名称列自动分得 460px。 */}
        <table className="w-[1164px] min-w-[1164px] table-fixed border-collapse border-0 text-sm">
          <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
            <tr>
              <td className="w-12">
                <div className="flex items-center" onClick={e => e.stopPropagation()}>
                  <Checkbox
                    className="mr-2 shrink-0"
                    checked={allSelected}
                    onCheckedChange={handleSelectAll}
                    aria-label={t('operation.selectAll', { ns: 'common' })}
                  />
                  #
                </div>
              </td>
              <td>
                {t('list.table.header.fileName', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-24">
                {t('sensitiveDetection.localFile.fileSize', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-24">
                {t('sensitiveDetection.localFile.columnCharCount', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-32">
                {t('sensitiveDetection.localFile.columnAvailable', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-32">
                {t('sensitiveDetection.localFile.columnModTime', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-32">
                {t('sensitiveDetection.localFile.columnUploadTime', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-20">
                {t('list.table.header.action', { ns: 'datasetDocuments' })}
              </td>
            </tr>
          </thead>
          <tbody className="text-text-secondary">
            {files.map((file, index) => {
              const isSelected = selectedPaths.includes(file.absolute_path)
              const docId = file.document_id
              // 文档禁传检测（批量任务）：已检测的行整行文字置绿（与
              // masking-local-file-list 一致），文件名可点击进预览。
              const isDetected = detectedPaths?.has(file.absolute_path) ?? false
              // 文档禁传检测（批量任务）页所有文件均可点击预览——未检测的
              // 行预览纯原文（无敏感标注）。文档上传检测页不传 onFilePreview，
              // canPreview 恒为 false，行为不变。
              const canPreview = !!onFilePreview
              const rowTextColor = isDetected ? 'text-util-colors-green-green-600' : ''
              return (
                <tr
                  key={file.absolute_path}
                  className={cn(
                    'h-8 border-b border-divider-subtle hover:bg-background-default-hover',
                    (docId || canPreview) && 'cursor-pointer',
                  )}
                >
                  <td className="text-left align-middle text-xs text-text-tertiary" onClick={e => e.stopPropagation()}>
                    <div className="flex items-center">
                      <Checkbox
                        checked={isSelected}
                        onCheckedChange={checked => handleSelectOne(file.absolute_path, !!checked)}
                        className="mr-2 shrink-0"
                        aria-label={t('operation.select', { ns: 'common' })}
                      />
                      {index + 1}
                    </div>
                  </td>
                  <td>
                    <div
                      className="mr-6 flex max-w-[460px] items-center"
                      onClick={() => {
                        // 文档禁传检测（批量任务）：已检测行优先进预览窗口；
                        // 文档上传检测页不传 detectedPaths/onFilePreview，
                        // canPreview 恒为 false，保持原有跳文档详情行为不变。
                        if (canPreview)
                          onFilePreview?.(file.absolute_path)
                        else if (docId)
                          onNavigateDocument(docId)
                      }}
                      title={file.absolute_path}
                    >
                      <FileTypeIcon
                        type={EXT_TO_FILE_TYPE[file.extension] ?? FileAppearanceTypeEnum.document}
                        size="sm"
                      />
                      <span
                        className={`grow truncate text-sm ${
                          docId || canPreview ? 'cursor-pointer hover:underline' : ''
                        } ${rowTextColor}`}
                      >
                        {file.name}
                      </span>
                    </div>
                  </td>
                  <td className={cn('text-xs', rowTextColor || 'text-text-tertiary')}>
                    {formatFileSize(file.size)}
                  </td>
                  <td className={cn('text-xs', rowTextColor || 'text-text-tertiary')}>
                    {formatCharCount(file.char_count)}
                  </td>
                  <td className="text-left">
                    {renderStatus(file)}
                  </td>
                  <td className={cn('text-xs', rowTextColor || 'text-text-tertiary')}>
                    {file.mtime
                      ? formatTime({ date: file.mtime * 1000, dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }) })
                      : '-'}
                  </td>
                  <td className={cn('text-xs', rowTextColor || 'text-text-tertiary')}>
                    {file.upload_time
                      ? formatTime({ date: file.upload_time * 1000, dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }) })
                      : '-'}
                  </td>
                  <td>
                    <div className="flex items-center" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        disabled={isDetecting || !docId}
                        aria-label={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                        className="h-6 w-6 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={() => docId && onNavigateDocument(docId)}
                      >
                        <span className="i-ri-more-fill inline-block size-4 align-middle text-components-button-secondary-text" />
                      </button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </CheckboxGroup>

      {!!pagination.total && (
        <Pagination
          className="shrink-0"
          page={pagination.current + 1}
          totalPages={totalPages}
          onPageChange={page => pagination.onChange(page - 1)}
          labels={{
            previous: t('pagination.previous', { ns: 'common' }),
            next: t('pagination.next', { ns: 'common' }),
            editPageNumber: (page, totalPages) => t('pagination.editPageNumber', { ns: 'common', page, totalPages }),
            pageNumberInput: t('pagination.pageNumber', { ns: 'common' }),
          }}
          pageSize={pagination.onLimitChange
            ? {
                value: pageSize,
                options: [10, 25, 50],
                onValueChange: pagination.onLimitChange,
                label: t('pagination.perPage', { ns: 'common' }),
                ariaLabel: t('pagination.perPage', { ns: 'common' }),
              }
            : undefined}
        />
      )}
    </div>
  )
}

export default LocalFileList
