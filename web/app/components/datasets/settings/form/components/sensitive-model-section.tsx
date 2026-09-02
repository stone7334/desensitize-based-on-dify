'use client'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ACCOUNT_SETTING_TAB } from '@/app/components/header/account-setting/constants'
import { useModalContext } from '@/context/modal-context'
import { useRouter } from '@/next/navigation'
import { fetchCodeDictionary, savePiIDetectionMode } from '@/service/knowledge/ner'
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
  const [vlOptsOpen, setVlOptsOpen] = useState(false)
  const [vlOpts, setVlOpts] = useState<VLOptsForm>({ ...DEFAULT_VL_OPTS })
  const [vlOptsSaving, setVlOptsSaving] = useState(false)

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

        {/* Image sensitive-info detection toggle */}
        <div className={`${rowClass} mt-4`}>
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

        {/* VL model options (collapsible) */}
        <div className="mt-4">
          <button
            type="button"
            onClick={() => setVlOptsOpen(v => !v)}
            className="flex items-center gap-1 system-xs-medium text-text-accent hover:underline"
          >
            <span
              className={cn(
                'i-ri-arrow-down-s-line size-3.5 transition-transform',
                !vlOptsOpen && '-rotate-90',
              )}
            />
            VL 模型参数（高级）
          </button>
          {vlOptsOpen && (
            <div className="mt-2 rounded-lg border border-divider-subtle bg-components-input-bg-normal p-3">
              <div className="grid grid-cols-2 gap-x-6 gap-y-3">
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
                  <span className="text-[11px] text-text-tertiary">采样温度，0=贪心解码</span>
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
                  <span className="text-[11px] text-text-tertiary">nucleus 截断</span>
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
                  <span className="text-[11px] text-text-tertiary">随机种子，固定可复现</span>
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
                  <span className="text-[11px] text-text-tertiary">上下文窗口大小</span>
                </div>
              </div>
              <div className="mt-3 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleResetVlOpts}
                  className="rounded-md border border-divider-deep bg-transparent px-3 py-1 text-xs font-medium text-text-secondary hover:bg-components-input-bg-hover"
                >
                  恢复默认
                </button>
                <button
                  type="button"
                  onClick={handleSaveVlOpts}
                  disabled={vlOptsSaving}
                  className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
                >
                  {vlOptsSaving ? '保存中...' : '保存 VL 参数'}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Sensitive Regex Rules (inside the PII model params card) */}
        <div className="mt-4">
          <SensitiveRegexRulesSection />
        </div>
      </div>
    </>
  )
}

export default SensitiveModelSection
