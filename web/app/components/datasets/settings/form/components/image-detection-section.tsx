'use client'

import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  fetchCodeDictionary,
  fetchVlPrompt,
  savePiIDetectionMode,
  saveVlPrompt,
} from '@/service/knowledge/ner'

const rowClass = 'flex gap-x-1'

const VL_OPTS_CODE_TYPE = 'qwenvlopts'
// Image-specific OCR batch keys consumed by internal/masking_common.py
// (load_img_ocr_batch_split / load_img_ocr_batch_max_chars /
// load_img_ocr_para_split). Kept separate from 画面文字检测's ocrbatch /
// ocrmaxchars / ocrparasplit so image OCR is tuned independently.
const IMG_OCR_BATCH_SPLIT_CODE_TYPE = 'imgocrbatch'
const IMG_OCR_BATCH_MAX_CHARS_CODE_TYPE = 'imgocrmaxchars'
const IMG_OCR_PARA_SPLIT_CODE_TYPE = 'imgocrparasplit'
const DEFAULT_VL_OPTS = {
  temperature: 0,
  top_p: 0.1,
  seed: 42,
  num_ctx: 8192,
} as const

type VLOptsForm = {
  temperature: number
  top_p: number
  seed: number
  num_ctx: number
}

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

const cardBase = 'rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'

const ImageDetectionSection = () => {
  const { t } = useTranslation()

  // ---- Local form state (all edits are local-only until Save is clicked) ----
  const [imageDetectionEnabled, setImageDetectionEnabled] = useState(false)
  const [imageDetectionEngine, setImageDetectionEngine] = useState<'vl' | 'ocr'>('vl')
  const [ocrDevice, setOcrDevice] = useState<'cpu' | 'gpu'>('cpu')
  const [maskMode, setMaskMode] = useState<'highlight' | 'blackout'>('highlight')
  const [vlOpts, setVlOpts] = useState<VLOptsForm>({ ...DEFAULT_VL_OPTS })
  const [vlPrompt, setVlPrompt] = useState('')
  const [ocrBatchSplit, setOcrBatchSplit] = useState<boolean>(DEFAULT_OCR_BATCH_SPLIT)
  const [ocrBatchMaxChars, setOcrBatchMaxChars] = useState<number>(DEFAULT_OCR_BATCH_MAX_CHARS)
  const [ocrParaSplit, setOcrParaSplit] = useState<boolean>(DEFAULT_OCR_PARA_SPLIT)

  // Defaults loaded from backend — used by 恢复默认 to revert
  const [vlPromptDefault, setVlPromptDefault] = useState('')
  const [vlPromptCustomized, setVlPromptCustomized] = useState(false)

  // Saves-snapshot refs — used to detect which fields actually changed
  const savedRef = useRef<{
    imageDetectionEnabled: boolean
    imageDetectionEngine: 'vl' | 'ocr'
    ocrDevice: 'cpu' | 'gpu'
    maskMode: 'highlight' | 'blackout'
    vlOpts: VLOptsForm
    vlPrompt: string
    ocrBatchSplit: boolean
    ocrBatchMaxChars: number
    ocrParaSplit: boolean
  } | null>(null)

  const [savingSettings, setSavingSettings] = useState(false)
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [savingOcrBatch, setSavingOcrBatch] = useState(false)

  // ---- Load current values from backend ----
  useEffect(() => {
    Promise.all([
      fetchCodeDictionary('imgdetect').catch(() => null),
      fetchCodeDictionary('imgdetectengine').catch(() => null),
      fetchCodeDictionary('imgmaskmode').catch(() => null),
      fetchCodeDictionary('ocrdevice').catch(() => null),
      fetchCodeDictionary(VL_OPTS_CODE_TYPE).catch(() => null),
      fetchVlPrompt().catch(() => null),
      fetchCodeDictionary(IMG_OCR_BATCH_SPLIT_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(IMG_OCR_BATCH_MAX_CHARS_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(IMG_OCR_PARA_SPLIT_CODE_TYPE).catch(() => null),
    ]).then(([imgdetect, engine, maskmode, ocrdevice, vlopts, vlprompt, ocrBatchSplitEntry, ocrBatchMaxCharsEntry, ocrParaSplitEntry]) => {
      const enabled = imgdetect && imgdetect.entries.length > 0
        ? imgdetect.entries[0].code_name === 'true'
        : false
      const engineVal = engine && engine.entries.length > 0 && engine.entries[0].code_name === 'ocr'
        ? 'ocr' as const
        : 'vl' as const
      const maskVal = maskmode && maskmode.entries.length > 0
        ? (maskmode.entries[0].code_name === 'blackout' ? 'blackout' as const : 'highlight' as const)
        : 'highlight' as const
      const ocrDeviceVal = ocrdevice && ocrdevice.entries.length > 0
        && ocrdevice.entries[0].code_name.trim().toLowerCase().startsWith('gpu')
        ? 'gpu' as const
        : 'cpu' as const
      let opts: VLOptsForm = { ...DEFAULT_VL_OPTS }
      if (vlopts && vlopts.entries.length > 0) {
        try {
          const parsed = JSON.parse(vlopts.entries[0].code_name)
          if (typeof parsed === 'object' && parsed !== null) {
            opts = {
              temperature: Number(parsed.temperature ?? DEFAULT_VL_OPTS.temperature),
              top_p: Number(parsed.top_p ?? DEFAULT_VL_OPTS.top_p),
              seed: Number(parsed.seed ?? DEFAULT_VL_OPTS.seed),
              num_ctx: Number(parsed.num_ctx ?? DEFAULT_VL_OPTS.num_ctx),
            }
          }
        }
        catch { /* keep defaults */ }
      }

      let prompt = ''
      let promptDefault = ''
      let promptCustom = false
      if (vlprompt) {
        prompt = vlprompt.content
        promptDefault = vlprompt.default_content
        promptCustom = vlprompt.is_custom
      }

      setImageDetectionEnabled(enabled)
      setImageDetectionEngine(engineVal)
      setOcrDevice(ocrDeviceVal)
      setMaskMode(maskVal)
      setVlOpts(opts)
      setVlPrompt(prompt)
      setVlPromptDefault(promptDefault)
      setVlPromptCustomized(promptCustom)

      const nextOcrBatchSplit = ocrBatchSplitEntry && ocrBatchSplitEntry.entries.length > 0
        ? ocrBatchSplitEntry.entries[0]?.code_name !== 'false'
        : DEFAULT_OCR_BATCH_SPLIT
      const nextOcrBatchMaxChars = Math.round(parseNumber(
        ocrBatchMaxCharsEntry?.entries[0]?.code_name,
        DEFAULT_OCR_BATCH_MAX_CHARS,
        OCR_BATCH_MAX_CHARS_MIN,
        OCR_BATCH_MAX_CHARS_MAX,
      ))
      const nextOcrParaSplit = ocrParaSplitEntry && ocrParaSplitEntry.entries.length > 0
        ? ocrParaSplitEntry.entries[0]?.code_name !== 'false'
        : DEFAULT_OCR_PARA_SPLIT

      setOcrBatchSplit(nextOcrBatchSplit)
      setOcrBatchMaxChars(nextOcrBatchMaxChars)
      setOcrParaSplit(nextOcrParaSplit)

      savedRef.current = {
        imageDetectionEnabled: enabled,
        imageDetectionEngine: engineVal,
        ocrDevice: ocrDeviceVal,
        maskMode: maskVal,
        vlOpts: { ...opts },
        vlPrompt: prompt,
        ocrBatchSplit: nextOcrBatchSplit,
        ocrBatchMaxChars: nextOcrBatchMaxChars,
        ocrParaSplit: nextOcrParaSplit,
      }
    })
  }, [])

  // ---- Save Card 1: switch + engine + maskMode ----
  const handleSaveSettings = useCallback(async () => {
    if (savingSettings)
      return
    if (!savedRef.current)
      return

    const saved = savedRef.current
    const tasks: Promise<void>[] = []

    if (imageDetectionEnabled !== saved.imageDetectionEnabled) {
      tasks.push(
        savePiIDetectionMode({
          code_type: 'imgdetect',
          code_name: imageDetectionEnabled ? 'true' : 'false',
        }).then(() => {
          saved.imageDetectionEnabled = imageDetectionEnabled
        }),
      )
    }

    if (imageDetectionEngine !== saved.imageDetectionEngine) {
      tasks.push(
        savePiIDetectionMode({
          code_type: 'imgdetectengine',
          code_name: imageDetectionEngine,
        }).then(() => {
          saved.imageDetectionEngine = imageDetectionEngine
        }),
      )
    }

    if (ocrDevice !== saved.ocrDevice) {
      tasks.push(
        savePiIDetectionMode({
          code_type: 'ocrdevice',
          // Backend accepts cpu / gpu / gpu:0 / cuda; store the explicit form.
          code_name: ocrDevice === 'gpu' ? 'gpu:0' : 'cpu',
        }).then(() => {
          saved.ocrDevice = ocrDevice
        }),
      )
    }

    if (maskMode !== saved.maskMode) {
      tasks.push(
        savePiIDetectionMode({
          code_type: 'imgmaskmode',
          code_name: maskMode,
        }).then(() => {
          saved.maskMode = maskMode
        }),
      )
    }

    if (tasks.length === 0) {
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSavingSettings(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.imageDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingSettings(false)
    }
  }, [savingSettings, imageDetectionEnabled, imageDetectionEngine, ocrDevice, maskMode, t])

  // ---- Save Card 2: VL opts (4 params) + VL prompt ----
  const handleSavePrompt = useCallback(async () => {
    if (savingPrompt)
      return
    if (!savedRef.current)
      return

    const saved = savedRef.current
    const tasks: Promise<void>[] = []

    const optsJson = JSON.stringify({
      temperature: vlOpts.temperature,
      top_p: vlOpts.top_p,
      seed: vlOpts.seed,
      num_ctx: vlOpts.num_ctx,
    })
    if (JSON.stringify(saved.vlOpts) !== optsJson) {
      tasks.push(
        savePiIDetectionMode({
          code_type: VL_OPTS_CODE_TYPE,
          code_name: optsJson,
        }).then(() => {
          saved.vlOpts = { ...vlOpts }
        }),
      )
    }

    if (vlPrompt !== saved.vlPrompt) {
      tasks.push(
        saveVlPrompt(vlPrompt).then(() => {
          saved.vlPrompt = vlPrompt
          setVlPromptCustomized(vlPrompt !== vlPromptDefault)
        }),
      )
    }

    if (tasks.length === 0) {
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSavingPrompt(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.imageDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingPrompt(false)
    }
  }, [savingPrompt, vlOpts, vlPrompt, vlPromptDefault, t])

  // ---- Save Card 3: OCR batch settings (ocrmaxchars / ocrbatch / ocrparasplit) ----
  const handleSaveOcrBatch = useCallback(async () => {
    if (savingOcrBatch)
      return
    if (!savedRef.current)
      return

    const saved = savedRef.current
    const tasks: Promise<void>[] = []

    if (ocrBatchSplit !== saved.ocrBatchSplit) {
      tasks.push(
        savePiIDetectionMode({
          code_type: IMG_OCR_BATCH_SPLIT_CODE_TYPE,
          code_name: ocrBatchSplit ? 'true' : 'false',
        }).then(() => {
          saved.ocrBatchSplit = ocrBatchSplit
        }),
      )
    }

    if (ocrBatchMaxChars !== saved.ocrBatchMaxChars) {
      tasks.push(
        savePiIDetectionMode({
          code_type: IMG_OCR_BATCH_MAX_CHARS_CODE_TYPE,
          code_name: String(ocrBatchMaxChars),
        }).then(() => {
          saved.ocrBatchMaxChars = ocrBatchMaxChars
        }),
      )
    }

    if (ocrParaSplit !== saved.ocrParaSplit) {
      tasks.push(
        savePiIDetectionMode({
          code_type: IMG_OCR_PARA_SPLIT_CODE_TYPE,
          code_name: ocrParaSplit ? 'true' : 'false',
        }).then(() => {
          saved.ocrParaSplit = ocrParaSplit
        }),
      )
    }

    if (tasks.length === 0) {
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSavingOcrBatch(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.imageDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingOcrBatch(false)
    }
  }, [savingOcrBatch, ocrBatchSplit, ocrBatchMaxChars, ocrParaSplit, t])

  // ---- Reset: VL opts (4 params) + VL prompt to defaults; switch / engine / maskMode untouched ----
  const handleResetDefault = useCallback(() => {
    setVlOpts({ ...DEFAULT_VL_OPTS })
    setVlPrompt(vlPromptDefault)
  }, [vlPromptDefault])

  return (
    <>
      {/* ====== Card 1: Image Model Parameters (switch + engine + maskMode) ====== */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-image-2-line size-4 shrink-0 text-text-secondary" />
        {t('form.imageModelParams.title', { ns: 'datasetSettings' })}
      </div>
      <div className={`mt-2 ${cardBase}`}>
        {/* Image sensitive-info detection toggle */}
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={imageDetectionEnabled}
              onCheckedChange={setImageDetectionEnabled}
            />
            <span className="text-xs text-text-tertiary">
              {t('form.imageDetection.desc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Image detection engine selector */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.engine.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={imageDetectionEngine}
              onValueChange={v => setImageDetectionEngine(v as 'vl' | 'ocr')}
              className="flex w-full flex-col gap-y-3"
            >
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="vl" disabled={!imageDetectionEnabled} />
                  <span className="text-sm">{t('form.imageDetection.engine.vl', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.engine.vlDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="ocr" disabled={!imageDetectionEnabled} />
                  <span className="text-sm">{t('form.imageDetection.engine.ocr', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.engine.ocrDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
            </RadioGroup>
          </div>
        </div>

        {/* OCR device selector — applies to every OCR call: images, scanned
            PDFs and video keyframes, not just the 图像检测 engine choice. */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.device.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={ocrDevice}
              onValueChange={v => setOcrDevice(v as 'cpu' | 'gpu')}
              className="flex w-full flex-col gap-y-3"
            >
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="cpu" />
                  <span className="text-sm">CPU</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.device.cpuDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="gpu" />
                  <span className="text-sm">GPU</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.device.gpuDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
            </RadioGroup>
            <div className="mt-1 text-xs text-text-tertiary">
              {t('form.imageDetection.device.restartHint', { ns: 'datasetSettings' })}
            </div>
          </div>
        </div>

        {/* Image sensitive-info mask mode selector */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.maskMode.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={maskMode}
              onValueChange={v => setMaskMode(v as 'highlight' | 'blackout')}
              className="flex w-full flex-col gap-y-3"
            >
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="highlight" disabled={!imageDetectionEnabled} />
                  <span className="text-sm">{t('form.imageDetection.maskMode.highlight', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.maskMode.highlightDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="blackout" disabled={!imageDetectionEnabled} />
                  <span className="text-sm">{t('form.imageDetection.maskMode.blackout', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.maskMode.blackoutDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
            </RadioGroup>
          </div>
        </div>

        {/* Card 1 bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button variant="primary" size="small" onClick={handleSaveSettings} loading={savingSettings}>
            {savingSettings ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>

      {/* ====== Card 2: VL模型参数设置 (VL opts + VL Prompt) ====== */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-settings-3-line size-4 shrink-0 text-text-secondary" />
        VL模型参数设置
      </div>
      <div className={`mt-2 ${cardBase}`}>
        {/* VL model options */}
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              VL 模型参数
            </div>
          </div>
          <div className="flex grow flex-col gap-3">
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">temperature</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                max="2"
                value={vlOpts.temperature}
                onChange={e => setVlOpts(v => ({ ...v, temperature: Number(e.target.value) }))}
                className="h-7 w-24 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">0~2，值越低检测结果越稳定，同一张图每次识别一致；值越高输出越随机，可能出现漏检或误判（检测场景推荐 0）</span>
            </div>
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">top_p</label>
              <Input
                type="number"
                step="0.01"
                min="0"
                max="1"
                value={vlOpts.top_p}
                onChange={e => setVlOpts(v => ({ ...v, top_p: Number(e.target.value) }))}
                className="h-7 w-24 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">0~1，值越低模型越保守，只输出最确定的结果；值越高输出越发散，可能引入非敏感信息（检测场景推荐 0.1）</span>
            </div>
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">seed</label>
              <Input
                type="number"
                step="1"
                value={vlOpts.seed}
                onChange={e => setVlOpts(v => ({ ...v, seed: Number(e.target.value) }))}
                className="h-7 w-24 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">固定随机种子后，同一张图片每次检测结果完全一致，方便排查和验证</span>
            </div>
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">num_ctx</label>
              <Input
                type="number"
                step="1"
                min="512"
                value={vlOpts.num_ctx}
                onChange={e => setVlOpts(v => ({ ...v, num_ctx: Number(e.target.value) }))}
                className="h-7 w-24 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">可处理的最大上下文 tokens，越大能识别的图片细节越多（如身份证小字），但占显存也更多</span>
            </div>
          </div>
        </div>

        {/* Detection prompt editor */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.vlPrompt.title', { ns: 'datasetSettings' })}
            </div>
            <div className="mt-1 text-xs leading-4 text-text-tertiary">
              {t('form.vlPrompt.description', { ns: 'datasetSettings' })}
              <div className="mt-1">
                {vlPromptCustomized
                  ? t('form.vlPrompt.customized', { ns: 'datasetSettings' })
                  : t('form.vlPrompt.usingDefault', { ns: 'datasetSettings' })}
              </div>
            </div>
          </div>
          <div className="grow">
            <Textarea
              aria-label={t('form.vlPrompt.title', { ns: 'datasetSettings' })}
              className="h-40 resize-y bg-components-input-bg-hover font-mono text-xs"
              value={vlPrompt}
              onValueChange={value => setVlPrompt(value)}
            />
          </div>
        </div>

        {/* Card 2 bottom: 恢复默认 + Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button variant="secondary" size="small" onClick={handleResetDefault}>
            恢复默认
          </Button>
          <Button variant="primary" size="small" onClick={handleSavePrompt} loading={savingPrompt}>
            {savingPrompt ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>

      {/* ====== Card 3: 多个段落合并送检 (OCR batch) ====== */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-stack-line size-4 shrink-0 text-text-secondary" />
        {t('form.imageDetection.ocrBatch.title', { ns: 'datasetSettings' })}
      </div>
      <div className={`mt-2 ${cardBase}`}>
        {/* Merge OCR rows into batches */}
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.ocrBatch.batchSplitLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={ocrBatchSplit}
              onCheckedChange={setOcrBatchSplit}
              disabled={!imageDetectionEnabled}
            />
            <span className="text-xs text-text-tertiary">
              {t('form.imageDetection.ocrBatch.batchSplitDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Max characters per batch */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.ocrBatch.batchMaxCharsLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-2">
            <Input
              type="number"
              step="100"
              min={OCR_BATCH_MAX_CHARS_MIN}
              max={OCR_BATCH_MAX_CHARS_MAX}
              value={ocrBatchMaxChars}
              disabled={!imageDetectionEnabled || (!ocrBatchSplit && !ocrParaSplit)}
              onChange={e => setOcrBatchMaxChars(Math.max(OCR_BATCH_MAX_CHARS_MIN, Math.min(OCR_BATCH_MAX_CHARS_MAX, Number.parseInt(e.target.value || String(DEFAULT_OCR_BATCH_MAX_CHARS), 10) || DEFAULT_OCR_BATCH_MAX_CHARS)))}
              className="h-7 w-24 text-xs"
            />
            <span className="text-xs text-text-tertiary">
              {t('form.imageDetection.ocrBatch.batchMaxCharsDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Split an over-long row into sentence/clause pieces */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.ocrBatch.paraSplitLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-2">
            <Switch
              checked={ocrParaSplit}
              onCheckedChange={setOcrParaSplit}
              disabled={!imageDetectionEnabled}
            />
            <span className="text-xs text-text-tertiary">
              {t('form.imageDetection.ocrBatch.paraSplitDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Card 3 bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button variant="primary" size="small" onClick={handleSaveOcrBatch} loading={savingOcrBatch}>
            {savingOcrBatch ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>
    </>
  )
}

export default ImageDetectionSection
