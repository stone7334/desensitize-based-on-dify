'use client'

import { useQuery } from '@tanstack/react-query'
import { useCallback } from 'react'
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
 * - RaNER ("1") shows the title of the selected radio option on the settings
 *   page, e.g. ``正则+RANER模型（中文通用领域base）``, instead of a generic
 *   "RaNER+正则" label.
 */
export function useDetectionModeLabel() {
  const { t } = useTranslation()
  const { modelProviders } = useProviderContext()
  const renderI18nObject = useRenderI18nObject()

  const { data: ranerModels } = useQuery({
    queryKey: ['raner-detection-models'],
    queryFn: fetchRanerModels,
  })
  const ranerList = ranerModels?.models || []
  const selectedRaner = ranerList.find(item => item.key === ranerModels?.selected)
  // The settings page renders the same i18n template for the radio title, so
  // the badge stays identical to what the admin sees there.
  const ranerLabel = selectedRaner
    ? t('form.piiDetectionMode.ranerOption', { ns: 'datasetSettings', label: selectedRaner.label })
    : null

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

  return useCallback((mode: string, modelLabel: string) => {
    if (mode === '1' && ranerLabel)
      return ranerLabel
    const provider = providerLabel(mode)
    return provider ? `${provider} · ${modelLabel}` : modelLabel
  }, [providerLabel, ranerLabel])
}
