'use client'
import type { DefaultModel, Model } from '@/app/components/header/account-setting/model-provider-page/declarations'
import type { DataSet, SummaryIndexSetting as SummaryIndexSettingType } from '@/models/datasets'
import type { RetrievalConfig } from '@/types/app'
import { useTranslation } from 'react-i18next'
import EconomicalRetrievalMethodConfig from '@/app/components/datasets/common/economical-retrieval-method-config'
import RetrievalMethodConfig from '@/app/components/datasets/common/retrieval-method-config'
import ModelSelector from '@/app/components/header/account-setting/model-provider-page/model-selector'
import { IS_CE_EDITION } from '@/config'
import { useDocLink } from '@/context/i18n'
import { ChunkingMode } from '@/models/datasets'
import { IndexingType } from '../../../create/step-two'
import ChunkStructure from '../../chunk-structure'
import IndexMethod from '../../index-method'
import SummaryIndexSetting from '../../summary-index-setting'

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
      {/* Vector Model Parameters Group Card (only for Qualified mode) */}
      {indexMethod === IndexingType.QUALIFIED && (
        <>
          <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
            <i className="i-ri-braces-line size-4 shrink-0 text-text-secondary" />
            {t('form.vectorParams.title', { ns: 'datasetSettings' })}
          </div>
          <div className="-mt-1 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
            {/* Embedding Model */}
            <div className={rowClass}>
              <div className={labelClass}>
                <div className="system-sm-regular text-text-secondary">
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
          </div>
        </>
      )}

      {/* Chunk Settings Group Card */}
      {!!currentDataset?.doc_form && (
        <>
          <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
            <i className="i-ri-paragraph size-4 shrink-0 text-text-secondary" />
            {t('form.chunkParams.title', { ns: 'datasetSettings' })}
          </div>
          <div className="-mt-1 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
            <div className={rowClass}>
              <div className="flex w-[180px] shrink-0 flex-col">
                <div className="flex h-8 items-center system-sm-regular text-text-secondary">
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
          </div>
        </>
      )}

      {/* Index Settings Group Card */}
      {!!isShowIndexMethod && (
        <>
          <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
            <i className="i-ri-book-2-line size-4 shrink-0 text-text-secondary" />
            {t('form.indexParams.title', { ns: 'datasetSettings' })}
          </div>
          <div className="-mt-1 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
            <div className={rowClass}>
              <div className={labelClass}>
                <div className="system-sm-regular text-text-secondary">{t('form.indexMethod', { ns: 'datasetSettings' })}</div>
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
          </div>
        </>
      )}

      {/* Retrieval Method Config Group Card */}
      {indexMethod && indexMethod !== IndexingType.SEGMENT_ONLY && currentDataset?.provider !== 'external' && (
        <>
          <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
            <i className="i-ri-search-eye-line size-4 shrink-0 text-text-secondary" />
            {t('form.retrievalParams.title', { ns: 'datasetSettings' })}
          </div>
          <div className="-mt-1 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
            <div className={rowClass}>
              <div className={labelClass}>
                <div className="flex w-[180px] shrink-0 flex-col">
                  <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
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
          </div>
        </>
      )}

      {/* Other Params Group Card (Summary Auto Generation) */}
      {showSummaryIndexSetting && (
        <>
          <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
            <i className="i-ri-settings-3-line size-4 shrink-0 text-text-secondary" />
            {t('form.otherParams.title', { ns: 'datasetSettings' })}
          </div>
          <div className="-mt-1 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
            <SummaryIndexSetting
              entry="dataset-settings"
              summaryIndexSetting={summaryIndexSetting}
              onSummaryIndexSettingChange={handleSummaryIndexSettingChange}
            />
          </div>
        </>
      )}
    </>
  )
}

export default IndexingSection
