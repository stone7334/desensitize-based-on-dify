'use client'

import type { DirectoryEntry, OllamaDetectionModel, OpenAICompatibleDetectionModel } from '@/service/knowledge/ner'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SkeletonRectangle } from '@/app/components/base/skeleton'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import { ACCOUNT_SETTING_TAB } from '@/app/components/header/account-setting/constants'
import { useModalContext } from '@/context/modal-context'
import {
  browseDirectories,
  buildOllamaMode,
  buildOpenAICompatibleMode,
  fetchCodeDictionary,
  fetchOllamaDetectionModels,
  fetchOpenAICompatibleDetectionModels,
  fetchVlPrompt,
  savePiIDetectionMode,
  saveVlPrompt,
} from '@/service/knowledge/ner'

const rowClass = 'flex gap-x-1'

const VL_OPTS_CODE_TYPE = 'qwenvlopts'
// Local PaddleOCR model cache root (code_dictionary ``ocrpdxroot``).
const OCR_MODEL_DIR_CODE_TYPE = 'ocrpdxroot'
const DEFAULT_OCR_MODEL_DIR = 'D:/models/paddleocr_models'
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

type DirectoryPickerState = {
  current: string
  parent: string | null
  directories: DirectoryEntry[]
  loading: boolean
  error: string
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
  const { guardButton } = useButtonPermission()
  const { setShowAccountSettingModal } = useModalContext()

  // ---- Local form state (all edits are local-only until Save is clicked) ----
  const [imageDetectionEnabled, setImageDetectionEnabled] = useState(false)
  const [imageDetectionEngine, setImageDetectionEngine] = useState<string>('vl')
  const [ollamaModels, setOllamaModels] = useState<OllamaDetectionModel[]>([])
  const [ollamaModelsLoading, setOllamaModelsLoading] = useState(true)
  const [openAIModels, setOpenAIModels] = useState<OpenAICompatibleDetectionModel[]>([])
  const [openAIModelsLoading, setOpenAIModelsLoading] = useState(true)
  const [ocrModelDir, setOcrModelDir] = useState(DEFAULT_OCR_MODEL_DIR)
  const [ocrModelDirExists, setOcrModelDirExists] = useState(true)
  const [dirPicker, setDirPicker] = useState<DirectoryPickerState | null>(null)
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
    imageDetectionEngine: string
    ocrModelDir: string
    maskMode: 'highlight' | 'blackout'
    vlOpts: VLOptsForm
    vlPrompt: string
    ocrBatchSplit: boolean
    ocrBatchMaxChars: number
    ocrParaSplit: boolean
  } | null>(null)

  const [savingSettings, setSavingSettings] = useState(false)
  const [savingImageEngine, setSavingImageEngine] = useState(false)
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [savingOcrBatch, setSavingOcrBatch] = useState(false)

  // ---- Load current values from backend ----
  useEffect(() => {
    Promise.all([
      fetchCodeDictionary('imgdetect').catch(() => null),
      fetchCodeDictionary('imgdetectengine').catch(() => null),
      fetchCodeDictionary('qwen2vlmodel').catch(() => null),
      fetchCodeDictionary('imgmaskmode').catch(() => null),
      fetchCodeDictionary(OCR_MODEL_DIR_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(VL_OPTS_CODE_TYPE).catch(() => null),
      fetchVlPrompt().catch(() => null),
      fetchCodeDictionary(IMG_OCR_BATCH_SPLIT_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(IMG_OCR_BATCH_MAX_CHARS_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(IMG_OCR_PARA_SPLIT_CODE_TYPE).catch(() => null),
      fetchOllamaDetectionModels().catch(() => []),
      fetchOpenAICompatibleDetectionModels().catch(() => []),
    ]).then(([imgdetect, engine, vlmodel, maskmode, ocrModelDirEntry, vlopts, vlprompt, ocrBatchSplitEntry, ocrBatchMaxCharsEntry, ocrParaSplitEntry, ollamaList, openAIList]) => {
      const enabled = imgdetect && imgdetect.entries.length > 0
        ? imgdetect.entries[0].code_name === 'true'
        : false
      const rawEngine = engine && engine.entries.length > 0
        ? (engine.entries[0].code_name || '').trim()
        : ''
      const legacyVlModel = (vlmodel?.entries[0]?.code_name || '').trim() || 'qwen2-vl-2b-f16'
      let engineVal = rawEngine
      if (!rawEngine || rawEngine === 'vl') {
        // Legacy stored value "vl" maps onto the matching configured Ollama
        // model so the correct radio is preselected without rewriting the row.
        const matched = ollamaList.find(item => item.model === legacyVlModel
          || item.model.startsWith(`${legacyVlModel}:`)
          || item.model.toLowerCase().includes('qwen2-vl'))
        engineVal = matched ? buildOllamaMode(matched.provider, matched.model) : 'vl'
      }
      const maskVal = maskmode && maskmode.entries.length > 0
        ? (maskmode.entries[0].code_name === 'blackout' ? 'blackout' as const : 'highlight' as const)
        : 'highlight' as const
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

      const nextOcrModelDir = (ocrModelDirEntry?.entries[0]?.code_name || '').trim() || DEFAULT_OCR_MODEL_DIR

      setImageDetectionEnabled(enabled)
      setImageDetectionEngine(engineVal)
      setOllamaModels(ollamaList)
      setOpenAIModels(openAIList)
      setOllamaModelsLoading(false)
      setOpenAIModelsLoading(false)
      setOcrModelDir(nextOcrModelDir)
      setMaskMode(maskVal)
      browseDirectories(nextOcrModelDir)
        .then(() => setOcrModelDirExists(true))
        .catch(() => setOcrModelDirExists(false))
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
        ocrModelDir: nextOcrModelDir,
        maskMode: maskVal,
        vlOpts: { ...opts },
        vlPrompt: prompt,
        ocrBatchSplit: nextOcrBatchSplit,
        ocrBatchMaxChars: nextOcrBatchMaxChars,
        ocrParaSplit: nextOcrParaSplit,
      }
    })
  }, [])

  // ---- Save Card 1: switch + maskMode ----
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
  }, [savingSettings, imageDetectionEnabled, maskMode, t])

  // ---- Save Card 1b: image engine selection + OCR model root ----
  // Only writes imgdetectengine / ocrpdxroot; the text-detection model
  // (piimodeselect) is a separate setting and is never touched here.
  const handleSaveImageEngine = useCallback(async () => {
    if (savingImageEngine)
      return
    if (!savedRef.current)
      return

    const saved = savedRef.current
    const tasks: Promise<void>[] = []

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

    if (ocrModelDir !== saved.ocrModelDir) {
      tasks.push(
        savePiIDetectionMode({
          code_type: OCR_MODEL_DIR_CODE_TYPE,
          code_name: ocrModelDir,
        }).then(() => {
          saved.ocrModelDir = ocrModelDir
        }),
      )
    }

    if (tasks.length === 0) {
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSavingImageEngine(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.imageDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingImageEngine(false)
    }
  }, [savingImageEngine, imageDetectionEngine, ocrModelDir, t])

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

  // ---- OCR model root directory picker ----
  const loadDir = useCallback((path: string) => {
    setDirPicker(prev => prev
      ? { ...prev, loading: true, error: '' }
      : { current: path, parent: null, directories: [], loading: true, error: '' })
    browseDirectories(path)
      .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
      .catch((e) => {
        setDirPicker(prev => prev
          ? { ...prev, loading: false, error: (e as Error).message || t('form.imageDetection.ocrModelRoot.pickerError', { ns: 'datasetSettings' }) }
          : prev)
      })
  }, [t])

  const openDirPicker = useCallback(() => {
    setDirPicker({ current: ocrModelDir, parent: null, directories: [], loading: true, error: '' })
    browseDirectories(ocrModelDir)
      .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
      .catch(() => {
        // Configured directory may not exist yet — fall back to the drive list.
        browseDirectories('')
          .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
          .catch((e) => {
            setDirPicker(prev => prev
              ? { ...prev, loading: false, error: (e as Error).message || t('form.imageDetection.ocrModelRoot.pickerError', { ns: 'datasetSettings' }) }
              : prev)
          })
      })
  }, [ocrModelDir, t])

  const handleChooseDir = useCallback(() => {
    if (!dirPicker || !dirPicker.current)
      return
    setOcrModelDir(dirPicker.current)
    setOcrModelDirExists(true)
    setDirPicker(null)
  }, [dirPicker])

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
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('image.save_settings', e))
                handleSaveSettings()
            }}
            loading={savingSettings}
          >
            {savingSettings ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>

      {/* ====== Card 1b: 图像检测模型选择 (OCR dir / Ollama / OpenAI) ====== */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-image-line size-4 shrink-0 text-text-secondary" />
        {t('form.imageEngineParams.title', { ns: 'datasetSettings' })}
      </div>
      <div className={`mt-2 ${cardBase}`}>
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.imageDetection.engine.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={imageDetectionEngine}
              onValueChange={setImageDetectionEngine}
              className="flex w-full flex-col gap-y-3"
            >
              {/* OCR model directory (PP-OCRv6-medium, fixed CPU) */}
              <div className="flex w-full flex-col gap-1.5">
                <label className="flex w-full cursor-pointer items-center gap-1.5">
                  <Radio value="ocr" disabled={!imageDetectionEnabled} />
                  <span className="text-sm">{t('form.imageDetection.engine.ocr', { ns: 'datasetSettings' })}</span>
                </label>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.imageDetection.engine.ocrDesc', { ns: 'datasetSettings' })}
                </span>
                <div className="flex flex-col gap-1 pl-[22px]">
                  <div className="flex items-center gap-2">
                    <Input
                      value={ocrModelDir}
                      title={ocrModelDir}
                      onChange={(e) => {
                        setOcrModelDir(e.target.value)
                        setOcrModelDirExists(true)
                      }}
                      className="grow font-mono text-xs"
                    />
                    {!ocrModelDirExists && (
                      <span className="shrink-0 text-xs text-text-warning">
                        {t('form.imageDetection.ocrModelRoot.dirMissing', { ns: 'datasetSettings' })}
                      </span>
                    )}
                    <button
                      type="button"
                      title={t('form.imageDetection.ocrModelRoot.selectDirectory', { ns: 'datasetSettings' })}
                      onClick={openDirPicker}
                      className="h-8 w-8 shrink-0 rounded-md border-[0.5px] border-divider-deep bg-components-panel-bg text-sm text-text-secondary hover:bg-state-base-hover"
                    >
                      …
                    </button>
                  </div>
                  <div className="text-xs text-text-tertiary">
                    {t('form.imageDetection.ocrModelRoot.restartHint', { ns: 'datasetSettings' })}
                  </div>
                </div>
              </div>

              {/* Ollama configured models */}
              {ollamaModelsLoading && (
                <div className="flex w-full flex-col gap-y-2">
                  <SkeletonRectangle className="h-4 w-4 rounded opacity-20" />
                  <SkeletonRectangle className="h-3 w-56 rounded opacity-20" />
                </div>
              )}
              {!ollamaModelsLoading && ollamaModels.length > 0 && (
                <div className="flex w-full flex-col gap-y-3 border-t border-dashed border-text-quaternary pt-3">
                  <span className="text-xs text-text-tertiary">
                    {t('form.piiDetectionMode.ollamaTitle', { ns: 'datasetSettings' })}
                  </span>
                  {ollamaModels.map((item) => {
                    const value = buildOllamaMode(item.provider, item.model)
                    const isLlm = item.modelType === 'llm'
                    const disabled = !isLlm || !imageDetectionEnabled
                    return (
                      <label
                        key={value}
                        className={`flex w-full flex-col gap-0.5 ${disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Radio value={value} disabled={disabled} />
                          <span className="text-sm">{item.model}</span>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-[22px] text-xs text-text-tertiary">
                          <span className="break-all">
                            {t('form.piiDetectionMode.openaiCompatApiAddress', { ns: 'datasetSettings' })}
                            {item.apiBaseUrl || '-'}
                          </span>
                          {item.contextSize !== null && (
                            <span>
                              {t('form.piiDetectionMode.openaiCompatContextSize', { ns: 'datasetSettings' })}
                              {item.contextSize}
                            </span>
                          )}
                          {item.maxTokens !== null && (
                            <span>
                              {t('form.piiDetectionMode.openaiCompatMaxTokens', { ns: 'datasetSettings' })}
                              {item.maxTokens}
                            </span>
                          )}
                        </div>
                        {!isLlm && (
                          <span className="pl-[22px] text-xs text-text-tertiary">
                            {t('form.piiDetectionMode.ollamaUnsupported', { ns: 'datasetSettings' })}
                          </span>
                        )}
                      </label>
                    )
                  })}
                </div>
              )}

              {/* OpenAI-API-compatible configured models */}
              {openAIModelsLoading && (
                <div className="mt-1 flex w-full flex-col gap-y-2">
                  <SkeletonRectangle className="h-4 w-4 rounded opacity-20" />
                  <SkeletonRectangle className="h-3 w-64 rounded opacity-20" />
                </div>
              )}
              {!openAIModelsLoading && openAIModels.length > 0 && (
                <div className="mt-1 flex w-full flex-col gap-y-3 border-t border-dashed border-text-quaternary pt-3">
                  <span className="text-xs text-text-tertiary">
                    {t('form.piiDetectionMode.openaiCompatTitle', { ns: 'datasetSettings' })}
                  </span>
                  {openAIModels.map((item) => {
                    const value = buildOpenAICompatibleMode(item.provider, item.model)
                    return (
                      <label
                        key={value}
                        className={`flex w-full flex-col gap-0.5 ${imageDetectionEnabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Radio value={value} disabled={!imageDetectionEnabled} />
                          <span className="text-sm">{item.model}</span>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-[22px] text-xs text-text-tertiary">
                          <span className="break-all">
                            {t('form.piiDetectionMode.openaiCompatApiAddress', { ns: 'datasetSettings' })}
                            {item.apiBaseUrl || '-'}
                          </span>
                          {item.contextSize !== null && (
                            <span>
                              {t('form.piiDetectionMode.openaiCompatContextSize', { ns: 'datasetSettings' })}
                              {item.contextSize}
                            </span>
                          )}
                          {item.maxTokens !== null && (
                            <span>
                              {t('form.piiDetectionMode.openaiCompatMaxTokens', { ns: 'datasetSettings' })}
                              {item.maxTokens}
                            </span>
                          )}
                        </div>
                      </label>
                    )
                  })}
                </div>
              )}
              {!openAIModelsLoading && openAIModels.length === 0 && (
                <div className="mt-1 flex w-full flex-col gap-y-1 border-t border-divider-subtle pt-3">
                  <span className="text-xs text-text-tertiary">
                    {t('form.piiDetectionMode.openaiCompatEmpty', { ns: 'datasetSettings' })}
                  </span>
                  <button
                    type="button"
                    className="cursor-pointer self-start border-none bg-transparent p-0 text-left text-xs text-text-accent focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setShowAccountSettingModal({ payload: ACCOUNT_SETTING_TAB.PROVIDER })
                    }}
                  >
                    {t('form.piiDetectionMode.providerSettingsLink', { ns: 'datasetSettings' })}
                  </button>
                </div>
              )}
            </RadioGroup>
          </div>
        </div>

        {/* Card 1b bottom: Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('image.save_engine', e))
                handleSaveImageEngine()
            }}
            loading={savingImageEngine}
          >
            {savingImageEngine ? '保存中...' : '保存'}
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
          <Button
            variant="secondary"
            size="small"
            onClick={(e) => {
              if (guardButton('image.reset_vl_prompt', e))
                handleResetDefault()
            }}
          >
            恢复默认
          </Button>
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('image.save_vl_prompt', e))
                handleSavePrompt()
            }}
            loading={savingPrompt}
          >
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
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('image.save_ocr_batch', e))
                handleSaveOcrBatch()
            }}
            loading={savingOcrBatch}
          >
            {savingOcrBatch ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>

      <Dialog
        open={!!dirPicker}
        onOpenChange={(open) => {
          if (!open)
            setDirPicker(null)
        }}
      >
        <DialogContent
          showCloseIcon
          onClose={() => setDirPicker(null)}
          className="w-[640px] rounded-xl border border-components-panel-border bg-components-panel-bg"
        >
          <DialogTitle className="border-b border-components-panel-border px-5 py-3 text-base font-semibold text-text-primary">
            {t('form.imageDetection.ocrModelRoot.pickerTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          <div className="px-5 py-4">
            <div className="flex items-center gap-x-2">
              <button
                type="button"
                disabled={!dirPicker?.parent}
                onClick={() => dirPicker && dirPicker.parent && loadDir(dirPicker.parent)}
                className="shrink-0 rounded-md border-[0.5px] border-divider-deep px-2 py-1 text-xs text-text-secondary hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('form.imageDetection.ocrModelRoot.pickerUp', { ns: 'datasetSettings' })}
              </button>
              <span
                className="truncate font-mono text-xs text-text-tertiary"
                title={dirPicker?.current || ''}
              >
                {dirPicker?.current || t('form.imageDetection.ocrModelRoot.pickerDrives', { ns: 'datasetSettings' })}
              </span>
            </div>
            <div className="mt-2 h-[320px] overflow-y-auto rounded-lg border border-divider-deep">
              {dirPicker?.loading && (
                <div className="p-4 text-xs text-text-tertiary">
                  {t('form.imageDetection.ocrModelRoot.pickerLoading', { ns: 'datasetSettings' })}
                </div>
              )}
              {!dirPicker?.loading && dirPicker?.error && (
                <div className="p-4 text-xs text-text-warning">{dirPicker.error}</div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.length === 0 && (
                <div className="p-4 text-xs text-text-tertiary">
                  {t('form.imageDetection.ocrModelRoot.pickerEmpty', { ns: 'datasetSettings' })}
                </div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.map(entry => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => loadDir(entry.path)}
                  className="flex w-full items-center gap-x-2 border-b border-divider-subtle px-3 py-2 text-left text-xs text-text-secondary last:border-b-0 hover:bg-state-base-hover"
                >
                  <i className="i-ri-folder-line size-4 shrink-0 text-text-tertiary" />
                  <span className="truncate">{entry.name}</span>
                </button>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-x-2">
              <button
                type="button"
                onClick={() => setDirPicker(null)}
                className="rounded-md border-[0.5px] border-divider-deep px-3 py-1 text-xs text-text-secondary hover:bg-state-base-hover"
              >
                {t('form.imageDetection.ocrModelRoot.pickerCancel', { ns: 'datasetSettings' })}
              </button>
              <button
                type="button"
                disabled={!dirPicker?.current || dirPicker?.loading}
                onClick={handleChooseDir}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {t('form.imageDetection.ocrModelRoot.pickerChoose', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

export default ImageDetectionSection
