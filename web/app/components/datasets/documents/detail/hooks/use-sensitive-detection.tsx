'use client'
import type { FlattenedSensitiveEntity, SensitiveDetectionContextValue, TargetEntityLocation } from './sensitive-detection-context'
import type { SegmentDetailModel } from '@/models/datasets'
import type { StreamProgressEvent } from '@/service/knowledge/ner'
import { toast } from '@langgenius/dify-ui/toast'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { detectAndSaveStream, detectSensitiveInfo, fetchSensitiveEntities, ModelUnavailableError } from '@/service/knowledge/ner'
import { useSegmentListKey } from '@/service/knowledge/use-segment'
import { SensitiveDetectionContext } from './sensitive-detection-context'

export const SensitiveDetectionProvider = ({ children }: { children: React.ReactNode }) => {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [annotatedChunks, setAnnotatedChunks] = useState<Record<string, string>>({})
  const [isDetecting, setIsDetecting] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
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
  const navigateToPageRef = useRef(navigateToPage)
  const paginationRef = useRef(pagination)
  const currentSegmentsRef = useRef(currentSegments)

  useEffect(() => {
    navigateToPageRef.current = navigateToPage
  }, [navigateToPage])
  useEffect(() => {
    paginationRef.current = pagination
  }, [pagination])
  useEffect(() => {
    currentSegmentsRef.current = currentSegments
  }, [currentSegments])

  /** Actually scroll to the segment card and animate the highlight pulse. */
  const performScrollAndHighlight = useCallback((segmentId: string, entityIndex: number) => {
    requestAnimationFrame(() => {
      setTimeout(() => {
        const cardEl = document.getElementById(`segment-${segmentId}`)
        if (cardEl) {
          cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
          cardEl.classList.add('sensitive-jump-highlight')
          setTimeout(() => {
            cardEl.classList.remove('sensitive-jump-highlight')
          }, 2500)
        }
      }, 50)
    })
    setTimeout(() => {
      // eslint-disable-next-line react/set-state-in-effect
      setTargetEntityState(prev => (
        prev?.segmentId === segmentId && prev?.entityIndex === entityIndex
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
      performScrollAndHighlight(target.segmentId, target.entityIndex)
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
    performScrollAndHighlight(target.segmentId, target.entityIndex)
    pendingTargetRef.current = null
  }, [isSegmentInCurrentPage, performScrollAndHighlight])

  // When the current page segments change, resolve any pending jump target.
  useEffect(() => {
    const pending = pendingTargetRef.current
    if (!pending)
      return
    if (isSegmentInCurrentPage(pending.segmentId)) {
      performScrollAndHighlight(pending.segmentId, pending.entityIndex)
      pendingTargetRef.current = null
    }
  }, [currentSegments, isSegmentInCurrentPage, performScrollAndHighlight])

  const runDetection = useCallback(async () => {
    if (!currentSegments.length)
      return

    setIsDetecting(true)
    setDetectProgressTotal(currentSegments.length)
    setDetectProgressCurrent(0)
    const results: Record<string, string> = { ...annotatedChunks }
    let failedCount = 0

    try {
      for (let i = 0; i < currentSegments.length; i++) {
        const seg = currentSegments[i]
        const text = seg.sign_content || seg.content || ''
        if (!text.trim()) {
          setDetectProgressCurrent(i + 1)
          continue
        }

        try {
          const data = await detectSensitiveInfo(text)
          if (data?.formatted_text) {
            results[seg.id] = data.formatted_text
          }
        }
        catch {
          failedCount++
        }
        setDetectProgressCurrent(i + 1)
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

  const runDetectionAndSave = useCallback(async (datasetId: string, documentId: string) => {
    setIsSaving(true)
    setSaveProgressCurrent(0)
    setSaveProgressTotal(0)
    try {
      // Always use the streaming endpoint so the UI can show a live progress
      // counter for both RaNER and MemPrivacy modes.
      const done = await detectAndSaveStream(datasetId, documentId, (evt: StreamProgressEvent) => {
        if (evt.event === 'start') {
          setSaveProgressTotal(evt.total)
          setSaveProgressCurrent(0)
        }
        else if (evt.event === 'progress') {
          setSaveProgressCurrent(evt.current)
          setSaveProgressTotal(evt.total)
        }
      })
      const result = { updated: done.updated, failed: done.failed, total: done.total }
      // Invalidate segment list so the page reloads annotated content from DB.
      await queryClient.invalidateQueries({ queryKey: useSegmentListKey })
      // Fetch the complete entity list for the result panel.
      await fetchAllEntitiesInternal(datasetId, documentId)
      if (result.failed > 0)
        toast.error(t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
      else
        toast.success(t('metadata.sensitiveDetection.saveSuccess', { ns: 'dataset' }))
    }
    catch (e: unknown) {
      if (e instanceof ModelUnavailableError)
        toast.error(t('metadata.sensitiveDetection.modelUnavailable', { ns: 'dataset' }))
      else
        toast.error(e instanceof Error ? e.message : t('metadata.sensitiveDetection.saveError', { ns: 'dataset' }))
    }
    finally {
      setIsSaving(false)
      setSaveProgressCurrent(0)
      setSaveProgressTotal(0)
    }
  }, [queryClient, t, fetchAllEntitiesInternal])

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
    fetchAllEntities,
    clearDetection,
  }

  return (
    <SensitiveDetectionContext.Provider value={value}>
      {children}
    </SensitiveDetectionContext.Provider>
  )
}
