'use client'
import type { DefaultModel, Model } from '@/app/components/header/account-setting/model-provider-page/declarations'
import type { DataSet, SummaryIndexSetting as SummaryIndexSettingType } from '@/models/datasets'
import type { RetrievalConfig } from '@/types/app'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Divider from '@/app/components/base/divider'
import EconomicalRetrievalMethodConfig from '@/app/components/datasets/common/economical-retrieval-method-config'
import RetrievalMethodConfig from '@/app/components/datasets/common/retrieval-method-config'
import ModelSelector from '@/app/components/header/account-setting/model-provider-page/model-selector'
import { IS_CE_EDITION } from '@/config'
import { useDocLink } from '@/context/i18n'
import { ChunkingMode } from '@/models/datasets'
import { fetchCodeDictionary, savePiIDetectionMode } from '@/service/knowledge/ner'
import { IndexingType } from '../../../create/step-two'
import ChunkStructure from '../../chunk-structure'
import IndexMethod from '../../index-method'
import SummaryIndexSetting from '../../summary-index-setting'
import SensitiveRegexRulesSection from './sensitive-regex-rules-section'

const rowClass = 'flex gap-x-1'
const labelClass = 'flex items-center shrink-0 w-[180px] h-7 pt-1'

type IndexingSectionProps = {
  currentDataset: DataSet | undefined
  indexMethod: IndexingType | undefined
  setIndexMethod: (value: IndexingType | undefined) => void
  keywordNumber: number
  setKeywordNumber: (value: number) => void
  embeddingModel: DefaultModel
  setEmbeddingModel: (value: DefaultModel) => void
  embeddingModelList: Model[]
  retrievalConfig: RetrievalConfig
  setRetrievalConfig: (value: RetrievalConfig) => void
  summaryIndexSetting: SummaryIndexSettingType | undefined
  handleSummaryIndexSettingChange: (payload: SummaryIndexSettingType) => void
  showMultiModalTip: boolean
}

const IndexingSection = ({
  currentDataset,
  indexMethod,
  setIndexMethod,
  keywordNumber,
  setKeywordNumber,
  embeddingModel,
  setEmbeddingModel,
  embeddingModelList,
  retrievalConfig,
  setRetrievalConfig,
  summaryIndexSetting,
  handleSummaryIndexSettingChange,
  showMultiModalTip,
}: IndexingSectionProps) => {
  const { t } = useTranslation()
  const docLink = useDocLink()
  const [ranerModelPath, setRanerModelPath] = useState('')
  const [piiDetectionMode, setPiiDetectionMode] = useState('1')
  const [piiSaving, setPiiSaving] = useState(false)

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

  const isShowIndexMethod = currentDataset
    && currentDataset.doc_form !== ChunkingMode.parentChild
    && currentDataset.indexing_technique
    && indexMethod

  const showUpgradeWarning = currentDataset?.indexing_technique === IndexingType.ECONOMICAL
    && indexMethod === IndexingType.QUALIFIED

  const showSummaryIndexSetting = indexMethod === IndexingType.QUALIFIED
    && [ChunkingMode.text, ChunkingMode.parentChild].includes(currentDataset?.doc_form as ChunkingMode)
    && IS_CE_EDITION

  return (
    <>
      {/* Chunk Structure */}
      {!!currentDataset?.doc_form && (
        <>
          <Divider type="horizontal" className="my-1 h-px bg-divider-subtle" />
          <div className={rowClass}>
            <div className="flex w-[180px] shrink-0 flex-col">
              <div className="flex h-8 items-center system-sm-semibold text-text-secondary">
                {t('form.chunkStructure.title', { ns: 'datasetSettings' })}
              </div>
              <div className="body-xs-regular text-text-tertiary">
                <a
                  target="_blank"
                  rel="noopener noreferrer"
                  href={docLink('/use-dify/knowledge/create-knowledge/chunking-and-cleaning-text')}
                  className="text-text-accent"
                >
                  {t('form.chunkStructure.learnMore', { ns: 'datasetSettings' })}
                </a>
                {t('form.chunkStructure.description', { ns: 'datasetSettings' })}
              </div>
            </div>
            <div className="grow">
              <ChunkStructure chunkStructure={currentDataset?.doc_form} />
            </div>
          </div>
        </>
      )}

      {!!(isShowIndexMethod || indexMethod === 'high_quality') && (
        <Divider type="horizontal" className="my-1 h-px bg-divider-subtle" />
      )}

      {/* Index Method */}
      {!!isShowIndexMethod && (
        <div className={rowClass}>
          <div className={labelClass}>
            <div className="system-sm-semibold text-text-secondary">{t('form.indexMethod', { ns: 'datasetSettings' })}</div>
          </div>
          <div className="grow">
            <IndexMethod
              value={indexMethod!}
              disabled={!currentDataset?.embedding_available}
              onChange={setIndexMethod}
              currentValue={currentDataset.indexing_technique}
              keywordNumber={keywordNumber}
              onKeywordNumberChange={setKeywordNumber}
            />
            {showUpgradeWarning && (
              <div className="relative mt-2 flex h-10 items-center gap-x-0.5 overflow-hidden rounded-xl border-[0.5px] border-components-panel-border bg-components-panel-bg-blur px-2 shadow-xs shadow-shadow-shadow-3">
                <div className="absolute top-0 left-0 flex size-full items-center bg-toast-warning-bg opacity-40" />
                <div className="p-1">
                  <i className="i-ri-alert-fill size-4 text-text-warning-secondary" />
                </div>
                <span className="system-xs-medium text-text-primary">
                  {t('form.upgradeHighQualityTip', { ns: 'datasetSettings' })}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* PII Detection Mode */}
      <div className={rowClass}>
        <div className="flex w-[180px] shrink-0 flex-col">
          <div className="flex h-7 items-center pt-1 system-sm-semibold text-text-secondary">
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
          <RadioGroup value={piiDetectionMode} onValueChange={setPiiDetectionMode}>
            <label className="flex cursor-pointer items-center gap-1.5">
              <Radio value="1" />
              <span className="text-sm">{t('form.piiDetectionMode.raner', { ns: 'datasetSettings' })}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <Radio value="2" />
              <span className="text-sm">{t('form.piiDetectionMode.memprivacy', { ns: 'datasetSettings' })}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <Radio value="3" />
              <span className="text-sm">{t('form.piiDetectionMode.memprivacy17b', { ns: 'datasetSettings' })}</span>
            </label>
          </RadioGroup>
        </div>
      </div>

      {/* Embedding Model */}
      {indexMethod === IndexingType.QUALIFIED && (
        <div className={rowClass}>
          <div className={labelClass}>
            <div className="system-sm-semibold text-text-secondary">
              {t('form.embeddingModel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <ModelSelector
              defaultModel={embeddingModel}
              modelList={embeddingModelList}
              onSelect={setEmbeddingModel}
            />
          </div>
        </div>
      )}

      {/* Discriminative Pre-trained Language Model (RaNER NER) */}
      <div className={rowClass}>
        <div className="flex w-[180px] shrink-0 flex-col">
          <div className="flex h-7 items-center pt-1 system-sm-semibold text-text-secondary">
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

      {/* Sensitive Regex Rules */}
      <SensitiveRegexRulesSection />

      {/* Summary Index Setting */}
      {showSummaryIndexSetting && (
        <>
          <Divider type="horizontal" className="my-1 h-px bg-divider-subtle" />
          <SummaryIndexSetting
            entry="dataset-settings"
            summaryIndexSetting={summaryIndexSetting}
            onSummaryIndexSettingChange={handleSummaryIndexSettingChange}
          />
        </>
      )}

      {/* Retrieval Method Config */}
      {indexMethod && currentDataset?.provider !== 'external' && (
        <>
          <Divider type="horizontal" className="my-1 h-px bg-divider-subtle" />
          <div className={rowClass}>
            <div className={labelClass}>
              <div className="flex w-[180px] shrink-0 flex-col">
                <div className="flex h-7 items-center pt-1 system-sm-semibold text-text-secondary">
                  {t('form.retrievalSetting.title', { ns: 'datasetSettings' })}
                </div>
                <div className="body-xs-regular text-text-tertiary">
                  <a
                    target="_blank"
                    rel="noopener noreferrer"
                    href={docLink('/use-dify/knowledge/create-knowledge/setting-indexing-methods')}
                    className="text-text-accent"
                  >
                    {t('form.retrievalSetting.learnMore', { ns: 'datasetSettings' })}
                  </a>
                  {t('form.retrievalSetting.description', { ns: 'datasetSettings' })}
                </div>
              </div>
            </div>
            <div className="grow">
              {indexMethod === IndexingType.QUALIFIED
                ? (
                    <RetrievalMethodConfig
                      value={retrievalConfig}
                      onChange={setRetrievalConfig}
                      showMultiModalTip={showMultiModalTip}
                    />
                  )
                : (
                    <EconomicalRetrievalMethodConfig
                      value={retrievalConfig}
                      onChange={setRetrievalConfig}
                    />
                  )}
            </div>
          </div>
        </>
      )}
    </>
  )
}

export default IndexingSection
