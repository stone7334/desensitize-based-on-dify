'use client'
import type { TFunction } from 'i18next'
import type { FC } from 'react'
import type { DocMaskingTask, DocMaskingTaskFile } from '@/service/knowledge/doc-masking-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { useTranslation } from 'react-i18next'

type SelectedFileInfo = {
  name: string
  path: string
}

type DocMaskingSidebarProps = {
  task: DocMaskingTask | null
  files: DocMaskingTaskFile[]
  onRunTask: () => void
  onStopTask: () => void
  isRunning: boolean
  className?: string
  selectedFiles?: SelectedFileInfo[]
  onClearAllSelected?: () => void
  onRemoveSelectedFile?: (path: string) => void
}

const fileStatusIcon = (status: string, t: TFunction) => {
  switch (status) {
    case 'masked':
      return (
        <span
          className="i-heroicons-check-circle-solid size-4 text-util-colors-green-green-500"
          title={t('docMasking.fileMasked', { ns: 'datasetDocuments' })}
        />
      )
    case 'failed':
      return (
        <span
          className="i-ri-close-circle-fill size-4 text-util-colors-red-red-500"
          title={t('docMasking.fileFailed', { ns: 'datasetDocuments' })}
        />
      )
    case 'masking':
      return (
        <span
          className="i-ri-loader-2-line size-4 animate-spin text-text-accent"
          title={t('docMasking.fileMasking', { ns: 'datasetDocuments' })}
        />
      )
    default:
      return (
        <span
          className="i-ri-time-line size-4 text-text-tertiary"
          title={t('docMasking.pendingFile', { ns: 'datasetDocuments' })}
        />
      )
  }
}

const statusLabel = (status: string, t: TFunction) => {
  const map: Record<string, string> = {
    pending: t('docMasking.statusPending', { ns: 'datasetDocuments' }),
    masking: t('docMasking.statusMasking', { ns: 'datasetDocuments' }),
    masked: t('docMasking.statusMasked', { ns: 'datasetDocuments' }),
    failed: t('docMasking.fileFailed', { ns: 'datasetDocuments' }),
    running: t('docMasking.statusRunning', { ns: 'datasetDocuments' }),
    interrupted: t('docMasking.statusInterrupted', { ns: 'datasetDocuments' }),
    completed: t('docMasking.statusCompleted', { ns: 'datasetDocuments' }),
  }
  return map[status] ?? status
}

const DocMaskingSidebar: FC<DocMaskingSidebarProps> = ({
  task,
  files,
  onRunTask,
  onStopTask,
  isRunning,
  className,
  selectedFiles = [],
  onClearAllSelected,
  onRemoveSelectedFile,
}) => {
  const { t } = useTranslation()

  const hasTask = !!task
  const taskName = task?.name ?? ''
  const taskStatus = task?.status ?? 'pending'
  const taskDescription = task?.description ?? ''
  const currentFileName = task?.current_file_name ?? ''
  const isTaskRunning = taskStatus === 'running'
  const totalFiles = task?.total_files ?? 0
  const currentFileIndex = task?.current_file_index ?? 0
  const completedFiles = task?.completed_files ?? 0
  const progressPercent = taskStatus === 'completed'
    ? 100
    : totalFiles > 0
      ? Math.round((completedFiles / totalFiles) * 100)
      : 0
  const paragraphIndex = task?.current_paragraph_index ?? 0
  const paragraphTotal = task?.current_paragraph_total ?? 0
  const paragraphPercent = paragraphTotal > 0
    ? Math.round((paragraphIndex / paragraphTotal) * 100)
    : 0

  return (
    <div className={`flex h-full min-h-0 w-[320px] shrink-0 flex-col gap-y-3 overflow-hidden pr-2 ${className || ''}`}>
      {hasTask && (
        <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-sm font-semibold text-text-primary">
              {taskName}
            </div>
            <div className="flex items-center gap-1">
              {isTaskRunning && <span className="size-1.5 animate-pulse rounded-full bg-text-accent" />}
              <span className="system-xs-medium text-text-tertiary">
                {statusLabel(taskStatus, t)}
              </span>
            </div>
          </div>

          {taskDescription && (
            <div className="mb-3 line-clamp-2 text-xs text-text-tertiary">
              {taskDescription}
            </div>
          )}

          {/* Progress */}
          {totalFiles > 0 && (
            <div className="mb-3">
              <div className="flex items-center justify-between text-xs text-text-tertiary">
                <span>
                  {t('docMasking.progressFile', { ns: 'datasetDocuments' })}
                  :
                  {' '}
                  {isTaskRunning
                    ? `${currentFileIndex + 1}/${totalFiles}`
                    : `${completedFiles}/${totalFiles}`}
                </span>
                <span className="text-text-tertiary">
                  {progressPercent}
                  %
                </span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                <div
                  className="h-full rounded-full bg-util-colors-blue-blue-500 transition-all duration-300"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>
          )}

          {/* Paragraph masking progress within the current file (running only) */}
          {isTaskRunning && (
            <div className="mb-3">
              <div className="flex items-center justify-between text-xs text-text-tertiary">
                <span>
                  {t('docMasking.progressParagraph', { ns: 'datasetDocuments' })}
                  :
                  {' '}
                  {paragraphIndex}
                  /
                  {paragraphTotal}
                </span>
              </div>
              <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                <div
                  className="h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300"
                  style={{ width: `${paragraphPercent}%` }}
                />
              </div>
            </div>
          )}

          {isTaskRunning && currentFileName && (
            <div className="mb-3 text-xs text-text-secondary">
              {t('docMasking.currentFile', { ns: 'datasetDocuments' })}
              :
              {' '}
              <span className="truncate text-text-primary">{currentFileName}</span>
            </div>
          )}

          {/* Action buttons */}
          <div className="flex items-center gap-2">
            {!isTaskRunning
              ? (
                  <Button
                    variant="primary"
                    size="small"
                    onClick={onRunTask}
                    disabled={isRunning}
                    loading={isRunning}
                  >
                    {t('docMasking.startMasking', { ns: 'datasetDocuments' })}
                  </Button>
                )
              : (
                  <Button
                    variant="primary"
                    tone="destructive"
                    size="small"
                    onClick={onStopTask}
                  >
                    {t('docMasking.stopTask', { ns: 'datasetDocuments' })}
                  </Button>
                )}
          </div>
        </div>
      )}

      {hasTask && files.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-3">
          <div className="mb-2 shrink-0 text-xs font-medium text-text-tertiary">
            {t('docMasking.taskFiles', { ns: 'datasetDocuments' })}
            (
            {files.length}
            )
          </div>
          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
            {files.map(file => (
              <div
                key={file.id}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-state-base-hover"
              >
                <div className="shrink-0">
                  {fileStatusIcon(file.status, t)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs text-text-primary" title={file.file_path}>
                    {file.file_name}
                  </div>
                  {file.status === 'masked' && file.output_file_name && (
                    <div
                      className="truncate text-[10px] text-text-tertiary"
                      title={file.output_path ?? file.output_file_name}
                    >
                      {t('docMasking.maskedCopy', { ns: 'datasetDocuments' })}
                      :
                      {' '}
                      {file.output_file_name}
                    </div>
                  )}
                  {file.status === 'failed' && file.error_message && (
                    <div className="truncate text-[10px] text-util-colors-red-red-500" title={file.error_message}>
                      {file.error_message}
                    </div>
                  )}
                </div>
                {file.status === 'masked' && (
                  <div className="shrink-0 text-[10px] text-text-tertiary" title={t('docMasking.maskSummary', { ns: 'datasetDocuments', text: file.text_entities_count, images: file.images_masked_count })}>
                    {t('docMasking.maskSummaryShort', { ns: 'datasetDocuments', text: file.text_entities_count, images: file.images_masked_count })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {!hasTask && selectedFiles.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-3">
          <div className="mb-2 flex shrink-0 items-center justify-between">
            <div className="text-xs font-medium text-text-tertiary">
              {t('docMasking.selectedFiles', { ns: 'datasetDocuments' })}
              (
              {selectedFiles.length}
              )
            </div>
            {onClearAllSelected && (
              <button
                type="button"
                className="rounded-md bg-util-colors-blue-blue-500 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-util-colors-blue-blue-600"
                onClick={onClearAllSelected}
              >
                {t('operation.clear', { ns: 'common' })}
              </button>
            )}
          </div>
          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
            {selectedFiles.map(file => (
              <div
                key={file.path}
                className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-state-base-hover"
              >
                <div className="shrink-0">
                  <span className="i-heroicons-document-text size-4 text-text-tertiary" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs text-text-primary" title={file.name}>
                    {file.name}
                  </div>
                  <div className="truncate text-[10px] text-text-tertiary" title={file.path}>
                    {file.path}
                  </div>
                </div>
                {onRemoveSelectedFile && (
                  <button
                    type="button"
                    className="shrink-0 rounded p-0.5 text-util-colors-red-red-500 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-util-colors-red-red-500/10"
                    onClick={() => onRemoveSelectedFile(file.path)}
                    title={t('operation.remove', { ns: 'common' })}
                  >
                    <span className="i-heroicons-minus-circle-solid size-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {!hasTask && selectedFiles.length === 0 && (
        <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4">
          <div className="text-sm text-text-tertiary">
            {t('docMasking.noTask', { ns: 'datasetDocuments' })}
          </div>
          <div className="mt-2 text-xs text-text-tertiary">
            {t('docMasking.createTaskHint', { ns: 'datasetDocuments' })}
          </div>
        </div>
      )}
    </div>
  )
}

export default DocMaskingSidebar
