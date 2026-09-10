'use client'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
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
  saveMemprivacyPrompt,
  savePiIDetectionMode,
} from '@/service/knowledge/ner'
import SensitiveRegexRulesSection from './sensitive-regex-rules-section'

const rowClass = 'flex gap-x-1'

// MemPrivacy prompt placeholders that must survive edits (filled at runtime).
const MP_PROMPT_PLACEHOLDERS = ['{real_name}', '{input_dialogue_content}']

const SensitiveModelSection = () => {
  const { t } = useTranslation()
  const { setShowAccountSettingModal } = useModalContext()
  const router = useRouter()
  const [ranerModelPath, setRanerModelPath] = useState('')
  const [piiDetectionMode, setPiiDetectionMode] = useState('1')
  const [piiSaving, setPiiSaving] = useState(false)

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
                disabled
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {mpPromptSaving ? '保存中...' : t('form.mpPrompt.save', { ns: 'datasetSettings' })}
              </button>
              <button
                type="button"
                onClick={handleResetMpPrompt}
                disabled
                className="rounded-md border border-divider-deep bg-transparent px-3 py-1 text-xs font-medium text-text-secondary hover:bg-components-input-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('form.mpPrompt.reset', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
          <div className="grow">
            <Textarea
              aria-label={t('form.mpPrompt.title', { ns: 'datasetSettings' })}
              className="h-80 resize-y bg-components-input-bg-hover font-mono text-xs"
              value={mpPrompt}
              onValueChange={value => setMpPrompt(value)}
            />
          </div>
        </div>
      </div>
    </>
  )
}

export default SensitiveModelSection
