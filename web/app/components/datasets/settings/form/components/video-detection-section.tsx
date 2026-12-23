'use client'

import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import {
  fetchCodeDictionary,
  savePiIDetectionMode,
} from '@/service/knowledge/ner'

const rowClass = 'flex gap-x-1'
const labelClass = 'flex w-[200px] shrink-0 flex-col justify-start system-sm-regular text-text-secondary'
const cardClass = 'mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'
const sectionTitleClass = '-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary'

// code_dictionary keys consumed by internal/video_mask/masker.py.
const VIDEO_FRAME_DETECT_CODE_TYPE = 'videoframedetect'
const VIDEO_FRAME_INTERVAL_CODE_TYPE = 'videoframeinterval'
const VIDEO_MAX_KEYFRAMES_CODE_TYPE = 'videomaxkeyframes'
const VIDEO_FRAME_MAX_WIDTH_CODE_TYPE = 'videoframemaxwidth'
const VIDEO_FRAME_DEDUP_CODE_TYPE = 'videoframededup'
const VIDEO_DEDUP_THRESHOLD_CODE_TYPE = 'videodedupthreshold'
// videodedupalgorithm 首版固定 dHash（后端白名单只认它），不在界面上保存。
const VIDEO_DEDUP_PIXDIFF_CODE_TYPE = 'videodeduppixdiff'
const VIDEO_FRAME_MASK_CODE_TYPE = 'videoframemask'
const VIDEO_MASK_PAD_CODE_TYPE = 'videomaskpad'
const VIDEO_FRAME_REFINE_CODE_TYPE = 'videoframerefine'
const VIDEO_REFINE_FPS_CODE_TYPE = 'videorefinefps'
const VIDEO_REFINE_WIDTH_CODE_TYPE = 'videorefinewidth'
const VIDEO_REFINE_DIFF_CODE_TYPE = 'videorefinediff'
const VIDEO_FRAME_ROUNDUP_CODE_TYPE = 'videoframeroundup'
const VIDEO_MIN_ROW_RATIO_CODE_TYPE = 'videominrowratio'
// OCR-text batch keys consumed by internal/masking_common.py
// (load_ocr_batch_split / load_ocr_batch_max_chars / load_ocr_para_split).
// Separate from the Word/PDF "wpdf" keys: only frame OCR text detection reads
// these, so tuning them never affects document text detection.
const OCR_BATCH_SPLIT_CODE_TYPE = 'ocrbatch'
const OCR_BATCH_MAX_CHARS_CODE_TYPE = 'ocrmaxchars'
const OCR_PARA_SPLIT_CODE_TYPE = 'ocrparasplit'

const DEFAULT_FRAME_MASK = false

const DEFAULT_FRAME_INTERVAL = 1.0
const FRAME_INTERVAL_MIN = 0.2
const FRAME_INTERVAL_MAX = 10.0
const DEFAULT_MAX_KEYFRAMES = 7200
const MAX_KEYFRAMES_MIN = 100
const MAX_KEYFRAMES_MAX = 72000
const DEFAULT_FRAME_MAX_WIDTH = 0
const FRAME_MAX_WIDTH_MIN = 640
const FRAME_MAX_WIDTH_MAX = 4096
type DedupMode = 'byte_exact' | 'phash'
const DEFAULT_DEDUP_MODE: DedupMode = 'byte_exact'
const DEFAULT_DEDUP_THRESHOLD = 3
const DEDUP_THRESHOLD_MIN = 0
const DEDUP_THRESHOLD_MAX = 10
const DEFAULT_DEDUP_PIXDIFF = 1.0
const DEDUP_PIXDIFF_MIN = 0
const DEDUP_PIXDIFF_MAX = 5
const DEFAULT_MASK_PAD = 2
const MASK_PAD_MIN = 0
const MASK_PAD_MAX = 20
const DEFAULT_REFINE_FPS = 5
const REFINE_FPS_MIN = 2
const REFINE_FPS_MAX = 10
const DEFAULT_REFINE_WIDTH = 160
const REFINE_WIDTH_MIN = 80
const REFINE_WIDTH_MAX = 640
const DEFAULT_REFINE_DIFF = 6
const REFINE_DIFF_MIN = 1
const REFINE_DIFF_MAX = 30
const DEFAULT_MIN_ROW_RATIO = 3
const MIN_ROW_RATIO_MIN = 0
const MIN_ROW_RATIO_MAX = 10
// OCR batch defaults mirror internal/masking_common.py (merge ON, 4100 chars,
// para split ON) so the UI matches the backend when the rows are missing.
const DEFAULT_OCR_BATCH_SPLIT = true
const DEFAULT_OCR_BATCH_MAX_CHARS = 4100
const OCR_BATCH_MAX_CHARS_MIN = 100
const OCR_BATCH_MAX_CHARS_MAX = 200000
const DEFAULT_OCR_PARA_SPLIT = true

const parseNumber = (raw: string | null | undefined, fallback: number, min: number, max: number): number => {
  const n = Number(raw)
  if (!Number.isFinite(n))
    return fallback
  return Math.max(min, Math.min(max, n))
}

/**
 * 视频模型参数 tab — mirrors audio-detection-section: one card with the
 * 画面文字检测 knobs the video masker reads per call from code_dictionary
 * (``videoframedetect`` / ``videoframeinterval`` / ``videomaxkeyframes`` /
 * ``videoframemaxwidth``). The audio-track half of a video is still governed
 * by the 音频检测模型 tab; this card only covers the picture branch.
 */
const VideoDetectionSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()

  const [frameDetectEnabled, setFrameDetectEnabled] = useState(true)
  const [frameInterval, setFrameInterval] = useState<number>(DEFAULT_FRAME_INTERVAL)
  const [maxKeyframes, setMaxKeyframes] = useState<number>(DEFAULT_MAX_KEYFRAMES)
  const [frameMaxWidth, setFrameMaxWidth] = useState<number>(DEFAULT_FRAME_MAX_WIDTH)
  const [dedupMode, setDedupMode] = useState<DedupMode>(DEFAULT_DEDUP_MODE)
  const [dedupThreshold, setDedupThreshold] = useState<number>(DEFAULT_DEDUP_THRESHOLD)
  const [dedupPixdiff, setDedupPixdiff] = useState<number>(DEFAULT_DEDUP_PIXDIFF)
  const [frameMask, setFrameMask] = useState<boolean>(DEFAULT_FRAME_MASK)
  const [maskPad, setMaskPad] = useState<number>(DEFAULT_MASK_PAD)
  const [refineEnabled, setRefineEnabled] = useState(true)
  const [refineFps, setRefineFps] = useState<number>(DEFAULT_REFINE_FPS)
  const [refineWidth, setRefineWidth] = useState<number>(DEFAULT_REFINE_WIDTH)
  const [refineDiff, setRefineDiff] = useState<number>(DEFAULT_REFINE_DIFF)
  const [frameRoundup, setFrameRoundup] = useState(true)
  const [minRowRatio, setMinRowRatio] = useState<number>(DEFAULT_MIN_ROW_RATIO)
  const [ocrBatchSplit, setOcrBatchSplit] = useState<boolean>(DEFAULT_OCR_BATCH_SPLIT)
  const [ocrBatchMaxChars, setOcrBatchMaxChars] = useState<number>(DEFAULT_OCR_BATCH_MAX_CHARS)
  const [ocrParaSplit, setOcrParaSplit] = useState<boolean>(DEFAULT_OCR_PARA_SPLIT)
  const savedRef = useRef<{
    enabled: boolean
    interval: number
    maxKeyframes: number
    maxWidth: number
    dedupMode: DedupMode
    dedupThreshold: number
    dedupPixdiff: number
    frameMask: boolean
    maskPad: number
    refineEnabled: boolean
    refineFps: number
    refineWidth: number
    refineDiff: number
    frameRoundup: boolean
    minRowRatio: number
    ocrBatchSplit: boolean
    ocrBatchMaxChars: number
    ocrParaSplit: boolean
  } | null>(null)
  const [savingBasic, setSavingBasic] = useState(false)
  const [savingDedup, setSavingDedup] = useState(false)
  const [savingRefine, setSavingRefine] = useState(false)
  const [savingMask, setSavingMask] = useState(false)
  const [savingOcrBatch, setSavingOcrBatch] = useState(false)

  useEffect(() => {
    Promise.all([
      fetchCodeDictionary(VIDEO_FRAME_DETECT_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_FRAME_INTERVAL_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_MAX_KEYFRAMES_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_FRAME_MAX_WIDTH_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_FRAME_DEDUP_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_DEDUP_THRESHOLD_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_DEDUP_PIXDIFF_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_FRAME_MASK_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_MASK_PAD_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_FRAME_REFINE_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_REFINE_FPS_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_REFINE_WIDTH_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_REFINE_DIFF_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_FRAME_ROUNDUP_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VIDEO_MIN_ROW_RATIO_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(OCR_BATCH_SPLIT_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(OCR_BATCH_MAX_CHARS_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(OCR_PARA_SPLIT_CODE_TYPE).catch(() => null),
    ]).then(([detectEntry, intervalEntry, maxKeyframesEntry, maxWidthEntry, dedupEntry, dedupThresholdEntry, dedupPixdiffEntry, frameMaskEntry, maskPadEntry, refineEntry, refineFpsEntry, refineWidthEntry, refineDiffEntry, roundupEntry, minRowRatioEntry, ocrBatchSplitEntry, ocrBatchMaxCharsEntry, ocrParaSplitEntry]) => {
      // Missing row defaults to enabled, mirroring the backend loader.
      const enabled = detectEntry && detectEntry.entries.length > 0
        ? detectEntry.entries[0]?.code_name !== 'false'
        : true
      const nextInterval = parseNumber(intervalEntry?.entries[0]?.code_name, DEFAULT_FRAME_INTERVAL, FRAME_INTERVAL_MIN, FRAME_INTERVAL_MAX)
      const nextMaxKeyframes = Math.round(parseNumber(maxKeyframesEntry?.entries[0]?.code_name, DEFAULT_MAX_KEYFRAMES, MAX_KEYFRAMES_MIN, MAX_KEYFRAMES_MAX))
      const rawWidth = Number(maxWidthEntry?.entries[0]?.code_name)
      const nextMaxWidth = Number.isFinite(rawWidth) && rawWidth > 0
        ? Math.max(FRAME_MAX_WIDTH_MIN, Math.min(FRAME_MAX_WIDTH_MAX, Math.round(rawWidth)))
        : DEFAULT_FRAME_MAX_WIDTH
      // Missing row defaults to byte_exact, mirroring the backend loader.
      const nextDedupMode: DedupMode = dedupEntry?.entries[0]?.code_name === 'phash' ? 'phash' : DEFAULT_DEDUP_MODE
      const nextDedupThreshold = Math.round(parseNumber(dedupThresholdEntry?.entries[0]?.code_name, DEFAULT_DEDUP_THRESHOLD, DEDUP_THRESHOLD_MIN, DEDUP_THRESHOLD_MAX))
      const nextDedupPixdiff = parseNumber(dedupPixdiffEntry?.entries[0]?.code_name, DEFAULT_DEDUP_PIXDIFF, DEDUP_PIXDIFF_MIN, DEDUP_PIXDIFF_MAX)
      // Missing row defaults to false，mirroring the backend loader.
      const nextFrameMask = frameMaskEntry && frameMaskEntry.entries.length > 0
        ? frameMaskEntry.entries[0]?.code_name !== 'false'
        : DEFAULT_FRAME_MASK
      const nextMaskPad = Math.round(parseNumber(maskPadEntry?.entries[0]?.code_name, DEFAULT_MASK_PAD, MASK_PAD_MIN, MASK_PAD_MAX))
      // Missing row defaults to true，mirroring the backend loader.
      const nextRefineEnabled = refineEntry && refineEntry.entries.length > 0
        ? refineEntry.entries[0]?.code_name !== 'false'
        : true
      const nextRefineFps = Math.round(parseNumber(refineFpsEntry?.entries[0]?.code_name, DEFAULT_REFINE_FPS, REFINE_FPS_MIN, REFINE_FPS_MAX))
      const nextRefineWidth = Math.round(parseNumber(refineWidthEntry?.entries[0]?.code_name, DEFAULT_REFINE_WIDTH, REFINE_WIDTH_MIN, REFINE_WIDTH_MAX))
      const nextRefineDiff = parseNumber(refineDiffEntry?.entries[0]?.code_name, DEFAULT_REFINE_DIFF, REFINE_DIFF_MIN, REFINE_DIFF_MAX)
      const nextFrameRoundup = roundupEntry && roundupEntry.entries.length > 0
        ? roundupEntry.entries[0]?.code_name !== 'false'
        : true
      const nextMinRowRatio = Math.round(parseNumber(minRowRatioEntry?.entries[0]?.code_name, DEFAULT_MIN_ROW_RATIO, MIN_ROW_RATIO_MIN, MIN_ROW_RATIO_MAX))
      // Missing OCR batch rows fall back to the backend defaults.
      const nextOcrBatchSplit = ocrBatchSplitEntry && ocrBatchSplitEntry.entries.length > 0
        ? ocrBatchSplitEntry.entries[0]?.code_name !== 'false'
        : DEFAULT_OCR_BATCH_SPLIT
      const nextOcrBatchMaxChars = Math.round(parseNumber(ocrBatchMaxCharsEntry?.entries[0]?.code_name, DEFAULT_OCR_BATCH_MAX_CHARS, OCR_BATCH_MAX_CHARS_MIN, OCR_BATCH_MAX_CHARS_MAX))
      const nextOcrParaSplit = ocrParaSplitEntry && ocrParaSplitEntry.entries.length > 0
        ? ocrParaSplitEntry.entries[0]?.code_name !== 'false'
        : DEFAULT_OCR_PARA_SPLIT
      setFrameDetectEnabled(enabled)
      setFrameInterval(nextInterval)
      setMaxKeyframes(nextMaxKeyframes)
      setFrameMaxWidth(nextMaxWidth)
      setDedupMode(nextDedupMode)
      setDedupThreshold(nextDedupThreshold)
      setDedupPixdiff(nextDedupPixdiff)
      setFrameMask(nextFrameMask)
      setMaskPad(nextMaskPad)
      setRefineEnabled(nextRefineEnabled)
      setRefineFps(nextRefineFps)
      setRefineWidth(nextRefineWidth)
      setRefineDiff(nextRefineDiff)
      setFrameRoundup(nextFrameRoundup)
      setMinRowRatio(nextMinRowRatio)
      setOcrBatchSplit(nextOcrBatchSplit)
      setOcrBatchMaxChars(nextOcrBatchMaxChars)
      setOcrParaSplit(nextOcrParaSplit)
      savedRef.current = {
        enabled,
        interval: nextInterval,
        maxKeyframes: nextMaxKeyframes,
        maxWidth: nextMaxWidth,
        dedupMode: nextDedupMode,
        dedupThreshold: nextDedupThreshold,
        dedupPixdiff: nextDedupPixdiff,
        frameMask: nextFrameMask,
        maskPad: nextMaskPad,
        refineEnabled: nextRefineEnabled,
        refineFps: nextRefineFps,
        refineWidth: nextRefineWidth,
        refineDiff: nextRefineDiff,
        frameRoundup: nextFrameRoundup,
        minRowRatio: nextMinRowRatio,
        ocrBatchSplit: nextOcrBatchSplit,
        ocrBatchMaxChars: nextOcrBatchMaxChars,
        ocrParaSplit: nextOcrParaSplit,
      }
    })
  }, [])

  const saveCardTasks = useCallback(async (
    tasks: Promise<void>[],
    setSaving: (value: boolean) => void,
  ) => {
    if (tasks.length === 0) {
      toast.success(t('form.videoDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }
    setSaving(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.videoDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.videoDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSaving(false)
    }
  }, [t])

  // ---- Save card A: basic sampling ----
  const handleSaveBasic = useCallback(() => {
    const saved = savedRef.current
    if (saved === null || savingBasic)
      return

    const tasks: Promise<void>[] = []

    if (frameDetectEnabled !== saved.enabled) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_DETECT_CODE_TYPE,
          code_name: frameDetectEnabled ? 'true' : 'false',
        }).then(() => {
          saved.enabled = frameDetectEnabled
        }),
      )
    }

    if (frameInterval !== saved.interval) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_INTERVAL_CODE_TYPE,
          code_name: String(frameInterval),
        }).then(() => {
          saved.interval = frameInterval
        }),
      )
    }

    if (maxKeyframes !== saved.maxKeyframes) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_MAX_KEYFRAMES_CODE_TYPE,
          code_name: String(maxKeyframes),
        }).then(() => {
          saved.maxKeyframes = maxKeyframes
        }),
      )
    }

    if (frameMaxWidth !== saved.maxWidth) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_MAX_WIDTH_CODE_TYPE,
          code_name: String(frameMaxWidth),
        }).then(() => {
          saved.maxWidth = frameMaxWidth
        }),
      )
    }

    if (frameRoundup !== saved.frameRoundup) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_ROUNDUP_CODE_TYPE,
          code_name: frameRoundup ? 'true' : 'false',
        }).then(() => {
          saved.frameRoundup = frameRoundup
        }),
      )
    }

    void saveCardTasks(tasks, setSavingBasic)
  }, [frameDetectEnabled, frameInterval, frameMaxWidth, frameRoundup, maxKeyframes, savingBasic, saveCardTasks])

  // ---- Save card B: dedup rules ----
  const handleSaveDedup = useCallback(() => {
    const saved = savedRef.current
    if (saved === null || savingDedup)
      return

    const tasks: Promise<void>[] = []

    if (dedupMode !== saved.dedupMode) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_DEDUP_CODE_TYPE,
          code_name: dedupMode,
        }).then(() => {
          saved.dedupMode = dedupMode
        }),
      )
    }

    if (dedupThreshold !== saved.dedupThreshold) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_DEDUP_THRESHOLD_CODE_TYPE,
          code_name: String(dedupThreshold),
        }).then(() => {
          saved.dedupThreshold = dedupThreshold
        }),
      )
    }

    if (dedupPixdiff !== saved.dedupPixdiff) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_DEDUP_PIXDIFF_CODE_TYPE,
          code_name: String(dedupPixdiff),
        }).then(() => {
          saved.dedupPixdiff = dedupPixdiff
        }),
      )
    }

    void saveCardTasks(tasks, setSavingDedup)
  }, [dedupMode, dedupPixdiff, dedupThreshold, savingDedup, saveCardTasks])

  // ---- Save card C: transition boundary refinement ----
  const handleSaveRefine = useCallback(() => {
    const saved = savedRef.current
    if (saved === null || savingRefine)
      return

    const tasks: Promise<void>[] = []

    if (refineEnabled !== saved.refineEnabled) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_REFINE_CODE_TYPE,
          code_name: refineEnabled ? 'true' : 'false',
        }).then(() => {
          saved.refineEnabled = refineEnabled
        }),
      )
    }

    if (refineFps !== saved.refineFps) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_REFINE_FPS_CODE_TYPE,
          code_name: String(refineFps),
        }).then(() => {
          saved.refineFps = refineFps
        }),
      )
    }

    if (refineWidth !== saved.refineWidth) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_REFINE_WIDTH_CODE_TYPE,
          code_name: String(refineWidth),
        }).then(() => {
          saved.refineWidth = refineWidth
        }),
      )
    }

    if (refineDiff !== saved.refineDiff) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_REFINE_DIFF_CODE_TYPE,
          code_name: String(refineDiff),
        }).then(() => {
          saved.refineDiff = refineDiff
        }),
      )
    }

    void saveCardTasks(tasks, setSavingRefine)
  }, [refineDiff, refineEnabled, refineFps, refineWidth, savingRefine, saveCardTasks])

  // ---- Save card D: OCR + masking ----
  const handleSaveMask = useCallback(() => {
    const saved = savedRef.current
    if (saved === null || savingMask)
      return

    const tasks: Promise<void>[] = []

    if (minRowRatio !== saved.minRowRatio) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_MIN_ROW_RATIO_CODE_TYPE,
          code_name: String(minRowRatio),
        }).then(() => {
          saved.minRowRatio = minRowRatio
        }),
      )
    }

    if (frameMask !== saved.frameMask) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_FRAME_MASK_CODE_TYPE,
          code_name: frameMask ? 'true' : 'false',
        }).then(() => {
          saved.frameMask = frameMask
        }),
      )
    }

    if (maskPad !== saved.maskPad) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VIDEO_MASK_PAD_CODE_TYPE,
          code_name: String(maskPad),
        }).then(() => {
          saved.maskPad = maskPad
        }),
      )
    }

    void saveCardTasks(tasks, setSavingMask)
  }, [frameMask, maskPad, minRowRatio, savingMask, saveCardTasks])

  // ---- Save card E: OCR text batching ----
  const handleSaveOcrBatch = useCallback(() => {
    const saved = savedRef.current
    if (saved === null || savingOcrBatch)
      return

    const tasks: Promise<void>[] = []

    if (ocrBatchSplit !== saved.ocrBatchSplit) {
      tasks.push(
        savePiIDetectionMode({
          code_type: OCR_BATCH_SPLIT_CODE_TYPE,
          code_name: ocrBatchSplit ? 'true' : 'false',
        }).then(() => {
          saved.ocrBatchSplit = ocrBatchSplit
        }),
      )
    }

    if (ocrBatchMaxChars !== saved.ocrBatchMaxChars) {
      tasks.push(
        savePiIDetectionMode({
          code_type: OCR_BATCH_MAX_CHARS_CODE_TYPE,
          code_name: String(ocrBatchMaxChars),
        }).then(() => {
          saved.ocrBatchMaxChars = ocrBatchMaxChars
        }),
      )
    }

    if (ocrParaSplit !== saved.ocrParaSplit) {
      tasks.push(
        savePiIDetectionMode({
          code_type: OCR_PARA_SPLIT_CODE_TYPE,
          code_name: ocrParaSplit ? 'true' : 'false',
        }).then(() => {
          saved.ocrParaSplit = ocrParaSplit
        }),
      )
    }

    void saveCardTasks(tasks, setSavingOcrBatch)
  }, [ocrBatchMaxChars, ocrBatchSplit, ocrParaSplit, savingOcrBatch, saveCardTasks])

  return (
    <div className="space-y-4">
      {/* 视频模型选择 */}
      <div className={sectionTitleClass}>
        <i className="i-ri-cpu-line size-4 shrink-0 text-text-secondary" />
        {t('form.videoDetection.cardModel.title', { ns: 'datasetSettings' })}
      </div>
      <div className={cardClass}>
        <div className={rowClass}>
          <div className={labelClass}>{t('form.videoDetection.modelFfmpegLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center system-sm-regular text-text-primary">
            {t('form.videoDetection.modelFfmpegDesc', { ns: 'datasetSettings' })}
          </div>
        </div>
        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.modelDetectLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center system-sm-regular text-text-primary">
            {t('form.videoDetection.modelDetectDesc', { ns: 'datasetSettings' })}
          </div>
        </div>
      </div>

      {/* A. 基础采样 */}
      <div className={sectionTitleClass}>
        <i className="i-ri-film-line size-4 shrink-0 text-text-secondary" />
        {t('form.videoDetection.cardBasic.title', { ns: 'datasetSettings' })}
      </div>
      <div className={cardClass}>
        <div className={rowClass}>
          <div className={labelClass}>{t('form.videoDetection.title', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center gap-3">
            <Switch checked={frameDetectEnabled} onCheckedChange={setFrameDetectEnabled} />
            <span className="text-xs text-text-tertiary">
              {t('form.videoDetection.desc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.intervalLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="0.1"
                min={FRAME_INTERVAL_MIN}
                max={FRAME_INTERVAL_MAX}
                value={frameInterval}
                disabled={!frameDetectEnabled}
                onChange={e => setFrameInterval(Math.max(FRAME_INTERVAL_MIN, Math.min(FRAME_INTERVAL_MAX, Number(e.target.value) || DEFAULT_FRAME_INTERVAL)))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.intervalDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.maxKeyframesLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="100"
                min={MAX_KEYFRAMES_MIN}
                max={MAX_KEYFRAMES_MAX}
                value={maxKeyframes}
                disabled={!frameDetectEnabled}
                onChange={e => setMaxKeyframes(Math.max(MAX_KEYFRAMES_MIN, Math.min(MAX_KEYFRAMES_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.maxKeyframesDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.maxWidthLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="10"
                min={0}
                max={FRAME_MAX_WIDTH_MAX}
                value={frameMaxWidth}
                disabled={!frameDetectEnabled}
                onChange={(e) => {
                  const raw = Math.round(Number(e.target.value) || 0)
                  setFrameMaxWidth(raw <= 0 ? 0 : Math.max(FRAME_MAX_WIDTH_MIN, Math.min(FRAME_MAX_WIDTH_MAX, raw)))
                }}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.maxWidthDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.roundupLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={frameRoundup}
              onCheckedChange={setFrameRoundup}
              disabled={!frameDetectEnabled}
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.videoDetection.roundupDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Card A bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('video.save_basic', e))
                handleSaveBasic()
            }}
            loading={savingBasic}
            disabled={savedRef.current === null}
          >
            {savingBasic ? t('form.videoDetection.saveSaving', { ns: 'datasetSettings' }) : t('form.videoDetection.saveBtn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* B. 去重规则 */}
      <div className={sectionTitleClass}>
        <i className="i-ri-filter-line size-4 shrink-0 text-text-secondary" />
        {t('form.videoDetection.cardDedup.title', { ns: 'datasetSettings' })}
      </div>
      <div className={cardClass}>
        <div className={rowClass}>
          <div className={labelClass}>{t('form.videoDetection.dedupTitle', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <RadioGroup
              value={dedupMode}
              onValueChange={v => setDedupMode(v as DedupMode)}
              className="flex w-full flex-col gap-y-3"
            >
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="byte_exact" disabled={!frameDetectEnabled} />
                  <span className="text-sm">{t('form.videoDetection.dedupByteExact', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.videoDetection.dedupByteExactDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="phash" disabled={!frameDetectEnabled} />
                  <span className="text-sm">{t('form.videoDetection.dedupPhash', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.videoDetection.dedupPhashDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
            </RadioGroup>
          </div>
        </div>

        {dedupMode === 'phash' && (
          <>
            <div className={`${rowClass} mt-4`}>
              <div className={labelClass}>{t('form.videoDetection.dedupThresholdLabel', { ns: 'datasetSettings' })}</div>
              <div className="grow">
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    step="1"
                    min={DEDUP_THRESHOLD_MIN}
                    max={DEDUP_THRESHOLD_MAX}
                    value={dedupThreshold}
                    disabled={!frameDetectEnabled}
                    onChange={e => setDedupThreshold(Math.max(DEDUP_THRESHOLD_MIN, Math.min(DEDUP_THRESHOLD_MAX, Math.round(Number(e.target.value) || 0))))}
                    className="h-7 w-28 text-xs"
                  />
                  <span className="text-[11px] text-text-tertiary">
                    {t('form.videoDetection.dedupThresholdDesc', { ns: 'datasetSettings' })}
                  </span>
                </div>
              </div>
            </div>

            <div className={`${rowClass} mt-4`}>
              <div className={labelClass}>{t('form.videoDetection.dedupPixdiffLabel', { ns: 'datasetSettings' })}</div>
              <div className="grow">
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    step="0.1"
                    min={DEDUP_PIXDIFF_MIN}
                    max={DEDUP_PIXDIFF_MAX}
                    value={dedupPixdiff}
                    disabled={!frameDetectEnabled}
                    onChange={e => setDedupPixdiff(Math.max(DEDUP_PIXDIFF_MIN, Math.min(DEDUP_PIXDIFF_MAX, Number(e.target.value) || 0)))}
                    className="h-7 w-28 text-xs"
                  />
                  <span className="text-[11px] text-text-tertiary">
                    {t('form.videoDetection.dedupPixdiffDesc', { ns: 'datasetSettings' })}
                  </span>
                </div>
              </div>
            </div>
          </>
        )}

        {/* Card B bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('video.save_dedup', e))
                handleSaveDedup()
            }}
            loading={savingDedup}
            disabled={savedRef.current === null}
          >
            {savingDedup ? t('form.videoDetection.saveSaving', { ns: 'datasetSettings' }) : t('form.videoDetection.saveBtn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* C. 切换边界细化 */}
      <div className={sectionTitleClass}>
        <i className="i-ri-scissors-cut-line size-4 shrink-0 text-text-secondary" />
        {t('form.videoDetection.cardRefine.title', { ns: 'datasetSettings' })}
      </div>
      <div className={cardClass}>
        <div className={rowClass}>
          <div className={labelClass}>{t('form.videoDetection.refineLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={refineEnabled}
              onCheckedChange={setRefineEnabled}
              disabled={!frameDetectEnabled}
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.videoDetection.refineDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.refineFpsLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="1"
                min={REFINE_FPS_MIN}
                max={REFINE_FPS_MAX}
                value={refineFps}
                disabled={!frameDetectEnabled || !refineEnabled}
                onChange={e => setRefineFps(Math.max(REFINE_FPS_MIN, Math.min(REFINE_FPS_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.refineFpsDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.refineWidthLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="10"
                min={REFINE_WIDTH_MIN}
                max={REFINE_WIDTH_MAX}
                value={refineWidth}
                disabled={!frameDetectEnabled || !refineEnabled}
                onChange={e => setRefineWidth(Math.max(REFINE_WIDTH_MIN, Math.min(REFINE_WIDTH_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.refineWidthDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.refineDiffLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="0.5"
                min={REFINE_DIFF_MIN}
                max={REFINE_DIFF_MAX}
                value={refineDiff}
                disabled={!frameDetectEnabled || !refineEnabled}
                onChange={e => setRefineDiff(Math.max(REFINE_DIFF_MIN, Math.min(REFINE_DIFF_MAX, Number(e.target.value) || 0)))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.refineDiffDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        {/* Card C bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('video.save_refine', e))
                handleSaveRefine()
            }}
            loading={savingRefine}
            disabled={savedRef.current === null}
          >
            {savingRefine ? t('form.videoDetection.saveSaving', { ns: 'datasetSettings' }) : t('form.videoDetection.saveBtn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* D. OCR + 涂抹 */}
      <div className={sectionTitleClass}>
        <i className="i-ri-paint-line size-4 shrink-0 text-text-secondary" />
        {t('form.videoDetection.cardMask.title', { ns: 'datasetSettings' })}
      </div>
      <div className={cardClass}>
        <div className={rowClass}>
          <div className={labelClass}>{t('form.videoDetection.minRowRatioLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="1"
                min={MIN_ROW_RATIO_MIN}
                max={MIN_ROW_RATIO_MAX}
                value={minRowRatio}
                disabled={!frameDetectEnabled}
                onChange={e => setMinRowRatio(Math.max(MIN_ROW_RATIO_MIN, Math.min(MIN_ROW_RATIO_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.minRowRatioDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.frameMaskLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={frameMask}
              onCheckedChange={setFrameMask}
              disabled={!frameDetectEnabled}
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.videoDetection.frameMaskDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.maskPadLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="1"
                min={MASK_PAD_MIN}
                max={MASK_PAD_MAX}
                value={maskPad}
                disabled={!frameDetectEnabled}
                onChange={e => setMaskPad(Math.max(MASK_PAD_MIN, Math.min(MASK_PAD_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.maskPadDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        {/* Card D bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('video.save_mask', e))
                handleSaveMask()
            }}
            loading={savingMask}
            disabled={savedRef.current === null}
          >
            {savingMask ? t('form.videoDetection.saveSaving', { ns: 'datasetSettings' }) : t('form.videoDetection.saveBtn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* E. OCR 文本分批送检 */}
      <div className={sectionTitleClass}>
        <i className="i-ri-stack-line size-4 shrink-0 text-text-secondary" />
        {t('form.videoDetection.ocrBatch.title', { ns: 'datasetSettings' })}
      </div>
      <div className={cardClass}>
        <div className={rowClass}>
          <div className={labelClass}>{t('form.videoDetection.ocrBatch.batchSplitLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={ocrBatchSplit}
              onCheckedChange={setOcrBatchSplit}
              disabled={!frameDetectEnabled}
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.videoDetection.ocrBatch.batchSplitDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.ocrBatch.batchMaxCharsLabel', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                step="100"
                min={OCR_BATCH_MAX_CHARS_MIN}
                max={OCR_BATCH_MAX_CHARS_MAX}
                value={ocrBatchMaxChars}
                disabled={!frameDetectEnabled || (!ocrBatchSplit && !ocrParaSplit)}
                onChange={e => setOcrBatchMaxChars(Math.max(OCR_BATCH_MAX_CHARS_MIN, Math.min(OCR_BATCH_MAX_CHARS_MAX, Number.parseInt(e.target.value || String(DEFAULT_OCR_BATCH_MAX_CHARS), 10) || DEFAULT_OCR_BATCH_MAX_CHARS)))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.videoDetection.ocrBatch.batchMaxCharsDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>{t('form.videoDetection.ocrBatch.paraSplitLabel', { ns: 'datasetSettings' })}</div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={ocrParaSplit}
              onCheckedChange={setOcrParaSplit}
              disabled={!frameDetectEnabled}
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.videoDetection.ocrBatch.paraSplitDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Card E bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('video.save_ocr_batch', e))
                handleSaveOcrBatch()
            }}
            loading={savingOcrBatch}
            disabled={savedRef.current === null}
          >
            {savingOcrBatch ? t('form.videoDetection.saveSaving', { ns: 'datasetSettings' }) : t('form.videoDetection.saveBtn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>
    </div>
  )
}

export default VideoDetectionSection
