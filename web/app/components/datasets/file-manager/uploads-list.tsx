'use client'
import type { FC } from 'react'
import type { UploadSessionStatus, UserUploadSession } from '@/service/knowledge/file-manager'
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
import { CheckboxGroup } from '@langgenius/dify-ui/checkbox-group'
import { cn } from '@langgenius/dify-ui/cn'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { toast } from '@langgenius/dify-ui/toast'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Chip from '@/app/components/base/chip'
// eslint-disable-next-line no-restricted-imports -- 继续使用带搜索图标与清除按钮的现有输入框，避免改动既有样式
import Input from '@/app/components/base/input'
import { useRouter } from '@/next/navigation'
import {
  cancelUpload,
  deleteUploadSessionRecord,
  fetchUploadSessions,
  pauseUpload,
} from '@/service/knowledge/file-manager'
import { formatTime } from '@/utils/time'
import {
  cancelPumpedSession,
  hasPumpFile,
  pausePumpedSession,
  resumePumpedSession,
  retryMergePumpedSession,
} from './hooks/upload-pump'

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

const STATUS_LABEL: Record<UploadSessionStatus, 'fileManager.statusPending' | 'fileManager.statusUploading' | 'fileManager.statusPaused' | 'fileManager.statusSuccess' | 'fileManager.statusFailed' | 'fileManager.statusCanceled'> = {
  pending: 'fileManager.statusPending',
  uploading: 'fileManager.statusUploading',
  paused: 'fileManager.statusPaused',
  success: 'fileManager.statusSuccess',
  failed: 'fileManager.statusFailed',
  canceled: 'fileManager.statusCanceled',
}

const STATUS_COLOR: Record<UploadSessionStatus, string> = {
  pending: 'text-text-tertiary',
  uploading: 'text-text-accent',
  paused: 'text-text-tertiary',
  success: 'text-text-success',
  failed: 'text-text-destructive',
  canceled: 'text-text-tertiary',
}

type DeleteTarget
  = | { kind: 'single', session: UserUploadSession }
    | { kind: 'batch', ids: string[] }
    | null

type UploadsListProps = {
  datasetId: string
}

const UploadsList: FC<UploadsListProps> = memo(({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const [statusFilter, setStatusFilter] = useState<UploadSessionStatus | ''>('')
  const [nameFilter, setNameFilter] = useState('')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null)
  const [deleting, setDeleting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [resumeTarget, setResumeTarget] = useState<UserUploadSession | null>(null)

  // Client-side pagination
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)
  // Reset to page 1 when filters change
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- 筛选条件变化时需重置分页
    setPage(1)
  }, [statusFilter, nameFilter])

  const {
    data: sessionsRes,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: ['fileManagerUploads', datasetId, statusFilter, nameFilter, page, pageSize],
    queryFn: () => fetchUploadSessions(datasetId, {
      status: statusFilter || undefined,
      name: nameFilter || undefined,
      page,
      limit: pageSize,
    }),
    placeholderData: keepPreviousData,
    staleTime: 0,
    // Auto-poll while any session in the current view is still in-flight.
    // Stops as soon as every row lands in a terminal state — we don't waste
    // requests on an idle table.  `refetchInterval` is ignored while the
    // browser tab is hidden (React Query pauses it automatically).
    refetchInterval: (query) => {
      const rows = (query.state.data as { sessions?: UserUploadSession[] } | undefined)?.sessions ?? []
      const hasActive = rows.some(s => s.status === 'pending' || s.status === 'uploading' || s.status === 'paused')
      return hasActive ? 2_000 : false
    },
  })

  const sessions = useMemo(() => sessionsRes?.sessions ?? [], [sessionsRes])
  const total = sessionsRes?.total ?? 0
  const totalPages = Math.max(Math.ceil(total / pageSize), 1)

  const handlePause = useCallback(async (session: UserUploadSession) => {
    try {
      // If the pump is mid-upload on this session, stop it first so the
      // chunk loop doesn't keep sending after the backend flips to PAUSED.
      pausePumpedSession(session.id)
      await pauseUpload(datasetId, session.id)
      toast.success(t('fileManager.sessionPaused', { ns: 'datasetDocuments' }))
      refetch()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('fileManager.sessionPauseFailed', { ns: 'datasetDocuments' }))
    }
  }, [datasetId, refetch, t])

  const handleCancel = useCallback(async (session: UserUploadSession) => {
    try {
      // Drop the in-memory File and abort any in-flight chunk loop first.
      cancelPumpedSession(session.id)
      await cancelUpload(datasetId, session.id)
      toast.success(t('fileManager.sessionCanceled', { ns: 'datasetDocuments' }))
      refetch()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('fileManager.sessionCancelFailed', { ns: 'datasetDocuments' }))
    }
  }, [datasetId, refetch, t])

  const handleResumeClick = useCallback((session: UserUploadSession) => {
    // Fast path: the pump still holds the File in memory (paused while
    // uploading) — resume immediately without asking the user to re-pick it.
    if (hasPumpFile(session.id)) {
      resumePumpedSession(datasetId, session.id)
        .then(() => {
          toast.success(t('fileManager.sessionResumed', { ns: 'datasetDocuments' }))
          refetch()
        })
        .catch((e: unknown) => {
          toast.error((e as Error)?.message || t('fileManager.sessionResumeFailed', { ns: 'datasetDocuments' }))
        })
      return
    }
    // All chunks already reached the server (only the merge failed) — retry
    // it directly.  The target folder is stored on the session, so no local
    // bytes (and no folder re-selection) are required.
    if (session.uploaded_count >= session.total_chunks) {
      retryMergePumpedSession(datasetId, session.id)
        .then(() => {
          toast.success(t('fileManager.sessionResumed', { ns: 'datasetDocuments' }))
          refetch()
        })
        .catch((e: unknown) => {
          toast.error((e as Error)?.message || t('fileManager.sessionResumeFailed', { ns: 'datasetDocuments' }))
        })
      return
    }
    // Bytes are still missing locally (page refresh) — the browser cannot
    // read them again by itself, so the user must re-pick the same file.
    toast.info(t('fileManager.resumeNeedFile', { ns: 'datasetDocuments' }))
    setResumeTarget(session)
    // Reset file input so the same file can be re-selected
    if (fileInputRef.current)
      fileInputRef.current.value = ''
    fileInputRef.current?.click()
  }, [datasetId, refetch, t])

  const handleResumeFileSelected = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file || !resumeTarget)
      return

    try {
      // Verify hash matches
      const buf = await file.arrayBuffer()
      const hashBuf = await crypto.subtle.digest('SHA-256', buf)
      const hash = Array.from(new Uint8Array(hashBuf))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('')

      if (hash !== resumeTarget.file_hash) {
        toast.error(t('fileManager.hashMismatch', { ns: 'datasetDocuments' }))
        return
      }

      await resumePumpedSession(datasetId, resumeTarget.id, file)
      toast.success(t('fileManager.sessionResumed', { ns: 'datasetDocuments' }))
      refetch()
    }
    catch (err: unknown) {
      toast.error((err as Error)?.message || t('fileManager.sessionResumeFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setResumeTarget(null)
    }
  }, [datasetId, resumeTarget, refetch, t])

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteTarget)
      return
    setDeleting(true)
    try {
      if (deleteTarget.kind === 'single') {
        await deleteUploadSessionRecord(datasetId, deleteTarget.session.id)
        toast.success(t('fileManager.sessionDeleted', { ns: 'datasetDocuments' }))
      }
      else {
        // Batch delete via individual calls (no batch endpoint for sessions)
        for (const id of deleteTarget.ids)
          await deleteUploadSessionRecord(datasetId, id)
        toast.success(t('fileManager.sessionsDeleted', { ns: 'datasetDocuments', count: deleteTarget.ids.length }))
        setSelectedIds([])
      }
      refetch()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('fileManager.sessionDeleteFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }, [datasetId, deleteTarget, refetch, t])

  const deleteDialogTitle = deleteTarget?.kind === 'single'
    ? t('fileManager.confirmDeleteSession', { ns: 'datasetDocuments', name: deleteTarget.session.original_name })
    : deleteTarget?.kind === 'batch'
      ? t('fileManager.confirmBatchDeleteSession', { ns: 'datasetDocuments', count: deleteTarget.ids.length })
      : ''

  const statusFilterItems = useMemo(() => [
    { value: '', name: t('fileManager.allStatus', { ns: 'datasetDocuments' }) as string },
    { value: 'pending', name: t('fileManager.statusPending', { ns: 'datasetDocuments' }) as string },
    { value: 'uploading', name: t('fileManager.statusUploading', { ns: 'datasetDocuments' }) as string },
    { value: 'paused', name: t('fileManager.statusPaused', { ns: 'datasetDocuments' }) as string },
    { value: 'success', name: t('fileManager.statusSuccess', { ns: 'datasetDocuments' }) as string },
    { value: 'failed', name: t('fileManager.statusFailed', { ns: 'datasetDocuments' }) as string },
    { value: 'canceled', name: t('fileManager.statusCanceled', { ns: 'datasetDocuments' }) as string },
  ], [t])

  return (
    <div className="flex h-full flex-col">
      {/* Hidden file input for resume */}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        onChange={handleResumeFileSelected}
      />

      {/* Title section */}
      <div className="flex flex-col justify-center gap-1 px-6 pt-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => router.push(`/datasets/${datasetId}/fileManager`)}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-text-tertiary hover:bg-state-base-hover hover:text-text-primary"
            title={t('fileManager.back', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-arrow-left-line size-4" />
          </button>
          <h1 className="text-base font-semibold text-text-primary">
            {t('fileManager.uploadList', { ns: 'datasetDocuments' })}
          </h1>
        </div>
      </div>

      {/* Toolbar section */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-6 pt-3 pb-2">
        {/* Left: Filters */}
        <div className="flex items-center gap-2">
          <Chip
            className="w-[160px]"
            showLeftIcon={false}
            value={statusFilter}
            items={statusFilterItems}
            onSelect={item => setStatusFilter((item?.value ?? '') as UploadSessionStatus | '')}
            onClear={() => setStatusFilter('')}
          />
          <Input
            showLeftIcon
            showClearIcon
            wrapperClassName="w-[200px]!"
            value={nameFilter}
            onChange={e => setNameFilter(e.target.value)}
            onClear={() => setNameFilter('')}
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

      {/* Batch action bar */}
      {selectedIds.length > 0 && (
        <div className="flex items-center gap-2 px-6 py-1">
          <span className="text-xs text-text-tertiary">
            {t('fileManager.selectedCount', { ns: 'datasetDocuments', count: selectedIds.length })}
          </span>
          <Button
            variant="secondary"
            tone="destructive"
            size="small"
            onClick={() => setDeleteTarget({ kind: 'batch', ids: selectedIds })}
          >
            {t('fileManager.batchDelete', { ns: 'datasetDocuments' })}
          </Button>
          <Button
            variant="ghost"
            size="small"
            onClick={() => setSelectedIds([])}
          >
            {t('operation.clear', { ns: 'common' })}
          </Button>
        </div>
      )}

      {/* Table */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-6">
        <CheckboxGroup
          value={selectedIds}
          onValueChange={next => setSelectedIds(next)}
          allValues={sessions.map(s => s.id)}
          className="relative h-0 grow overflow-auto"
        >
          <table className="w-full min-w-[900px] table-fixed border-collapse border-0 text-sm">
            <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
              <tr>
                <td className="w-10">
                  <div className="flex items-center" onClick={e => e.stopPropagation()}>
                    <Checkbox
                      className="mr-2 shrink-0"
                      parent
                      aria-label={t('operation.selectAll', { ns: 'common' })}
                    />
                  </div>
                </td>
                <td>
                  {t('fileManager.fileName', { ns: 'datasetDocuments' })}
                </td>
                <td className="w-24">
                  {t('fileManager.fileSize', { ns: 'datasetDocuments' })}
                </td>
                <td className="w-28">
                  {t('fileManager.progress', { ns: 'datasetDocuments' })}
                </td>
                <td className="w-24">
                  {t('fileManager.status', { ns: 'datasetDocuments' })}
                </td>
                <td className="w-40">
                  {t('fileManager.uploadTime', { ns: 'datasetDocuments' })}
                </td>
                <td className="w-40 pr-2 text-right">
                  {t('fileManager.actions', { ns: 'datasetDocuments' })}
                </td>
              </tr>
            </thead>
            <tbody className="text-text-secondary">
              {sessions.map((session) => {
                const progressPct = session.total_chunks > 0
                  ? Math.round((session.uploaded_count / session.total_chunks) * 100)
                  : 0
                return (
                  <tr
                    key={session.id}
                    className="h-10 border-b border-divider-subtle hover:bg-state-base-hover"
                  >
                    <td>
                      <div className="flex items-center" onClick={e => e.stopPropagation()}>
                        <Checkbox
                          className="mr-2 shrink-0"
                          aria-label={session.original_name}
                        />
                      </div>
                    </td>
                    <td>
                      <span className="truncate text-xs text-text-primary" title={session.original_name}>
                        {session.original_name}
                      </span>
                    </td>
                    <td className="text-xs text-text-secondary">
                      {formatFileSize(session.size_bytes)}
                    </td>
                    <td>
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 w-16 overflow-hidden rounded-full bg-divider-subtle">
                          <div
                            className={cn(
                              'h-full rounded-full',
                              session.status === 'success' ? 'bg-text-success' : 'bg-text-accent',
                            )}
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                        <span className="text-xs text-text-tertiary">
                          {session.uploaded_count}
                          /
                          {session.total_chunks}
                        </span>
                      </div>
                    </td>
                    <td>
                      <span className={cn('text-xs', STATUS_COLOR[session.status])}>
                        {t(STATUS_LABEL[session.status], { ns: 'datasetDocuments' })}
                      </span>
                    </td>
                    <td className="text-xs text-text-secondary">
                      {session.created_at ? formatTime({ date: session.created_at, dateFormat: 'YYYY/MM/DD HH:mm' }) : '-'}
                    </td>
                    <td className="pr-2 text-right">
                      <div className="flex items-center justify-end gap-1">
                        {session.status === 'failed' && (
                          <Button
                            variant="ghost-accent"
                            size="small"
                            onClick={() => handleResumeClick(session)}
                          >
                            {t('fileManager.resume', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
                        {(session.status === 'pending' || session.status === 'uploading') && (
                          <Button
                            variant="ghost"
                            size="small"
                            onClick={() => handlePause(session)}
                          >
                            {t('fileManager.pause', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
                        {session.status === 'paused' && (
                          <Button
                            variant="ghost-accent"
                            size="small"
                            onClick={() => handleResumeClick(session)}
                          >
                            {t('fileManager.resume', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
                        {(session.status === 'pending' || session.status === 'uploading' || session.status === 'paused') && (
                          <Button
                            variant="ghost"
                            size="small"
                            onClick={() => handleCancel(session)}
                          >
                            {t('fileManager.cancel', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => setDeleteTarget({ kind: 'single', session })}
                        >
                          <span className="i-ri-delete-bin-line size-4" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                )
              })}
              {sessions.length === 0 && (
                <tr>
                  <td colSpan={7} className="h-32 text-center text-sm text-text-tertiary">
                    {isFetching
                      ? (
                          <span className="inline-flex items-center gap-2">
                            <span className="i-ri-loader-4-line size-4 animate-spin" />
                            {t('fileManager.sessionsLoading', { ns: 'datasetDocuments' })}
                          </span>
                        )
                      : t('fileManager.noSessions', { ns: 'datasetDocuments' })}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </CheckboxGroup>
      </div>

      {/* Pagination */}
      {!!sessions.length && (
        <div className="px-6 py-2">
          <Pagination
            className="shrink-0"
            page={page}
            totalPages={totalPages}
            onPageChange={setPage}
            visiblePageCount={8}
            siblingCount={1}
            boundaryCount={1}
            labels={{
              previous: t('pagination.previous', { ns: 'common' }),
              next: t('pagination.next', { ns: 'common' }),
              editPageNumber: (p, total) => t('pagination.editPageNumber', { ns: 'common', page: p, totalPages: total }),
              pageNumberInput: t('pagination.pageNumber', { ns: 'common' }),
            }}
            pageSize={{
              value: pageSize,
              options: [10, 25, 50, 100, 200],
              onValueChange: setPageSize,
              label: t('pagination.perPage', { ns: 'common' }),
              ariaLabel: t('pagination.perPage', { ns: 'common' }),
            }}
          />
        </div>
      )}

      {/* Delete confirmation dialog */}
      <AlertDialog open={!!deleteTarget} onOpenChange={open => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('fileManager.delete', { ns: 'datasetDocuments' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="w-full system-md-regular wrap-break-word whitespace-pre-wrap text-text-tertiary">
              {deleteDialogTitle}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>{t('operation.cancel', { ns: 'common' })}</AlertDialogCancelButton>
            <AlertDialogConfirmButton loading={deleting} disabled={deleting} onClick={handleDeleteConfirm}>
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
})

UploadsList.displayName = 'UploadsList'

export default UploadsList
