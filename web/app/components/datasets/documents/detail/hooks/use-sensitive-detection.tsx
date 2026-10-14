'use client'
import type { FlattenedSensitiveEntity, SensitiveDetectionContextValue, TargetEntityLocation } from './sensitive-detection-context'
import type { SegmentDetailModel } from '@/models/datasets'
import type { DetectionTask, DetectionTaskFile } from '@/service/knowledge/detection-tasks'
import { toast } from '@langgenius/dify-ui/toast'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { bboxToAABB, charBboxesToAABB, uuidOf } from '@/app/components/base/image-gallery/bbox-utils'
import {
  getDetectionTaskProgress,
  getDocumentDetectionTask,
  startDocumentDetectionTask,
} from '@/service/knowledge/detection-tasks'
import { detectPreviewStream, fetchSensitiveEntities, ModelUnavailableError } from '@/service/knowledge/ner'
import { useSegmentListKey } from '@/service/knowledge/use-segment'
import { SensitiveDetectionContext } from './sensitive-detection-context'

// Polling interval for the background (Celery) detect-and-save task.
const SAVE_POLL_INTERVAL_MS = 2000
// Give up after this many consecutive failed poll attempts (~1 minute at
// 2s interval) so a permanently broken task never spins forever.
const SAVE_POLL_MAX_CONSECUTIVE_ERRORS = 30

export const SensitiveDetectionProvider = ({ children }: { children: React.ReactNode }) => {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [annotatedChunks, setAnnotatedChunks] = useState<Record<string, string>>({})
  const [isDetecting, setIsDetecting] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  /** True while the in-flight detect-and-save task is still queued (PENDING) */
  const [isQueued, setIsQueued] = useState(false)
  const [saveProgressCurrent, setSaveProgressCurrent] = useState(0)
  const [saveProgressTotal, setSaveProgressTotal] = useState(0)
  const [detectProgressCurrent, setDetectProgressCurrent] = useState(0)
  const [detectProgressTotal, setDetectProgressTotal] = useState(0)
  const [currentSegments, setCurrentSegments] = useState<SegmentDetailModel[]>([])
  const [targetEntity, setTargetEntityState] = useState<TargetEntityLocation>(null)
  const [allEntities, setAllEntitiesState] = useState<FlattenedSensitiveEntity[]>([])
  const [pagination, setPaginationState] = useState<{ currentPage: number, limit: number }>({ currentPage: 1, limit: 50 })
  const [navigateToPage, setNavigateToPage] = useState<((page: number) => void) | null>(null)
  // Pending target set when the segment is not on the current page, resolved after pagination changes.
  const pendingTargetRef = useRef<TargetEntityLocation>(null)
  // Monotonic id for jump-highlight runs: a new click invalidates any still
  // retrying chain from a previous click, so rapid clicks can't leave two
  // chains stacking overlays / fighting over scrollIntoView.
  const jumpSeqRef = useRef(0)
  const navigateToPageRef = useRef(navigateToPage)
  const paginationRef = useRef(pagination)
  const currentSegmentsRef = useRef(currentSegments)

  // Background detect-and-save polling (Celery task, survives page refresh).
  const savePollingRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const savePollInFlightRef = useRef(false)
  const savePollErrorsRef = useRef(0)
  const saveDocRef = useRef<{ datasetId: string, documentId: string } | null>(null)
  const isSavingRef = useRef(false)

  useEffect(() => {
    navigateToPageRef.current = navigateToPage
  }, [navigateToPage])
  useEffect(() => {
    paginationRef.current = pagination
  }, [pagination])
  useEffect(() => {
    currentSegmentsRef.current = currentSegments
  }, [currentSegments])

  // Stop polling if the provider unmounts (navigation away); the Celery
  // task itself keeps running server-side and can be resumed on return.
  useEffect(() => {
    isSavingRef.current = isSaving
  }, [isSaving])
  useEffect(() => () => {
    if (savePollingRef.current) {
      clearInterval(savePollingRef.current)
      savePollingRef.current = null
    }
  }, [])

  /**
   * Scroll to the target entity and flash a field-level highlight.
   *
   * - Image entities (image_url + image_bbox): match the target <img> by uuid
   *   inside the segment card, then overlay an absolutely-positioned box
   *   computed from the normalised 0-1000 bbox (converted to %) and flash it.
   *   When image_bbox is null (OCR cross-row entities), fall back to the
   *   union of image_char_bboxes before giving up.
   * - Text entities: locate the span tagged with data-entity-start (rendered
   *   by NerHighlightText) and flash that span.
   * - Fallback (no bbox / no matching DOM): flash the whole segment card.
   *
   * Retry: after a re-detect the segment card remounts and BboxLayer runs its
   * effect asynchronously — the <img> may not be in the DOM yet on the first
   * attempt.  We retry up to 10 times (100ms each) before falling back.
   */
  const performScrollAndHighlight = useCallback((entity: FlattenedSensitiveEntity) => {
    const isImageEntity = !!entity.image_url
    // Resolve the AABB: image_bbox first, then char_bboxes union (OCR fallback).
    const aabb = isImageEntity
      ? bboxToAABB(entity.image_bbox ?? null) ?? charBboxesToAABB(entity.image_char_bboxes ?? null)
      : null
    // Claim a fresh run id. Every retry callback checks it, so a newer click
    // cancels a still-retrying chain from an earlier click (prevents two
    // overlays stacking / scrollIntoView fighting when clicking rapidly
    // while the just-re-detected card's <img> is still mounting).
    const seq = ++jumpSeqRef.current

    const tryHighlight = (attempt: number) => {
      if (seq !== jumpSeqRef.current)
        return
      const cardEl = document.getElementById(`segment-${entity.segmentId}`)
      if (!cardEl) {
        if (attempt < 10)
          setTimeout(() => tryHighlight(attempt + 1), 100)
        return
      }

      // --- Image entity: overlay a bbox box on the matched <img> ---
      if (isImageEntity && aabb) {
        const targetUuid = uuidOf(entity.image_url!)
        const imgs = Array.from(cardEl.querySelectorAll<HTMLImageElement>('img'))
        let targetImg = imgs.find(img => uuidOf(img.currentSrc || img.src) === targetUuid)

        // Fallback: if uuid match fails (BboxLayer may have rewritten src),
        // and the card has exactly one image, use it directly.
        if (!targetImg && imgs.length === 1)
          targetImg = imgs[0]

        if (targetImg) {
          // Wait until the image has laid out (non-zero size) so the overlay
          // box has correct dimensions; otherwise retry.
          const rect = targetImg.getBoundingClientRect()
          if (rect.width === 0 || rect.height === 0) {
            if (attempt < 10)
              setTimeout(() => tryHighlight(attempt + 1), 100)
            return
          }

          const host = targetImg.parentElement
          if (host && getComputedStyle(host).position === 'static')
            host.style.position = 'relative'

          const [x1, y1, x2, y2] = aabb
          const overlay = document.createElement('div')
          overlay.className = 'sensitive-bbox-highlight'
          overlay.style.position = 'absolute'
          overlay.style.left = `${x1 / 10}%`
          overlay.style.top = `${y1 / 10}%`
          overlay.style.width = `${(x2 - x1) / 10}%`
          overlay.style.height = `${(y2 - y1) / 10}%`
          overlay.style.pointerEvents = 'none'
          overlay.style.zIndex = '10'
          host?.appendChild(overlay)

          targetImg.scrollIntoView({ behavior: 'smooth', block: 'center' })
          setTimeout(() => overlay.remove(), 2500)
          return
        }
        if (attempt < 10) {
          // <img> not yet in DOM (BboxLayer still running) — retry.
          setTimeout(() => tryHighlight(attempt + 1), 100)
          return
        }
      }

      // --- Text entity: flash the span tagged with data-entity-start ---
      if (!isImageEntity) {
        const fieldEl = cardEl.querySelector<HTMLElement>(`[data-entity-start="${entity.start}"]`)
        if (fieldEl) {
          fieldEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
          fieldEl.classList.add('sensitive-field-highlight')
          setTimeout(() => fieldEl.classList.remove('sensitive-field-highlight'), 2500)
          return
        }
        // Fallback for annotated-text tokens (检测仅浏览) that have no start
        // offset: match by entity text + its occurrence index among spans
        // with the same text, so repeated identical entities (e.g. two
        // "林景宸") highlight the clicked one, not always the first.
        const spans = cardEl.querySelectorAll<HTMLElement>('[data-entity-text]')
        const byOccurrence = Array.from(spans).find((el) => {
          if (el.dataset.entityText !== entity.entity_text)
            return false
          if (entity.occurrenceInSegment == null)
            return true
          return Number(el.dataset.entityOccurrence) === entity.occurrenceInSegment
        })
        if (byOccurrence) {
          byOccurrence.scrollIntoView({ behavior: 'smooth', block: 'center' })
          byOccurrence.classList.add('sensitive-field-highlight')
          setTimeout(() => byOccurrence.classList.remove('sensitive-field-highlight'), 2500)
          return
        }
      }

      // --- Fallback: flash the whole segment card ---
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      cardEl.classList.add('sensitive-jump-highlight')
      setTimeout(() => {
        cardEl.classList.remove('sensitive-jump-highlight')
      }, 2500)
    }

    // Kick off on the next frame after React commits the DOM.
    requestAnimationFrame(() => tryHighlight(0))

    // Only the latest run clears the jump target state.
    setTimeout(() => {
      if (seq !== jumpSeqRef.current)
        return
      // eslint-disable-next-line react/set-state-in-effect
      setTargetEntityState(prev => (
        prev?.segmentId === entity.segmentId && prev?.entityIndex === entity.entityIndex
          ? null
          : prev
      ))
    }, 3000)
  }, [])

  /** Check whether the segment for a given target is loaded in the current segment list. */
  const isSegmentInCurrentPage = useCallback((segmentId: string) => {
    return currentSegmentsRef.current.some(seg => seg.id === segmentId)
  }, [])

  const setPagination = useCallback((page: number, limit: number) => {
    setPaginationState(prev => (
      prev.currentPage === page && prev.limit === limit ? prev : { currentPage: page, limit }
    ))
  }, [])

  const setTargetEntity = useCallback((target: TargetEntityLocation) => {
    setTargetEntityState(target)
    pendingTargetRef.current = target

    if (!target)
      return

    // Case 1: segment is already rendered on the current page — scroll immediately.
    if (isSegmentInCurrentPage(target.segmentId)) {
      performScrollAndHighlight(target)
      pendingTargetRef.current = null
      return
    }

    // Case 2: segment lives on another page — compute target page and navigate.
    if (target.segmentPosition != null) {
      const limit = paginationRef.current.limit || 50
      const targetPage = Math.max(1, Math.ceil(target.segmentPosition / limit))
      const navigate = navigateToPageRef.current
      if (navigate) {
        navigate(targetPage)
        // The useEffect on currentSegments below will detect the new page and
        // trigger performScrollAndHighlight once the DOM appears.
        return
      }
    }

    // Fallback: no segmentPosition or no navigate callback — try DOM lookup anyway
    // (might succeed on full-doc modes where there is a single rendered page).
    performScrollAndHighlight(target)
    pendingTargetRef.current = null
  }, [isSegmentInCurrentPage, performScrollAndHighlight])

  // When the current page segments change, resolve any pending jump target.
  useEffect(() => {
    const pending = pendingTargetRef.current
    if (!pending)
      return
    if (isSegmentInCurrentPage(pending.segmentId)) {
      performScrollAndHighlight(pending)
      pendingTargetRef.current = null
    }
  }, [currentSegments, isSegmentInCurrentPage, performScrollAndHighlight])

  const runDetection = useCallback(async (datasetId: string, documentId: string) => {
    if (!currentSegments.length)
      return

    // Only detect segments that have non-empty content.
    const nonEmptySegIds = currentSegments
      .filter(seg => (seg.sign_content || seg.content || '').trim())
      .map(seg => seg.id)
    if (!nonEmptySegIds.length)
      return

    setIsDetecting(true)
    setDetectProgressTotal(currentSegments.length)
    setDetectProgressCurrent(0)
    const results: Record<string, string> = { ...annotatedChunks }
    let failedCount = 0

    try {
      await detectPreviewStream(datasetId, documentId, nonEmptySegIds, (evt) => {
        if (evt.event === 'start') {
          setDetectProgressTotal(evt.total)
          return
        }
        if (evt.event === 'progress') {
          results[evt.segment_id] = evt.formatted_text
          setAnnotatedChunks({ ...results })
          setDetectProgressCurrent(evt.current)
          return
        }
        if (evt.event === 'done') {
          failedCount = evt.failed
        }
      })

      setAnnotatedChunks(results)
      if (failedCount > 0) {
        toast.error(t('metadata.sensitiveDetection.error', { ns: 'dataset' }))
      }
      else {
        toast.success(t('metadata.sensitiveDetection.success', { ns: 'dataset' }))
      }
    }
    catch (e: unknown) {
      if (e instanceof ModelUnavailableError) {
        toast.error(e.message || t('metadata.sensitiveDetection.error', { ns: 'dataset' }))
      }
      else {
        toast.error(e instanceof Error ? e.message : t('metadata.sensitiveDetection.error', { ns: 'dataset' }))
      }
    }
    finally {
      setIsDetecting(false)
      setDetectProgressCurrent(0)
      setDetectProgressTotal(0)
    }
  }, [currentSegments, annotatedChunks, t])

  const clearDetection = useCallback(() => {
    setAnnotatedChunks({})
  }, [])

  const fetchAllEntitiesInternal = useCallback(async (datasetId: string, documentId: string) => {
    try {
      const data = await fetchSensitiveEntities(datasetId, documentId)
      setAllEntitiesState(data.entities || [])
    }
    catch {
      setAllEntitiesState([])
    }
  }, [])

  /** Stop the detect-and-save poller and reset saving UI state. */
  const resetSaveState = useCallback(() => {
    if (savePollingRef.current) {
      clearInterval(savePollingRef.current)
      savePollingRef.current = null
    }
    savePollInFlightRef.current = false
    savePollErrorsRef.current = 0
    saveDocRef.current = null
    isSavingRef.current = false
    setIsSaving(false)
    setIsQueued(false)
    setSaveProgressCurrent(0)
    setSaveProgressTotal(0)
  }, [])

  /** Settle a finished detect-and-save task: refresh data + toast the outcome. */
  const finishSaveTask = useCallback(async (
    datasetId: string,
    documentId: string,
    task: DetectionTask,
    files: DetectionTaskFile[],
  ) => {
    // Results are persisted per chunk by the worker, so always refresh the
    // segment list and entity panel, even on failure/interruption.
    await queryClient.invalidateQueries({ queryKey: useSegmentListKey })
    await fetchAllEntitiesInternal(datasetId, documentId)

    if (task.status === 'completed') {
      toast.success(t('metadata.sensitiveDetection.saveSuccess', { ns: 'dataset' }))
    }
    else if (task.status === 'failed') {
      // Model backend outage surfaces as a dedicated message; every other
      // failure uses the generic save-error toast.
      const fileError = files?.[0]?.error_message || ''
      if (/model service unavailable|model.*unavailable|unavailable/i.test(fileError))
        toast.error(t('metadata.sensitiveDetection.modelUnavailable', { ns: 'dataset' }))
      else
        toast.error(t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
    }
    // 'interrupted' = the user stopped the run from the tasks page; no toast.
    resetSaveState()
  }, [queryClient, t, fetchAllEntitiesInternal, resetSaveState])

  /** One poll tick of the background detect-and-save task. */
  const pollSaveTick = useCallback(async (taskId: string) => {
    const docCtx = saveDocRef.current
    if (!docCtx || savePollInFlightRef.current)
      return
    savePollInFlightRef.current = true
    try {
      const progress = await getDetectionTaskProgress(docCtx.datasetId, taskId)
      savePollErrorsRef.current = 0
      const task = progress.task
      if (task.current_chunk_total > 0) {
        setSaveProgressTotal(task.current_chunk_total)
        setSaveProgressCurrent(task.current_chunk_index)
      }
      setIsQueued(task.status === 'pending')
      if (task.status === 'running' || task.status === 'pending')
        return
      await finishSaveTask(docCtx.datasetId, docCtx.documentId, task, progress.files)
    }
    catch {
      // Transient poll failure — retry on the next tick; bail out after a
      // long streak so a permanently missing task never spins forever.
      savePollErrorsRef.current += 1
      if (savePollErrorsRef.current >= SAVE_POLL_MAX_CONSECUTIVE_ERRORS) {
        toast.error(t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
        resetSaveState()
      }
    }
    finally {
      savePollInFlightRef.current = false
    }
  }, [finishSaveTask, resetSaveState, t])

  const startSavePolling = useCallback((datasetId: string, documentId: string, taskId: string) => {
    if (savePollingRef.current) {
      clearInterval(savePollingRef.current)
      savePollingRef.current = null
    }
    saveDocRef.current = { datasetId, documentId }
    savePollErrorsRef.current = 0
    savePollingRef.current = setInterval(() => {
      void pollSaveTick(taskId)
    }, SAVE_POLL_INTERVAL_MS)
    // Fire the first tick immediately so the progress bar picks up real
    // totals as soon as they exist (single-chunk tasks often finish within
    // the first 2s interval, which made the bar flash only at completion).
    void pollSaveTick(taskId)
  }, [pollSaveTick])

  const runDetectionAndSave = useCallback(async (datasetId: string, documentId: string) => {
    if (isSavingRef.current)
      return
    isSavingRef.current = true
    setIsSaving(true)
    setSaveProgressCurrent(0)
    setSaveProgressTotal(0)
    try {
      // Dispatch the Celery task (idempotent: returns the in-flight task if
      // one already exists for this document) and poll its persisted
      // progress.  Unlike the old SSE flow, closing the page / refreshing
      // does not lose the run — resumeDocumentDetection() reattaches.
      const { task } = await startDocumentDetectionTask(datasetId, documentId)
      if (!task || !task.id)
        throw new Error('Failed to start detection task')
      startSavePolling(datasetId, documentId, task.id)
    }
    catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
      resetSaveState()
    }
  }, [t, startSavePolling, resetSaveState])

  /** Detect-and-save for ONE segment (single-chunk re-detect from the card icon). */
  const runSegmentDetectionAndSave = useCallback(async (
    datasetId: string,
    documentId: string,
    segmentId: string,
  ) => {
    if (isSavingRef.current)
      return
    isSavingRef.current = true
    setIsSaving(true)
    setSaveProgressCurrent(0)
    setSaveProgressTotal(0)
    try {
      const { task } = await startDocumentDetectionTask(datasetId, documentId, { segmentIds: [segmentId] })
      if (!task || !task.id)
        throw new Error('Failed to start detection task')
      startSavePolling(datasetId, documentId, task.id)
    }
    catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
      resetSaveState()
    }
  }, [t, startSavePolling, resetSaveState])

  /**
   * Reattach to an in-flight background detect-and-save task for this
   * document (called on panel mount).  When the latest kind=1 task is still
   * pending/running, resume polling so the progress indicator continues
   * after a page refresh / navigation away and back.
   */
  const resumeDocumentDetection = useCallback(async (datasetId: string, documentId: string) => {
    if (isSavingRef.current)
      return
    try {
      const { task } = await getDocumentDetectionTask(datasetId, documentId)
      if (!task || (task.status !== 'running' && task.status !== 'pending'))
        return
      isSavingRef.current = true
      setIsSaving(true)
      setSaveProgressTotal(task.current_chunk_total || 0)
      setSaveProgressCurrent(task.current_chunk_index || 0)
      startSavePolling(datasetId, documentId, task.id)
    }
    catch {
      // No task to resume or a transient fetch error — stay idle.
    }
  }, [startSavePolling])

  const fetchAllEntities = useCallback(async (datasetId: string, documentId: string) => {
    await fetchAllEntitiesInternal(datasetId, documentId)
  }, [fetchAllEntitiesInternal])

  const setAllEntities = useCallback((entities: FlattenedSensitiveEntity[]) => {
    setAllEntitiesState(entities)
  }, [])

  const value: SensitiveDetectionContextValue = {
    annotatedChunks,
    isDetecting,
    isSaving,
    isQueued,
    saveProgressCurrent,
    saveProgressTotal,
    detectProgressCurrent,
    detectProgressTotal,
    currentSegments,
    allEntities,
    targetEntity,
    pagination,
    setPagination,
    navigateToPage,
    setNavigateToPage,
    setCurrentSegments,
    setAllEntities,
    setTargetEntity,
    runDetection,
    runDetectionAndSave,
    runSegmentDetectionAndSave,
    resumeDocumentDetection,
    fetchAllEntities,
    clearDetection,
  }

  return (
    <SensitiveDetectionContext.Provider value={value}>
      {children}
    </SensitiveDetectionContext.Provider>
  )
}
