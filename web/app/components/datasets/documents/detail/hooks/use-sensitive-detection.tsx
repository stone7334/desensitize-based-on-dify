'use client'
import type { SensitiveDetectionContextValue } from './sensitive-detection-context'
import type { SegmentDetailModel } from '@/models/datasets'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { detectSensitiveInfo } from '@/service/knowledge/ner'
import { SensitiveDetectionContext } from './sensitive-detection-context'

export const SensitiveDetectionProvider = ({ children }: { children: React.ReactNode }) => {
  const { t } = useTranslation()
  const [annotatedChunks, setAnnotatedChunks] = useState<Record<string, string>>({})
  const [isDetecting, setIsDetecting] = useState(false)
  const [currentSegments, setCurrentSegments] = useState<SegmentDetailModel[]>([])

  const runDetection = useCallback(async () => {
    if (!currentSegments.length)
      return

    setIsDetecting(true)
    const results: Record<string, string> = { ...annotatedChunks }
    let failedCount = 0

    try {
      for (const seg of currentSegments) {
        const text = seg.sign_content || seg.content || ''
        if (!text.trim())
          continue

        try {
          const data = await detectSensitiveInfo(text)
          if (data?.formatted_text) {
            results[seg.id] = data.formatted_text
          }
        }
        catch {
          failedCount++
        }
      }
      setAnnotatedChunks(results)

      if (failedCount > 0) {
        toast.error(t('metadata.sensitiveDetection.error', { ns: 'dataset' }))
      }
      else {
        toast.success(t('metadata.sensitiveDetection.success', { ns: 'dataset' }))
      }
    }
    finally {
      setIsDetecting(false)
    }
  }, [currentSegments, annotatedChunks, t])

  const clearDetection = useCallback(() => {
    setAnnotatedChunks({})
  }, [])

  const value: SensitiveDetectionContextValue = {
    annotatedChunks,
    isDetecting,
    currentSegments,
    setCurrentSegments,
    runDetection,
    clearDetection,
  }

  return (
    <SensitiveDetectionContext.Provider value={value}>
      {children}
    </SensitiveDetectionContext.Provider>
  )
}
