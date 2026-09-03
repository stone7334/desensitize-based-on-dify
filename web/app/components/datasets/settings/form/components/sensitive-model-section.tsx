'use client'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ACCOUNT_SETTING_TAB } from '@/app/components/header/account-setting/constants'
import { useModalContext } from '@/context/modal-context'
import { useRouter } from '@/next/navigation'
import {
  fetchCodeDictionary,
  fetchMemprivacyPrompt,
  fetchVlPrompt,
  saveMemprivacyPrompt,
  savePiIDetectionMode,
  saveVlPrompt,
} from '@/service/knowledge/ner'
import SensitiveRegexRulesSection from './sensitive-regex-rules-section'

const rowClass = 'flex gap-x-1'

const VL_OPTS_CODE_TYPE = 'qwenvlopts'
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

// MemPrivacy prompt placeholders that must survive edits (filled at runtime).
const MP_PROMPT_PLACEHOLDERS = ['{real_name}', '{input_dialogue_content}']

const SensitiveModelSection = () => {
  const { t } = useTranslation()
  const { setShowAccountSettingModal } = useModalContext()
  const router = useRouter()
  const [ranerModelPath, setRanerModelPath] = useState('')
  const [piiDetectionMode, setPiiDetectionMode] = useState('1')
  const [piiSaving, setPiiSaving] = useState(false)
  const [imageDetectionEnabled, setImageDetectionEnabled] = useState(false)
  const [imageSaving, setImageSaving] = useState(false)

  // VL opts state
  const [vlOpts, setVlOpts] = useState<VLOptsForm>({ ...DEFAULT_VL_OPTS })
  const [vlOptsSaving, setVlOptsSaving] = useState(false)

  // VL detection prompt (detect.txt) state
  const [vlPrompt, setVlPrompt] = useState('')
  const [vlPromptDefault, setVlPromptDefault] = useState('')
  const [vlPromptCustomized, setVlPromptCustomized] = useState(false)
  const [vlPromptSaving, setVlPromptSaving] = useState(false)

  // MemPrivacy detection prompt (shared by PII modes 2/3) state
  const [mpPrompt, setMpPrompt] = useState('')
  const [mpPromptDefault, setMpPromptDefault] = useState('')
  const [mpPromptCustomized, setMpPromptCustomized] = useState(false)
  const [mpPromptSaving, setMpPromptSaving] = useState(false)

  useEffect(() => {
    fetchCodeDictionary('ranermodel')
      .then((res) => {
        if (res.entries.length > 0) {
          setRanerModelPath(res.entries[0].code_name)
        }
      })
      .catch(() => {
        setRanerModelPath('')
      })
  }, [])

  useEffect(() => {
    fetchCodeDictionary('piimodeselect')
      .then((res) => {
        if (res.entries.length > 0) {
          setPiiDetectionMode(res.entries[0].code_name)
        }
      })
      .catch(() => {
        setPiiDetectionMode('1')
      })
  }, [])

  useEffect(() => {
    fetchCodeDictionary('imgdetect')
      .then((res) => {
        if (res.entries.length > 0)
          setImageDetectionEnabled(res.entries[0].code_name === 'true')
      })
      .catch(() => {
        setImageDetectionEnabled(false)
      })
  }, [])

  useEffect(() => {
    fetchCodeDictionary(VL_OPTS_CODE_TYPE)
      .then((res) => {
        if (res.entries.length > 0) {
          try {
            const parsed = JSON.parse(res.entries[0].code_name)
            if (typeof parsed === 'object' && parsed !== null) {
              setVlOpts({
                temperature: Number(parsed.temperature ?? DEFAULT_VL_OPTS.temperature),
                top_p: Number(parsed.top_p ?? DEFAULT_VL_OPTS.top_p),
                seed: Number(parsed.seed ?? DEFAULT_VL_OPTS.seed),
                num_ctx: Number(parsed.num_ctx ?? DEFAULT_VL_OPTS.num_ctx),
              })
            }
          }
          catch {
            // keep defaults
          }
        }
      })
      .catch(() => {
        // keep defaults
      })
  }, [])

  useEffect(() => {
    fetchVlPrompt()
      .then((res) => {
        setVlPrompt(res.content)
        setVlPromptDefault(res.default_content)
        setVlPromptCustomized(res.is_custom)
      })
      .catch(() => {
        toast.error(t('form.vlPrompt.loadError', { ns: 'datasetSettings' }))
      })
  }, [t])

  useEffect(() => {
    fetchMemprivacyPrompt()
      .then((res) => {
        setMpPrompt(res.content)
        setMpPromptDefault(res.default_content)
        setMpPromptCustomized(res.is_custom)
      })
      .catch(() => {
        toast.error(t('form.mpPrompt.loadError', { ns: 'datasetSettings' }))
      })
  }, [t])

  const handleSavePiiMode = useCallback(() => {
    setPiiSaving(true)
    savePiIDetectionMode({
      code_type: 'piimodeselect',
      code_name: piiDetectionMode,
    })
      .then(() => {
        toast.success(t('form.piiDetectionMode.saveSuccess', { ns: 'datasetSettings' }))
      })
      .catch(() => {
        toast.error(t('form.piiDetectionMode.saveError', { ns: 'datasetSettings' }))
      })
      .finally(() => {
        setPiiSaving(false)
      })
  }, [piiDetectionMode, t])

  const handleToggleImageDetection = useCallback((enabled: boolean) => {
    setImageDetectionEnabled(enabled)
    setImageSaving(true)
    savePiIDetectionMode({
      code_type: 'imgdetect',
      code_name: enabled ? 'true' : 'false',
    })
      .then(() => {
        toast.success(t('form.imageDetection.saveSuccess', { ns: 'datasetSettings' }))
      })
      .catch(() => {
        setImageDetectionEnabled(!enabled) // rollback
        toast.error(t('form.imageDetection.saveError', { ns: 'datasetSettings' }))
      })
      .finally(() => {
        setImageSaving(false)
      })
  }, [t])

  const handleSaveVlOpts = useCallback(() => {
    setVlOptsSaving(true)
    const payload = JSON.stringify({
      temperature: vlOpts.temperature,
      top_p: vlOpts.top_p,
      seed: vlOpts.seed,
      num_ctx: vlOpts.num_ctx,
    })
    savePiIDetectionMode({
      code_type: VL_OPTS_CODE_TYPE,
      code_name: payload,
    })
      .then(() => {
        toast.success('VL 模型参数已保存')
      })
      .catch(() => {
        toast.error('VL 模型参数保存失败')
      })
      .finally(() => {
        setVlOptsSaving(false)
      })
  }, [vlOpts])

  const handleResetVlOpts = useCallback(() => {
    setVlOpts({ ...DEFAULT_VL_OPTS })
  }, [])

  const handleResetVlPrompt = useCallback(() => {
    setVlPrompt(vlPromptDefault)
  }, [vlPromptDefault])

  const handleSaveVlPrompt = useCallback(() => {
    if (!vlPrompt.trim()) {
      toast.error(t('form.vlPrompt.required', { ns: 'datasetSettings' }))
      return
    }
    setVlPromptSaving(true)
    saveVlPrompt(vlPrompt)
      .then(() => {
        setVlPromptCustomized(true)
        toast.success(t('form.vlPrompt.saveSuccess', { ns: 'datasetSettings' }))
      })
      .catch(() => {
        toast.error(t('form.vlPrompt.saveError', { ns: 'datasetSettings' }))
      })
      .finally(() => {
        setVlPromptSaving(false)
      })
  }, [vlPrompt, t])

  const handleResetMpPrompt = useCallback(() => {
    setMpPrompt(mpPromptDefault)
  }, [mpPromptDefault])

  const handleSaveMpPrompt = useCallback(() => {
    if (!mpPrompt.trim()) {
      toast.error(t('form.mpPrompt.required', { ns: 'datasetSettings' }))
      return
    }
    const missing = MP_PROMPT_PLACEHOLDERS.filter(ph => !mpPrompt.includes(ph))
    if (missing.length > 0) {
      toast.error(t('form.mpPrompt.placeholderMissing', { ns: 'datasetSettings' }))
      return
    }
    setMpPromptSaving(true)
    saveMemprivacyPrompt(mpPrompt)
      .then(() => {
        setMpPromptCustomized(true)
        toast.success(t('form.mpPrompt.saveSuccess', { ns: 'datasetSettings' }))
      })
      .catch(() => {
        toast.error(t('form.mpPrompt.saveError', { ns: 'datasetSettings' }))
      })
      .finally(() => {
        setMpPromptSaving(false)
      })
  }, [mpPrompt, t])

  return (
    <>
      {/* Model Parameters Group Card */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-shield-check-line size-4 shrink-0 text-text-secondary" />
        {t('form.modelParams.title', { ns: 'datasetSettings' })}
      </div>
      <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
        {/* PII Detection Mode */}
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.piiDetectionMode.title', { ns: 'datasetSettings' })}
            </div>
            <div className="mt-2">
              <button
                type="button"
                onClick={handleSavePiiMode}
                disabled={piiSaving}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {t('form.piiDetectionMode.save', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
          <div className="grow">
            <RadioGroup value={piiDetectionMode} onValueChange={setPiiDetectionMode} className="flex w-full flex-col gap-y-3">
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="1" />
                  <span className="text-sm">{t('form.piiDetectionMode.raner', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.piiDetectionMode.ranerDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="2" />
                  <span className="text-sm">{t('form.piiDetectionMode.memprivacy', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.piiDetectionMode.memprivacyDesc', { ns: 'datasetSettings' })}
                  {t('form.piiDetectionMode.detailTipBefore', { ns: 'datasetSettings' })}
                  <button
                    type="button"
                    className="cursor-pointer border-none bg-transparent p-0 text-left text-xs text-text-accent focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setShowAccountSettingModal({ payload: ACCOUNT_SETTING_TAB.PROVIDER })
                    }}
                  >
                    {t('form.piiDetectionMode.providerSettingsLink', { ns: 'datasetSettings' })}
                  </button>
                  {t('form.piiDetectionMode.referenceLinkBefore', { ns: 'datasetSettings' })}
                  <button
                    type="button"
                    className="cursor-pointer border-none bg-transparent p-0 text-left text-xs text-text-accent focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      router.push('/model-reference')
                    }}
                  >
                    {t('form.piiDetectionMode.referenceLink', { ns: 'datasetSettings' })}
                  </button>
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="3" />
                  <span className="text-sm">{t('form.piiDetectionMode.memprivacy17b', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.piiDetectionMode.memprivacy17bDesc', { ns: 'datasetSettings' })}
                  {t('form.piiDetectionMode.detailTipBefore', { ns: 'datasetSettings' })}
                  <button
                    type="button"
                    className="cursor-pointer border-none bg-transparent p-0 text-left text-xs text-text-accent focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setShowAccountSettingModal({ payload: ACCOUNT_SETTING_TAB.PROVIDER })
                    }}
                  >
                    {t('form.piiDetectionMode.providerSettingsLink', { ns: 'datasetSettings' })}
                  </button>
                  {t('form.piiDetectionMode.referenceLinkBefore', { ns: 'datasetSettings' })}
                  <button
                    type="button"
                    className="cursor-pointer border-none bg-transparent p-0 text-left text-xs text-text-accent focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      router.push('/model-reference')
                    }}
                  >
                    {t('form.piiDetectionMode.referenceLink', { ns: 'datasetSettings' })}
                  </button>
                </span>
              </label>
            </RadioGroup>
          </div>
        </div>

        {/* Discriminative Pre-trained Language Model (RaNER NER) */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.ranerModel.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <Input
              value={ranerModelPath}
              disabled
              readOnly
              placeholder={t('form.ranerModel.placeholder', { ns: 'datasetSettings' })}
              className="w-full font-mono text-xs"
            />
          </div>
        </div>

        {/* Sensitive Regex Rules (inside the PII model params card) */}
        <div className="mt-4">
          <SensitiveRegexRulesSection />
        </div>

        {/* MemPrivacy detection prompt editor (shared by PII modes 2/3, backed by prompts/detect.txt) */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.mpPrompt.title', { ns: 'datasetSettings' })}
            </div>
            <div className="mt-1 text-xs leading-4 text-text-tertiary">
              {t('form.mpPrompt.description', { ns: 'datasetSettings' })}
              <div className="mt-1">
                {mpPromptCustomized
                  ? t('form.mpPrompt.customized', { ns: 'datasetSettings' })
                  : t('form.mpPrompt.usingDefault', { ns: 'datasetSettings' })}
              </div>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={handleSaveMpPrompt}
                disabled={mpPromptSaving}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {mpPromptSaving ? '保存中...' : t('form.mpPrompt.save', { ns: 'datasetSettings' })}
              </button>
              <button
                type="button"
                onClick={handleResetMpPrompt}
                className="rounded-md border border-divider-deep bg-transparent px-3 py-1 text-xs font-medium text-text-secondary hover:bg-components-input-bg-hover"
              >
                {t('form.mpPrompt.reset', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
          <div className="grow">
            <Textarea
              aria-label={t('form.mpPrompt.title', { ns: 'datasetSettings' })}
              className="h-40 resize-y font-mono text-xs"
              value={mpPrompt}
              onValueChange={value => setMpPrompt(value)}
            />
          </div>
        </div>
      </div>

      {/* Image Model Parameters Group Card */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-image-2-line size-4 shrink-0 text-text-secondary" />
        {t('form.imageModelParams.title', { ns: 'datasetSettings' })}
      </div>
      <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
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
              onCheckedChange={handleToggleImageDetection}
              disabled={imageSaving}
            />
            <span className="text-xs text-text-tertiary">
              {t('form.imageDetection.desc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* VL model options (directly expanded) */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              VL 模型参数
            </div>
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={handleSaveVlOpts}
                disabled={vlOptsSaving}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {vlOptsSaving ? '保存中...' : '保存 VL 参数'}
              </button>
              <button
                type="button"
                onClick={handleResetVlOpts}
                className="rounded-md border border-divider-deep bg-transparent px-3 py-1 text-xs font-medium text-text-secondary hover:bg-components-input-bg-hover"
              >
                恢复默认
              </button>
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

        {/* Detection prompt editor (backed by prompts/detect.txt) */}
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
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={handleSaveVlPrompt}
                disabled={vlPromptSaving}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {vlPromptSaving ? '保存中...' : t('form.vlPrompt.save', { ns: 'datasetSettings' })}
              </button>
              <button
                type="button"
                onClick={handleResetVlPrompt}
                className="rounded-md border border-divider-deep bg-transparent px-3 py-1 text-xs font-medium text-text-secondary hover:bg-components-input-bg-hover"
              >
                {t('form.vlPrompt.reset', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
          <div className="grow">
            <Textarea
              aria-label={t('form.vlPrompt.title', { ns: 'datasetSettings' })}
              className="h-40 resize-y font-mono text-xs"
              value={vlPrompt}
              onValueChange={value => setVlPrompt(value)}
            />
          </div>
        </div>
      </div>
    </>
  )
}

export default SensitiveModelSection
