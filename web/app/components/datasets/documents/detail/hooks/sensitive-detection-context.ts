import type { SegmentDetailModel } from '@/models/datasets'
import { createContext, useContext, useContextSelector } from 'use-context-selector'

export type FlattenedSensitiveEntity = {
  segmentId: string
  segmentPosition: number
  entityIndex: number
  entity_text: string
  entity_type: string
  /** MemPrivacy stable taxonomy code (e.g. "P201"); null for RaNER/regex/legacy entities */
  code?: string | null
  start: number
  end: number
  prob?: number
  source?: string
  privacy_level?: string | null
  /** Set for image-detection entities (Qwen2-VL / PP-OCRv6) — the image they were found on */
  image_url?: string | null
  /** Normalised 0-1000 bbox for image-detection entities (same shape as SensitiveEntity.image_bbox) */
  image_bbox?: [number, number, number, number] | [number, number][] | null
  /** Per-character bboxes for OCR entities (same shape as SensitiveEntity.image_char_bboxes) */
  image_char_bboxes?: [number, number, number, number][] | null
  /**
   * Zero-based occurrence index of this entity among TEXT entities with the
   * same entity_text inside its segment (image entities excluded — the count
   * mirrors the order of spans rendered by NerHighlightText). Used by the
   * annotated-text jump fallback to tell repeated identical entities apart.
   */
  occurrenceInSegment?: number
}

export type TargetEntityLocation = FlattenedSensitiveEntity | null

export type SensitiveDetectionContextValue = {
  /** segmentId -> annotated text */
  annotatedChunks: Record<string, string>
  /** Whether detection (preview only) is currently running */
  isDetecting: boolean
  /** Whether detection-and-save (persist to DB) is currently running */
  isSaving: boolean
  /** Whether the in-flight detect-and-save task is still queued (PENDING) */
  isQueued: boolean
  /** Streaming detection progress: current segment index (1-based, 0 = not started) */
  saveProgressCurrent: number
  /** Streaming detection progress: total segments to process */
  saveProgressTotal: number
  /** Preview-only detection progress: current segment index (1-based, 0 = not started) */
  detectProgressCurrent: number
  /** Preview-only detection progress: total segments to process */
  detectProgressTotal: number
  /** Current page segments (set by Completed component) */
  currentSegments: SegmentDetailModel[]
  /** All sensitive entities across the entire document (from API) */
  allEntities: FlattenedSensitiveEntity[]
  /** Target entity selected from the detection result list (for jumping) */
  targetEntity: TargetEntityLocation
  /** Pagination state synced from the Completed component */
  pagination: { currentPage: number, limit: number }
  /** Sync pagination state from the outer list (called by Completed) */
  setPagination: (page: number, limit: number) => void
  /** External callback to change the current page of the segment list */
  navigateToPage: ((page: number) => void) | null
  /** Register the page-change callback from the outer segment list */
  setNavigateToPage: (fn: ((page: number) => void) | null) => void
  /** Update current segments */
  setCurrentSegments: (segments: SegmentDetailModel[]) => void
  /** Set all entities (used internally) */
  setAllEntities: (entities: FlattenedSensitiveEntity[]) => void
  /**
   * Set the target entity to jump to (null to clear).
   * If the segment is not present on the current page the hook will compute the
   *  target page via segment.position / limit and call navigateToPage, then
   *  resolve the scroll once the segment DOM has appeared.
   */
  setTargetEntity: (target: TargetEntityLocation) => void
  /** Run detection on the current page segments (streaming, no DB write) */
  runDetection: (datasetId: string, documentId: string) => Promise<void>
  /** Detect sensitive info across ALL document segments and persist annotated content to DB */
  runDetectionAndSave: (datasetId: string, documentId: string) => Promise<void>
  /** Detect sensitive info for ONE segment (single-chunk re-detect) and persist to DB */
  runSegmentDetectionAndSave: (datasetId: string, documentId: string, segmentId: string) => Promise<void>
  /**
   * Reattach to an in-flight background detect-and-save (Celery) task for this
   * document on mount, so the progress indicator resumes after refresh /
   * navigation away and back. No-op when no task is pending/running.
   */
  resumeDocumentDetection: (datasetId: string, documentId: string) => Promise<void>
  /** Fetch all sensitive entities from the backend */
  fetchAllEntities: (datasetId: string, documentId: string) => Promise<void>
  /** Clear all annotated results */
  clearDetection: () => void
}

export const SensitiveDetectionContext = createContext<SensitiveDetectionContextValue>({
  annotatedChunks: {},
  isDetecting: false,
  isSaving: false,
  isQueued: false,
  saveProgressCurrent: 0,
  saveProgressTotal: 0,
  detectProgressCurrent: 0,
  detectProgressTotal: 0,
  currentSegments: [],
  allEntities: [],
  targetEntity: null,
  pagination: { currentPage: 1, limit: 50 },
  setPagination: () => {},
  navigateToPage: null,
  setNavigateToPage: () => {},
  setCurrentSegments: () => {},
  setAllEntities: () => {},
  setTargetEntity: () => {},
  runDetection: async () => {},
  runDetectionAndSave: async () => {},
  runSegmentDetectionAndSave: async () => {},
  resumeDocumentDetection: async () => {},
  fetchAllEntities: async () => {},
  clearDetection: () => {},
})

export const useSensitiveDetection = () => {
  return useContext(SensitiveDetectionContext)
}

export const useSensitiveDetectionSelector = <T>(selector: (value: SensitiveDetectionContextValue) => T) => {
  return useContextSelector(SensitiveDetectionContext, selector)
}
