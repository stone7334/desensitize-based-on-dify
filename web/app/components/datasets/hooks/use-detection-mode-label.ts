'use client'

import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useProviderContext } from '@/context/provider-context'
import { useRenderI18nObject } from '@/hooks/use-i18n'
import { detectionModeProviderId, fetchRanerModels } from '@/service/knowledge/ner'

// Fallbacks mirror the bundled Ollama / OpenAI-API-compatible plugin labels.
const OLLAMA_FALLBACK = 'Ollama'
const OPENAI_COMPATIBLE_FALLBACK = 'OpenAI-API-compatible'

/**
 * Formats a detection-mode label for display.
 *
 * - Ollama / OpenAI-compatible modes are prefixed with the provider that serves
 *   the model, e.g. ``Ollama · MemPrivacy-4B-RL``. The provider label comes from
 *   the workspace provider settings; legacy modes "2"/"3" are served through
 *   Ollama (see api/internal/memprivacy/mode_utils.py).
 * - RaNER ("1") has three selectable model slots (base / large / 简历) that
 *   ``mode`` cannot distinguish. Callers pass the slot recorded on the row
 *   (``raner_model_key``) so the badge shows the model that was **actually
 *   used**. Rows without a recorded slot (历史数据) fall back to the generic
 *   title instead of the currently selected slot — otherwise every historical
 *   row would be silently relabelled whenever an admin switches models.
 */
export function useDetectionModeLabel() {
  const { t } = useTranslation()
  const { modelProviders } = useProviderContext()
  const renderI18nObject = useRenderI18nObject()

  const { data: ranerModels } = useQuery({
    queryKey: ['raner-detection-models'],
    queryFn: fetchRanerModels,
  })
  const ranerList = useMemo(() => ranerModels?.models ?? [], [ranerModels])
  const ranerGeneric = t('form.piiDetectionMode.raner', { ns: 'datasetSettings' })

  const providerLabel = useCallback((mode: string): string | null => {
    const providerId = detectionModeProviderId(mode)
    if (providerId) {
      const provider = modelProviders.find(item => item.provider === providerId)
      const label = provider ? renderI18nObject(provider.label) : ''
      if (label)
        return label
      return mode.startsWith('ol:') ? OLLAMA_FALLBACK : OPENAI_COMPATIBLE_FALLBACK
    }
    if (mode === '2' || mode === '3')
      return OLLAMA_FALLBACK
    return null
  }, [modelProviders, renderI18nObject])

  return useCallback((mode: string, modelLabel: string, ranerModelKey?: string | null) => {
    if (mode === '1') {
      const slot = ranerModelKey
        ? ranerList.find(item => item.key === ranerModelKey)
        : undefined
      // 与设置页单选项完全相同的 i18n 模板，保证徽标文案一致。
      return slot
        ? t('form.piiDetectionMode.ranerOption', { ns: 'datasetSettings', label: slot.label })
        : ranerGeneric
    }
    const provider = providerLabel(mode)
    return provider ? `${provider} · ${modelLabel}` : modelLabel
  }, [providerLabel, ranerList, ranerGeneric, t])
}
