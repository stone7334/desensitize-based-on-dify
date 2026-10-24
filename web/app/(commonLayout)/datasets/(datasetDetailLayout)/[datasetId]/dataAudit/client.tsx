'use client'
import type { FC } from 'react'
import type { DeleteAuditLog, DeleteAuditResult } from '@/service/knowledge/file-manager'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { memo, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Chip from '@/app/components/base/chip'
// eslint-disable-next-line no-restricted-imports -- 沿用带搜索图标与清除按钮的现有输入框，保持与速检文档清单一致
import Input from '@/app/components/base/input'
import Sort from '@/app/components/base/sort'
import { fetchDeleteAuditLogs } from '@/service/knowledge/file-manager'
import { formatTime } from '@/utils/time'
import DataAuditDetailDrawer from './detail-drawer'

type ResultLabelKey
  = | 'dataAudit.resultSuccess'
    | 'dataAudit.resultPartial'
    | 'dataAudit.resultFailed'
    | 'dataAudit.resultRejected'

const RESULT_LABEL: Record<DeleteAuditResult, ResultLabelKey> = {
  success: 'dataAudit.resultSuccess',
  partial: 'dataAudit.resultPartial',
  failed: 'dataAudit.resultFailed',
  rejected: 'dataAudit.resultRejected',
}

const RESULT_COLOR: Record<DeleteAuditResult, string> = {
  success: 'text-text-success',
  partial: 'text-text-warning',
  failed: 'text-text-destructive',
  rejected: 'text-text-destructive',
}

/** Show the trailing "Class.method" of a fully-qualified method path. */
function shortMethod(systemMethod: string): string {
  const parts = systemMethod.split('.')
  return parts.length > 2 ? parts.slice(-2).join('.') : systemMethod
}

type DataAuditProps = {
  datasetId: string
}

const DataAudit: FC<DataAuditProps> = memo(({ datasetId }) => {
  const { t } = useTranslation()
  const [resultFilter, setResultFilter] = useState('')
  const [keyword, setKeyword] = useState('')
  const [sortValue, setSortValue] = useState('-deleted_at')
  const [detail, setDetail] = useState<DeleteAuditLog | null>(null)

  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  // Reset to page 1 when filters change
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- 筛选条件变化时需重置分页
    setPage(1)
  }, [resultFilter, keyword, sortValue])

  const {
    data: auditsRes,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: ['deleteAuditLogs', datasetId, resultFilter, keyword, sortValue, page, pageSize],
    queryFn: () => fetchDeleteAuditLogs(datasetId, {
      result: resultFilter || undefined,
      keyword: keyword || undefined,
      sort: sortValue,
      page,
      limit: pageSize,
    }),
    placeholderData: keepPreviousData,
    staleTime: 0,
  })

  const logs = useMemo(() => auditsRes?.data ?? [], [auditsRes])
  const total = auditsRes?.total ?? 0
  const totalPages = Math.max(Math.ceil(total / pageSize), 1)

  const resultFilterItems = useMemo(() => [
    { value: '', name: t('dataAudit.resultAll', { ns: 'datasetDocuments' }) as string },
    { value: 'success', name: t('dataAudit.resultSuccess', { ns: 'datasetDocuments' }) as string },
    { value: 'partial', name: t('dataAudit.resultPartial', { ns: 'datasetDocuments' }) as string },
    { value: 'failed', name: t('dataAudit.resultFailed', { ns: 'datasetDocuments' }) as string },
    { value: 'rejected', name: t('dataAudit.resultRejected', { ns: 'datasetDocuments' }) as string },
  ], [t])

  const sortItems = useMemo(() => [
    { value: 'deleted_at', name: t('dataAudit.sortDeletedAt', { ns: 'datasetDocuments' }) as string },
  ], [t])

  return (
    <div className="flex h-full flex-col">
      {/* Title section */}
      <div className="flex flex-col justify-center gap-1 px-6 pt-4">
        <h1 className="text-base font-semibold text-text-primary">
          {t('dataAudit.title', { ns: 'datasetDocuments' })}
        </h1>
        <div className="flex items-center space-x-0.5 text-sm font-normal text-text-tertiary">
          <span>{t('dataAudit.desc', { ns: 'datasetDocuments' })}</span>
        </div>
      </div>

      {/* Toolbar section */}
      <div className="flex flex-wrap items-center justify-between px-6 pt-4">
        {/* Left: Filters */}
        <div className="flex items-center gap-2">
          <Chip
            className="w-[160px]"
            showLeftIcon={false}
            value={resultFilter}
            items={resultFilterItems}
            onSelect={item => setResultFilter(item?.value ? String(item.value) : '')}
            onClear={() => setResultFilter('')}
          />
          <Input
            showLeftIcon
            showClearIcon
            wrapperClassName="w-[200px]!"
            placeholder={t('dataAudit.searchPlaceholder', { ns: 'datasetDocuments' })}
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            onClear={() => setKeyword('')}
          />
          <div className="h-3.5 w-px bg-divider-regular"></div>
          <Sort
            order={sortValue.startsWith('-') ? '-' : ''}
            value={sortValue.replace('-', '')}
            items={sortItems}
            onSelect={value => setSortValue(String(value))}
          />
        </div>

        {/* Right: Actions */}
        <div className="flex h-8! items-center justify-center gap-2">
          <Button
            variant="ghost"
            size="small"
            onClick={() => refetch()}
            disabled={isFetching}
          >
            <span className={cn('i-ri-refresh-line size-4', isFetching && 'animate-spin')} />
          </Button>
        </div>
      </div>

      {/* Table */}
      <div className="flex h-0 grow flex-col px-6 pt-4">
        <div className="relative h-0 grow overflow-x-auto">
          <table className="w-full max-w-full min-w-[900px] table-fixed border-collapse border-0 text-sm">
            <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
              <tr>
                <td className="w-12 pl-3">#</td>
                <td>{t('dataAudit.col.fileName', { ns: 'datasetDocuments' })}</td>
                <td className="w-28">{t('dataAudit.col.operator', { ns: 'datasetDocuments' })}</td>
                <td className="w-28">{t('dataAudit.col.menu', { ns: 'datasetDocuments' })}</td>
                <td className="w-56">{t('dataAudit.col.method', { ns: 'datasetDocuments' })}</td>
                <td className="w-44">{t('dataAudit.col.deletedAt', { ns: 'datasetDocuments' })}</td>
                <td className="w-24">{t('dataAudit.col.result', { ns: 'datasetDocuments' })}</td>
                <td className="w-16 pr-3 text-right">{t('dataAudit.col.action', { ns: 'datasetDocuments' })}</td>
              </tr>
            </thead>
            <tbody className="text-text-secondary">
              {logs.map((log, index) => (
                <tr
                  key={log.id}
                  className="h-10 cursor-pointer border-b border-divider-subtle hover:bg-state-base-hover"
                  onClick={() => setDetail(log)}
                >
                  <td className="pl-3 text-xs text-text-tertiary">
                    {(page - 1) * pageSize + index + 1}
                  </td>
                  <td>
                    <span className="block truncate text-xs text-text-primary" title={log.file_name}>
                      {log.file_name}
                    </span>
                  </td>
                  <td>
                    <span className="block truncate text-xs" title={log.operator_name}>
                      {log.operator_name}
                    </span>
                  </td>
                  <td>
                    <span className="block truncate text-xs" title={log.menu_name}>
                      {log.menu_name}
                    </span>
                  </td>
                  <td>
                    <span className="block truncate font-mono text-xs text-text-tertiary" title={log.system_method}>
                      {shortMethod(log.system_method)}
                    </span>
                  </td>
                  <td className="text-xs">
                    {log.deleted_at ? formatTime({ date: log.deleted_at, dateFormat: 'YYYY/MM/DD HH:mm:ss' }) : '-'}
                  </td>
                  <td>
                    <span className={cn('inline-flex items-center gap-1 text-xs', RESULT_COLOR[log.result] ?? 'text-text-tertiary')}>
                      <span className="inline-block size-1.5 rounded-full bg-current" />
                      {t(RESULT_LABEL[log.result], { ns: 'datasetDocuments' })}
                    </span>
                  </td>
                  <td className="pr-3 text-right">
                    <Button
                      variant="ghost"
                      size="small"
                      onClick={(e) => {
                        e.stopPropagation()
                        setDetail(log)
                      }}
                    >
                      <span className="i-ri-eye-line size-4" />
                    </Button>
                  </td>
                </tr>
              ))}
              {logs.length === 0 && (
                <tr>
                  <td colSpan={8} className="h-32 text-center text-sm text-text-tertiary">
                    {t('dataAudit.empty', { ns: 'datasetDocuments' })}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {!!total && (
          <Pagination
            className="shrink-0"
            page={page}
            totalPages={totalPages}
            onPageChange={setPage}
            labels={{
              previous: t('pagination.previous', { ns: 'common' }),
              next: t('pagination.next', { ns: 'common' }),
              editPageNumber: (p, totalPageCount) => t('pagination.editPageNumber', { ns: 'common', page: p, totalPages: totalPageCount }),
              pageNumberInput: t('pagination.pageNumber', { ns: 'common' }),
            }}
            pageSize={{
              value: pageSize,
              options: [10, 25, 50],
              onValueChange: setPageSize,
              label: t('pagination.perPage', { ns: 'common' }),
              ariaLabel: t('pagination.perPage', { ns: 'common' }),
            }}
          />
        )}
      </div>

      {/* Detail drawer */}
      {detail && (
        <DataAuditDetailDrawer log={detail} onClose={() => setDetail(null)} />
      )}
    </div>
  )
})

DataAudit.displayName = 'DataAudit'

export default DataAudit
