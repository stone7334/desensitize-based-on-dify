'use client'
import type { TFunction } from 'i18next'
import type { FC } from 'react'
import type { DetectionTask, DetectionTaskFile } from '@/service/knowledge/detection-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { useTranslation } from 'react-i18next'
import { useRouter } from '@/next/navigation'
import { TASK_KIND_OFFLINE_BATCH } from '@/service/knowledge/detection-tasks'

// Stage label keys shared with detection task management & doc-masking.
const MASKING_STAGE_LABEL_KEYS: Record<string, string> = {
  decode: 'docMasking.stageDecode',
  vad: 'docMasking.stageVad',
  asr: 'docMasking.stageAsr',
  detect: 'docMasking.stageDetect',
  mask: 'docMasking.stageMask',
  v_decode: 'docMasking.stageVDecode',
  v_vad: 'docMasking.stageVVad',
  v_asr: 'docMasking.stageVAsr',
  v_adetect: 'docMasking.stageVADetect',
  v_mask: 'docMasking.stageVMask',
  v_frame: 'docMasking.stageVFrame',
  v_ocr: 'docMasking.stageVOcr',
  v_detect: 'docMasking.stageVDetect',
  v_paint: 'docMasking.stageVPaint',
  v_remux: 'docMasking.stageVRemux',
}

// 文档敏感信息检测（kind=3）只渲染检测阶段子集：检测管线复用音频/视频
// masker 但丢弃其脱敏产物，masking-only 阶段在后端 report_stage 已过滤。
const DETECTION_AUDIO_STAGE_ORDER = ['decode', 'vad', 'asr', 'detect']
const DETECTION_VIDEO_STAGE_ORDER = ['v_decode', 'v_vad', 'v_asr', 'v_adetect', 'v_frame', 'v_ocr', 'v_detect']

// 音频/视频容器扩展名（与后端 AUDIO_EXTENSIONS / VIDEO_EXTENSIONS 对齐）。
// 任务刚排队（current_stage 尚未由 worker 播种）时，用当前文件或下一个待
// 检测文件的扩展名推断媒体类型，保证侧边栏一开始就展示分阶段进度条，
// 而不是等到 worker 上报第一个阶段后才切换。
const AUDIO_EXTS = new Set(['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'amr'])
const VIDEO_EXTS = new Set(['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'mpg', 'mpeg', 'ts'])

const fileExt = (name?: string | null) => {
  if (!name || !name.includes('.'))
    return ''
  return name.split('.').pop()!.toLowerCase()
}

type SelectedFileInfo = {
  name: string
  path: string
}

type DetectionSidebarProps = {
  task: DetectionTask | null
  files: DetectionTaskFile[]
  datasetId: string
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
    case 'detected':
    case 'completed':
      return (
        <span
          className="i-heroicons-check-circle-solid size-4 text-util-colors-green-green-500"
          title={t('sensitiveDetection.fileDone', { ns: 'datasetDocuments' })}
        />
      )
    case 'failed':
      return (
        <span
          className="i-ri-close-circle-fill size-4 text-util-colors-red-red-500"
          title={t('sensitiveDetection.fileFailed', { ns: 'datasetDocuments' })}
        />
      )
    case 'uploading':
    case 'indexing':
    case 'detecting':
      return (
        <span
          className="i-ri-loader-2-line size-4 animate-spin text-text-accent"
          title={t('sensitiveDetection.fileDetecting', { ns: 'datasetDocuments' })}
        />
      )
    default:
      return (
        <span
          className="i-ri-file-search-line size-4 text-text-tertiary"
          title={t('sensitiveDetection.pendingFile', { ns: 'datasetDocuments' })}
        />
      )
  }
}

const statusLabel = (status: string, t: TFunction) => {
  const map: Record<string, string> = {
    pending: t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' }),
    uploading: t('sensitiveDetection.localFile.statusUploading', { ns: 'datasetDocuments' }),
    indexing: t('sensitiveDetection.localFile.statusProcessing', { ns: 'datasetDocuments' }),
    detecting: t('sensitiveDetection.statusDetecting', { ns: 'datasetDocuments' }),
    detected: t('sensitiveDetection.localFile.statusAvailable', { ns: 'datasetDocuments' }),
    completed: t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' }),
    failed: t('sensitiveDetection.detectFailed', { ns: 'datasetDocuments' }),
    running: t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' }),
    interrupted: t('sensitiveDetection.taskStatus.interrupted', { ns: 'datasetDocuments' }),
  }
  return map[status] ?? status
}

const DetectionSidebar: FC<DetectionSidebarProps> = ({
  task,
  files,
  datasetId,
  onRunTask,
  onStopTask,
  isRunning,
  className,
  selectedFiles = [],
  onClearAllSelected,
  onRemoveSelectedFile,
}) => {
  const { t } = useTranslation()
  const router = useRouter()

  const handleViewDetail = () => {
    // Carry the current task id so the detection task management page
    // pre-selects this task instead of falling back to the first one.
    const query = task ? `?taskId=${task.id}` : ''
    router.push(`/datasets/${datasetId}/detectionTasks${query}`)
  }

  const hasTask = !!task
  const taskName = task?.name ?? ''
  const taskStatus = task?.status ?? 'pending'
  const taskDescription = task?.description ?? ''
  const currentFileName = task?.current_file_name ?? ''
  const isTaskRunning = taskStatus === 'running'
  const totalFiles = task?.total_files ?? 0
  const currentFileIndex = task?.current_file_index ?? 0
  const currentChunkIndex = task?.current_chunk_index ?? 0
  const currentChunkTotal = task?.current_chunk_total ?? 0
  const completedFiles = task?.completed_files ?? 0
  const progressPercent = totalFiles > 0
    ? Math.round((currentFileIndex / totalFiles) * 100)
    : 0

  const currentFileIndexingStatus = task?.current_file_indexing_status ?? null
  const currentFileCompletedSegments = task?.current_file_completed_segments ?? 0
  const currentFileTotalSegments = task?.current_file_total_segments ?? 0
  const isEmbeddingCompleted = currentFileIndexingStatus == null && currentFileTotalSegments > 0
  const indexingProgressPercent = isEmbeddingCompleted
    ? 100
    : currentFileTotalSegments > 0
      ? Math.round((currentFileCompletedSegments / currentFileTotalSegments) * 100)
      : 0

  const indexingStatusLabel = (status: string) => {
    const map: Record<string, string> = {
      parsing: t('sensitiveDetection.indexingStatus.parsing', { ns: 'datasetDocuments' }),
      splitting: t('sensitiveDetection.indexingStatus.splitting', { ns: 'datasetDocuments' }),
      cleaning: t('sensitiveDetection.indexingStatus.cleaning', { ns: 'datasetDocuments' }),
      indexing: t('sensitiveDetection.indexingStatus.indexing', { ns: 'datasetDocuments' }),
      waiting: t('sensitiveDetection.indexingStatus.waiting', { ns: 'datasetDocuments' }),
    }
    return map[status] ?? status
  }

  // 阶段进度条顺序：仅文档禁传检测批次（kind=3）的音频/视频文件有分阶段进度。
  // worker 上报 current_stage 后以其为准；任务刚排队（current_stage 为空）时
  // 用当前/下一个待检测文件的扩展名推断，保证首次渲染即为分阶段形态。
  const pendingFileName = files.find(f => f.status === 'pending')?.file_name
  const targetFileName = currentFileName || pendingFileName || files[0]?.file_name
  const stageBarOrder: readonly string[] | null = (() => {
    if (Number(task?.kind) !== TASK_KIND_OFFLINE_BATCH)
      return null
    const stage = task?.current_stage
    if (stage?.startsWith('v_'))
      return DETECTION_VIDEO_STAGE_ORDER
    if (stage && DETECTION_AUDIO_STAGE_ORDER.includes(stage))
      return DETECTION_AUDIO_STAGE_ORDER
    const ext = fileExt(targetFileName)
    if (AUDIO_EXTS.has(ext))
      return DETECTION_AUDIO_STAGE_ORDER
    if (VIDEO_EXTS.has(ext))
      return DETECTION_VIDEO_STAGE_ORDER
    return null
  })()
  // kind=3 无上传/向量化阶段（与检测任务管理详情一致）：隐藏嵌入进度条。
  const showEmbeddingBar = Number(task?.kind) !== TASK_KIND_OFFLINE_BATCH

  // 分阶段进度条数据：current_stage 为空（任务刚排队、worker 尚未播种）时，
  // 全部阶段按未开始（0%）展示，不把整组误判为已完成。
  const stageBars = (() => {
    if (!stageBarOrder)
      return null
    const currentStage = task?.current_stage ?? null
    const rawIdx = currentStage ? stageBarOrder.indexOf(currentStage) : -1
    const currentIdx = currentStage
      ? (rawIdx === -1 ? stageBarOrder.length : rawIdx)
      : -1
    return stageBarOrder.map((stage, stageIdx) => {
      const isDone = currentIdx > stageIdx
      const isCurrent = currentIdx === stageIdx
      const fillPct = isDone
        ? 100
        : isCurrent
          ? Math.round((currentChunkIndex / Math.max(currentChunkTotal, 1)) * 100)
          : 0
      const counter = isCurrent
        ? `${currentChunkIndex}/${currentChunkTotal}`
        : isDone
          ? '100%'
          : ''
      return { stage, fillPct, counter }
    })
  })()

  return (
    <div className={`flex h-full min-h-0 w-[320px] shrink-0 flex-col gap-y-3 overflow-hidden pr-2 ${className || ''}`}>
      {hasTask && (
        <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
          <div className="mb-1 truncate text-sm font-semibold text-text-primary" title={taskName}>
            {taskName}
          </div>
          <div className="mb-3 flex items-center gap-1">
            {isTaskRunning && <span className="size-1.5 animate-pulse rounded-full bg-text-accent" />}
            <span className="system-xs-medium text-text-tertiary">
              {statusLabel(taskStatus, t)}
            </span>
          </div>

          {taskDescription && (
            <div className="mb-3 line-clamp-2 text-xs text-text-tertiary">
              {taskDescription}
            </div>
          )}

          {/* Progress */}
          <div className="mb-3 space-y-2">
            {totalFiles > 0 && (
              <div>
                <div className="flex items-center justify-between text-xs text-text-tertiary">
                  <span>
                    {t('sensitiveDetection.progressFile', { ns: 'datasetDocuments' })}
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

            {showEmbeddingBar && (
              <div>
                <div className="flex items-center justify-between text-xs text-text-tertiary">
                  <span>
                    {t('sensitiveDetection.progressEmbedding', { ns: 'datasetDocuments' })}
                    {' '}
                    {!isEmbeddingCompleted && currentFileIndexingStatus
                      ? (
                          <span className="text-text-accent">
                            (
                            {indexingStatusLabel(currentFileIndexingStatus)}
                            )
                          </span>
                        )
                      : null}
                    :
                    {' '}
                    {isEmbeddingCompleted ? currentFileTotalSegments : currentFileCompletedSegments}
                    /
                    {currentFileTotalSegments}
                  </span>
                  <span className="text-text-tertiary">
                    {indexingProgressPercent}
                    %
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-black/20">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${isEmbeddingCompleted ? 'bg-util-colors-green-green-500' : 'bg-util-colors-orange-orange-500'}`}
                    style={{ width: `${indexingProgressPercent}%` }}
                  />
                </div>
              </div>
            )}

            {/* 文档禁传检测批次（kind=3）的音频/视频文件按阶段渲染进度条，
                与检测任务管理详情抽屉对齐：已完成→100%，当前→实时 done/total，
                未开始→0%；其余任务类型回退到单条 chunk 进度条。 */}
            {stageBars
              ? (
                  <div className="space-y-2">
                    {stageBars.map(({ stage, fillPct, counter }) => (
                      <div key={stage}>
                        <div className="flex items-center justify-between text-xs text-text-tertiary">
                          <span>{t(MASKING_STAGE_LABEL_KEYS[stage] as string, { ns: 'datasetDocuments' })}</span>
                          {counter && <span>{counter}</span>}
                        </div>
                        <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                          <div
                            className="h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300"
                            style={{ width: `${fillPct}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )
              : (
                  <div>
                    <div className="flex items-center justify-between text-xs text-text-tertiary">
                      <span>
                        {t('sensitiveDetection.progressChunk', { ns: 'datasetDocuments' })}
                        :
                        {' '}
                        {currentChunkIndex}
                        /
                        {currentChunkTotal}
                      </span>
                    </div>
                    <div className="mt-1 h-1 overflow-hidden rounded-full bg-black/20">
                      <div
                        className="h-full rounded-full bg-util-colors-blue-blue-400 transition-all duration-300"
                        style={{ width: `${currentChunkTotal > 0 ? (currentChunkIndex / currentChunkTotal) * 100 : 0}%` }}
                      />
                    </div>
                  </div>
                )}

            {isTaskRunning && currentFileName && (
              <div className="text-xs text-text-secondary">
                {t('sensitiveDetection.currentFile', { ns: 'datasetDocuments' })}
                :
                {' '}
                <span className="truncate text-text-primary">{currentFileName}</span>
              </div>
            )}
          </div>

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
                    {t('sensitiveDetection.batchDetect', { ns: 'datasetDocuments' })}
                  </Button>
                )
              : (
                  <Button
                    variant="primary"
                    tone="destructive"
                    size="small"
                    onClick={onStopTask}
                  >
                    {t('sensitiveDetection.stopTask', { ns: 'datasetDocuments' })}
                  </Button>
                )}
            <Button
              variant="ghost"
              size="small"
              onClick={handleViewDetail}
            >
              {t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
            </Button>
          </div>
        </div>
      )}

      {hasTask && files.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-3">
          <div className="mb-2 shrink-0 text-xs font-medium text-text-tertiary">
            {t('sensitiveDetection.taskFiles', { ns: 'datasetDocuments' })}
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
                  <div className="truncate text-xs text-text-primary" title={file.file_name}>
                    {file.file_name}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {!hasTask && selectedFiles.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-3">
          <div className="mb-2 flex shrink-0 items-center justify-between">
            <div className="text-xs font-medium text-text-tertiary">
              {t('sensitiveDetection.selectedFiles', { ns: 'datasetDocuments' })}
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
            {t('sensitiveDetection.noTask', { ns: 'datasetDocuments' })}
          </div>
          <div className="mt-2 text-xs text-text-tertiary">
            {t('sensitiveDetection.createTaskHint', { ns: 'datasetDocuments' })}
          </div>
        </div>
      )}
    </div>
  )
}

export default DetectionSidebar
