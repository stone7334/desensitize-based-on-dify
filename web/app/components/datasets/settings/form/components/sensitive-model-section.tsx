'use client'
import type { DirectoryEntry, OllamaDetectionModel, OpenAICompatibleDetectionModel, RanerModelItem } from '@/service/knowledge/ner'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useState } from 'react'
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
  fetchOllamaTimeout,
  fetchOpenAICompatibleDetectionModels,
  fetchRanerModels,
  saveOllamaTimeout,
  savePiIDetectionMode,
  saveRanerModels,
} from '@/service/knowledge/ner'
import SensitiveRegexRulesSection from './sensitive-regex-rules-section'

const rowClass = 'flex gap-x-1'

// RaNER slots share the backend mode "1"; prefix the slot key so each of the
// three model directories can be an independent radio value.
const RANER_MODE_PREFIX = 'raner:'

function isRanerModeValue(value: string): boolean {
  return value.startsWith(RANER_MODE_PREFIX)
}

type DirectoryPickerState = {
  targetKey: string
  current: string
  parent: string | null
  directories: DirectoryEntry[]
  loading: boolean
  error: string
}

const SensitiveModelSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()
  const { setShowAccountSettingModal } = useModalContext()
  const [ranerModels, setRanerModels] = useState<RanerModelItem[]>([])
  const [ranerSelected, setRanerSelected] = useState('01')
  const [ranerLoading, setRanerLoading] = useState(true)
  const [dirPicker, setDirPicker] = useState<DirectoryPickerState | null>(null)
  const [piiDetectionMode, setPiiDetectionMode] = useState('1')
  const [piiSaving, setPiiSaving] = useState(false)
  const [openAIModels, setOpenAIModels] = useState<OpenAICompatibleDetectionModel[]>([])
  const [openAIModelsLoading, setOpenAIModelsLoading] = useState(true)
  const [ollamaModels, setOllamaModels] = useState<OllamaDetectionModel[]>([])
  const [ollamaModelsLoading, setOllamaModelsLoading] = useState(true)
  const [ollamaTimeout, setOllamaTimeout] = useState('300')
  const [ollamaTimeoutMin, setOllamaTimeoutMin] = useState(30)
  const [ollamaTimeoutMax, setOllamaTimeoutMax] = useState(3600)
  const [ollamaTimeoutLoading, setOllamaTimeoutLoading] = useState(true)
  const [ollamaTimeoutSaving, setOllamaTimeoutSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetchRanerModels()
      .then((res) => {
        if (cancelled)
          return
        setRanerModels(res.models)
        setRanerSelected(res.selected)
      })
      .catch(() => {
        if (!cancelled)
          setRanerModels([])
      })
      .finally(() => {
        if (!cancelled)
          setRanerLoading(false)
      })
    return () => {
      cancelled = true
    }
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
    let cancelled = false
    fetchOpenAICompatibleDetectionModels()
      .then((models) => {
        if (!cancelled)
          setOpenAIModels(models)
      })
      .catch(() => {
        if (!cancelled)
          setOpenAIModels([])
      })
      .finally(() => {
        if (!cancelled)
          setOpenAIModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    fetchOllamaDetectionModels()
      .then((models) => {
        if (!cancelled)
          setOllamaModels(models)
      })
      .catch(() => {
        if (!cancelled)
          setOllamaModels([])
      })
      .finally(() => {
        if (!cancelled)
          setOllamaModelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    fetchOllamaTimeout()
      .then((res) => {
        if (cancelled)
          return
        setOllamaTimeout(String(res.timeout))
        setOllamaTimeoutMin(res.min)
        setOllamaTimeoutMax(res.max)
      })
      .catch(() => {
        // 读取失败保留默认值，页面仍可编辑
      })
      .finally(() => {
        if (!cancelled)
          setOllamaTimeoutLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleSaveOllamaTimeout = useCallback(async () => {
    if (!guardButton('text.save_ollama_timeout'))
      return
    const value = Number(ollamaTimeout)
    if (!Number.isInteger(value) || value < ollamaTimeoutMin || value > ollamaTimeoutMax) {
      toast.error(t('form.ollamaTimeout.invalid', {
        ns: 'datasetSettings',
        min: ollamaTimeoutMin,
        max: ollamaTimeoutMax,
      }))
      return
    }
    setOllamaTimeoutSaving(true)
    try {
      const res = await saveOllamaTimeout(value)
      setOllamaTimeout(String(res.timeout))
      toast.success(t('form.ollamaTimeout.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch (e) {
      toast.error((e as Error).message || t('form.ollamaTimeout.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setOllamaTimeoutSaving(false)
    }
  }, [guardButton, ollamaTimeout, ollamaTimeoutMin, ollamaTimeoutMax, t])

  // Legacy saved values ("2"/"3") map onto the equivalent Ollama model so the
  // correct radio is preselected without rewriting the stored value. The
  // backend keeps supporting "2"/"3" until the admin saves a new selection.
  const ollamaProvider = ollamaModels[0]?.provider
  const legacyOllamaModelByMode: Record<string, string> = {
    2: 'MemPrivacy-4B-RL',
    3: 'MemPrivacy-1.7B-RL',
  }
  const legacyOllamaModel = legacyOllamaModelByMode[piiDetectionMode]
  // Mode "1" is split into three RaNER slots in the UI; the slot key is
  // appended to keep each radio value unique while still saving mode "1".
  const selectedModeValue = piiDetectionMode === '1'
    ? `${RANER_MODE_PREFIX}${ranerSelected}`
    : legacyOllamaModel && ollamaProvider
      ? buildOllamaMode(ollamaProvider, legacyOllamaModel)
      : piiDetectionMode

  const handleModeChange = useCallback((value: string) => {
    if (isRanerModeValue(value)) {
      setPiiDetectionMode('1')
      setRanerSelected(value.slice(RANER_MODE_PREFIX.length))
      return
    }
    setPiiDetectionMode(value)
  }, [])

  // One save writes both the detection mode and the three RaNER slot paths.
  const handleSavePiiMode = useCallback(async () => {
    if (!guardButton('text.save_detection_model'))
      return
    const ranerActive = piiDetectionMode === '1'
    const selectedRanerModel = ranerModels.find(item => item.key === ranerSelected)
    if (ranerActive && !selectedRanerModel?.path) {
      toast.error(t('form.ranerModel.loadError', { ns: 'datasetSettings' }))
      return
    }
    if (ranerActive && !selectedRanerModel?.exists) {
      toast.error(t('form.ranerModel.dirMissing', { ns: 'datasetSettings' }))
      return
    }
    setPiiSaving(true)
    try {
      await savePiIDetectionMode({
        code_type: 'piimodeselect',
        code_name: piiDetectionMode,
      })
      if (ranerModels.length > 0) {
        const res = await saveRanerModels({
          models: ranerModels.map(({ key, label, path }) => ({ key, label, path })),
          selected: ranerSelected,
        })
        setRanerModels(res.models)
        setRanerSelected(res.selected)
      }
      toast.success(t('form.piiDetectionMode.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch (e) {
      toast.error((e as Error).message || t('form.piiDetectionMode.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setPiiSaving(false)
    }
  }, [guardButton, piiDetectionMode, ranerModels, ranerSelected, t])

  const loadDirectories = useCallback((targetKey: string, path: string) => {
    setDirPicker({
      targetKey,
      current: path,
      parent: null,
      directories: [],
      loading: true,
      error: '',
    })
    browseDirectories(path)
      .then((res) => {
        setDirPicker(prev => prev && prev.targetKey === targetKey
          ? {
              ...prev,
              current: res.current,
              parent: res.parent,
              directories: res.directories,
              loading: false,
              error: '',
            }
          : prev)
      })
      .catch((e) => {
        setDirPicker(prev => prev && prev.targetKey === targetKey
          ? {
              ...prev,
              loading: false,
              error: (e as Error).message || t('form.ranerModel.pickerError', { ns: 'datasetSettings' }),
            }
          : prev)
      })
  }, [t])

  const handleChooseDirectory = useCallback(() => {
    if (!dirPicker || !dirPicker.current)
      return
    const { targetKey, current } = dirPicker
    setRanerModels(prev => prev.map(item => item.key === targetKey
      ? { ...item, path: current, exists: true }
      : item))
    setDirPicker(null)
  }, [dirPicker])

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
            <RadioGroup value={selectedModeValue} onValueChange={handleModeChange} className="flex w-full flex-col gap-y-3">
              {ranerLoading && (
                <div className="flex w-full flex-col gap-y-2">
                  <SkeletonRectangle className="h-4 w-4 rounded opacity-20" />
                  <SkeletonRectangle className="h-3 w-56 rounded opacity-20" />
                  <SkeletonRectangle className="h-3 w-72 rounded opacity-20" />
                </div>
              )}
              {!ranerLoading && ranerModels.length === 0 && (
                <div className="text-xs text-text-tertiary">
                  {t('form.ranerModel.loadError', { ns: 'datasetSettings' })}
                </div>
              )}
              {!ranerLoading && ranerModels.map(item => (
                <div
                  key={item.key}
                  className="flex w-full flex-col gap-1"
                >
                  <label className="flex w-full cursor-pointer items-center gap-1.5">
                    <Radio value={`${RANER_MODE_PREFIX}${item.key}`} />
                    <span className="text-sm">
                      {t('form.piiDetectionMode.ranerOption', { ns: 'datasetSettings', label: item.label })}
                    </span>
                  </label>
                  <div className="flex items-center gap-x-2 pl-[22px]">
                    <Input
                      value={item.path}
                      title={item.path}
                      onChange={e => setRanerModels(prev => prev.map(model => model.key === item.key ? { ...model, path: e.target.value, exists: true } : model))}
                      className="grow font-mono text-xs"
                    />
                    {!item.exists && (
                      <span className="shrink-0 text-xs text-text-warning">
                        {t('form.ranerModel.dirMissing', { ns: 'datasetSettings' })}
                      </span>
                    )}
                    <button
                      type="button"
                      title={t('form.ranerModel.selectDirectory', { ns: 'datasetSettings' })}
                      onClick={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        loadDirectories(item.key, item.path)
                      }}
                      className="h-8 w-8 shrink-0 rounded-md border-[0.5px] border-divider-deep bg-components-panel-bg text-sm text-text-secondary hover:bg-state-base-hover"
                    >
                      …
                    </button>
                  </div>
                </div>
              ))}
              {!ranerLoading && ranerModels.length > 0 && (
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.piiDetectionMode.ranerDesc', { ns: 'datasetSettings' })}
                </span>
              )}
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
                    return (
                      <label
                        key={value}
                        className={`flex w-full flex-col gap-0.5 ${isLlm ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Radio value={value} disabled={!isLlm} />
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
              {openAIModels.length > 0 && (
                <div className="mt-1 flex w-full flex-col gap-y-3 border-t border-dashed border-text-quaternary pt-3">
                  <span className="text-xs text-text-tertiary">
                    {t('form.piiDetectionMode.openaiCompatTitle', { ns: 'datasetSettings' })}
                  </span>
                  {openAIModels.map((item) => {
                    const value = buildOpenAICompatibleMode(item.provider, item.model)
                    return (
                      <label key={value} className="flex w-full cursor-pointer flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <Radio value={value} />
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
              {openAIModelsLoading && (
                <div className="mt-1 flex w-full flex-col gap-y-2">
                  <SkeletonRectangle className="h-4 w-4 rounded opacity-20" />
                  <SkeletonRectangle className="h-3 w-64 rounded opacity-20" />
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
      </div>

      {/* Ollama request timeout — own card */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-time-line size-4 shrink-0 text-text-secondary" />
        {t('form.ollamaTimeout.title', { ns: 'datasetSettings' })}
      </div>
      <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="pt-1 body-xs-regular text-text-tertiary">
              {t('form.ollamaTimeout.description', {
                ns: 'datasetSettings',
                min: ollamaTimeoutMin,
                max: ollamaTimeoutMax,
              })}
            </div>
            <div className="mt-2">
              <button
                type="button"
                onClick={handleSaveOllamaTimeout}
                disabled={ollamaTimeoutLoading || ollamaTimeoutSaving}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {ollamaTimeoutSaving
                  ? t('form.ollamaTimeout.saving', { ns: 'datasetSettings' })
                  : t('form.ollamaTimeout.save', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-x-2">
              <Input
                type="number"
                min={ollamaTimeoutMin}
                max={ollamaTimeoutMax}
                step={1}
                value={ollamaTimeout}
                disabled={ollamaTimeoutLoading || ollamaTimeoutSaving}
                onChange={e => setOllamaTimeout(e.target.value)}
                className="w-[120px]"
              />
              <span className="text-xs text-text-tertiary">
                {t('form.ollamaTimeout.unit', { ns: 'datasetSettings' })}
              </span>
            </div>
            <div className="mt-1 text-xs text-text-tertiary">
              {t('form.ollamaTimeout.restartHint', { ns: 'datasetSettings' })
                .split(/(需重启插件服务（plugin_daemon）后生效。|Restart the plugin service \(plugin_daemon\) to apply it;)/g)
                .map((part, index) => (index % 2 === 1
                  ? <span key={part} className="text-red-600">{part}</span>
                  : part))}
            </div>
          </div>
        </div>
      </div>

      {/* Sensitive Regex Rules — own card */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-file-list-3-line size-4 shrink-0 text-text-secondary" />
        {t('form.sensitiveRegexRules.title', { ns: 'datasetSettings' })}
      </div>
      <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
        <SensitiveRegexRulesSection />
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
            {t('form.ranerModel.pickerTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          <div className="px-5 py-4">
            <div className="flex items-center gap-x-2">
              <button
                type="button"
                disabled={!dirPicker?.parent}
                onClick={() => dirPicker && loadDirectories(dirPicker.targetKey, dirPicker.parent ?? '')}
                className="shrink-0 rounded-md border-[0.5px] border-divider-deep px-2 py-1 text-xs text-text-secondary hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('form.ranerModel.pickerUp', { ns: 'datasetSettings' })}
              </button>
              <span
                className="truncate font-mono text-xs text-text-tertiary"
                title={dirPicker?.current || ''}
              >
                {dirPicker?.current || t('form.ranerModel.pickerDrives', { ns: 'datasetSettings' })}
              </span>
            </div>
            <div className="mt-2 h-[320px] overflow-y-auto rounded-lg border border-divider-deep">
              {dirPicker?.loading && (
                <div className="p-4 text-xs text-text-tertiary">
                  {t('form.ranerModel.pickerLoading', { ns: 'datasetSettings' })}
                </div>
              )}
              {!dirPicker?.loading && dirPicker?.error && (
                <div className="p-4 text-xs text-text-warning">{dirPicker.error}</div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.length === 0 && (
                <div className="p-4 text-xs text-text-tertiary">
                  {t('form.ranerModel.pickerEmpty', { ns: 'datasetSettings' })}
                </div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.map(entry => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => dirPicker && loadDirectories(dirPicker.targetKey, entry.path)}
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
                {t('form.ranerModel.cancel', { ns: 'datasetSettings' })}
              </button>
              <button
                type="button"
                disabled={!dirPicker?.current || dirPicker?.loading}
                onClick={handleChooseDirectory}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {t('form.ranerModel.pickerChoose', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

export default SensitiveModelSection
