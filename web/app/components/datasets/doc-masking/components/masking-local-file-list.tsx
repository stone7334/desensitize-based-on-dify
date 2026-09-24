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

type MaskingLocalFileListProps = {
  files: LocalFileInfo[]
  selectedPaths: string[]
  onSelectedPathsChange: (next: string[]) => void
  pagination: PaginationProps
  isDetecting: boolean
  onPreviewFile: (file: LocalFileInfo) => void
}

const MaskingLocalFileList: FC<MaskingLocalFileListProps> = ({
  files = [],
  selectedPaths,
  onSelectedPathsChange,
  pagination,
  isDetecting,
  onPreviewFile,
}) => {
  const { t } = useTranslation()
  const pageSize = pagination.limit ?? 10
  const totalPages = Math.max(Math.ceil(pagination.total / pageSize), 1)

  // Filter out Word temp lock files (~$...)
  const visibleFiles = useMemo(
    () => files.filter(f => !f.name.startsWith('~$')),
    [files],
  )

  const allPaths = useMemo(() => visibleFiles.map(f => f.absolute_path), [visibleFiles])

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

  // Files supported by the before/after compare view (docx-preview or the
  // Univer-based xlsx compare page).  Legacy .doc is converted to .docx and
  // .xls to .xlsx on the fly by the backend download endpoint.
  const isPreviewable = (file: LocalFileInfo) => {
    const ext = file.extension?.toLowerCase()
    return ext === 'docx' || ext === 'doc' || ext === 'xlsx' || ext === 'xls'
  }

  const renderStatus = (file: LocalFileInfo) => {
    if (file.masked) {
      return (
        <span
          className="inline-flex items-center"
          title={t('docMasking.statusMasked', { ns: 'datasetDocuments' })}
        >
          <StatusDot status="success" className="mr-2" />
          <span className="text-xs">
            {t('docMasking.statusMasked', { ns: 'datasetDocuments' })}
          </span>
        </span>
      )
    }
    if (file.masked_copy) {
      return (
        <span
          className="inline-flex items-center"
          title={t('docMasking.statusMaskedCopy', { ns: 'datasetDocuments' })}
        >
          <StatusDot
            status="normal"
            className="mr-2 border-util-colors-orange-orange-500 bg-util-colors-orange-orange-500 shadow-none"
          />
          <span className="text-xs">
            {t('docMasking.statusMaskedCopy', { ns: 'datasetDocuments' })}
          </span>
        </span>
      )
    }
    return (
      <span
        className="inline-flex items-center"
        title={t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' })}
      >
        <StatusDot status="disabled" className="mr-2" />
        <span className="text-xs text-text-tertiary">
          {t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' })}
        </span>
      </span>
    )
  }

  return (
    <div className="relative mt-3 flex size-full flex-col">
      <CheckboxGroup
        value={selectedPaths}
        onValueChange={nextSelectedPaths => onSelectedPathsChange(nextSelectedPaths)}
        allValues={allPaths}
        className={cn('dt-scroll relative h-0 grow overflow-x-auto')}
        onMouseEnter={(e) => {
          e.currentTarget.classList.add('dt-scroll-hover')
        }}
        onMouseLeave={(e) => {
          e.currentTarget.classList.remove('dt-scroll-hover')
        }}
      >
        <table className="w-[1068px] min-w-[1068px] table-fixed border-collapse border-0 text-sm">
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
              <td className="w-[460px]">
                {t('list.table.header.fileName', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-24">
                {t('sensitiveDetection.localFile.fileSize', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-32">
                {t('sensitiveDetection.localFile.columnAvailable', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-32">
                {t('sensitiveDetection.localFile.columnModTime', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-32">
                {t('docMasking.columnMaskedTime', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-20">
                {t('list.table.header.action', { ns: 'datasetDocuments' })}
              </td>
            </tr>
          </thead>
          <tbody className="text-text-secondary">
            {visibleFiles.map((file, index) => {
              const isSelected = selectedPaths.includes(file.absolute_path)
              const canPreview = isPreviewable(file)
              const isMaskedCopy = !!file.masked_copy
              // Colour the whole row's text by masking status: masked source →
              // green, masked copy → orange, everything else keeps defaults.
              const rowTextColor = file.masked_copy
                ? 'text-util-colors-orange-orange-600'
                : file.masked
                  ? 'text-util-colors-green-green-600'
                  : ''
              const cellTextColor = rowTextColor ? '' : 'text-text-tertiary'
              return (
                <tr
                  key={file.absolute_path}
                  className={cn(
                    'h-8 border-b border-divider-subtle hover:bg-background-default-hover',
                    canPreview ? 'cursor-pointer' : '',
                    rowTextColor,
                  )}
                >
                  <td className={cn('text-left align-middle text-xs', cellTextColor)} onClick={e => e.stopPropagation()}>
                    <div className="flex items-center">
                      <Checkbox
                        checked={isSelected}
                        disabled={isMaskedCopy}
                        onCheckedChange={checked => handleSelectOne(file.absolute_path, !!checked)}
                        className={cn('mr-2 shrink-0', isMaskedCopy && 'opacity-40')}
                        aria-label={t('operation.select', { ns: 'common' })}
                      />
                      {index + 1}
                    </div>
                  </td>
                  <td>
                    <div
                      className="mr-6 flex w-full min-w-0 items-center"
                      onClick={() => canPreview && onPreviewFile(file)}
                      title={file.absolute_path}
                    >
                      <FileTypeIcon
                        type={EXT_TO_FILE_TYPE[file.extension] ?? FileAppearanceTypeEnum.document}
                        size="sm"
                      />
                      <span className={`min-w-0 grow truncate text-sm ${canPreview ? 'cursor-pointer hover:underline' : ''}`}>
                        {file.name}
                      </span>
                    </div>
                  </td>
                  <td className={cn('text-xs', cellTextColor)}>
                    {formatFileSize(file.size)}
                  </td>
                  <td className="text-left">
                    {renderStatus(file)}
                  </td>
                  <td className={cn('text-xs', cellTextColor)}>
                    {file.mtime
                      ? formatTime({ date: file.mtime * 1000, dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }) })
                      : '-'}
                  </td>
                  <td className={cn('text-xs', cellTextColor)}>
                    {file.masked_at
                      ? formatTime({ date: file.masked_at * 1000, dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }) })
                      : '-'}
                  </td>
                  <td>
                    <div className="flex items-center" onClick={e => e.stopPropagation()}>
                      {canPreview && (
                        <button
                          type="button"
                          disabled={isDetecting}
                          aria-label={t('docMasking.previewCompare', { ns: 'datasetDocuments' })}
                          title={t('docMasking.previewCompare', { ns: 'datasetDocuments' })}
                          className="mr-1 h-6 w-6 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                          onClick={() => onPreviewFile(file)}
                        >
                          <span className="i-ri-eye-line inline-block size-4 align-middle text-components-button-secondary-text" />
                        </button>
                      )}
                      <span className="i-ri-more-fill inline-block size-4 align-middle text-components-button-secondary-text" />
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

export default MaskingLocalFileList
