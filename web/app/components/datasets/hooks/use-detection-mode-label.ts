'use client'

import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useProviderContext } from '@/context/provider-context'
import { useRenderI18nObject } from '@/hooks/use-i18n'
import {
  detectionModeProviderId,
  fetchCodeDictionary,
  fetchRanerModels,
  ollamaModeModel,
  openAICompatibleModeModel,
} from '@/service/knowledge/ner'

// Fallbacks mirror the bundled Ollama / OpenAI-API-compatible plugin labels.
const OLLAMA_FALLBACK = 'Ollama'
const OPENAI_COMPATIBLE_FALLBACK = 'OpenAI-API-compatible'

// Extensions masked by the standalone-image pipeline (``internal/image_mask``):
// the text detection model is not part of that pipeline when the image engine
// is a VL model.
const STANDALONE_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'bmp', 'webp', 'tif', 'tiff']

/** Whether ``nameOrPath`` is a standalone image file (image detection only). */
export function isStandaloneImageFile(nameOrPath: string): boolean {
  const ext = nameOrPath.split('.').pop()?.toLowerCase() ?? ''
  return STANDALONE_IMAGE_EXTENSIONS.includes(ext)
}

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

/**
 * Formats the image-detection engine recorded on a masking task file
 * (``image_engine``).
 *
 * The badge text mirrors the settings page's model title rather than the
 * provider-prefixed text-model label:
 * - ``ol:<provider>:<model>`` / ``oc:<provider>:<model>`` → the model name
 *   shown next to the radio in 图片检测模型选择;
 * - ``ocr`` → the OCR option title (``OCR 模型目录（PP-OCRv6-medium）``);
 * - ``vl`` / anything else → legacy Qwen2-VL model name from
 *   ``code_dictionary.qwen2vlmodel`` (same default as the settings page).
 * Returns ``null`` for ``null``/empty so callers can skip the badge.
 */
export function useImageEngineLabel() {
  const { t } = useTranslation()
  const { data: vlModelData } = useQuery({
    queryKey: ['code-dictionary', 'qwen2vlmodel'],
    queryFn: () => fetchCodeDictionary('qwen2vlmodel'),
  })
  const legacyVlModel = (vlModelData?.entries?.[0]?.code_name || '').trim() || 'qwen2-vl-2b-f16'
  const ocrLabel = t('form.imageDetection.engine.ocr', { ns: 'datasetSettings' })

  return useCallback((engine: string | null | undefined) => {
    if (!engine)
      return null
    const openAIModel = openAICompatibleModeModel(engine)
    if (openAIModel)
      return openAIModel
    const ollamaModel = ollamaModeModel(engine)
    if (ollamaModel)
      return ollamaModel
    if (engine === 'ocr')
      return ocrLabel
    return legacyVlModel
  }, [ocrLabel, legacyVlModel])
}

/**
 * Formats the audio model recorded on a masking task file (``audio_model``).
 *
 * The audio pipeline currently has a single local FunASR option, so the badge
 * text is the settings page's option title (`音频模型目录（SenseVoiceSmall +
 * fsmn-vad）`). Returns ``null`` for ``null``/empty so callers can skip the
 * badge.
 */
export function useAudioModelLabel() {
  const { t } = useTranslation()
  const label = t('form.audioDetection.modelSelect.optionTitle', { ns: 'datasetSettings' })

  return useCallback((model: string | null | undefined) => (model ? label : null), [label])
}

/**
 * Formats the face-detection model recorded on a masking task file
 * (``face_model``).
 *
 * The face pipeline currently has a single bundled MediaPipe BlazeFace option,
 * so the badge text is the settings page's option title (`人像检测模型目录
 * （BlazeFace short-range）`). Returns ``null`` for ``null``/empty so callers
 * can skip the badge.
 */
export function useFaceModelLabel() {
  const { t } = useTranslation()
  const label = t('form.faceDetection.modelSelect.optionTitle', { ns: 'datasetSettings' })

  return useCallback((model: string | null | undefined) => (model ? label : null), [label])
}
