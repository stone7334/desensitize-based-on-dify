'use client'
import type { SensitiveDetectionContextValue } from './sensitive-detection-context'
import type { SegmentDetailModel } from '@/models/datasets'
import { toast } from '@langgenius/dify-ui/toast'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { detectAndSave, detectSensitiveInfo } from '@/service/knowledge/ner'
import { useSegmentListKey } from '@/service/knowledge/use-segment'
import { SensitiveDetectionContext } from './sensitive-detection-context'

export const SensitiveDetectionProvider = ({ children }: { children: React.ReactNode }) => {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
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

  const runDetectionAndSave = useCallback(async (datasetId: string, documentId: string) => {
    setIsDetecting(true)
    try {
      const result = await detectAndSave(datasetId, documentId)
      // Invalidate segment list so the page reloads annotated content from DB.
      await queryClient.invalidateQueries({ queryKey: useSegmentListKey })
      if (result.failed > 0)
        toast.error(t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
      else
        toast.success(t('metadata.sensitiveDetection.saveSuccess', { ns: 'dataset' }))
    }
    catch {
      toast.error(t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
    }
    finally {
      setIsDetecting(false)
    }
  }, [queryClient, t])

  const value: SensitiveDetectionContextValue = {
    annotatedChunks,
    isDetecting,
    currentSegments,
    setCurrentSegments,
    runDetection,
    runDetectionAndSave,
    clearDetection,
  }

  return (
    <SensitiveDetectionContext.Provider value={value}>
      {children}
    </SensitiveDetectionContext.Provider>
  )
}
