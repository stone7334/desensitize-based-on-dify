import type { SegmentDetailModel } from '@/models/datasets'
import { createContext, useContext, useContextSelector } from 'use-context-selector'

export type SensitiveDetectionContextValue = {
  /** segmentId -> annotated text */
  annotatedChunks: Record<string, string>
  /** Whether detection is currently running */
  isDetecting: boolean
  /** Current page segments (set by Completed component) */
  currentSegments: SegmentDetailModel[]
  /** Update current segments */
  setCurrentSegments: (segments: SegmentDetailModel[]) => void
  /** Run detection on the current page segments */
  runDetection: () => Promise<void>
  /** Detect sensitive info across ALL document segments and persist annotated content to DB */
  runDetectionAndSave: (datasetId: string, documentId: string) => Promise<void>
  /** Clear all annotated results */
  clearDetection: () => void
}

export const SensitiveDetectionContext = createContext<SensitiveDetectionContextValue>({
  annotatedChunks: {},
  isDetecting: false,
  currentSegments: [],
  setCurrentSegments: () => {},
  runDetection: async () => {},
  runDetectionAndSave: async () => {},
  clearDetection: () => {},
})

export const useSensitiveDetection = () => {
  return useContext(SensitiveDetectionContext)
}

export const useSensitiveDetectionSelector = <T>(selector: (value: SensitiveDetectionContextValue) => T) => {
  return useContextSelector(SensitiveDetectionContext, selector)
}
