'use client'
import type { TFunction } from 'i18next'
import type { FC } from 'react'
import type { DetectionTask, DetectionTaskFile } from '@/service/knowledge/detection-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { toast } from '@langgenius/dify-ui/toast'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useRouter } from '@/next/navigation'
import {
  deleteDetectionTask,
  getDetectionTask,
  getDetectionTaskProgress,
  listDetectionTasks,
  runDetectionTask,
  stopDetectionTask,
} from '@/service/knowledge/detection-tasks'

type DetectionTasksProps = {
  datasetId: string
}

const TASK_POLL_INTERVAL = 2000

const getIndexingStatusLabel = (t: TFunction, status: string) => {
  const key = `sensitiveDetection.indexingStatus.${status}`
  return t(key, { ns: 'datasetDocuments' })
}

const DetectionTasks: FC<DetectionTasksProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [taskDetail, setTaskDetail] = useState<DetectionTask | null>(null)
  const [taskFiles, setTaskFiles] = useState<DetectionTaskFile[]>([])
  const [isRunning, setIsRunning] = useState(false)

  const { data: taskListData, refetch: refetchTaskList, isFetching: isListFetching } = useQuery({
    queryKey: ['detectionTaskList', datasetId],
    queryFn: () => listDetectionTasks(datasetId),
  })

  const taskList = useMemo(() => taskListData?.tasks ?? [], [taskListData])

  useQuery({
    queryKey: ['detectionTaskDetail', datasetId, selectedTaskId],
    queryFn: () => getDetectionTask(datasetId, selectedTaskId!),
    enabled: !!selectedTaskId,
  })

  // Auto-select first task if none selected
  useEffect(() => {
    if (!selectedTaskId && taskList.length > 0) {
      // eslint-disable-next-line react/set-state-in-effect
      setSelectedTaskId(taskList[0].id)
    }
  }, [taskList, selectedTaskId])

  // Load selected task detail
  useEffect(() => {
    if (!selectedTaskId) {
      // eslint-disable-next-line react/set-state-in-effect
      setTaskDetail(null)
      // eslint-disable-next-line react/set-state-in-effect
      setTaskFiles([])
      return
    }

    getDetectionTask(datasetId, selectedTaskId)
      .then((data) => {
        setTaskDetail(data)
        setTaskFiles(data.files ?? [])
      })
      .catch(() => {
        setTaskDetail(null)
        setTaskFiles([])
      })
  }, [selectedTaskId, datasetId])

  // Poll running task progress
  useEffect(() => {
    if (!taskDetail || taskDetail.status !== 'running')
      return

    const interval = setInterval(async () => {
      try {
        const progress = await getDetectionTaskProgress(datasetId, taskDetail.id)
        setTaskDetail(progress.task)
        setTaskFiles(progress.files)

        if (progress.task.status !== 'running') {
          setIsRunning(false)
          refetchTaskList()
        }
      }
      catch {
        setIsRunning(false)
      }
    }, TASK_POLL_INTERVAL)

    return () => clearInterval(interval)
    // eslint-disable-next-line react/exhaustive-deps
  }, [taskDetail?.status, taskDetail?.id, datasetId])

  const handleRunTask = useCallback(async () => {
    if (!taskDetail)
      return
    setIsRunning(true)
    try {
      const updated = await runDetectionTask(datasetId, taskDetail.id)
      setTaskDetail(updated)
      toast.success(t('sensitiveDetection.taskStarted', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.taskStartFailed', { ns: 'datasetDocuments' }))
      setIsRunning(false)
    }
  }, [taskDetail, datasetId, t])

  const handleStopTask = useCallback(async () => {
    if (!taskDetail)
      return
    try {
      const updated = await stopDetectionTask(datasetId, taskDetail.id)
      setTaskDetail(updated)
      setIsRunning(false)
      toast.success(t('sensitiveDetection.taskStopped', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.stopTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [taskDetail, datasetId, t])

  const handleDeleteTask = useCallback(async () => {
    if (!taskDetail)
      return
    // eslint-disable-next-line no-alert
    if (!window.confirm(t('sensitiveDetection.confirmDeleteTask', { ns: 'datasetDocuments' })))
      return
    try {
      await deleteDetectionTask(datasetId, taskDetail.id)
      if (selectedTaskId === taskDetail.id)
        setSelectedTaskId(null)
      refetchTaskList()
      toast.success(t('sensitiveDetection.taskDeleted', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.deleteTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [taskDetail, datasetId, selectedTaskId, t, refetchTaskList])

  const handleViewDocument = useCallback((documentId: string) => {
    router.push(`/datasets/${datasetId}/documents/${documentId}`)
  }, [datasetId, router])

  const embeddingProgress = useMemo(() => {
    if (!taskDetail)
      return { isEmbeddingCompleted: false, completedSegments: 0, progressPercent: 0 }
    const isEmbeddingCompleted = taskDetail.current_file_indexing_status == null && taskDetail.current_file_total_segments > 0
    const completedSegments = isEmbeddingCompleted ? taskDetail.current_file_total_segments : taskDetail.current_file_completed_segments
    const progressPercent = isEmbeddingCompleted
      ? 100
      : Math.round((taskDetail.current_file_completed_segments / Math.max(taskDetail.current_file_total_segments, 1)) * 100)
    return { isEmbeddingCompleted, completedSegments, progressPercent }
  }, [taskDetail])

  const statusBadge = (status: string) => {
    const map: Record<string, { label: string, color: string }> = {
      pending: { label: t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' }), color: 'bg-bg-subtle text-text-tertiary' },
      running: { label: t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' }), color: 'bg-state-not-start text-text-accent' },
      completed: { label: t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' }), color: 'bg-util-colors-green-green-500/20 text-util-colors-green-green-600' },
      failed: { label: t('sensitiveDetection.taskStatus.failed', { ns: 'datasetDocuments' }), color: 'bg-components-badge-bg-red-soft text-util-colors-red-red-500' },
      interrupted: { label: t('sensitiveDetection.taskStatus.interrupted', { ns: 'datasetDocuments' }), color: 'bg-bg-subtle text-text-tertiary' },
    }
    const cfg = map[status] ?? { label: status, color: 'bg-bg-subtle text-text-tertiary' }
    return (
      <span className={`rounded-full px-2 py-0.5 text-xs ${cfg.color}`}>
        {cfg.label}
      </span>
    )
  }

  const fileStatusDot = (status: string) => {
    switch (status) {
      case 'detected':
      case 'completed':
        return <span className="size-1.5 rounded-full bg-util-colors-green-green-500" />
      case 'failed':
        return <span className="size-1.5 rounded-full bg-util-colors-red-red-500" />
      case 'detecting':
      case 'running':
        return <span className="size-1.5 animate-pulse rounded-full bg-text-accent" />
      default:
        return <span className="size-1.5 rounded-full bg-text-tertiary" />
    }
  }

  const fileStatusLabel = (status: string) => {
    const map: Record<string, string> = {
      pending: t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' }),
      uploading: t('sensitiveDetection.localFile.statusUploading', { ns: 'datasetDocuments' }),
      indexing: t('sensitiveDetection.localFile.statusProcessing', { ns: 'datasetDocuments' }),
      detecting: t('sensitiveDetection.statusDetecting', { ns: 'datasetDocuments' }),
      detected: t('sensitiveDetection.localFile.statusAvailable', { ns: 'datasetDocuments' }),
      failed: t('sensitiveDetection.detectFailed', { ns: 'datasetDocuments' }),
    }
    return map[status] ?? status
  }

  if (isListFetching && taskList.length === 0)
    return <Loading type="app" />

  return (
    <div className="flex h-full gap-4 p-4">
      {/* Left panel: task list */}
      <div className="flex h-full w-[420px] shrink-0 flex-col rounded-xl border border-components-panel-border bg-components-panel-bg">
        <div className="border-b border-divider-subtle px-4 py-3">
          <h2 className="text-sm font-semibold text-text-primary">
            {t('sensitiveDetection.taskList', { ns: 'datasetDocuments' })}
          </h2>
          <div className="mt-1 text-xs text-text-tertiary">
            {t('sensitiveDetection.totalTasks', { ns: 'datasetDocuments' })}
            :
            {' '}
            {taskList.length}
          </div>
        </div>
        <div className="flex-1 overflow-auto">
          {taskList.length === 0
            ? (
                <div className="p-4 text-center text-xs text-text-tertiary">
                  {t('sensitiveDetection.noTasks', { ns: 'datasetDocuments' })}
                </div>
              )
            : (
                <table className="w-full border-collapse border-0 text-sm">
                  <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
                    <tr>
                      <td className="w-8">#</td>
                      <td>
                        {t('sensitiveDetection.columnTaskName', { ns: 'datasetDocuments' })}
                      </td>
                      <td className="w-20">
                        {t('sensitiveDetection.columnStatus', { ns: 'datasetDocuments' })}
                      </td>
                      <td className="w-16">
                        {t('sensitiveDetection.columnProgress', { ns: 'datasetDocuments' })}
                      </td>
                      <td className="w-16">
                        {t('sensitiveDetection.columnMode', { ns: 'datasetDocuments' })}
                      </td>
                    </tr>
                  </thead>
                  <tbody className="text-text-secondary">
                    {taskList.map((task, index) => (
                      <tr
                        key={task.id}
                        onClick={() => setSelectedTaskId(task.id)}
                        className={`cursor-pointer border-b border-divider-subtle ${
                          selectedTaskId === task.id
                            ? 'bg-state-base-hover'
                            : 'hover:bg-background-default-hover'
                        }`}
                      >
                        <td className="w-8 px-3 py-2 text-xs text-text-tertiary">{index + 1}</td>
                        <td className="px-3 py-2">
                          <div className="truncate text-text-primary" title={task.name}>
                            {task.name}
                          </div>
                          {task.current_file_name && task.status === 'running' && (
                            <div className="truncate text-[10px] text-text-accent">
                              {task.current_file_name}
                            </div>
                          )}
                        </td>
                        <td className="w-20 px-3 py-2">
                          {statusBadge(task.status)}
                        </td>
                        <td className="w-16 px-3 py-2 text-xs text-text-tertiary">
                          {task.completed_files}
                          /
                          {task.total_files}
                        </td>
                        <td className="w-16 px-3 py-2 text-xs text-text-tertiary">
                          {task.mode}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
        </div>
      </div>

      {/* Right panel: task detail */}
      <div className="flex h-full min-w-0 flex-1 flex-col rounded-xl border border-components-panel-border bg-components-panel-bg">
        {!taskDetail
          ? (
              <div className="flex flex-1 items-center justify-center text-sm text-text-tertiary">
                {t('sensitiveDetection.selectTaskHint', { ns: 'datasetDocuments' })}
              </div>
            )
          : (
              <>
                {/* Task header */}
                <div className="flex items-start justify-between border-b border-divider-subtle px-6 py-4">
                  <div>
                    <h2 className="text-base font-semibold text-text-primary">
                      {taskDetail.name}
                    </h2>
                    {taskDetail.description && (
                      <p className="mt-1 text-xs text-text-tertiary">
                        {taskDetail.description}
                      </p>
                    )}
                    <div className="mt-2 flex items-center gap-3 text-xs text-text-tertiary">
                      {statusBadge(taskDetail.status)}
                      <span>
                        {t('sensitiveDetection.progressFile', { ns: 'datasetDocuments' })}
                        :
                        {taskDetail.completed_files}
                        /
                        {taskDetail.total_files}
                      </span>
                      <span>
                        {t('sensitiveDetection.failedFiles', { ns: 'datasetDocuments' })}
                        :
                        {taskDetail.failed_files}
                      </span>
                      <span>
                        Mode:
                        {' '}
                        {taskDetail.mode}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {taskDetail.status === 'running'
                      ? (
                          <Button
                            variant="secondary"
                            size="small"
                            onClick={handleStopTask}
                          >
                            {t('sensitiveDetection.stopTask', { ns: 'datasetDocuments' })}
                          </Button>
                        )
                      : (taskDetail.status === 'pending' || taskDetail.status === 'failed' || taskDetail.status === 'interrupted') && (
                          <Button
                            variant="primary"
                            size="small"
                            onClick={handleRunTask}
                            loading={isRunning}
                            disabled={isRunning}
                          >
                            {t('sensitiveDetection.batchDetect', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
                    <Button
                      variant="destructive"
                      size="small"
                      onClick={handleDeleteTask}
                      disabled={taskDetail.status === 'running'}
                    >
                      {t('operation.delete', { ns: 'common' })}
                    </Button>
                  </div>
                </div>

                {/* Progress section */}
                {taskDetail.status === 'running' && (
                  <div className="border-b border-divider-subtle px-6 py-4">
                    <div className="space-y-2">
                      <div>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>
                            {t('sensitiveDetection.progressFile', { ns: 'datasetDocuments' })}
                            :
                            {' '}
                            {taskDetail.current_file_index + 1}
                            /
                            {taskDetail.total_files}
                          </span>
                          <span>
                            {Math.round((taskDetail.current_file_index / Math.max(taskDetail.total_files, 1)) * 100)}
                            %
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                          <div
                            className="h-full rounded-full bg-util-colors-blue-blue-500 transition-all duration-300"
                            style={{ width: `${Math.round((taskDetail.current_file_index / Math.max(taskDetail.total_files, 1)) * 100)}%` }}
                          />
                        </div>
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>
                            {t('sensitiveDetection.progressEmbedding', { ns: 'datasetDocuments' })}
                            {' '}
                            {!embeddingProgress.isEmbeddingCompleted && taskDetail?.current_file_indexing_status
                              ? (
                                  <span className="text-text-accent">
                                    (
                                    {getIndexingStatusLabel(t, taskDetail.current_file_indexing_status)}
                                    )
                                  </span>
                                )
                              : null}
                            :
                            {' '}
                            {embeddingProgress.completedSegments}
                            /
                            {taskDetail?.current_file_total_segments ?? 0}
                          </span>
                          <span>
                            {embeddingProgress.progressPercent}
                            %
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${embeddingProgress.isEmbeddingCompleted ? 'bg-util-colors-green-green-500' : 'bg-util-colors-orange-orange-500'}`}
                            style={{ width: `${embeddingProgress.progressPercent}%` }}
                          />
                        </div>
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>
                            {t('sensitiveDetection.progressChunk', { ns: 'datasetDocuments' })}
                            :
                            {' '}
                            {taskDetail.current_chunk_index}
                            /
                            {taskDetail.current_chunk_total}
                          </span>
                        </div>
                        <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                          <div
                            className="h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300"
                            style={{ width: `${Math.round((taskDetail.current_chunk_index / Math.max(taskDetail.current_chunk_total, 1)) * 100)}%` }}
                          />
                        </div>
                      </div>
                      {taskDetail.current_file_name && (
                        <div className="text-xs text-text-secondary">
                          {t('sensitiveDetection.currentFile', { ns: 'datasetDocuments' })}
                          :
                          {' '}
                          <span className="text-text-primary">{taskDetail.current_file_name}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* File list */}
                <div className="flex-1 overflow-auto px-6 py-4">
                  <div className="mb-3 text-sm font-medium text-text-primary">
                    {t('sensitiveDetection.taskFiles', { ns: 'datasetDocuments' })}
                    (
                    {taskFiles.length}
                    )
                  </div>
                  {taskFiles.length === 0
                    ? (
                        <div className="text-xs text-text-tertiary">
                          {t('sensitiveDetection.noFiles', { ns: 'datasetDocuments' })}
                        </div>
                      )
                    : (
                        <table className="w-full max-w-full min-w-[600px] border-collapse border-0 text-sm">
                          <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
                            <tr>
                              <td className="w-10">#</td>
                              <td>
                                {t('sensitiveDetection.columnFileName', { ns: 'datasetDocuments' })}
                              </td>
                              <td className="w-24">
                                {t('sensitiveDetection.columnFileSize', { ns: 'datasetDocuments' })}
                              </td>
                              <td className="w-20">
                                {t('sensitiveDetection.columnCharCount', { ns: 'datasetDocuments' })}
                              </td>
                              <td className="w-24">
                                {t('sensitiveDetection.columnStatus', { ns: 'datasetDocuments' })}
                              </td>
                              <td className="w-28">
                                {t('sensitiveDetection.columnError', { ns: 'datasetDocuments' })}
                              </td>
                              <td className="w-16">
                                {t('list.table.header.action', { ns: 'datasetDocuments' })}
                              </td>
                            </tr>
                          </thead>
                          <tbody className="text-text-secondary">
                            {taskFiles.map((file, index) => (
                              <tr
                                key={file.id}
                                className="h-8 cursor-pointer border-b border-divider-subtle hover:bg-background-default-hover"
                              >
                                <td className="text-left align-middle text-xs text-text-tertiary">
                                  <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                    <span className="mr-2 shrink-0">{index + 1}</span>
                                  </div>
                                </td>
                                <td>
                                  <div className="mr-6 flex max-w-[460px] items-center">
                                    {fileStatusDot(file.status)}
                                    <span className="grow truncate text-sm" title={file.file_name}>
                                      {file.file_name}
                                    </span>
                                  </div>
                                </td>
                                <td className="w-24 px-3 py-2 text-xs text-text-tertiary">
                                  {file.file_size != null
                                    ? `${(file.file_size / 1024).toFixed(1)} KB`
                                    : '-'}
                                </td>
                                <td className="w-20 px-3 py-2 text-xs text-text-tertiary">
                                  {file.char_count != null && file.char_count > 0
                                    ? file.char_count
                                    : '-'}
                                </td>
                                <td className="w-24 px-3 py-2 text-left">
                                  {fileStatusLabel(file.status)}
                                </td>
                                <td className="w-28 truncate px-3 py-2 text-xs text-text-destructive" title={file.error_message ?? ''}>
                                  {file.error_message || '-'}
                                </td>
                                <td>
                                  {file.document_id && (
                                    <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                      <button
                                        type="button"
                                        aria-label={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                                        className="h-6 w-6 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover"
                                        onClick={() => handleViewDocument(file.document_id!)}
                                      >
                                        <span className="i-ri-more-fill inline-block size-4 align-middle text-components-button-secondary-text" />
                                      </button>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                </div>
              </>
            )}
      </div>
    </div>
  )
}

export default DetectionTasks
