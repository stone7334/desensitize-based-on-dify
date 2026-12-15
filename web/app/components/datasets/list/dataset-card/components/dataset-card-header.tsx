import type { DataSet } from '@/models/datasets'
import type { FetchMpScopeResponse } from '@/service/knowledge/ner'
import { cn } from '@langgenius/dify-ui/cn'
import { useQuery } from '@tanstack/react-query'
import * as React from 'react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import AppIcon from '@/app/components/base/app-icon'
import { useDetectionModeLabel } from '@/app/components/datasets/hooks/use-detection-mode-label'
import { useFormatTimeFromNow } from '@/hooks/use-format-time-from-now'
import { useKnowledge } from '@/hooks/use-knowledge'
import { DOC_FORM_ICON_WITH_BG, DOC_FORM_TEXT } from '@/models/datasets'
import { fetchCurrentPiiMode, fetchMemprivacyScope, ollamaModeModel, openAICompatibleModeModel } from '@/service/knowledge/ner'

const EXTERNAL_PROVIDER = 'external'

// 检测模式编码与设置页单选项文案的对应关系（'1' 正则+RANER / '2' MemPrivacy-4B / '3' MemPrivacy-1.7B）
const PII_MODE_LABEL_KEY_MAP: Record<string, string> = {
  1: 'form.piiDetectionMode.raner',
  2: 'form.piiDetectionMode.memprivacy',
  3: 'form.piiDetectionMode.memprivacy17b',
}

// 敏感检测范围汇总：口径与设置页一致——总数/已选数均排除 ui_disabled（已停用）项
type PiiScopeSummary = {
  checkedCount: number
  total: number
}

const selectScopeSummary = (res: FetchMpScopeResponse): PiiScopeSummary => {
  const selectableTypes = (res.types ?? []).filter(item => !item.ui_disabled)
  return {
    total: selectableTypes.length,
    checkedCount: selectableTypes.filter(item => item.enabled).length,
  }
}

type DatasetCardHeaderProps = {
  dataset: DataSet
}

// DocModeInfo component - placed before usage
type DocModeInfoProps = {
  dataset: DataSet
  isExternalProvider: boolean
  isShowDocModeInfo: boolean
}

const DocModeInfo = ({
  dataset,
  isExternalProvider,
  isShowDocModeInfo,
}: DocModeInfoProps) => {
  const { t } = useTranslation()
  const { formatIndexingTechnique } = useKnowledge()
  // 外部库 / 不展示分段信息的卡片无需拉取检测设置（hooks 仍须无条件调用，用 enabled 门控请求）
  const enablePiiQueries = !isExternalProvider && isShowDocModeInfo
  const { data: piiMode } = useQuery({
    queryKey: ['ner', 'pii-detection-mode'],
    queryFn: fetchCurrentPiiMode,
    staleTime: 60_000,
    enabled: enablePiiQueries,
  })
  const piiModeLabelKey = piiMode ? PII_MODE_LABEL_KEY_MAP[piiMode] : ''
  const formatModeLabel = useDetectionModeLabel()
  const piiModeLabel = piiMode
    ? formatModeLabel(
        piiMode,
        piiModeLabelKey
          ? t(piiModeLabelKey, { ns: 'datasetSettings' })
          : (openAICompatibleModeModel(piiMode) ?? ollamaModeModel(piiMode) ?? ''),
      )
    : ''
  const { data: piiScopeSummary } = useQuery({
    queryKey: ['ner', 'memprivacy-scope'],
    queryFn: fetchMemprivacyScope,
    select: selectScopeSummary,
    staleTime: 60_000,
    enabled: enablePiiQueries,
  })

  if (isExternalProvider) {
    return (
      <div className="flex items-center gap-x-3 system-2xs-medium-uppercase text-text-tertiary">
        <span>{t('externalKnowledgeBase', { ns: 'dataset' })}</span>
      </div>
    )
  }

  if (!isShowDocModeInfo)
    return null

  const techniqueText = dataset.indexing_technique
    ? formatIndexingTechnique(dataset.indexing_technique as 'economy' | 'high_quality')
    : ''
  const piiScopeSummaryText = piiScopeSummary
    ? t('datasetCard.piiScopeSummary', {
        ns: 'dataset',
        count: piiScopeSummary.checkedCount,
        total: piiScopeSummary.total,
      })
    : ''

  return (
    <div className="flex flex-col gap-y-0.5">
      <div className="flex items-center gap-x-1 system-2xs-medium-uppercase text-text-tertiary">
        <span className="shrink-0">
          {t('datasetCard.segmentModePrefix', { ns: 'dataset' })}
        </span>
        {!!dataset.doc_form && (
          <span
            className="max-w-full min-w-0 truncate"
            title={t(`chunkingMode.${DOC_FORM_TEXT[dataset.doc_form]}`, { ns: 'dataset' })}
          >
            {t(`chunkingMode.${DOC_FORM_TEXT[dataset.doc_form]}`, { ns: 'dataset' })}
          </span>
        )}
        {dataset.indexing_technique && techniqueText && (
          <span
            className="max-w-full min-w-0 truncate"
            title={techniqueText}
          >
            {techniqueText}
          </span>
        )}
        {dataset.is_multimodal && (
          <span
            className="max-w-full min-w-0 truncate"
            title={t('multimodal', { ns: 'dataset' })}
          >
            {t('multimodal', { ns: 'dataset' })}
          </span>
        )}
      </div>
      {!!piiModeLabel && (
        <div
          className="flex items-center gap-x-1 system-2xs-medium-uppercase text-text-tertiary"
          title={piiModeLabel}
        >
          <span className="shrink-0 normal-case">
            {t('datasetCard.piiModelPrefix', { ns: 'dataset' })}
          </span>
          <span className="max-w-full min-w-0 truncate">
            {piiModeLabel}
          </span>
        </div>
      )}
      {!!piiScopeSummaryText && (
        <div className="flex items-center system-2xs-medium-uppercase text-text-tertiary">
          <span
            className="max-w-full min-w-0 truncate"
            title={piiScopeSummaryText}
          >
            {piiScopeSummaryText}
          </span>
        </div>
      )}
    </div>
  )
}

// Main DatasetCardHeader component
const DatasetCardHeader = ({ dataset }: DatasetCardHeaderProps) => {
  const { t } = useTranslation()
  const { formatTimeFromNow } = useFormatTimeFromNow()

  const isExternalProvider = dataset.provider === EXTERNAL_PROVIDER

  const isShowChunkingModeIcon = dataset.doc_form && (dataset.runtime_mode !== 'rag_pipeline' || dataset.is_published)
  const isShowDocModeInfo = Boolean(
    dataset.doc_form
    && dataset.indexing_technique
    && dataset.retrieval_model_dict?.search_method
    && (dataset.runtime_mode !== 'rag_pipeline' || dataset.is_published),
  )

  const chunkingModeIcon = dataset.doc_form ? DOC_FORM_ICON_WITH_BG[dataset.doc_form] : React.Fragment
  const Icon = isExternalProvider ? DOC_FORM_ICON_WITH_BG.external : chunkingModeIcon

  const iconInfo = useMemo(() => dataset.icon_info || {
    icon: '📙',
    icon_type: 'emoji' as const,
    icon_background: '#FFF4ED',
    icon_url: '',
  }, [dataset.icon_info])

  const editTimeText = useMemo(
    () => `${t('segment.editedAt', { ns: 'datasetDocuments' })} ${formatTimeFromNow(dataset.updated_at * 1000)}`,
    [t, dataset.updated_at, formatTimeFromNow],
  )

  return (
    <div className={cn('flex items-center gap-x-3 px-4 pt-4 pb-2', !dataset.embedding_available && 'opacity-30')}>
      <div className="relative shrink-0">
        <AppIcon
          size="large"
          iconType={iconInfo.icon_type}
          icon={iconInfo.icon}
          background={iconInfo.icon_type === 'image' ? undefined : iconInfo.icon_background}
          imageUrl={iconInfo.icon_type === 'image' ? iconInfo.icon_url : undefined}
        />
        {(isShowChunkingModeIcon || isExternalProvider) && (
          <div className="absolute -right-1 -bottom-1 z-5">
            <Icon className="size-4" />
          </div>
        )}
      </div>
      <div className="flex grow flex-col gap-y-1 overflow-hidden py-px">
        <div
          className="truncate system-md-semibold text-text-secondary"
          title={dataset.name}
        >
          {dataset.name}
        </div>
        <div className="flex items-center gap-1 text-[10px] leading-[18px] font-medium text-text-tertiary">
          <div className="truncate" title={dataset.author_name}>{dataset.author_name}</div>
          <div>·</div>
          <div className="truncate" title={editTimeText}>{editTimeText}</div>
        </div>
        <DocModeInfo
          dataset={dataset}
          isExternalProvider={isExternalProvider}
          isShowDocModeInfo={isShowDocModeInfo}
        />
      </div>
    </div>
  )
}

export default React.memo(DatasetCardHeader)
