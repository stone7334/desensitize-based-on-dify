'use client'
import type { Dayjs } from 'dayjs'
import type { TFunction } from 'i18next'
import type { FC } from 'react'
import type { TriggerProps } from '@/app/components/base/date-and-time-picker/types'
import type { DetectionTask, DetectionTaskFile, TaskFileStatus, TaskStatus } from '@/service/knowledge/detection-tasks'
import type { DocMaskingSettings, DocMaskingTask, DocMaskingTaskFile } from '@/service/knowledge/doc-masking-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { cn } from '@langgenius/dify-ui/cn'
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { PaginationContent, PaginationNavigation, PaginationNext, PaginationPageJump, PaginationPageSize, PaginationPrevious, PaginationRoot } from '@langgenius/dify-ui/pagination'
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectItemText, SelectTrigger } from '@langgenius/dify-ui/select'
import { toast } from '@langgenius/dify-ui/toast'

import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Picker from '@/app/components/base/date-and-time-picker/date-picker'
import Loading from '@/app/components/base/loading'
import CustomParamsDrawer from '@/app/components/datasets/doc-masking/custom-params'

import { useDetectionModeLabel } from '@/app/components/datasets/hooks/use-detection-mode-label'
import { usePathname, useRouter } from '@/next/navigation'
import {
  batchDeleteDetectionTasks,
  getDetectionTask,
  getDetectionTaskProgress,
  getDetectionTaskPrompt,
  listDetectionTasks,
  runDetectionTask,
  stopDetectionTask,
  TASK_KIND_BATCH,
  TASK_KIND_DOCUMENT,
  TASK_KIND_OFFLINE_BATCH,
} from '@/service/knowledge/detection-tasks'
import {
  batchDeleteDocMaskingTasks,
  getDocMaskingTask,
  getDocMaskingTaskParams,
  getDocMaskingTaskProgress,
  listDocMaskingTasks,
  runDocMaskingTask,
  saveDocMaskingTaskParams,
  stopDocMaskingTask,
} from '@/service/knowledge/doc-masking-tasks'
import { ollamaModeModel, openAICompatibleModeModel } from '@/service/knowledge/ner'

// Front-end-only category ids for the task list radio. Detection kinds are
// 1 (single document), 2 (batch) and 3 (文档禁传检测/批量任务 — same
// detection API, own pipeline); masking is a separate table/API so it uses
// 4 purely as a radio/query-key value and is never sent to the detection
// endpoint. 0 = 全部: merge the detection list and the masking list on the
// client (never sent to any endpoint as a kind filter).
const TASK_KIND_ALL = 0
const TASK_KIND_MASKING = 4

// Audio-masking stage → i18n label key. The masker reports the current
// pipeline stage on the task row (decode / vad / asr / detect / mask) so the
// second progress bar can show a stage-specific label; non-audio formats
// leave the stage null and fall back to the generic "段落脱敏进度" label.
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

// Audio stages in execution order — while an audio file is masked, the detail
// panel draws ALL five stage bars at once (completed → 100%, current → live
// done/total, pending → 0%) instead of a single switching bar.
const AUDIO_STAGE_ORDER = ['decode', 'vad', 'asr', 'detect', 'mask']

// Video stages in execution order — ten v_-prefixed bars: the audio branch's
// own five sub-stages (音轨) followed by the picture branch (画面), the
// paint+re-encode stage and the final remux, with the same fill rule as the
// audio bars.
const VIDEO_STAGE_ORDER = [
  'v_decode',
  'v_vad',
  'v_asr',
  'v_adetect',
  'v_mask',
  'v_frame',
  'v_ocr',
  'v_detect',
  'v_paint',
  'v_remux',
] as const

// 历史进度行的计数单位：画面相关阶段按帧计数，其余按段计数
const FRAME_UNIT_STAGES = new Set(['v_frame', 'v_ocr', 'v_detect'])

// 文档敏感信息检测（kind=3）只渲染检测阶段子集：检测管线复用音频/视频
// masker 但丢弃其脱敏产物，masking-only 阶段（mask/v_mask/v_paint/v_remux）
// 在后端 report_stage 已过滤、不会出现在 current_stage / progress_history，
// 这里再挡一层，保证检测任务 UI 永远不出现"脱敏"阶段条。
const DETECTION_AUDIO_STAGE_ORDER = ['decode', 'vad', 'asr', 'detect']
const DETECTION_VIDEO_STAGE_ORDER = ['v_decode', 'v_vad', 'v_asr', 'v_adetect', 'v_frame', 'v_ocr', 'v_detect']
const MASKING_ONLY_STAGES = new Set(['mask', 'v_mask', 'v_paint', 'v_remux'])

type ProgressHistoryDetail = NonNullable<NonNullable<DetectionTaskFile['progress_history']>[number]['details']>[number]

const PROGRESS_DETAIL_UNIT_LABEL_KEYS: Record<string, string> = {
  paragraph: 'docMasking.historyUnitParagraph',
  line: 'docMasking.historyUnitLine',
  node: 'docMasking.historyUnitNode',
  row: 'docMasking.historyUnitRow',
}

const PROGRESS_DETAIL_UNIT_WORD_KEYS: Record<string, string> = {
  paragraph: 'docMasking.historyUnitParagraphWord',
  line: 'docMasking.historyUnitLineWord',
  node: 'docMasking.historyUnitNodeWord',
  row: 'docMasking.historyUnitRowWord',
}

const PROGRESS_DETAIL_STATUS_KEYS: Record<string, string> = {
  completed: 'docMasking.statusCompleted',
  failed: 'docMasking.historyStatusFailed',
  interrupted: 'docMasking.historyStatusInterrupted',
}

// 段落脱敏阶段的处理单元定位：批次包含哪些段落/行/页，图片与内嵌文档没有文本定位
const formatProgressDetailLocator = (t: TFunction, d: ProgressHistoryDetail): string => {
  const sheetPrefix = d.sheet_name
    ? t('docMasking.historySheetPrefix', { ns: 'datasetDocuments', sheet: d.sheet_name })
    : ''
  if (d.unit_kind === 'image')
    return t('docMasking.historyImageUnit', { ns: 'datasetDocuments' })
  if (d.unit_kind === 'embedded')
    return t('docMasking.historyEmbeddedUnit', { ns: 'datasetDocuments' })
  if (d.unit_kind === 'page' && d.unit_start != null)
    return `${sheetPrefix}${t('docMasking.historyPage', { ns: 'datasetDocuments', page: d.unit_start })}`
  const labelKey = PROGRESS_DETAIL_UNIT_LABEL_KEYS[d.unit_kind]
  const wordKey = PROGRESS_DETAIL_UNIT_WORD_KEYS[d.unit_kind]
  if (!labelKey || !wordKey || d.unit_start == null)
    return ''
  const label = t(labelKey, { ns: 'datasetDocuments' })
  const unit = t(wordKey, { ns: 'datasetDocuments' })
  const count = d.unit_count ?? 1
  const locator = d.unit_end != null && d.unit_end !== d.unit_start
    ? t('docMasking.historyLocatorRange', {
        ns: 'datasetDocuments',
        label,
        start: d.unit_start,
        end: d.unit_end,
        count,
        unit,
      })
    : t('docMasking.historyLocatorSingle', {
        ns: 'datasetDocuments',
        label,
        start: d.unit_start,
        count,
        unit,
      })
  return `${sheetPrefix}${locator}`
}

// 批次明细行：批次号｜定位｜送检字符｜已用上下文/模型设置参数上限｜耗时｜状态
const formatProgressDetailLines = (
  t: TFunction,
  details: ProgressHistoryDetail[] | null | undefined,
): string[] => {
  if (!details?.length)
    return []
  const separator = t('docMasking.historyDetailSeparator', { ns: 'datasetDocuments' })
  return details.map((d) => {
    const parts: string[] = [
      t('docMasking.historyBatchIndex', { ns: 'datasetDocuments', index: d.index }),
    ]
    const locator = formatProgressDetailLocator(t, d)
    if (locator)
      parts.push(locator)
    parts.push(d.chars != null
      ? t('docMasking.historyChars', { ns: 'datasetDocuments', chars: d.chars.toLocaleString() })
      : t('docMasking.historyCharsUnknown', { ns: 'datasetDocuments' }))

    const totalTokens = d.total_tokens != null && d.total_tokens > 0 ? d.total_tokens : null
    const usedText = totalTokens != null ? totalTokens.toLocaleString() : '-'
    const contextSize = d.context_size ?? null
    if (contextSize != null) {
      let contextText = t('docMasking.historyContext', {
        ns: 'datasetDocuments',
        used: usedText,
        limit: contextSize.toLocaleString(),
      })
      if (totalTokens != null && totalTokens >= contextSize - 64)
        contextText += t('docMasking.historyContextTruncated', { ns: 'datasetDocuments' })
      parts.push(contextText)
    }
    else {
      parts.push(t('docMasking.historyContextNoLimit', { ns: 'datasetDocuments', used: usedText }))
    }

    parts.push(d.latency != null
      ? t('docMasking.historyLatency', { ns: 'datasetDocuments', seconds: d.latency.toFixed(1) })
      : t('docMasking.historyLatencyUnknown', { ns: 'datasetDocuments' }))

    const statusKey = PROGRESS_DETAIL_STATUS_KEYS[d.status]
    if (statusKey)
      parts.push(t(statusKey, { ns: 'datasetDocuments' }))
    return parts.join(separator)
  })
}

// 把文件的 progress_history 渲染成只读弹窗里的多行纯文本：
// 已完成 → "音轨解码: 共 120 段, 已完成"；失败/中断 → "音轨转写: 60/120 段, 失败"
// 段落脱敏阶段在主行下方追加每个批次的明细行（送检字符、已用上下文、耗时）。
// ``includeMaskingStages``：脱敏任务展示全部阶段；检测任务（kind=1/2/3）
// 过滤 masking-only 阶段（音轨脱敏/涂遮/混流），与详情页阶段条口径一致。
const formatProgressHistoryLines = (
  t: TFunction,
  entries: NonNullable<DetectionTaskFile['progress_history']>,
  includeMaskingStages = true,
): string => entries
  .filter(e => includeMaskingStages || !MASKING_ONLY_STAGES.has(e.stage))
  .flatMap((e) => {
    const labelKey = e.stage === 'paragraph'
      ? 'docMasking.progressParagraph'
      : MASKING_STAGE_LABEL_KEYS[e.stage]
    // defaultValue 兼作未知 stage 的兜底文本（同时让动态 key 满足 i18next 严格类型）
    const label = labelKey ? t(labelKey, { ns: 'datasetDocuments', defaultValue: e.stage }) : e.stage
    const unit = t(FRAME_UNIT_STAGES.has(e.stage) ? 'docMasking.unitFrame' : 'docMasking.unitSegment', { ns: 'datasetDocuments' })
    if (e.status === 'completed') {
      const completedLine = t('docMasking.historyCompleted', { ns: 'datasetDocuments', label, total: e.total, unit })
      return e.stage === 'paragraph' ? [completedLine, ...formatProgressDetailLines(t, e.details)] : [completedLine]
    }
    const status = t(e.status === 'interrupted' ? 'docMasking.historyStatusInterrupted' : 'docMasking.historyStatusFailed', { ns: 'datasetDocuments' })
    const line = t('docMasking.historyPartial', { ns: 'datasetDocuments', label, processed: e.processed, total: e.total, unit, status })
    return e.stage === 'paragraph' ? [line, ...formatProgressDetailLines(t, e.details)] : [line]
  })
  .join('\n')

// Backend list endpoints cap per-request limit at 100; the 全部 view fetches
// every page of both sources and paginates the merged rows on the client.
const MERGE_PAGE_LIMIT = 100

// Fetch every page of a paginated task list so the 全部 view can merge both
// sources (detection + masking) with complete, correctly ordered rows.
const fetchAllTaskPages = async <T extends { total: number }>(
  fetchPage: (page: number) => Promise<T>,
  pick: (res: T) => DetectionTask[],
): Promise<DetectionTask[]> => {
  const first = await fetchPage(1)
  const rows = [...pick(first)]
  const pages = Math.ceil(first.total / MERGE_PAGE_LIMIT)
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, pages - 1) }, (_, i) => fetchPage(i + 2)),
  )
  for (const res of rest)
    rows.push(...pick(res))
  return rows
}

// Adapt masking task rows to the detection list/detail shape so the existing
// tables can render them unchanged. Fields masking does not collect are
// left empty/zero (rendered as "-" by the table).
const adaptMaskingTask = (m: DocMaskingTask): DetectionTask => ({
  id: m.id,
  dataset_id: m.dataset_id,
  name: m.name,
  description: m.description,
  // Masking PENDING means "created, never started" → 未开始; QUEUED means
  // dispatched but still waiting behind the executing task → reuse the
  // detection pending (排队中) badge + polling semantics.
  status: (m.status === 'pending' ? 'not_started' : m.status === 'queued' ? 'pending' : m.status) as TaskStatus,
  mode: m.mode,
  raner_model_key: m.raner_model_key,
  kind: TASK_KIND_MASKING,
  total_files: m.total_files,
  completed_files: m.completed_files,
  failed_files: m.failed_files,
  current_file_index: m.current_file_index,
  current_file_name: m.current_file_name,
  // Masking has no chunks/segments — its third progress bar is paragraph
  // masking progress within the current file.
  current_chunk_index: m.current_paragraph_index,
  current_chunk_total: m.current_paragraph_total,
  current_stage: m.current_stage,
  current_file_indexing_status: null,
  current_file_completed_segments: 0,
  current_file_total_segments: 0,
  total_tokens: m.total_tokens ?? 0,
  total_completion_tokens: m.total_completion_tokens ?? null,
  total_llm_latency: m.total_llm_latency ?? null,
  started_at: m.started_at,
  completed_at: m.completed_at,
  processing_started_at: m.processing_started_at,
  last_snapshot_at: null,
  live_total_tokens: 0,
  live_completion_tokens: 0,
  live_llm_latency: 0,
  has_prompt: false,
  created_by: m.created_by,
  created_at: m.created_at,
  updated_at: m.updated_at,
  params_source: m.params_source,
  params_editable: m.params_editable,
  params_frozen_at: m.params_frozen_at,
})

// Masking file statuses differ from detection file statuses; map them onto
// the nearest detection badge: masked → completed (green), masking →
// indexing (spinning "processing"). pending/failed already match.
// Masking collects the same token/latency totals as detection (except 字数,
// which its pipeline does not track), so those fields pass straight through.
const adaptMaskingFile = (f: DocMaskingTaskFile): DetectionTaskFile => ({
  id: f.id,
  task_id: f.task_id,
  file_path: f.file_path,
  file_name: f.file_name,
  file_size: f.file_size,
  char_count: null,
  status: (f.status === 'masked'
    ? 'completed'
    : f.status === 'masking'
      ? 'indexing'
      : f.status) as TaskFileStatus,
  document_id: null,
  error_message: f.error_message,
  uploaded_at: null,
  detected_at: f.masked_at,
  total_tokens: f.total_tokens,
  completion_tokens: f.completion_tokens,
  llm_latency: f.llm_latency,
  generation_rate: f.generation_rate,
  started_at: f.started_at,
  completed_at: f.completed_at,
  created_at: f.created_at,
  updated_at: f.updated_at,
  progress_history: f.progress_history,
})

type DetectionTasksProps = {
  datasetId: string
}

// 详情/进度轮询：仅当选中任务处于检测中/排队中时启动（5 秒）
const TASK_POLL_INTERVAL = 5000
// 左侧列表条件轮询：列表中存在排队中/检测中任务时每 10 秒刷新，全部终态则停止
const TASK_LIST_POLL_INTERVAL = 10_000

// Range-date trigger rendered inside the filter bar; same look as the
// app-overview time range picker.
const renderRangeDate = ({ value, handleClickTrigger, isOpen }: TriggerProps) => (
  <div
    className={cn('flex h-7 w-13 cursor-pointer items-center justify-center rounded-md px-0.5 text-xs leading-4 text-components-input-text-filled hover:bg-state-base-hover', isOpen && 'bg-state-base-hover')}
    onClick={handleClickTrigger}
  >
    {value ? value.format('YY/MM/DD') : ''}
  </div>
)

const TASK_LIST_WIDTH_KEY = 'detection-tasks-list-width'
const TASK_LIST_VIEW_KEY = 'detection-tasks-list-view'
type TaskListView = 'rows' | 'cards'
const FILE_LIST_VIEW_KEY = 'detection-task-files-view'
type FileListView = 'rows' | 'cards'
// 任务分类下拉框的记忆 key 与可选项（与 taskKindOptions 保持一致；批量任务
// 入口暂时隐藏，不在可恢复范围内）
const TASK_KIND_FILTER_KEY = 'detection-tasks-kind'
const TASK_KIND_FILTER_CHOICES = [TASK_KIND_ALL, TASK_KIND_DOCUMENT, TASK_KIND_OFFLINE_BATCH, TASK_KIND_MASKING]
const DEFAULT_TASK_LIST_WIDTH = 420
const MIN_TASK_LIST_WIDTH = 200
const MAX_TASK_LIST_RATIO = 0.7

const TaskRate: FC<{
  taskDetail: DetectionTask
  instantRate: number | null
  t: TFunction
}> = ({ taskDetail, instantRate, t }) => {
  // Masking tasks render their own rate via the list cards; the detail strip
  // keeps their historical blank. 文档禁传检测（kind=3）已采集 token/延迟，
  // 与检测任务同口径展示速率。
  if (Number(taskDetail.kind) === TASK_KIND_MASKING)
    return null
  const isRaneR = String(taskDetail.mode) === '1'
  if (isRaneR) {
    return (
      <span className="text-text-tertiary">
        {t('detectionTasks.detail.rate.na.ranerFull', { ns: 'dataset' })}
      </span>
    )
  }
  if (taskDetail.status === 'running') {
    // RUNNING 即在执行检测全流程（上传/分段/向量化/检测）；首个 token 产出前
    // 无法计量速率，显示"估算中"而非"排队中"（排队中仅表示 PENDING 状态）。
    if (instantRate && instantRate > 0) {
      return (
        <span>
          {t('detectionTasks.detail.rate.instant', {
            ns: 'dataset',
            rate: instantRate.toLocaleString(),
          })}
          <span className="ml-1 text-text-tertiary">
            {t('detectionTasks.detail.rate.instantHint', { ns: 'dataset' })}
          </span>
        </span>
      )
    }
    return (
      <span className="text-text-tertiary">
        {t('detectionTasks.detail.rate.estimating', { ns: 'dataset' })}
      </span>
    )
  }
  // non-running: show final generation rate = completion_tokens / sum per-call latency
  // (conservative lower bound on true eval_rate; latency includes prefill + network).
  if (taskDetail.total_completion_tokens && taskDetail.total_llm_latency
    && taskDetail.total_llm_latency > 0) {
    const avg = Math.round(taskDetail.total_completion_tokens / taskDetail.total_llm_latency)
    return (
      <span>
        {t('detectionTasks.detail.rate.average', {
          ns: 'dataset',
          rate: avg.toLocaleString(),
        })}
        <span className="ml-1 text-text-tertiary">
          {t('detectionTasks.detail.rate.averageHint', { ns: 'dataset' })}
        </span>
      </span>
    )
  }
  return null
}

const getIndexingStatusLabel = (t: TFunction, status: string) => {
  const key = `sensitiveDetection.indexingStatus.${status}`
  return t(key, { ns: 'datasetDocuments' })
}

const getModeLabel = (mode: string, t?: TFunction) => {
  // OpenAI-API-compatible / Ollama modes carry the model name in the mode string.
  const openAIModel = openAICompatibleModeModel(mode)
  if (openAIModel)
    return openAIModel
  const ollamaModel = ollamaModeModel(mode)
  if (ollamaModel)
    return ollamaModel
  const fallback: Record<string, string> = {
    1: 'RaNER+正则',
    2: 'MemPrivacy-4B',
    3: 'MemPrivacy-1.7B',
  }
  if (!t)
    return fallback[mode] || mode
  const keyMap: Record<string, string> = {
    1: 'detectionTasks.mode.raner',
    2: 'detectionTasks.mode.memprivacy4b',
    3: 'detectionTasks.mode.memprivacy17b',
  }
  const key = keyMap[mode]
  if (!key)
    return fallback[mode] || mode
  const translated = t(key, { ns: 'dataset' })
  return translated === key ? fallback[mode] : translated
}

// 任务耗时（秒）：已结束用 结束-开始，运行中用 当前-开始，其余为 null
const getTaskElapsedSec = (task: DetectionTask): number | null => {
  const startedAt = task.started_at ? new Date(task.started_at) : null
  const completedAt = task.completed_at ? new Date(task.completed_at) : null
  if (startedAt && completedAt)
    return Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
  if (startedAt && task.status === 'running')
    return Math.max(0, Math.round((Date.now() - startedAt.getTime()) / 1000))
  return null
}

// 生成速率口径与行视图保持一致：脱敏与文档禁传检测均采集 token 与延迟；
// RaNER 无模型调用显示 N/A；运行中显示进行中；其余按 token/延迟回退。
const getTaskRateText = (task: DetectionTask, t: TFunction): string => {
  const isRaner = String(task.mode) === '1'
  if (task.kind !== TASK_KIND_MASKING && isRaner)
    return t('detectionTasks.rate.na.raner', { ns: 'dataset' })
  if (task.kind !== TASK_KIND_MASKING && task.status === 'running')
    return t('detectionTasks.rate.running', { ns: 'dataset' })
  if (task.total_completion_tokens != null && task.total_llm_latency != null && task.total_llm_latency > 0)
    return Math.round(task.total_completion_tokens / task.total_llm_latency).toLocaleString()
  const startedAt = task.started_at ? new Date(task.started_at) : null
  const completedAt = task.completed_at ? new Date(task.completed_at) : null
  const processingStartedAt = task.processing_started_at ? new Date(task.processing_started_at) : null
  if (task.total_tokens > 0 && processingStartedAt && completedAt) {
    const e = Math.max(1, Math.round((completedAt.getTime() - processingStartedAt.getTime()) / 1000))
    return `${Math.round(task.total_tokens / e).toLocaleString()}*`
  }
  if (task.total_tokens > 0 && startedAt && completedAt) {
    const e = Math.max(1, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
    return `${Math.round(task.total_tokens / e).toLocaleString()}*`
  }
  return '-'
}

// 卡片状态徽标：文案复用任务状态 i18n，仅形态改为胶囊
const getTaskStatusMeta = (status: string, kind: number, t: TFunction) => {
  switch (status) {
    case 'completed':
      return {
        label: t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' }),
        icon: 'i-heroicons-check-circle-solid',
        className: 'bg-util-colors-green-green-50 text-util-colors-green-green-700',
      }
    case 'failed':
      return {
        label: t('sensitiveDetection.taskStatus.failed', { ns: 'datasetDocuments' }),
        icon: 'i-ri-close-circle-fill',
        className: 'bg-util-colors-red-red-50 text-util-colors-red-red-700',
      }
    case 'running':
      return {
        label: kind === TASK_KIND_MASKING
          ? t('docMasking.statusRunning', { ns: 'datasetDocuments' })
          : t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' }),
        icon: 'i-ri-loader-2-line animate-spin',
        className: 'bg-util-colors-blue-brand-blue-brand-50 text-util-colors-blue-brand-blue-brand-600',
      }
    case 'not_started':
      return {
        label: t('sensitiveDetection.taskStatus.notStarted', { ns: 'datasetDocuments' }),
        icon: 'i-ri-play-circle-line',
        className: 'bg-background-soft text-text-tertiary',
      }
    case 'interrupted':
      return {
        label: t('sensitiveDetection.taskStatus.interrupted', { ns: 'datasetDocuments' }),
        icon: 'i-ri-stop-circle-fill',
        className: 'bg-util-colors-red-red-50 text-util-colors-red-red-700',
      }
    case 'pending':
    default:
      return {
        label: t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' }),
        icon: 'i-heroicons-clock-solid',
        className: 'bg-util-colors-blue-brand-blue-brand-50 text-util-colors-blue-brand-blue-brand-600',
      }
  }
}

// 任务类型短标签 key
const getTaskKindMeta = (kind: number) => {
  switch (kind) {
    case TASK_KIND_BATCH:
      return { shortKey: 'detectionTasks.kind.batch' }
    case TASK_KIND_OFFLINE_BATCH:
      return { shortKey: 'detectionTasks.kind.offlineBatch' }
    case TASK_KIND_MASKING:
      return { shortKey: 'detectionTasks.kind.masking' }
    case TASK_KIND_DOCUMENT:
    default:
      return { shortKey: 'detectionTasks.kind.document' }
  }
}

const DetectionTasks: FC<DetectionTasksProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const modeDisplayLabel = useDetectionModeLabel()
  // Prefix the model name with its provider (e.g. "Ollama · MemPrivacy-4B-RL").
  // ``ranerModelKey`` 是任务上记录的实际 RaNER 槽位，用来区分
  // base / large / 简历 三个变体（历史任务为空 → 通用文案）。
  const formatModeLabel = useCallback(
    (mode: string, tFunction?: TFunction, ranerModelKey?: string | null) =>
      modeDisplayLabel(mode, getModeLabel(mode, tFunction) ?? mode, ranerModelKey),
    [modeDisplayLabel],
  )
  const router = useRouter()
  const pathname = usePathname()

  const [taskListWidth, setTaskListWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(TASK_LIST_WIDTH_KEY)
      if (saved) {
        const w = Number.parseInt(saved, 10)
        if (!Number.isNaN(w) && w >= MIN_TASK_LIST_WIDTH)
          return w
      }
    }
    catch {}
    return DEFAULT_TASK_LIST_WIDTH
  })

  // 左栏展示形态：块/行，默认块展示并记忆用户选择
  const [taskListView, setTaskListView] = useState<TaskListView>(() => {
    try {
      return localStorage.getItem(TASK_LIST_VIEW_KEY) === 'rows' ? 'rows' : 'cards'
    }
    catch {
      return 'cards'
    }
  })
  const handleTaskListViewChange = useCallback((view: TaskListView) => {
    setTaskListView(view)
    try {
      localStorage.setItem(TASK_LIST_VIEW_KEY, view)
    }
    catch {}
  }, [])

  // 右侧任务文件展示形态：表格/卡片，默认表格并记忆用户选择
  const [fileListView, setFileListView] = useState<FileListView>(() => {
    try {
      return localStorage.getItem(FILE_LIST_VIEW_KEY) === 'cards' ? 'cards' : 'rows'
    }
    catch {
      return 'rows'
    }
  })
  const handleFileListViewChange = useCallback((view: FileListView) => {
    setFileListView(view)
    try {
      localStorage.setItem(FILE_LIST_VIEW_KEY, view)
    }
    catch {}
  }, [])

  const [isDragging, setIsDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const [taskListHover, setTaskListHover] = useState(false)
  const [fileListHover, setFileListHover] = useState(false)
  const [instantRate, setInstantRate] = useState<number | null>(null)
  const rateWindowRef = useRef<{ at: number, tokens: number }[]>([])
  const dragStartXRef = useRef(0)
  const dragStartWidthRef = useRef(0)
  const taskListWidthRef = useRef(taskListWidth)

  useEffect(() => {
    taskListWidthRef.current = taskListWidth
  }, [taskListWidth])

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setIsDragging(true)
    dragStartXRef.current = e.clientX
    dragStartWidthRef.current = taskListWidthRef.current
  }, [])

  useEffect(() => {
    if (!isDragging)
      return
    const handleMove = (e: MouseEvent) => {
      const container = containerRef.current
      const delta = e.clientX - dragStartXRef.current
      let newWidth = dragStartWidthRef.current + delta
      if (container) {
        const maxWidth = container.clientWidth * MAX_TASK_LIST_RATIO
        newWidth = Math.min(newWidth, maxWidth)
      }
      newWidth = Math.max(newWidth, MIN_TASK_LIST_WIDTH)
      setTaskListWidth(newWidth)
    }
    const handleUp = () => {
      setIsDragging(false)
      try {
        localStorage.setItem(TASK_LIST_WIDTH_KEY, String(taskListWidthRef.current))
      }
      catch {}
    }
    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', handleUp)
    return () => {
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', handleUp)
    }
  }, [isDragging])

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  // The selected task's OWN kind decides which detail/poll/run/stop API to
  // call (masking tasks have their own endpoints). In the 全部 list the
  // category radio no longer implies the kind, so track it at selection time.
  const [selectedTaskIsMasking, setSelectedTaskIsMasking] = useState(false)
  const selectTask = useCallback((task: Pick<DetectionTask, 'id' | 'kind'> | null) => {
    // eslint-disable-next-line react/set-state-in-effect
    setSelectedTaskId(task?.id ?? null)
    // eslint-disable-next-line react/set-state-in-effect
    setSelectedTaskIsMasking(task?.kind === TASK_KIND_MASKING)
  }, [])
  const [taskDetail, setTaskDetail] = useState<DetectionTask | null>(null)
  const [taskFiles, setTaskFiles] = useState<DetectionTaskFile[]>([])
  // 仅记录「点击了开始检测」的那个任务 id——切换任务后按钮不应继续禁用。
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null)

  // 脱敏任务自定义参数大抽屉
  const [paramsDrawerOpen, setParamsDrawerOpen] = useState(false)
  const [paramsDrawerTargetId, setParamsDrawerTargetId] = useState<string | null>(null)
  const [paramsDrawerSettings, setParamsDrawerSettings] = useState<DocMaskingSettings | null>(null)
  const [paramsDrawerEditable, setParamsDrawerEditable] = useState(false)
  const [paramsDrawerFrozenAt, setParamsDrawerFrozenAt] = useState<string | null>(null)
  const [paramsDrawerSource, setParamsDrawerSource] = useState<'global' | 'custom'>('global')
  const [paramsDrawerLoading, setParamsDrawerLoading] = useState(false)
  const [paramsDrawerSaving, setParamsDrawerSaving] = useState(false)

  const [filterName, setFilterName] = useState('')
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [appliedFilters, setAppliedFilters] = useState<{ name?: string, dateFrom?: string, dateTo?: string }>({})
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set())

  // Sidebar category filter.  `selectedTaskKind` is the radio state and only
  // takes effect (becoming `appliedTaskKind`, the actual query param) when
  // the user clicks 搜索.  The last choice is remembered in localStorage, so
  // both states restore from it; first visit defaults to single-document tasks.
  const [selectedTaskKind, setSelectedTaskKind] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(TASK_KIND_FILTER_KEY)
      if (saved !== null) {
        const kind = Number(saved)
        if (TASK_KIND_FILTER_CHOICES.includes(kind))
          return kind
      }
    }
    catch {}
    return TASK_KIND_DOCUMENT
  })
  const [appliedTaskKind, setAppliedTaskKind] = useState<number>(() => selectedTaskKind)

  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(50)

  const [filePage, setFilePage] = useState(1)
  const [filePageSize, setFilePageSize] = useState(50)
  const [filePagination, setFilePagination] = useState<{ total: number, page: number, limit: number } | null>(null)
  // 历史进度只读弹窗：非 null 时打开，内容来自该文件的 progress_history
  const [progressHistoryFile, setProgressHistoryFile] = useState<DetectionTaskFile | null>(null)

  const queryParams = useMemo(() => ({
    ...appliedFilters,
    page: currentPage,
    limit: pageSize,
    kind: appliedTaskKind,
  }), [appliedFilters, currentPage, pageSize, appliedTaskKind])

  const { data: taskListData, refetch: refetchTaskList, isFetching: isListFetching } = useQuery({
    queryKey: ['detectionTaskList', datasetId, queryParams],
    queryFn: () => {
      // Masking lives in its own table/API. Fetch it and adapt its rows to the
      // detection list shape; `kind` is a UI-only value and is not forwarded.
      if (queryParams.kind === TASK_KIND_MASKING) {
        return listDocMaskingTasks(datasetId, {
          name: queryParams.name,
          dateFrom: queryParams.dateFrom,
          dateTo: queryParams.dateTo,
          page: queryParams.page,
          limit: queryParams.limit,
        }).then(res => ({
          tasks: res.tasks.map(adaptMaskingTask),
          total: res.total,
          page: res.page,
          limit: res.limit,
        }))
      }
      // 全部: merge both sources (detection kinds 1+2 + masking) into one
      // created_at-descending view; pagination is applied client-side.
      if (queryParams.kind === TASK_KIND_ALL) {
        return Promise.all([
          fetchAllTaskPages(
            page => listDetectionTasks(datasetId, {
              name: queryParams.name,
              dateFrom: queryParams.dateFrom,
              dateTo: queryParams.dateTo,
              page,
              limit: MERGE_PAGE_LIMIT,
            }),
            res => res.tasks,
          ),
          fetchAllTaskPages(
            page => listDocMaskingTasks(datasetId, {
              name: queryParams.name,
              dateFrom: queryParams.dateFrom,
              dateTo: queryParams.dateTo,
              page,
              limit: MERGE_PAGE_LIMIT,
            }),
            res => res.tasks.map(adaptMaskingTask),
          ),
        ]).then(([detRows, maskRows]) => {
          const merged = [...detRows, ...maskRows]
            .sort((a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime())
          const start = (queryParams.page - 1) * queryParams.limit
          return {
            tasks: merged.slice(start, start + queryParams.limit),
            total: merged.length,
            page: queryParams.page,
            limit: queryParams.limit,
          }
        })
      }
      return listDetectionTasks(datasetId, queryParams)
    },
    refetchOnMount: 'always', // 切回来组件 mount 时必重拉，不看缓存
    refetchOnWindowFocus: 'always', // 切回页面/tab 必重拉
    staleTime: 0,
    // 条件轮询：列表里存在排队中/检测中的检测任务（或排队中/脱敏中的脱敏
    // 任务）时每 10 秒自动刷新，让未被选中的任务状态变化（如被串行领取）
    // 也能反映到左列；全部是终态时停止，不浪费请求。
    refetchInterval: (query) => {
      const rows = query.state.data?.tasks ?? []
      // 检测任务 pending=排队中；脱敏任务经适配器映射后 queued→pending，
      // 两类任务的活跃态统一为 running || pending。
      const hasActive = rows.some(t => t.status === 'running' || t.status === 'pending')
      return hasActive ? TASK_LIST_POLL_INTERVAL : false
    },
  })

  const taskList = useMemo(() => taskListData?.tasks ?? [], [taskListData])

  // 再叠一层：路由切换（从别的页面点进来）或 tab 可见性变化时强制刷新，兜底所有跳回场景
  const lastRefreshKeyRef = useRef<string>('')
  useEffect(() => {
    const key = `${pathname}|${datasetId}|${Date.now()}`
    if (lastRefreshKeyRef.current.split('|').slice(0, 2).join('|') !== `${pathname}|${datasetId}`) {
      lastRefreshKeyRef.current = key
      void refetchTaskList().catch(() => {})
    }
    const onVis = () => {
      if (document.visibilityState === 'visible')
        void refetchTaskList().catch(() => {})
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
    // NOTE: deps intentionally limited to avoid re-wiring on every render
  }, [pathname, datasetId, refetchTaskList])

  const allNonRunningSelected = useMemo(() => {
    const nonRunningIds = taskList.filter(t => t.status !== 'running').map(t => t.id)
    return nonRunningIds.length > 0 && nonRunningIds.every(id => selectedTaskIds.has(id))
  }, [taskList, selectedTaskIds])

  // Auto-select: prefer the ?taskId= query passed when navigating from
  // the detection sidebar (查看详情), otherwise fall back to the first
  // task in the list.
  useEffect(() => {
    if (!selectedTaskId && taskList.length > 0) {
      const urlTaskId = new URLSearchParams(window.location.search).get('taskId')
      const target = urlTaskId && taskList.some(t => t.id === urlTaskId) ? urlTaskId : taskList[0].id
      selectTask(taskList.find(t => t.id === target) ?? null)
    }
  }, [taskList, selectedTaskId, selectTask])

  // Reset file page when switching tasks
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect
    setFilePage(1)
    // 切换任务时清空速率窗口缓存和瞬时值
    rateWindowRef.current = []
    // eslint-disable-next-line react/set-state-in-effect
    setInstantRate(null)
  }, [selectedTaskId])

  // Adjust page if current page is empty after deletion
  useEffect(() => {
    if (taskListData && taskList.length === 0 && currentPage > 1) {
      // eslint-disable-next-line react/set-state-in-effect
      setCurrentPage(currentPage - 1)
    }
  }, [taskList, currentPage, taskListData])

  // Load selected task detail
  useEffect(() => {
    if (!selectedTaskId) {
      // eslint-disable-next-line react/set-state-in-effect
      setTaskDetail(null)
      // eslint-disable-next-line react/set-state-in-effect
      setTaskFiles([])
      // eslint-disable-next-line react/set-state-in-effect
      setFilePagination(null)
      return
    }

    if (selectedTaskIsMasking) {
      // Masking detail returns all files at once; paginate on the client.
      getDocMaskingTask(datasetId, selectedTaskId)
        .then((data) => {
          const all = (data.files ?? []).map(adaptMaskingFile)
          const start = (filePage - 1) * filePageSize
          setTaskDetail(adaptMaskingTask(data))
          setTaskFiles(all.slice(start, start + filePageSize))
          setFilePagination({ total: all.length, page: filePage, limit: filePageSize })
        })
        .catch(() => {
          setTaskDetail(null)
          setTaskFiles([])
          setFilePagination(null)
        })
      return
    }

    getDetectionTask(datasetId, selectedTaskId, { page: filePage, limit: filePageSize })
      .then((data) => {
        setTaskDetail(data)
        setTaskFiles(data.files ?? [])
        setFilePagination(data.file_pagination ?? null)
      })
      .catch(() => {
        setTaskDetail(null)
        setTaskFiles([])
        setFilePagination(null)
      })
  }, [selectedTaskId, datasetId, filePage, filePageSize, selectedTaskIsMasking])

  // Poll selected task progress (检测中 or 排队中；未开始任务不轮询)
  useEffect(() => {
    if (!taskDetail || (taskDetail.status !== 'running' && taskDetail.status !== 'pending'))
      return

    const interval = setInterval(async () => {
      try {
        // Masking progress: adapt rows + client-side file slice; it carries no
        // token/latency metrics so the rate window is skipped entirely.
        if (selectedTaskIsMasking) {
          const progress = await getDocMaskingTaskProgress(datasetId, taskDetail.id)
          const adaptedTask = adaptMaskingTask(progress.task)
          const all = (progress.files ?? []).map(adaptMaskingFile)
          const start = (filePage - 1) * filePageSize
          setTaskDetail(adaptedTask)
          setTaskFiles(all.slice(start, start + filePageSize))
          setFilePagination({ total: all.length, page: filePage, limit: filePageSize })

          // 状态一变就同步左侧列表（含 排队中→脱敏中、→终态），与下方检测分支
          // 一致。只在「离开 running」时同步会漏掉启动后的首次轮询（worker 通常
          // 已把 queued 翻成 running），导致左行长期停留在 未开始/排队中 旧状态。
          if (adaptedTask.status !== taskDetail.status) {
            refetchTaskList()
            if (adaptedTask.status !== 'running')
              setRunningTaskId(null)
          }
          return
        }

        const progress = await getDetectionTaskProgress(datasetId, taskDetail.id)
        setTaskDetail(progress.task)
        setTaskFiles(progress.files)

        // 方案 A：滑动窗口计算瞬时生成速率 (completion_tokens ÷ 单次调用墙钟, tok/s)
        // 仅在检测中时累积采样，排队中的 0 token 快照不进入窗口
        if (progress.task.status === 'running') {
          const snapshotAt = progress.task.last_snapshot_at
            ? new Date(progress.task.last_snapshot_at).getTime()
            : Date.now()
          rateWindowRef.current.push({ at: snapshotAt, tokens: progress.task.live_completion_tokens || 0 })
          const cutoff = Date.now() - 15_000
          rateWindowRef.current = rateWindowRef.current.filter(s => s.at >= cutoff)
          if (rateWindowRef.current.length >= 2) {
            const first = rateWindowRef.current[0]
            const last = rateWindowRef.current[rateWindowRef.current.length - 1]
            const dt = Math.max(1, Math.round((last.at - first.at) / 1000))
            const dk = Math.max(0, last.tokens - first.tokens)
            if (progress.task.processing_started_at)
              setInstantRate(Math.round(dk / dt))
          }
        }

        // 状态一变就同步左侧列表（含 排队中→检测中、→终态），不再只限结束时
        if (progress.task.status !== taskDetail.status) {
          refetchTaskList()
          if (progress.task.status !== 'running') {
            setRunningTaskId(null)
            // 结束后清空滑动窗口
            rateWindowRef.current = []
            setInstantRate(null)
          }
        }
      }
      catch {
        setRunningTaskId(null)
      }
    }, TASK_POLL_INTERVAL)

    return () => clearInterval(interval)
    // eslint-disable-next-line react/exhaustive-deps
  }, [taskDetail?.status, taskDetail?.id, datasetId, selectedTaskIsMasking, filePage, filePageSize])

  const handleRunTask = useCallback(async () => {
    if (!taskDetail)
      return
    setRunningTaskId(taskDetail.id)
    try {
      const updated = selectedTaskIsMasking
        ? adaptMaskingTask(await runDocMaskingTask(datasetId, taskDetail.id))
        : await runDetectionTask(datasetId, taskDetail.id)
      setTaskDetail(updated)
      // 立即同步左行（未开始 → 排队中），否则列表的条件轮询在「无活跃任务」
      // 快照下处于关闭状态，永远不会自行醒来。
      refetchTaskList()
      toast.success(t('sensitiveDetection.taskStarted', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.taskStartFailed', { ns: 'datasetDocuments' }))
      setRunningTaskId(null)
    }
  }, [taskDetail, datasetId, t, selectedTaskIsMasking, refetchTaskList])

  const handleStopTask = useCallback(async () => {
    if (!taskDetail)
      return
    try {
      const updated = selectedTaskIsMasking
        ? adaptMaskingTask(await stopDocMaskingTask(datasetId, taskDetail.id))
        : await stopDetectionTask(datasetId, taskDetail.id)
      setTaskDetail(updated)
      setRunningTaskId(null)
      // 停止后立即同步左行状态（检测中 → 已中断），不等详情轮询的下一个周期
      refetchTaskList()
      toast.success(t('sensitiveDetection.taskStopped', { ns: 'datasetDocuments' }))
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.stopTaskFailed', { ns: 'datasetDocuments' }))
      return
    }
    // 停止后详情轮询随即停止（状态已非 running/pending），文件行会停留在
    // 停止前的旧快照；补拉一次文件列表让其立即呈现收尾状态（脱敏任务的
    // 未完成文件已由后端置为 已中断）。补拉失败静默，不影响停止结果。
    try {
      if (selectedTaskIsMasking) {
        const data = await getDocMaskingTask(datasetId, taskDetail.id)
        const all = (data.files ?? []).map(adaptMaskingFile)
        const start = (filePage - 1) * filePageSize
        setTaskFiles(all.slice(start, start + filePageSize))
        setFilePagination({ total: all.length, page: filePage, limit: filePageSize })
      }
      else {
        const data = await getDetectionTask(datasetId, taskDetail.id, { page: filePage, limit: filePageSize })
        setTaskFiles(data.files ?? [])
        setFilePagination(data.file_pagination ?? null)
      }
    }
    catch {
      // 静默忽略：下次进入页面时会重新拉取
    }
  }, [taskDetail, datasetId, t, selectedTaskIsMasking, refetchTaskList, filePage, filePageSize])

  const handleViewDocument = useCallback((documentId: string) => {
    router.push(`/datasets/${datasetId}/documents/${documentId}`)
  }, [datasetId, router])

  const openParamsDrawer = useCallback(async (task: DetectionTask) => {
    if (Number(task.kind) !== TASK_KIND_MASKING)
      return
    setParamsDrawerTargetId(task.id)
    setParamsDrawerOpen(true)
    setParamsDrawerLoading(true)
    setParamsDrawerSettings(null)
    try {
      const res = await getDocMaskingTaskParams(datasetId, task.id)
      setParamsDrawerSettings(res.settings)
      setParamsDrawerEditable(res.editable)
      setParamsDrawerFrozenAt(res.frozen_at)
      setParamsDrawerSource(res.source)
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || '读取任务参数失败')
      setParamsDrawerOpen(false)
    }
    finally {
      setParamsDrawerLoading(false)
    }
  }, [datasetId])

  const handleSaveTaskParams = useCallback(async (settings: DocMaskingSettings) => {
    if (!paramsDrawerTargetId)
      return
    setParamsDrawerSaving(true)
    try {
      const res = await saveDocMaskingTaskParams(datasetId, paramsDrawerTargetId, settings)
      setParamsDrawerSettings(res.settings)
      setParamsDrawerEditable(res.editable)
      setParamsDrawerFrozenAt(res.frozen_at)
      setParamsDrawerSource(res.source)
      setParamsDrawerOpen(false)
      refetchTaskList()
      if (selectedTaskId === paramsDrawerTargetId) {
        try {
          const detail = await getDocMaskingTask(datasetId, paramsDrawerTargetId)
          setTaskDetail(adaptMaskingTask(detail))
        }
        catch {
          // 详情刷新失败不阻断保存成功提示
        }
      }
      toast.success('自定义参数已保存')
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || '保存自定义参数失败')
    }
    finally {
      setParamsDrawerSaving(false)
    }
  }, [datasetId, paramsDrawerTargetId, refetchTaskList, selectedTaskId])

  // 检测任务文件列表 → 独立预览页（offlineDetection/preview）。
  // 所有检测产物（docx / pdf / mp4 / wav / 图片...）都走这个路由，
  // 因为预览页有完整的扩展名 dispatch + entity sidebar（敏感信息项侧边栏）。
  // 脱敏任务（kind=4）走 docMasking/preview — 同样的扩展名 dispatch + 左右
  // 对比面板。两套预览页各自独立，互不可互（脱敏有 masked copy，检测没有）。
  // 关键：kind 必须从文件所属任务推导，不能从当前选中任务的 kind 读——
  // 在"全部"tab 下用户可能选中了脱敏任务但点击的是检测任务的文件。
  const handlePreviewFile = useCallback((filePath: string) => {
    // taskFiles 只包含当前选中任务的文件，taskDetail.kind 就是正确的 kind。
    // 检测任务（kind=3）→ offlineDetection/preview
    // 脱敏任务（kind=4）→ docMasking/preview
    const isMasking = Number(taskDetail?.kind) === TASK_KIND_MASKING
    const base = isMasking ? 'docMasking' : 'offlineDetection'
    router.push(`/datasets/${datasetId}/${base}/preview?path=${encodeURIComponent(filePath)}`)
  }, [datasetId, router, taskDetail?.kind])

  const handleApplyFilters = useCallback(() => {
    const filters: { name?: string, dateFrom?: string, dateTo?: string } = {}
    if (filterName.trim())
      filters.name = filterName.trim()
    if (filterDateFrom)
      filters.dateFrom = filterDateFrom
    if (filterDateTo)
      filters.dateTo = filterDateTo
    setAppliedFilters(filters)
    // Apply the pending category radio; when it changed, drop the selected
    // task so the right panel doesn't keep showing the other category.
    if (selectedTaskKind !== appliedTaskKind)
      selectTask(null)
    setAppliedTaskKind(selectedTaskKind)
    setSelectedTaskIds(new Set())
    setCurrentPage(1)
  }, [filterName, filterDateFrom, filterDateTo, selectedTaskKind, appliedTaskKind, selectTask])

  const handleClearFilters = useCallback(() => {
    setFilterName('')
    setFilterDateFrom('')
    setFilterDateTo('')
    setAppliedFilters({})
    setSelectedTaskIds(new Set())
    setCurrentPage(1)
  }, [])

  const handleToggleTaskSelection = useCallback((taskId: string, checked: boolean) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev)
      if (checked)
        next.add(taskId)
      else
        next.delete(taskId)
      return next
    })
  }, [])

  // 新窗口查阅任务启动时存档的 prompt 模板（MemPrivacy 模式，占位符原样、不含对话）
  const handleViewPrompt = useCallback((task: DetectionTask) => {
    const win = window.open()
    if (!win) {
      toast.error(t('detectionTasks.prompt.error', { ns: 'dataset' }))
      return
    }
    win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${task.name}</title></head><body style="margin:0"><pre id="prompt" style="margin:0;padding:16px;font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;font-family:Menlo,Consolas,monospace">${t('detectionTasks.prompt.loading', { ns: 'dataset' })}</pre></body></html>`)
    win.document.close()
    getDetectionTaskPrompt(datasetId, task.id)
      .then((res) => {
        win.document.getElementById('prompt')!.textContent = res.prompt_snapshot
      })
      .catch(() => {
        win.document.getElementById('prompt')!.textContent = t('detectionTasks.prompt.error', { ns: 'dataset' })
        toast.error(t('detectionTasks.prompt.error', { ns: 'dataset' }))
      })
  }, [datasetId, t])

  const handleToggleSelectAll = useCallback((checked: boolean) => {
    const nonRunningIds = taskList
      .filter(t => t.status !== 'running')
      .map(t => t.id)
    if (checked) {
      setSelectedTaskIds(new Set(nonRunningIds))
    }
    else {
      setSelectedTaskIds(new Set())
    }
  }, [taskList])

  const handleBatchDelete = useCallback(async () => {
    if (selectedTaskIds.size === 0)
      return
    // eslint-disable-next-line no-alert
    if (!window.confirm(t('sensitiveDetection.confirmBatchDelete', { ns: 'datasetDocuments' })))
      return
    try {
      const result = selectedTaskIsMasking
        ? await batchDeleteDocMaskingTasks(datasetId, Array.from(selectedTaskIds))
        : await batchDeleteDetectionTasks(datasetId, Array.from(selectedTaskIds))
      if (result.deleted_count > 0) {
        toast.success(t('sensitiveDetection.batchDeleteSuccess', { ns: 'datasetDocuments', count: result.deleted_count }))
      }
      setSelectedTaskIds(new Set())
      if (selectedTaskId && selectedTaskIds.has(selectedTaskId)) {
        selectTask(null)
      }
      refetchTaskList()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('sensitiveDetection.deleteTaskFailed', { ns: 'datasetDocuments' }))
    }
  }, [selectedTaskIds, datasetId, t, selectedTaskId, refetchTaskList, selectTask, selectedTaskIsMasking])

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

  // Masking tasks use masking-specific status wording (脱敏中) while the
  // detection tasks keep the generic 进行中/解析中 labels. The wording follows
  // each task's own kind so the 全部 (mixed-kind) list renders per row.
  // 生成速率列宽：全部 / 文档上传检测视图下表头"生成速率 (TOK/S)"会折行，
  // 加宽 2 个汉字字符。用标准类 w-36（=144px）而非任意值类 w-[144px]，
  // 避免旧构建未生成任意值类导致宽度不生效；表头另加 whitespace-nowrap
  // 兜底禁止折行。其余视图维持原宽。
  const rateColClass = appliedTaskKind === TASK_KIND_ALL || appliedTaskKind === TASK_KIND_DOCUMENT
    ? 'w-36'
    : 'w-[120px]'

  // 阶段进度条顺序：按任务类型取不同的阶段集合。
  // 脱敏任务（kind=4）：视频回传 v_* → 全部 10 条（音轨 5 条：音轨解码 /
  // 音轨切段 / 音轨转写 / 音轨文字检测 / 音轨脱敏，视轨 3 条：视轨关键帧
  // 抽样 / 视轨画面文字识别 / 视轨文字实体检测，输出 2 条：解码→画框→
  // 重编码 / 音轨混流输出），音频 5 条（decode…mask）；文档敏感信息检测
  // （kind=3）：只渲染检测阶段子集（视频 7 条，音频 4 条）——检测管线丢弃
  // 脱敏产物，masking-only 阶段不出现在 UI；其余格式 null → 回退到单条
  // 通用进度条。
  const stageBarOrder: readonly string[] | null = (() => {
    const stage = taskDetail?.current_stage
    if (!stage)
      return null
    const kind = Number(taskDetail?.kind)
    if (kind === TASK_KIND_MASKING)
      return stage.startsWith('v_') ? VIDEO_STAGE_ORDER : AUDIO_STAGE_ORDER.includes(stage) ? AUDIO_STAGE_ORDER : null
    if (kind === TASK_KIND_OFFLINE_BATCH)
      return stage.startsWith('v_') ? DETECTION_VIDEO_STAGE_ORDER : DETECTION_AUDIO_STAGE_ORDER.includes(stage) ? DETECTION_AUDIO_STAGE_ORDER : null
    return null
  })()

  // 阶段进度条数据：current_stage 一定在 stageBarOrder 内（后端已过滤
  // masking-only 阶段）；防御性 clamp：未知阶段视为全部完成而非全部 0%。
  // 在组件体内算好（而非 JSX 内 IIFE），React Compiler 才能正常优化。
  const stageBars: { stage: string, fillPct: number, counter: string }[] = (() => {
    if (!stageBarOrder || !taskDetail)
      return []
    const rawIdx = stageBarOrder.indexOf(taskDetail.current_stage as string)
    const currentIdx = rawIdx === -1 ? stageBarOrder.length : rawIdx
    return stageBarOrder.map((stage, stageIdx) => {
      const isDone = currentIdx > stageIdx
      const isCurrent = currentIdx === stageIdx
      const fillPct = isDone
        ? 100
        : isCurrent
          ? Math.round((taskDetail.current_chunk_index / Math.max(taskDetail.current_chunk_total, 1)) * 100)
          : 0
      const counter = isCurrent
        ? `${taskDetail.current_chunk_index}/${taskDetail.current_chunk_total}`
        : isDone
          ? '100%'
          : ''
      return { stage, fillPct, counter }
    })
  })()

  // 状态语义（后端已实现租户级严格串行调度，见 api/tasks/detection_task.py
  // 的 _try_claim_serial_execution）：RUNNING 表示任务正在执行检测全流程，
  // 上传文件、分段、向量化/索引、LLM 敏感检测均属"检测中"；同租户同一时刻
  // 最多只有一个 RUNNING 任务。"排队中"仅表示 PENDING（等待前序任务完成）。
  const statusBadge = (status: string, kind?: number) => {
    switch (status) {
      case 'completed':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' })}
          >
            <span className="i-heroicons-check-circle-solid size-4 text-util-colors-green-green-500" />
            <span className="ml-2 text-xs text-util-colors-green-green-600">
              {t('sensitiveDetection.taskStatus.completed', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'failed':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.failed', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-close-circle-fill size-4 text-util-colors-red-red-500" />
            <span className="ml-2 text-xs text-util-colors-red-red-600">
              {t('sensitiveDetection.taskStatus.failed', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'running':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={kind === TASK_KIND_MASKING
              ? t('docMasking.statusRunning', { ns: 'datasetDocuments' })
              : t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-loader-2-line size-4 animate-spin text-text-accent" />
            <span className="ml-2 text-xs text-text-accent">
              {kind === TASK_KIND_MASKING
                ? t('docMasking.statusRunning', { ns: 'datasetDocuments' })
                : t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'not_started':
        // 创建后尚未点击开始检测：仅落库，未进入排队
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.notStarted', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-play-circle-line size-4 text-text-quaternary" />
            <span className="ml-2 text-xs text-text-tertiary">
              {t('sensitiveDetection.taskStatus.notStarted', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'pending':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' })}
          >
            <span className="i-heroicons-clock-solid size-4 text-text-accent" />
            <span className="ml-2 text-xs text-text-accent">
              {t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      case 'interrupted':
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.interrupted', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-stop-circle-fill size-4 text-util-colors-red-red-500" />
            <span className="ml-2 text-xs text-util-colors-red-red-600">
              {t('sensitiveDetection.taskStatus.interrupted', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
      default:
        return (
          <span
            className="inline-flex items-center whitespace-nowrap"
            title={t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' })}
          >
            <span className="i-ri-file-search-line size-4 text-text-tertiary" />
            <span className="ml-2 text-xs text-text-tertiary">
              {t('sensitiveDetection.taskStatus.pending', { ns: 'datasetDocuments' })}
            </span>
          </span>
        )
    }
  }

  const fileStatusIcon = (status: string, kind?: number, labelClassName: string = 'text-xs') => {
    // 徽标：图标 + 中文，样式与左侧任务列表状态列一致
    const badgeMap: Record<string, { icon: string, text: string, label: string }> = {
      detected: {
        icon: 'i-heroicons-check-circle-solid text-util-colors-green-green-500',
        text: 'text-util-colors-green-green-600',
        label: t('sensitiveDetection.fileDone', { ns: 'datasetDocuments' }),
      },
      completed: {
        icon: 'i-heroicons-check-circle-solid text-util-colors-green-green-500',
        text: 'text-util-colors-green-green-600',
        label: t('sensitiveDetection.fileDone', { ns: 'datasetDocuments' }),
      },
      failed: {
        icon: 'i-ri-close-circle-fill text-util-colors-red-red-500',
        text: 'text-util-colors-red-red-600',
        label: t('sensitiveDetection.fileFailed', { ns: 'datasetDocuments' }),
      },
      interrupted: {
        // 与任务级「已中断」徽章同款（红色停止图标），复用同一 i18n 文案
        icon: 'i-ri-stop-circle-fill text-util-colors-red-red-500',
        text: 'text-util-colors-red-red-600',
        label: t('sensitiveDetection.taskStatus.interrupted', { ns: 'datasetDocuments' }),
      },
      uploading: {
        icon: 'i-ri-loader-2-line animate-spin text-text-accent',
        text: 'text-text-accent',
        label: t('sensitiveDetection.localFile.statusUploading', { ns: 'datasetDocuments' }),
      },
      indexing: {
        icon: 'i-ri-loader-2-line animate-spin text-text-accent',
        text: 'text-text-accent',
        label: kind === TASK_KIND_MASKING
          ? t('docMasking.statusMasking', { ns: 'datasetDocuments' })
          : t('sensitiveDetection.localFile.statusProcessing', { ns: 'datasetDocuments' }),
      },
      detecting: {
        icon: 'i-ri-loader-2-line animate-spin text-text-accent',
        text: 'text-text-accent',
        label: t('sensitiveDetection.statusDetecting', { ns: 'datasetDocuments' }),
      },
      not_started: {
        // 任务未开始时文件尚未进入排队，显示"未开始"而非"排队中"
        icon: 'i-ri-play-circle-line text-text-quaternary',
        text: 'text-text-tertiary',
        label: t('sensitiveDetection.taskStatus.notStarted', { ns: 'datasetDocuments' }),
      },
      pending: {
        // 兼容历史数据：任务已是未开始但文件仍为 pending 的旧记录
        icon: taskDetail?.status === 'not_started'
          ? 'i-ri-play-circle-line text-text-quaternary'
          : 'i-ri-time-line text-text-tertiary',
        text: 'text-text-tertiary',
        // 右侧任务文件表格状态列用"排队中"；本地文件列表等模块仍引用"未检测"，互不影响
        label: taskDetail?.status === 'not_started'
          ? t('sensitiveDetection.taskStatus.notStarted', { ns: 'datasetDocuments' })
          : t('list.status.queuing', { ns: 'datasetDocuments' }),
      },
    }
    const badge = badgeMap[status] ?? badgeMap.pending
    return (
      <span
        className="inline-flex items-center whitespace-nowrap"
        title={badge.label}
      >
        <span className={`${badge.icon} size-4`} />
        <span className={`ml-2 ${labelClassName} ${badge.text}`}>{badge.label}</span>
      </span>
    )
  }

  // 任务文件行/卡片共用的派生数据：起止时间、耗时、速率文案
  const getFileDisplayMeta = (file: DetectionTaskFile) => {
    const startedAt = file.started_at ? new Date(file.started_at) : null
    const completedAt = file.completed_at ? new Date(file.completed_at) : null
    const elapsedSec = startedAt && completedAt
      ? Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
      : startedAt && (file.status as string) === 'running'
        ? Math.max(0, Math.round((Date.now() - startedAt.getTime()) / 1000))
        : null
    // 文件级速度：完成时 = total_tokens / max(elapsed,1)；RaNER 模式 = N/A；进行中 = 进行中；否则 -
    // 脱敏与检测同口径（masker 里已按文件累计 token/延迟）
    let fileRateText: string = '—'
    const fIsRaner = String(taskDetail?.mode) === '1'
    if (fIsRaner) {
      fileRateText = t('detectionTasks.rate.na.raner', { ns: 'dataset' })
    }
    else if (file.total_tokens && file.total_tokens > 0 && startedAt && completedAt) {
      const fE = Math.max(1, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
      fileRateText = Math.round(file.total_tokens / fE).toLocaleString()
    }
    else if ((file.status as string) === 'running') {
      fileRateText = t('detectionTasks.rate.running', { ns: 'dataset' })
    }
    else if (!file.total_tokens) {
      fileRateText = '—'
    }
    return { startedAt, completedAt, elapsedSec, fileRateText }
  }

  const taskKindOptions = [
    { kind: TASK_KIND_ALL, label: t('detectionTasks.category.all', { ns: 'dataset' }) },
    { kind: TASK_KIND_DOCUMENT, label: t('detectionTasks.category.document', { ns: 'dataset' }) },
    // 暂时隐藏「文档上传检测（批量任务）」筛选项（备后用）。仅移除下拉框入口，
    // 任务数据、接口与详情页均不受影响；恢复时取消下一行注释即可。
    // { kind: TASK_KIND_BATCH, label: t('detectionTasks.category.batch', { ns: 'dataset' }) },
    { kind: TASK_KIND_OFFLINE_BATCH, label: t('detectionTasks.category.offlineBatch', { ns: 'dataset' }) },
    { kind: TASK_KIND_MASKING, label: t('detectionTasks.category.masking', { ns: 'dataset' }) },
  ]
  const selectedTaskKindLabel = taskKindOptions.find(option => option.kind === selectedTaskKind)?.label

  const taskListPagination = taskListData && taskListData.total > 0
    ? (
        <div className="shrink-0 border-t border-divider-subtle py-2">
          <PaginationRoot
            className="justify-center"
            page={currentPage}
            totalPages={Math.ceil(taskListData.total / pageSize)}
            onPageChange={page => setCurrentPage(page)}
          >
            <PaginationContent>
              <PaginationNavigation>
                <PaginationPrevious aria-label={t('pagination.previous', { ns: 'common' })} />
                <PaginationPageJump
                  aria-label={t('pagination.editPageNumber', { ns: 'common', page: currentPage, totalPages: Math.ceil(taskListData.total / pageSize) })}
                  inputLabel={t('pagination.pageNumber', { ns: 'common' })}
                />
                <PaginationNext aria-label={t('pagination.next', { ns: 'common' })} />
              </PaginationNavigation>
              <PaginationPageSize
                value={pageSize}
                options={[10, 20, 50]}
                onValueChange={(size) => {
                  setPageSize(size)
                  setCurrentPage(1)
                }}
                label={t('pagination.perPage', { ns: 'common' })}
                aria-label={t('pagination.perPage', { ns: 'common' })}
              />
            </PaginationContent>
          </PaginationRoot>
        </div>
      )
    : null

  if (isListFetching && taskList.length === 0)
    return <Loading type="app" />

  return (
    <div
      ref={containerRef}
      className={`flex h-full gap-1 p-4 ${isDragging ? 'cursor-col-resize select-none' : ''}`}
    >
      {/* Left panel: task list */}
      <div
        className="flex h-full shrink-0 flex-col rounded-xl border border-divider-intense bg-components-panel-bg"
        style={{ width: taskListWidth }}
      >
        <div className="border-b border-divider-subtle px-4 py-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-text-primary">
              {t('detectionTasks.title', { ns: 'dataset' })}
            </h2>
            <div className="flex items-center gap-2">
              {selectedTaskIds.size > 0 && (
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="primary"
                    size="small"
                    onClick={() => setSelectedTaskIds(new Set())}
                  >
                    {t('operation.cancel', { ns: 'common' })}
                  </Button>
                  <Button
                    variant="secondary"
                    size="small"
                    onClick={handleBatchDelete}
                    disabled={true}
                  >
                    {t('operation.delete', { ns: 'common' })}
                    (
                    {selectedTaskIds.size}
                    )
                  </Button>
                </div>
              )}
              <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-components-input-bg-normal p-0.5">
                <button
                  type="button"
                  aria-label={t('detectionTasks.view.rows', { ns: 'dataset' })}
                  aria-pressed={taskListView === 'rows'}
                  title={t('detectionTasks.view.rows', { ns: 'dataset' })}
                  className={cn(
                    'flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-text-tertiary transition-colors hover:text-text-secondary',
                    taskListView === 'rows' && 'bg-components-panel-bg text-text-accent shadow-xs',
                  )}
                  onClick={() => handleTaskListViewChange('rows')}
                >
                  <span className="i-ri-list-unordered size-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={t('detectionTasks.view.cards', { ns: 'dataset' })}
                  aria-pressed={taskListView === 'cards'}
                  title={t('detectionTasks.view.cards', { ns: 'dataset' })}
                  className={cn(
                    'flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-text-tertiary transition-colors hover:text-text-secondary',
                    taskListView === 'cards' && 'bg-components-panel-bg text-text-accent shadow-xs',
                  )}
                  onClick={() => handleTaskListViewChange('cards')}
                >
                  <span className="i-ri-layout-grid-line size-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>
          {/* Unified filter bar: category select, task name, date range.
              Everything is applied only when clicking the search button. */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Select
              value={String(selectedTaskKind)}
              onValueChange={(value) => {
                if (value != null) {
                  const kind = Number(value)
                  setSelectedTaskKind(kind)
                  try {
                    localStorage.setItem(TASK_KIND_FILTER_KEY, String(kind))
                  }
                  catch {}
                }
              }}
            >
              <SelectTrigger
                aria-label={t('detectionTasks.category.label', { ns: 'dataset' })}
                className="w-[190px] shrink-0"
              >
                {selectedTaskKindLabel}
              </SelectTrigger>
              <SelectContent popupClassName="w-[230px]">
                {taskKindOptions.map(option => (
                  <SelectItem key={option.kind} value={String(option.kind)}>
                    <SelectItemText>{option.label}</SelectItemText>
                    <SelectItemIndicator />
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="h-3.5 w-px bg-divider-regular" />
            <div className="relative w-[160px]">
              <span className="pointer-events-none absolute top-1/2 left-2.5 i-ri-search-line size-4 -translate-y-1/2 text-text-tertiary" aria-hidden="true" />
              <Input
                value={filterName}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFilterName(e.target.value)}
                placeholder={t('sensitiveDetection.searchTaskName', { ns: 'datasetDocuments' })}
                className="pr-7 pl-[30px]"
              />
              {filterName && (
                <button
                  type="button"
                  aria-label={t('operation.clear', { ns: 'common' })}
                  className="absolute top-1/2 right-2 flex size-3.5 -translate-y-1/2 cursor-pointer items-center justify-center text-text-quaternary hover:text-text-tertiary"
                  onClick={() => setFilterName('')}
                >
                  <span className="i-custom-vender-solid-general-x-circle size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="flex h-8 items-center space-x-0.5 rounded-lg bg-components-input-bg-normal px-2">
              <span className="i-ri-calendar-line size-3.5 p-px text-text-tertiary" aria-hidden="true" />
              <Picker
                value={filterDateFrom ? dayjs(filterDateFrom) : undefined}
                onChange={(date?: Dayjs) => setFilterDateFrom(date ? date.format('YYYY-MM-DD') : '')}
                renderTrigger={renderRangeDate}
                needTimePicker={false}
                onClear={() => setFilterDateFrom('')}
                noConfirm
              />
              <span className="system-sm-regular text-text-tertiary">-</span>
              <Picker
                value={filterDateTo ? dayjs(filterDateTo) : undefined}
                onChange={(date?: Dayjs) => setFilterDateTo(date ? date.format('YYYY-MM-DD') : '')}
                renderTrigger={renderRangeDate}
                needTimePicker={false}
                onClear={() => setFilterDateTo('')}
                noConfirm
              />
            </div>
            <Button variant="primary" size="small" className="px-3.5" onClick={handleApplyFilters}>
              {t('operation.search', { ns: 'common' })}
            </Button>
            {(filterName || filterDateFrom || filterDateTo) && (
              <Button variant="secondary" size="small" className="px-3.5" onClick={handleClearFilters}>
                {t('operation.reset', { ns: 'common' })}
              </Button>
            )}
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-3">
          {taskList.length === 0
            ? (
                <div className="p-4 text-center text-xs text-text-tertiary">
                  {t('sensitiveDetection.noTasks', { ns: 'datasetDocuments' })}
                </div>
              )
            : taskListView === 'cards'
              ? (
                  <>
                    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-divider-subtle text-xs text-text-tertiary">
                      <div className="flex items-center gap-2">
                        <Checkbox
                          checked={allNonRunningSelected}
                          onCheckedChange={checked => handleToggleSelectAll(!!checked)}
                          aria-label={t('operation.selectAll', { ns: 'common' })}
                        />
                        <span>{t('operation.selectAll', { ns: 'common' })}</span>
                      </div>
                      {selectedTaskIds.size > 0 && (
                        <span className="ml-auto text-text-secondary">
                          {t('detectionTasks.card.selected', { ns: 'dataset', selected: selectedTaskIds.size })}
                        </span>
                      )}
                    </div>
                    <div
                      className={`dt-scroll min-h-0 flex-1 overflow-auto py-2 ${taskListHover ? 'dt-scroll-hover' : ''}`}
                      onMouseEnter={() => setTaskListHover(true)}
                      onMouseLeave={() => setTaskListHover(false)}
                    >
                      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(230px,100%),1fr))] gap-2.5">
                        {taskList.map((task, index) => {
                          const isChecked = selectedTaskIds.has(task.id)
                          const isRunning = task.status === 'running'
                          const isSelected = selectedTaskId === task.id
                          const kindMeta = getTaskKindMeta(task.kind)
                          const statusMeta = getTaskStatusMeta(task.status, task.kind, t)
                          const elapsedSec = getTaskElapsedSec(task)
                          const durationText = elapsedSec == null
                            ? '—'
                            : elapsedSec < 60
                              ? `${elapsedSec}s`
                              : `${Math.floor(elapsedSec / 60)}m${elapsedSec % 60 ? `${elapsedSec % 60}s` : ''}`
                          const tokensText = task.total_tokens > 0 ? task.total_tokens.toLocaleString() : '—'
                          const rateText = getTaskRateText(task, t)
                          const startTimeText = task.started_at
                            ? dayjs(task.started_at).format('MM/DD HH:mm')
                            : task.status === 'pending'
                              ? t('detectionTasks.card.waiting', { ns: 'dataset' })
                              : dayjs(task.processing_started_at || task.created_at).format('MM/DD HH:mm')
                          const endTimeText = task.completed_at
                            ? dayjs(task.completed_at).format('MM/DD HH:mm')
                            : '—'
                          const percent = task.total_files
                            ? Math.round((task.completed_files / task.total_files) * 100)
                            : 0
                          return (
                            <div
                              key={task.id}
                              onClick={() => selectTask(task)}
                              className={cn(
                                'group relative flex cursor-pointer flex-col gap-1.5 rounded-xl border bg-components-panel-bg px-2 py-2 shadow-xs transition-[border-color,box-shadow] hover:shadow-sm',
                                isSelected
                                  ? 'border-util-colors-blue-brand-blue-brand-500 bg-util-colors-blue-brand-blue-brand-50'
                                  : 'border-divider-solid hover:border-divider-solid-alt',
                              )}
                            >
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="w-4 shrink-0 text-center text-[10px] font-bold text-text-primary tabular-nums">{index + 1}</span>
                                <div className="flex shrink-0" onClick={e => e.stopPropagation()}>
                                  <Checkbox
                                    className="size-3.5"
                                    checked={isChecked}
                                    disabled={isRunning}
                                    onCheckedChange={checked => handleToggleTaskSelection(task.id, !!checked)}
                                    aria-label={t('detectionTasks.card.select', { ns: 'dataset' })}
                                  />
                                </div>
                                <span className="shrink-0 text-[11px] font-medium whitespace-nowrap text-text-primary">
                                  {t(kindMeta.shortKey, { ns: 'dataset', defaultValue: kindMeta.shortKey })}
                                </span>
                                {task.has_prompt && (
                                  <span
                                    className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-text-accent transition-colors hover:bg-state-base-hover"
                                    title={t('detectionTasks.col.prompt', { ns: 'dataset' })}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      handleViewPrompt(task)
                                    }}
                                  >
                                    <span className="i-ri-chat-1-line size-3.5" aria-hidden="true" />
                                  </span>
                                )}
                                <span className={cn('ml-auto inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full px-1 text-[10px] font-medium whitespace-nowrap', statusMeta.className)}>
                                  <span className={cn(statusMeta.icon, 'size-2.5')} aria-hidden="true" />
                                  {statusMeta.label}
                                </span>
                              </div>
                              <h3 className="truncate text-xs leading-4 font-normal text-text-primary" title={task.name}>
                                {task.name}
                              </h3>
                              <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-[11px] whitespace-nowrap text-text-tertiary">
                                {task.kind === TASK_KIND_MASKING && (
                                  <button
                                    type="button"
                                    className={cn(
                                      'shrink-0 cursor-pointer rounded px-1 py-0.5 text-[10px] font-medium',
                                      task.params_source === 'custom'
                                        ? 'bg-state-base-hover text-text-accent hover:underline'
                                        : 'bg-components-input-bg-normal text-text-tertiary hover:underline',
                                    )}
                                    title="查看/编辑任务参数"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void openParamsDrawer(task)
                                    }}
                                  >
                                    {task.params_source === 'custom'
                                      ? '自定义参数'
                                      : (task.params_frozen_at ? '基础参数（已冻结）' : '跟随系统设置')}
                                  </button>
                                )}
                                <span className="truncate">{formatModeLabel(task.mode, t, task.raner_model_key)}</span>
                                <span className="ml-auto shrink-0 tabular-nums">
                                  {startTimeText}
                                  {' ~ '}
                                  {endTimeText}
                                </span>
                              </div>
                              {isRunning && task.current_file_name && (
                                <div className="flex flex-col gap-1.5 rounded-lg bg-util-colors-blue-brand-blue-brand-50 px-2.5 py-1.5">
                                  <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
                                    <span className="shrink-0 text-[10px] whitespace-nowrap text-text-tertiary">
                                      {task.kind === TASK_KIND_MASKING
                                        ? t('docMasking.statusRunning', { ns: 'datasetDocuments' })
                                        : t('sensitiveDetection.taskStatus.running', { ns: 'datasetDocuments' })}
                                      :
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-text-secondary" title={task.current_file_name}>
                                      {task.current_file_name}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1.5">
                                    <span className="shrink-0 text-[10px] whitespace-nowrap text-text-tertiary">
                                      {t('detectionTasks.card.totalFileProgress', { ns: 'dataset' })}
                                    </span>
                                    <span className="shrink-0 text-[11px] font-semibold text-text-accent tabular-nums">
                                      {percent}
                                      %
                                    </span>
                                    <div className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-util-colors-blue-brand-blue-brand-100">
                                      <div
                                        className="h-full rounded-full bg-util-colors-blue-brand-blue-brand-500 transition-[width] duration-300"
                                        style={{ width: `${percent}%` }}
                                      />
                                    </div>
                                  </div>
                                  {/* 检测任务（kind=3）音频/视频管线：在侧边栏卡片里也显示
                                      当前阶段的迷你进度条，对齐右侧详情面板的分阶段展示。
                                      脱敏侧卡片保持原样不动。
                                      current_stage 在后端已过滤 masking-only 阶段。 */}
                                  {task.kind === TASK_KIND_OFFLINE_BATCH
                                    && task.current_stage
                                    && !MASKING_ONLY_STAGES.has(task.current_stage) && (
                                    <div className="flex items-center gap-1.5">
                                      <span className="shrink-0 text-[10px] whitespace-nowrap text-text-tertiary">
                                        {MASKING_STAGE_LABEL_KEYS[task.current_stage]
                                          ? t(MASKING_STAGE_LABEL_KEYS[task.current_stage] as string, { ns: 'datasetDocuments' })
                                          : task.current_stage}
                                      </span>
                                      <span className="shrink-0 text-[10px] font-medium text-text-accent tabular-nums">
                                        {task.current_chunk_index}
                                        /
                                        {task.current_chunk_total}
                                      </span>
                                      <div className="h-[2px] min-w-0 flex-1 overflow-hidden rounded-full bg-util-colors-blue-brand-blue-brand-100">
                                        <div
                                          className="h-full rounded-full bg-util-colors-blue-blue-500 transition-[width] duration-300"
                                          style={{
                                            width: `${Math.round((task.current_chunk_index / Math.max(task.current_chunk_total, 1)) * 100)}%`,
                                          }}
                                        />
                                      </div>
                                    </div>
                                  )}
                                </div>
                              )}
                              {task.status === 'failed' && task.failed_files > 0 && (
                                <div className="flex items-center gap-1.5 rounded-md bg-util-colors-red-red-50 px-2.5 py-1.5 text-[11px] text-util-colors-red-red-700">
                                  <span className="i-ri-close-circle-line size-3 shrink-0" aria-hidden="true" />
                                  <span className="truncate">{t('detectionTasks.card.failedFiles', { ns: 'dataset', failed: task.failed_files })}</span>
                                </div>
                              )}
                              {task.status === 'interrupted' && (
                                <div className="flex items-center gap-1.5 rounded-md bg-util-colors-red-red-50 px-2.5 py-1.5 text-[11px] text-util-colors-red-red-700">
                                  <span className="i-ri-stop-circle-line size-3 shrink-0" aria-hidden="true" />
                                  <span className="truncate">
                                    {t('detectionTasks.card.interrupted', { ns: 'dataset', completed: task.completed_files, total: task.total_files })}
                                  </span>
                                </div>
                              )}
                              <div className="mt-auto grid grid-cols-4 gap-1 border-t border-dashed border-divider-subtle pt-1.5">
                                <div className="flex min-w-0 flex-col">
                                  <span className="text-[10px] leading-[13px] text-text-quaternary">{t('detectionTasks.card.files', { ns: 'dataset' })}</span>
                                  <span className={cn('truncate text-[11px] leading-[14px] font-normal tabular-nums', task.failed_files > 0 ? 'text-util-colors-red-red-700' : 'text-text-secondary')}>
                                    {task.completed_files}
                                    /
                                    {task.total_files}
                                  </span>
                                </div>
                                <div className="flex min-w-0 flex-col">
                                  <span className="text-[10px] leading-[13px] text-text-quaternary">{t('detectionTasks.card.tokens', { ns: 'dataset' })}</span>
                                  <span className="truncate text-[11px] leading-[14px] font-normal text-text-secondary tabular-nums">{tokensText}</span>
                                </div>
                                <div className="flex min-w-0 flex-col">
                                  <span className="text-[10px] leading-[13px] text-text-quaternary">{t('detectionTasks.card.duration', { ns: 'dataset' })}</span>
                                  <span className="truncate text-[11px] leading-[14px] font-normal text-text-secondary tabular-nums">{durationText}</span>
                                </div>
                                <div className="flex min-w-0 flex-col">
                                  <span className="text-[10px] leading-[13px] text-text-quaternary">{t('detectionTasks.card.rate', { ns: 'dataset' })}</span>
                                  <span className={cn('truncate text-[11px] leading-[14px] font-normal tabular-nums', isRunning ? 'text-text-accent' : 'text-text-secondary')}>{rateText}</span>
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                    {taskListPagination}
                  </>
                )
              : (
                  <>
                    <div
                      className={`dt-scroll min-h-0 flex-1 overflow-auto ${taskListHover ? 'dt-scroll-hover' : ''}`}
                      onMouseEnter={() => setTaskListHover(true)}
                      onMouseLeave={() => setTaskListHover(false)}
                    >
                      <table className="w-full min-w-[1056px] border-collapse border-0 text-sm">
                        <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
                          <tr>
                            <td className="w-6 px-2">
                              <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                <Checkbox
                                  className="mr-2 shrink-0"
                                  checked={allNonRunningSelected}
                                  onCheckedChange={checked => handleToggleSelectAll(!!checked)}
                                  aria-label={t('operation.selectAll', { ns: 'common' })}
                                />
                              </div>
                            </td>
                            <td className="w-8 whitespace-nowrap">#</td>
                            <td className="whitespace-nowrap">
                              {t('sensitiveDetection.columnTaskName', { ns: 'datasetDocuments' })}
                            </td>
                            <td className="w-24 whitespace-nowrap">
                              {t('sensitiveDetection.columnStatus', { ns: 'datasetDocuments' })}
                            </td>
                            <td className="w-14 whitespace-nowrap">
                              {t('sensitiveDetection.columnProgress', { ns: 'datasetDocuments' })}
                            </td>
                            <td className="w-12 whitespace-nowrap">
                              {t('sensitiveDetection.columnMode', { ns: 'datasetDocuments' })}
                            </td>
                            <td className="w-16 whitespace-nowrap">{t('detectionTasks.col.tokens', { ns: 'dataset' })}</td>
                            <td className="w-20 whitespace-nowrap">{t('detectionTasks.col.startedAt', { ns: 'dataset' })}</td>
                            <td className="w-20 whitespace-nowrap">{t('detectionTasks.col.completedAt', { ns: 'dataset' })}</td>
                            {/* 耗时(秒) 单行约 62px，w-16(64px) 放不下会折行，加宽到 w-20 并禁折行 */}
                            <td className="w-20 whitespace-nowrap">{t('detectionTasks.col.durationSec', { ns: 'dataset' })}</td>
                            <td className={`${rateColClass} whitespace-nowrap`}>{t('detectionTasks.col.rate', { ns: 'dataset' })}</td>
                            <td className="w-16 whitespace-nowrap">{t('detectionTasks.col.prompt', { ns: 'dataset' })}</td>
                          </tr>
                        </thead>
                        <tbody className="text-text-secondary">
                          {taskList.map((task, index) => {
                            const isChecked = selectedTaskIds.has(task.id)
                            const isRunning = task.status === 'running'
                            const startedAt = task.started_at ? new Date(task.started_at) : null
                            const completedAt = task.completed_at ? new Date(task.completed_at) : null
                            const processingStartedAt = task.processing_started_at ? new Date(task.processing_started_at) : null
                            const elapsedSec = startedAt && completedAt
                              ? Math.max(0, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
                              : startedAt && task.status === 'running'
                                ? Math.max(0, Math.round((Date.now() - startedAt.getTime()) / 1000))
                                : null
                            // 左栏任务列表：生成速率列（completion_tokens / sum per-call latency)
                            // 文档禁传检测与脱敏同口径，均采集 token/延迟
                            let taskRateText: string = '-'
                            const isRaner = String(task.mode) === '1'
                            if (task.kind !== TASK_KIND_MASKING && isRaner) {
                              taskRateText = t('detectionTasks.rate.na.raner', { ns: 'dataset' })
                            }
                            else if (task.kind !== TASK_KIND_MASKING && task.status === 'running') {
                            // 左表不轮询，无瞬时速度；RUNNING 即在执行检测全流程（上传/解析/检测）
                              taskRateText = t('detectionTasks.rate.running', { ns: 'dataset' })
                            }
                            else if (task.total_completion_tokens != null && task.total_llm_latency != null && task.total_llm_latency > 0) {
                              taskRateText = Math.round(task.total_completion_tokens / task.total_llm_latency).toLocaleString()
                            }
                            else if (task.total_tokens > 0 && processingStartedAt && completedAt) {
                            // 历史数据缺生成速率聚合，降级用旧口径（加 '*' 标记）
                              const e = Math.max(1, Math.round((completedAt.getTime() - processingStartedAt.getTime()) / 1000))
                              taskRateText = `${Math.round(task.total_tokens / e).toLocaleString()}*`
                            }
                            else if (task.total_tokens > 0 && startedAt && completedAt) {
                            // 历史数据缺 processing_started_at + 生成速率聚合，双重降级
                              const e = Math.max(1, Math.round((completedAt.getTime() - startedAt.getTime()) / 1000))
                              taskRateText = `${Math.round(task.total_tokens / e).toLocaleString()}*`
                            }
                            return (
                              <tr
                                key={task.id}
                                onClick={() => selectTask(task)}
                                className={`cursor-pointer border-b border-divider-subtle ${
                                  selectedTaskId === task.id
                                    ? 'bg-state-base-hover'
                                    : 'hover:bg-background-default-hover'
                                }`}
                              >
                                <td className="w-6 px-2 py-1.5">
                                  <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                    <Checkbox
                                      className="mr-2 shrink-0"
                                      checked={isChecked}
                                      disabled={isRunning}
                                      onCheckedChange={checked => handleToggleTaskSelection(task.id, !!checked)}
                                      aria-label={t('operation.select', { ns: 'common' })}
                                    />
                                  </div>
                                </td>
                                <td className="w-8 px-3 py-1.5 text-xs text-text-tertiary">{index + 1}</td>
                                <td className="px-3 py-1.5">
                                  <div className="truncate text-text-primary" title={task.name}>
                                    {task.name}
                                  </div>
                                  {task.kind === TASK_KIND_MASKING && (
                                    <div className="mt-0.5 flex items-center gap-1.5">
                                      <span
                                        className={cn(
                                          'shrink-0 rounded px-1 py-0.5 text-[10px] font-medium',
                                          task.params_source === 'custom'
                                            ? 'bg-state-base-hover text-text-accent'
                                            : 'bg-components-input-bg-normal text-text-tertiary',
                                        )}
                                      >
                                        {task.params_source === 'custom'
                                          ? (task.params_editable ? '自定义参数（可编辑）' : '自定义参数')
                                          : (task.params_frozen_at ? '基础参数（已冻结）' : '跟随系统设置（实时）')}
                                      </span>
                                      <button
                                        type="button"
                                        className="shrink-0 cursor-pointer text-[10px] text-text-accent hover:underline"
                                        title="查看/编辑任务参数"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          void openParamsDrawer(task)
                                        }}
                                      >
                                        {task.params_source === 'custom' && task.params_editable ? '编辑参数' : '查看参数'}
                                      </button>
                                    </div>
                                  )}
                                  {task.current_file_name && task.status === 'running' && (
                                    <div className="truncate text-[10px] text-text-accent">
                                      {task.current_file_name}
                                    </div>
                                  )}
                                </td>
                                <td className="w-24 px-3 py-1.5">
                                  {statusBadge(task.status, task.kind)}
                                </td>
                                <td className="w-14 px-3 py-1.5 text-xs text-text-tertiary">
                                  {task.completed_files}
                                  /
                                  {task.total_files}
                                </td>
                                <td className="w-12 px-3 py-1.5 text-xs text-text-tertiary">
                                  {formatModeLabel(task.mode, t, task.raner_model_key)}
                                </td>
                                <td className="w-16 px-3 py-1.5 text-xs text-text-tertiary">
                                  {task.total_tokens > 0
                                    ? task.total_tokens.toLocaleString()
                                    : '-'}
                                </td>
                                <td className="w-20 px-3 py-1.5 text-xs text-text-tertiary">
                                  {startedAt
                                    ? startedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                    : '-'}
                                </td>
                                <td className="w-20 px-3 py-1.5 text-xs text-text-tertiary">
                                  {completedAt
                                    ? completedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                    : task.status === 'running'
                                      ? t('detectionTasks.rate.running', { ns: 'dataset' })
                                      : '-'}
                                </td>
                                <td className="w-16 px-3 py-1.5 text-xs text-text-tertiary">
                                  {elapsedSec != null
                                    ? elapsedSec.toLocaleString()
                                    : '-'}
                                </td>
                                <td className={`${rateColClass} px-3 py-1.5 text-xs text-text-secondary`}>
                                  {taskRateText}
                                </td>
                                <td className="w-16 px-3 py-1.5 text-xs">
                                  {task.has_prompt
                                    ? (
                                        <span
                                          className="cursor-pointer text-text-accent hover:underline"
                                          title={t('detectionTasks.col.prompt', { ns: 'dataset' })}
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            handleViewPrompt(task)
                                          }}
                                        >
                                          {t('detectionTasks.col.prompt', { ns: 'dataset' })}
                                        </span>
                                      )
                                    : <span className="text-text-tertiary">-</span>}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                    {taskListPagination}
                  </>
                )}
        </div>
      </div>

      {/* Resizable divider */}
      <div
        onMouseDown={handleDragStart}
        className={`group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center ${
          isDragging ? 'bg-text-accent/30' : 'hover:bg-text-accent/20'
        }`}
      >
        <div className={`h-8 w-0.5 rounded-full transition-colors ${
          isDragging ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent'
        }`}
        />
      </div>

      {/* Right panel: task detail */}
      <div className="flex h-full min-w-0 flex-1 flex-col rounded-xl border border-divider-intense bg-components-panel-bg">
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
                      {t('detectionTasks.detail.title', { ns: 'dataset', taskName: taskDetail.name })}
                    </h2>
                    {taskDetail.description && (
                      <p className="mt-1 text-xs text-text-tertiary">
                        {taskDetail.description}
                      </p>
                    )}
                    <div className="mt-2 flex items-center gap-3 text-xs text-text-tertiary">
                      {statusBadge(taskDetail.status, taskDetail.kind)}
                      <span>
                        {t('detectionTasks.detail.fileProgress', {
                          ns: 'dataset',
                          progress: `${taskDetail.completed_files}/${taskDetail.total_files}`,
                        })}
                      </span>
                      <span>
                        {t('detectionTasks.detail.failedFiles', { ns: 'dataset', failed: taskDetail.failed_files })}
                      </span>
                      <span>
                        {t('detectionTasks.detail.mode', { ns: 'dataset', mode: formatModeLabel(taskDetail.mode, t, taskDetail.raner_model_key) })}
                      </span>
                      {Number(taskDetail.kind) === TASK_KIND_MASKING && (
                        <span className="flex items-center gap-1">
                          <span
                            className={cn(
                              'rounded px-1.5 py-0.5 text-[10px] font-medium',
                              taskDetail.params_source === 'custom'
                                ? 'bg-state-base-hover text-text-accent'
                                : 'bg-components-input-bg-normal text-text-tertiary',
                            )}
                          >
                            {taskDetail.params_source === 'custom'
                              ? (taskDetail.params_frozen_at ? '自定义参数（已冻结）' : '自定义参数')
                              : (taskDetail.params_frozen_at ? '基础参数（已冻结）' : '跟随系统设置（实时）')}
                          </span>
                          <button
                            type="button"
                            className="cursor-pointer text-text-accent hover:underline"
                            onClick={() => {
                              void openParamsDrawer(taskDetail)
                            }}
                          >
                            {taskDetail.params_source === 'custom' && taskDetail.params_editable ? '编辑参数' : '查看参数'}
                          </button>
                        </span>
                      )}
                      {taskDetail.total_tokens > 0 && (
                        <span>
                          {t('detectionTasks.detail.tokens', {
                            ns: 'dataset',
                            tokens: taskDetail.total_tokens.toLocaleString(),
                          })}
                        </span>
                      )}
                      {taskDetail.started_at && (
                        <span>
                          {t('detectionTasks.detail.startedAt', {
                            ns: 'dataset',
                            time: new Date(taskDetail.started_at).toLocaleString('zh-CN'),
                          })}
                        </span>
                      )}
                      {taskDetail.completed_at && (
                        <span>
                          {t('detectionTasks.detail.completedAt', {
                            ns: 'dataset',
                            time: new Date(taskDetail.completed_at).toLocaleString('zh-CN'),
                          })}
                        </span>
                      )}
                      {/* rate: running → instant tok/s / estimating; completed → avg tok/s using processing_started_at to skip queuing */}
                      <TaskRate taskDetail={taskDetail} instantRate={instantRate} t={t} />
                    </div>
                    {taskDetail.created_at && (
                      <div className="mt-1 flex items-center gap-3 text-xs text-text-tertiary">
                        {/* 占位：与上一行的状态徽章等宽，让“建立”与“文件进度”左对齐 */}
                        <span className="invisible">{statusBadge(taskDetail.status, taskDetail.kind)}</span>
                        <span>
                          {t('detectionTasks.detail.createdAt', {
                            ns: 'dataset',
                            time: new Date(taskDetail.created_at).toLocaleString('zh-CN'),
                          })}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {/* 脱敏任务 queued（适配后显示为 pending）也允许停止：
                        后端 stop 端点接受 RUNNING/QUEUED，worker 领取时发现
                        INTERRUPTED 会直接退出。 */}
                    {taskDetail.status === 'running' || (taskDetail.kind === TASK_KIND_MASKING && taskDetail.status === 'pending')
                      ? (
                          <Button
                            variant="primary"
                            tone="destructive"
                            size="small"
                            onClick={handleStopTask}
                          >
                            {t('sensitiveDetection.stopTask', { ns: 'datasetDocuments' })}
                          </Button>
                        )
                      : (taskDetail.status === 'not_started' || taskDetail.status === 'pending' || taskDetail.status === 'failed' || taskDetail.status === 'interrupted')
                        // Single-document tasks are re-run from the document
                        // detail page (检测并保存), not via the batch run endpoint.
                        && taskDetail.kind !== TASK_KIND_DOCUMENT
                        // 排队中的脱敏任务不可重复点击开始（后端会拒绝）
                        && !(taskDetail.kind === TASK_KIND_MASKING && taskDetail.status === 'pending') && (
                          <Button
                            variant="primary"
                            size="small"
                            onClick={handleRunTask}
                            loading={runningTaskId === taskDetail.id}
                            disabled={runningTaskId === taskDetail.id}
                          >
                            {t('sensitiveDetection.batchDetect', { ns: 'datasetDocuments' })}
                          </Button>
                        )}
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
                            {/* current_file_index 是「当前正在处理」文件的 0 基下标，
                                也就是已完成文件数，与下方百分比（index / total）同口径：
                                刚进入 0/4（0%）、完成第一个 1/4（25%）、完成三个 3/4（75%）。 */}
                            {taskDetail.current_file_index}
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
                      {/* 向量化/分段进度条：脱敏与文档禁传检测（kind=3，无
                          upload/index 阶段）都不显示，仅文档上传检测显示 */}
                      {Number(taskDetail.kind) !== TASK_KIND_MASKING
                        && Number(taskDetail.kind) !== TASK_KIND_OFFLINE_BATCH && (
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
                      )}
                      {/* 音频/视频文件按阶段渲染进度条：脱敏任务（kind=4）
                          全部 10/5 条；文档禁传检测（kind=3）只渲染检测阶段
                          子集（后端 report_stage 已过滤 masking-only 阶段，
                          current_stage / progress_history 只含检测阶段）。
                          已完成→100%，当前→实时 done/total，未开始→0%；
                          其余格式回退到单条通用进度条。 */}
                      {stageBarOrder
                        && (Number(taskDetail.kind) === TASK_KIND_MASKING || Number(taskDetail.kind) === TASK_KIND_OFFLINE_BATCH)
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
                                  {Number(taskDetail.kind) === TASK_KIND_MASKING
                                    ? t('docMasking.progressParagraph', { ns: 'datasetDocuments' })
                                    : t('sensitiveDetection.progressChunk', { ns: 'datasetDocuments' })}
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
                          )}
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
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <div
                    className={`dt-scroll flex-1 overflow-auto px-6 py-4 ${fileListHover ? 'dt-scroll-hover' : ''}`}
                    onMouseEnter={() => setFileListHover(true)}
                    onMouseLeave={() => setFileListHover(false)}
                  >
                    <div className="mb-3 flex items-center justify-between gap-2">
                      <div className="text-sm font-medium text-text-primary">
                        {t('detectionTasks.fileList.title.withCount', {
                          ns: 'dataset',
                          count: filePagination?.total ?? taskFiles.length,
                        })}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-components-input-bg-normal p-0.5">
                        <button
                          type="button"
                          aria-label={t('detectionTasks.view.rows', { ns: 'dataset' })}
                          aria-pressed={fileListView === 'rows'}
                          title={t('detectionTasks.view.rows', { ns: 'dataset' })}
                          className={cn(
                            'flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-text-tertiary transition-colors hover:text-text-secondary',
                            fileListView === 'rows' && 'bg-components-panel-bg text-text-accent shadow-xs',
                          )}
                          onClick={() => handleFileListViewChange('rows')}
                        >
                          <span className="i-ri-list-unordered size-4" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={t('detectionTasks.view.cards', { ns: 'dataset' })}
                          aria-pressed={fileListView === 'cards'}
                          title={t('detectionTasks.view.cards', { ns: 'dataset' })}
                          className={cn(
                            'flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-text-tertiary transition-colors hover:text-text-secondary',
                            fileListView === 'cards' && 'bg-components-panel-bg text-text-accent shadow-xs',
                          )}
                          onClick={() => handleFileListViewChange('cards')}
                        >
                          <span className="i-ri-layout-grid-line size-4" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    {taskFiles.length === 0
                      ? (
                          <div className="text-xs text-text-tertiary">
                            {t('sensitiveDetection.noFiles', { ns: 'datasetDocuments' })}
                          </div>
                        )
                      : fileListView === 'cards'
                        ? (
                            <div className="grid grid-cols-1 gap-2.5">
                              {taskFiles.map((file, index) => {
                                const { startedAt, completedAt, elapsedSec, fileRateText } = getFileDisplayMeta(file)
                                const startTimeText = startedAt ? dayjs(startedAt).format('MM/DD HH:mm') : '—'
                                const endTimeText = completedAt
                                  ? dayjs(completedAt).format('MM/DD HH:mm')
                                  : (file.status as string) === 'running'
                                      ? t('detectionTasks.rate.running', { ns: 'dataset' })
                                      : '—'
                                const durationText = elapsedSec == null
                                  ? '—'
                                  : elapsedSec < 60
                                    ? `${elapsedSec}s`
                                    : `${Math.floor(elapsedSec / 60)}m${elapsedSec % 60 ? `${elapsedSec % 60}s` : ''}`
                                const sizeText = file.file_size != null ? `${(file.file_size / 1024).toFixed(1)} KB` : '—'
                                const charCountText = file.char_count != null && file.char_count > 0 ? file.char_count.toLocaleString() : '—'
                                const tokensText = file.total_tokens > 0 ? file.total_tokens.toLocaleString() : '—'
                                const generationRateText = file.generation_rate != null ? `${file.generation_rate}` : '—'
                                return (
                                  <div
                                    key={file.id}
                                    className="group relative flex flex-col gap-1.5 rounded-xl bg-components-input-bg-normal px-2 py-2 shadow-xs transition-shadow hover:shadow-sm"
                                  >
                                    <div className="flex min-w-0 items-center gap-1.5">
                                      <span className="w-4 shrink-0 text-center text-xs font-bold text-text-primary tabular-nums">{index + 1}</span>
                                      <span className="ml-auto shrink-0">{fileStatusIcon(file.status, taskDetail?.kind, 'text-sm')}</span>
                                      {file.document_id && (
                                        <div className="flex shrink-0" onClick={e => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            aria-label={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                                            className="h-6 w-6 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover"
                                            onClick={() => handleViewDocument(file.document_id!)}
                                            title={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                                          >
                                            <span className="i-ri-book-open-line inline-block size-4 align-middle text-components-button-secondary-text" />
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                    <h3
                                      className="cursor-pointer truncate text-sm leading-5 font-normal text-text-primary hover:text-text-accent"
                                      title={file.file_name}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        handlePreviewFile(file.file_path)
                                      }}
                                    >
                                      <span className="font-normal text-text-tertiary">
                                        {t('detectionTasks.fileList.col.fileName', { ns: 'dataset' })}
                                        ：
                                      </span>
                                      {file.file_name}
                                    </h3>
                                    {taskDetail?.kind === TASK_KIND_MASKING && (
                                      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden text-sm whitespace-nowrap text-text-tertiary">
                                        <span className="shrink-0">
                                          {t('detectionTasks.fileList.col.progressHistory', { ns: 'dataset' })}
                                          ：
                                        </span>
                                        {file.progress_history && file.progress_history.length > 0
                                          ? (
                                              <button
                                                type="button"
                                                className="cursor-pointer text-sm text-text-accent hover:underline"
                                                onClick={(e) => {
                                                  e.stopPropagation()
                                                  setProgressHistoryFile(file)
                                                }}
                                              >
                                                {t('detectionTasks.progressHistory.view', { ns: 'dataset' })}
                                              </button>
                                            )
                                          : <span className="shrink-0">-</span>}
                                      </div>
                                    )}
                                    <div className={cn(
                                      'flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm',
                                      file.error_message
                                        ? 'bg-util-colors-red-red-50 text-util-colors-red-red-700'
                                        : 'bg-transparent text-text-tertiary',
                                    )}
                                    >
                                      {file.error_message && <span className="i-ri-close-circle-line size-3 shrink-0" aria-hidden="true" />}
                                      <span className="shrink-0">
                                        {t('detectionTasks.fileList.col.errorMsg', { ns: 'dataset' })}
                                        ：
                                      </span>
                                      {file.error_message
                                        ? <span className="truncate" title={file.error_message}>{file.error_message}</span>
                                        : <span>-</span>}
                                    </div>
                                    <div className="mt-auto grid grid-cols-8 gap-1 border-t border-dashed border-divider-subtle pt-1.5">
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.fileList.col.fileSize', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{sizeText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.fileList.col.charCount', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{charCountText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.card.tokens', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{tokensText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.fileList.col.startedAt', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{startTimeText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.fileList.col.completedAt', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{endTimeText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.card.duration', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{durationText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col">
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.fileList.col.rate', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{fileRateText}</span>
                                      </div>
                                      <div className="flex min-w-0 flex-col" title={t('detectionTasks.fileList.col.generationRateHint', { ns: 'dataset' })}>
                                        <span className="text-xs leading-4 text-text-quaternary">{t('detectionTasks.fileList.card.generationRate', { ns: 'dataset' })}</span>
                                        <span className="truncate text-sm leading-5 font-normal text-text-secondary tabular-nums">{generationRateText}</span>
                                      </div>
                                    </div>
                                  </div>
                                )
                              })}
                            </div>
                          )
                        : (
                            <table className="w-full max-w-full min-w-[1392px] border-collapse border-0 text-sm">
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
                                  <td className="w-24">
                                    {t('detectionTasks.fileList.col.tokens', { ns: 'dataset' })}
                                  </td>
                                  <td className="w-24">
                                    {t('detectionTasks.fileList.col.startedAt', { ns: 'dataset' })}
                                  </td>
                                  <td className="w-24">
                                    {t('detectionTasks.fileList.col.completedAt', { ns: 'dataset' })}
                                  </td>
                                  <td className="w-20">
                                    {t('detectionTasks.fileList.col.durationSec', { ns: 'dataset' })}
                                  </td>
                                  <td className="w-24">
                                    {t('detectionTasks.fileList.col.rate', { ns: 'dataset' })}
                                  </td>
                                  <td className="w-24" title={t('detectionTasks.fileList.col.generationRateHint', { ns: 'dataset' })}>
                                    {t('detectionTasks.fileList.col.generationRate', { ns: 'dataset' })}
                                  </td>
                                  <td className="w-28">
                                    {t('sensitiveDetection.columnError', { ns: 'datasetDocuments' })}
                                  </td>
                                  {/* 历史进度列：仅脱敏任务（kind=4）显示，检测任务不渲染该列 */}
                                  {taskDetail?.kind === TASK_KIND_MASKING && (
                                    <td className="w-24">
                                      {t('detectionTasks.fileList.col.progressHistory', { ns: 'dataset' })}
                                    </td>
                                  )}
                                  <td className="w-16">
                                    {t('list.table.header.action', { ns: 'datasetDocuments' })}
                                  </td>
                                </tr>
                              </thead>
                              <tbody className="text-text-secondary">
                                {taskFiles.map((file, index) => {
                                  const { startedAt, completedAt, elapsedSec, fileRateText } = getFileDisplayMeta(file)
                                  return (
                                    <tr
                                      key={file.id}
                                      className="h-7 border-b border-divider-subtle hover:bg-background-default-hover"
                                    >
                                      <td className="text-left align-middle text-xs text-text-tertiary">
                                        <div className="flex items-center" onClick={e => e.stopPropagation()}>
                                          <span className="mr-2 shrink-0">{index + 1}</span>
                                        </div>
                                      </td>
                                      <td>
                                        <div className="mr-6 flex max-w-[460px] items-center">
                                          <span
                                            className="grow cursor-pointer truncate text-sm text-text-primary hover:text-text-accent"
                                            title={file.file_name}
                                            onClick={(e) => {
                                              e.stopPropagation()
                                              handlePreviewFile(file.file_path)
                                            }}
                                          >
                                            {file.file_name}
                                          </span>
                                          {file.document_id && (
                                            <button
                                              type="button"
                                              className="ml-1 h-5 w-5 shrink-0 cursor-pointer rounded-md border-none p-0 hover:bg-state-base-hover"
                                              title={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                                              aria-label={t('sensitiveDetection.viewDetail', { ns: 'datasetDocuments' })}
                                              onClick={(e) => {
                                                e.stopPropagation()
                                                handleViewDocument(file.document_id!)
                                              }}
                                            >
                                              <span className="i-ri-book-open-line inline-block size-3.5 align-middle text-text-tertiary" />
                                            </button>
                                          )}
                                        </div>
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-xs text-text-tertiary">
                                        {file.file_size != null
                                          ? `${(file.file_size / 1024).toFixed(1)} KB`
                                          : '-'}
                                      </td>
                                      <td className="w-20 px-3 py-1.5 text-xs text-text-tertiary">
                                        {file.char_count != null && file.char_count > 0
                                          ? file.char_count
                                          : '-'}
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-left">
                                        <div className="flex items-center">
                                          {fileStatusIcon(file.status, taskDetail?.kind)}
                                        </div>
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-xs text-text-tertiary">
                                        {file.total_tokens > 0
                                          ? file.total_tokens.toLocaleString()
                                          : '-'}
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-xs text-text-tertiary">
                                        {startedAt
                                          ? startedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                          : '-'}
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-xs text-text-tertiary">
                                        {completedAt
                                          ? completedAt.toLocaleString('zh-CN', { year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                                          : file.status === 'running'
                                            ? t('detectionTasks.rate.running', { ns: 'dataset' })
                                            : '-'}
                                      </td>
                                      <td className="w-20 px-3 py-1.5 text-xs text-text-tertiary">
                                        {elapsedSec != null
                                          ? elapsedSec.toLocaleString()
                                          : '-'}
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-xs text-text-secondary">
                                        {fileRateText}
                                      </td>
                                      <td className="w-24 px-3 py-1.5 text-xs text-text-secondary" title={t('detectionTasks.fileList.col.generationRateHint', { ns: 'dataset' })}>
                                        {file.generation_rate != null
                                          ? `${file.generation_rate} tok/s`
                                          : '-'}
                                      </td>
                                      <td className="w-28 truncate px-3 py-1.5 text-xs text-text-destructive" title={file.error_message ?? ''}>
                                        {file.error_message || '-'}
                                      </td>
                                      {/* 历史进度：有持久化轨迹时显示"查看"按钮，点击弹出只读文本 */}
                                      {taskDetail?.kind === TASK_KIND_MASKING && (
                                        <td className="w-24 px-3 py-1.5 text-xs">
                                          {file.progress_history && file.progress_history.length > 0
                                            ? (
                                                <button
                                                  type="button"
                                                  className="cursor-pointer text-xs text-text-accent hover:underline"
                                                  onClick={(e) => {
                                                    e.stopPropagation()
                                                    setProgressHistoryFile(file)
                                                  }}
                                                >
                                                  {t('detectionTasks.progressHistory.view', { ns: 'dataset' })}
                                                </button>
                                              )
                                            : <span className="text-text-tertiary">-</span>}
                                        </td>
                                      )}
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
                                  )
                                })}
                              </tbody>
                            </table>
                          )}
                  </div>
                  {filePagination && filePagination.total > 0 && (
                    <div className="shrink-0 border-t border-divider-subtle px-6 py-2">
                      <PaginationRoot
                        className="justify-center"
                        page={filePage}
                        totalPages={Math.ceil(filePagination.total / filePageSize)}
                        onPageChange={page => setFilePage(page)}
                      >
                        <PaginationContent>
                          <PaginationNavigation>
                            <PaginationPrevious aria-label={t('pagination.previous', { ns: 'common' })} />
                            <PaginationPageJump
                              aria-label={t('pagination.editPageNumber', { ns: 'common', page: filePage, totalPages: Math.ceil(filePagination.total / filePageSize) })}
                              inputLabel={t('pagination.pageNumber', { ns: 'common' })}
                            />
                            <PaginationNext aria-label={t('pagination.next', { ns: 'common' })} />
                          </PaginationNavigation>
                          <PaginationPageSize
                            value={filePageSize}
                            options={[10, 20, 50]}
                            onValueChange={(size) => {
                              setFilePageSize(size)
                              setFilePage(1)
                            }}
                            label={t('pagination.perPage', { ns: 'common' })}
                            aria-label={t('pagination.perPage', { ns: 'common' })}
                          />
                        </PaginationContent>
                      </PaginationRoot>
                    </div>
                  )}
                </div>
              </>
            )}
      </div>

      {/* 历史进度只读弹窗（脱敏任务文件）：仅允许点右上角 x 关闭，窗口可由右下角手动缩放 */}
      <Dialog
        open={progressHistoryFile !== null}
        disablePointerDismissal
        onOpenChange={(open, eventDetails) => {
          if (open)
            return
          if (eventDetails.reason !== 'close-press') {
            eventDetails.cancel()
            return
          }
          setProgressHistoryFile(null)
        }}
      >
        <DialogContent className="flex h-[min(560px,80dvh)] max-h-[80dvh] min-h-[min(280px,80dvh)] w-[min(920px,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] min-w-[min(480px,calc(100vw-2rem))] resize flex-col">
          <DialogTitle className="text-base font-semibold text-text-primary">
            {t('detectionTasks.progressHistory.title', { ns: 'dataset' })}
          </DialogTitle>
          <DialogCloseButton onClick={() => setProgressHistoryFile(null)} />
          {progressHistoryFile && (
            <>
              <div className="mt-1 shrink-0 truncate text-xs text-text-tertiary" title={progressHistoryFile.file_name}>
                {progressHistoryFile.file_name}
              </div>
              <pre className="mt-3 min-h-0 flex-1 overflow-auto rounded-md bg-background-section-burn p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-text-secondary">
                {formatProgressHistoryLines(
                  t,
                  progressHistoryFile.progress_history ?? [],
                  Number(taskDetail?.kind) === TASK_KIND_MASKING,
                )}
              </pre>
            </>
          )}
        </DialogContent>
      </Dialog>

      <CustomParamsDrawer
        open={paramsDrawerOpen}
        datasetId={datasetId}
        mode="edit"
        taskId={paramsDrawerTargetId ?? undefined}
        initialSettings={paramsDrawerSettings}
        editable={paramsDrawerEditable}
        loading={paramsDrawerLoading}
        saving={paramsDrawerSaving}
        frozenAt={paramsDrawerFrozenAt}
        source={paramsDrawerSource}
        onClose={() => {
          if (!paramsDrawerSaving)
            setParamsDrawerOpen(false)
        }}
        onSave={handleSaveTaskParams}
      />
    </div>
  )
}

export default DetectionTasks
