'use client'
import type { CSSProperties, FC, Ref, RefObject } from 'react'
import type { HighlightEntityInput, MaskEntityInput } from './docx-highlight'
import type { UnifiedEntity } from './masking-entity-sidebar'
import type { MaskedImageEntity, MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { useQuery } from '@tanstack/react-query'
import { renderAsync } from 'docx-preview'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import { applyDocxHighlights, applyDocxMaskHighlights, getDocxParagraphElements, HIGHLIGHT_ATTR, scrollAndPulse } from './docx-highlight'
import MaskingEntitySidebar from './masking-entity-sidebar'

type MaskingFileCompareProps = {
  datasetId: string
  filePath: string
  onBack: () => void
}

/** Sidebar click target, resolved differently per panel (see DocxPreview). */
type MaskingJumpTarget = {
  kind: 'text' | 'image'
  uid: string
  paragraphIndex?: number
  imageIndex?: number
}

/**
 * Renders a single docx file into a scrollable container via docx-preview.
 * Local files must be fetched through the authenticated console API client
 * (cookie/CORS handled by the shared base fetch); a hand-rolled fetch would
 * miss credentials and get 401.
 */
const DocxPreview: FC<{
  datasetId: string
  path: string
  errorText: string
  mode: 'original' | 'masked'
  highlightEntities?: HighlightEntityInput[]
  maskEntities?: MaskEntityInput[]
  jumpTarget?: MaskingJumpTarget | null
  jumpNonce: number
  scrollRef?: Ref<HTMLDivElement>
}> = ({
  datasetId,
  path,
  errorText,
  mode,
  highlightEntities,
  maskEntities,
  jumpTarget,
  jumpNonce,
  scrollRef,
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  // Path of the docx currently rendered in the container — lets the
  // highlight/jump effects ignore the stale DOM while a new file loads.
  const [renderedPath, setRenderedPath] = useState<string | null>(null)
  const docRendered = renderedPath === path
  // Natural (un-zoomed) content width of the rendered docx, for fit-to-width.
  const naturalWidthRef = useRef(0)

  // Shrink the rendered docx to exactly the panel width so no horizontal
  // scrollbar appears — the panel frame itself is untouched.  ``zoom`` (like
  // the markdown preview's 0.85) participates in layout, so scrollbars
  // recompute correctly; only shrink, never enlarge.
  const fitToWidth = useCallback(() => {
    const container = containerRef.current
    const wrapper = container?.querySelector('.docx-wrapper') as HTMLElement | null
    if (!container || !wrapper)
      return
    if (naturalWidthRef.current === 0) {
      wrapper.style.zoom = ''
      naturalWidthRef.current = container.scrollWidth
    }
    const ratio = naturalWidthRef.current > 0
      ? Math.min(1, (container.clientWidth - 2) / naturalWidthRef.current)
      : 1
    wrapper.style.zoom = ratio >= 1 ? '' : String(ratio)
  }, [])

  useEffect(() => {
    if (!docRendered) {
      naturalWidthRef.current = 0
      return
    }
    fitToWidth()
    const container = containerRef.current
    if (!container)
      return
    // Re-fit when the panel is resized (divider drag / window resize).
    const observer = new ResizeObserver(() => fitToWidth())
    observer.observe(container)
    return () => observer.disconnect()
  }, [docRendered, fitToWidth])

  useEffect(() => {
    const container = containerRef.current
    if (!container)
      return
    let aborted = false
    let controller: AbortController | null = null
    fetchLocalDocxArrayBuffer(datasetId, path, (c) => {
      controller = c
    })
      .then((buffer) => {
        if (!aborted)
          return renderAsync(buffer, container, undefined, { inWrapper: true })
      })
      .then(() => {
        if (!aborted)
          setRenderedPath(path)
      })
      .catch(() => {
        if (!aborted)
          setFailed(true)
      })
    return () => {
      aborted = true
      controller?.abort()
      container.innerHTML = ''
    }
  }, [datasetId, path])

  // Original panel: colour every sensitive entity occurrence after render.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !docRendered || mode !== 'original')
      return
    applyDocxHighlights(container, highlightEntities ?? [])
  }, [docRendered, highlightEntities, mode])

  // Masked panel: colour the equal-length star placeholders (mapped back to
  // their source entities) after render.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !docRendered || mode !== 'masked')
      return
    applyDocxMaskHighlights(container, maskEntities ?? [])
  }, [docRendered, maskEntities, mode])

  // Sidebar click → scroll the target into view and pulse it.  In the
  // original panel a text entity jumps to its highlight span; in the masked
  // panel it jumps to the coloured star placeholder when one was matched,
  // falling back to the recorded paragraph otherwise.  Image entities jump
  // to the image element in both panels.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !docRendered || !jumpTarget)
      return
    let el: Element | null = null
    if (jumpTarget.kind === 'image') {
      el = container.querySelectorAll('img')[jumpTarget.imageIndex ?? 0] ?? null
    }
    else if (mode === 'original') {
      el = container.querySelector(`[${HIGHLIGHT_ATTR}="${jumpTarget.uid}"]`)
    }
    else {
      el = container.querySelector(`[${HIGHLIGHT_ATTR}="${jumpTarget.uid}"]`)
      if (!el && jumpTarget.paragraphIndex != null)
        el = getDocxParagraphElements(container)[jumpTarget.paragraphIndex] ?? null
    }
    if (el)
      scrollAndPulse(el)
  }, [jumpTarget, jumpNonce, docRendered, mode])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  // overflow-x is hidden by design: fit-to-width zoom always scales the docx
  // to the full panel width, so horizontal scrolling is never needed (the
  // hidden overflow also suppresses the sub-pixel rounding scrollbar).
  return (
    <div
      ref={(node) => {
        containerRef.current = node
        if (typeof scrollRef === 'function')
          scrollRef(node)
        else if (scrollRef)
          scrollRef.current = node
      }}
      className="h-full w-full overflow-x-hidden overflow-y-auto px-4 py-3"
    />
  )
}

/**
 * Draws a single coloured line between the highlighted occurrence of the
 * currently-selected entity in the original (left) panel and its masked
 * placeholder (right) panel.  Endpoints are clipped to each panel's visible
 * viewport so a scrolled-out highlight still anchors the line to the edge.
 */
const ConnectionOverlay: FC<{
  wrapperRef: RefObject<HTMLDivElement>
  leftRef: RefObject<HTMLDivElement>
  rightRef: RefObject<HTMLDivElement>
  jumpTarget: MaskingJumpTarget | null
  jumpNonce: number
  colorMap: Map<string, string>
}> = ({ wrapperRef, leftRef, rightRef, jumpTarget, jumpNonce, colorMap }) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const lineRef = useRef<SVGPathElement>(null)
  // The line lives only as long as the jump-highlight pulse (2.5s, matching
  // scrollAndPulse's class-removal timeout), then auto-hides.
  const visibleRef = useRef(false)

  useEffect(() => {
    if (jumpNonce === 0)
      return
    visibleRef.current = true
    const line = lineRef.current
    line?.setAttribute('visibility', 'visible')
    const timer = setTimeout(() => {
      visibleRef.current = false
      line?.setAttribute('visibility', 'hidden')
    }, 2500)
    return () => clearTimeout(timer)
  }, [jumpNonce])

  useEffect(() => {
    const draw = () => {
      const wrapper = wrapperRef.current
      const svg = svgRef.current
      const line = lineRef.current
      if (!wrapper || !svg || !line || !jumpTarget || jumpTarget.kind !== 'text' || !visibleRef.current) {
        line?.setAttribute('visibility', 'hidden')
        return
      }
      const leftEl = leftRef.current?.querySelector(`[${HIGHLIGHT_ATTR}="${jumpTarget.uid}"]`) as HTMLElement | null
      const rightEl = rightRef.current?.querySelector(`[${HIGHLIGHT_ATTR}="${jumpTarget.uid}"]`) as HTMLElement | null
      if (!leftEl || !rightEl) {
        line.setAttribute('visibility', 'hidden')
        return
      }
      const wrapRect = wrapper.getBoundingClientRect()
      const leftView = leftRef.current!.getBoundingClientRect()
      const rightView = rightRef.current!.getBoundingClientRect()
      const leftBox = leftEl.getBoundingClientRect()
      const rightBox = rightEl.getBoundingClientRect()

      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
      const x1 = clamp((leftBox.left + leftBox.right) / 2, leftView.left, leftView.right) - wrapRect.left
      const y1 = clamp((leftBox.top + leftBox.bottom) / 2, leftView.top, leftView.bottom) - wrapRect.top
      const x2 = clamp((rightBox.left + rightBox.right) / 2, rightView.left, rightView.right) - wrapRect.left
      const y2 = clamp((rightBox.top + rightBox.bottom) / 2, rightView.top, rightView.bottom) - wrapRect.top

      svg.setAttribute('width', String(wrapRect.width))
      svg.setAttribute('height', String(wrapRect.height))
      // Smooth horizontal S-curve: cubic bezier whose control points share
      // the y of their endpoint and are pulled apart horizontally, so the
      // line arcs naturally between the two panels.
      const dx = Math.max(60, Math.abs(x2 - x1) * 0.65)
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      line.setAttribute('d', d)
      const color = colorMap.get(jumpTarget.uid) ?? '#295eff'
      line.setAttribute('stroke', color)
      line.setAttribute('visibility', 'visible')
    }

    let raf = 0
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }
    draw()

    const left = leftRef.current
    const right = rightRef.current
    const wrapper = wrapperRef.current
    left?.addEventListener('scroll', schedule, { passive: true })
    right?.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    if (left)
      ro.observe(left)
    if (right)
      ro.observe(right)
    if (wrapper)
      ro.observe(wrapper)
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(raf)
      left?.removeEventListener('scroll', schedule)
      right?.removeEventListener('scroll', schedule)
      ro.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [wrapperRef, leftRef, rightRef, jumpTarget, jumpNonce, colorMap])

  return (
    <svg
      ref={svgRef}
      className="pointer-events-none absolute top-0 left-0 z-20"
      aria-hidden="true"
    >
      <path
        ref={lineRef}
        fill="none"
        strokeWidth={1.5}
        strokeLinecap="round"
        opacity={0.8}
      />
    </svg>
  )
}

const MaskingFileCompare: FC<MaskingFileCompareProps> = ({ datasetId, filePath, onBack }) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(true)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  // The matched masked task-file row (holds the detected-entity detail id).
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  // Entity type sidebar is closed by default (consistent with other pages).
  const [showSidebar, setShowSidebar] = useState(true)
  // Currently jumped-to entity + a nonce so repeated clicks on the same
  // entity re-trigger the scroll/pulse.
  const [jumpTarget, setJumpTarget] = useState<MaskingJumpTarget | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)

  // Entities are fetched here (not in the sidebar) so both preview panels and
  // the sidebar share the same list.
  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    enabled: !!taskFileId,
  })

  const entities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    const text: UnifiedEntity[] = (entitiesData.text_entities || []).map((e: MaskedTextEntity, i) => ({
      key: `t-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      start: e.start,
      end: e.end,
      prob: e.prob,
      source: e.source,
      privacy_level: e.privacy_level,
      kind: 'text' as const,
      location: e.location,
    }))
    const image: UnifiedEntity[] = (entitiesData.image_entities || []).map((e: MaskedImageEntity, i) => ({
      key: `i-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      prob: e.prob,
      source: e.source,
      kind: 'image' as const,
      image_index: e.image_index,
    }))
    return [...text, ...image]
  }, [entitiesData])

  // Entity token style shared by both panels — same palette as the detection
  // page tokens (resolveEntityConfig) plus the token padding/radius.
  const entityTokenStyle = (code?: string | null, entityType?: string) => ({
    ...resolveEntityConfig(code, entityType).style,
    // Plain inline (NOT inline-block): justified docx paragraphs cannot
    // stretch inside an atomic box, which piles the line's slack into
    // the gaps right before/after the token — inline keeps the
    // justification distribution even across the whole line.
    padding: '0 6px',
    borderRadius: '4px',
    fontWeight: 500,
  } as CSSProperties)

  // Original-panel highlight styles.
  const highlightEntities = useMemo<HighlightEntityInput[]>(() => entities
    .filter(e => e.kind === 'text' && e.entity_text)
    .map((e) => {
      return {
        uid: e.key,
        text: e.entity_text,
        style: entityTokenStyle(e.code, e.entity_type),
        paragraphIndex: e.location?.paragraph_index,
        start: e.start,
      }
    }), [entities])

  // uid -> token background colour, used to tint the connecting line the same
  // colour as the entity highlight on both panels.
  const entityColorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const e of highlightEntities) {
      const bg = e.style.backgroundColor
      if (bg)
        map.set(e.uid, String(bg))
    }
    return map
  }, [highlightEntities])

  const leftPreviewRef = useRef<HTMLDivElement>(null)
  const rightPreviewRef = useRef<HTMLDivElement>(null)

  // Masked-panel input: colour the star placeholders.  Cluster-overlap and
  // star-run anchoring are handled inside applyDocxMaskHighlights; pass the
  // raw recorded spans.
  const maskedHighlightEntities = useMemo<MaskEntityInput[]>(() => entities
    .filter(e =>
      e.kind === 'text'
      && e.location?.paragraph_index != null
      && e.start != null
      && e.end != null,
    )
    .map(e => ({
      uid: e.key,
      paragraphIndex: e.location!.paragraph_index,
      start: e.start!,
      end: e.end!,
      style: entityTokenStyle(e.code, e.entity_type),
    })), [entities])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    setJumpTarget({
      kind: ent.kind,
      uid: ent.key,
      paragraphIndex: ent.kind === 'text' ? ent.location?.paragraph_index : undefined,
      imageIndex: ent.kind === 'image' ? ent.image_index : undefined,
    })
    setJumpNonce(n => n + 1)
  }, [])

  const originalName = filePath.split(/[\\/]/).pop() || filePath

  // Look up the latest masked output for this original file
  useEffect(() => {
    let cancelled = false
    getMaskedFileByOriginalPath(datasetId, filePath)
      .then((res) => {
        if (cancelled)
          return
        setTaskFileId(res.file?.id ?? null)
        const output = res.file?.output_path
        if (output)
          setMaskedPath(output)
        else
          setMaskedNotFound(true)
      })
      .catch(() => {
        if (!cancelled)
          setMaskedNotFound(true)
      })
      .finally(() => {
        if (!cancelled)
          setLoadingMasked(false)
      })
    return () => {
      cancelled = true
    }
  }, [datasetId, filePath])

  // ---- Resizable divider between the two panels ----
  const RESIZE_STORAGE_KEY = 'doc-masking-compare-left-width'
  const DEFAULT_LEFT_WIDTH = 50
  const MIN_WIDTH = 20

  const containerRef = useRef<HTMLDivElement>(null)
  const [leftPercent, setLeftPercent] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem(RESIZE_STORAGE_KEY)
      if (saved) {
        const parsed = Number.parseFloat(saved)
        if (Number.isFinite(parsed) && parsed >= MIN_WIDTH && parsed <= 100 - MIN_WIDTH)
          return parsed
      }
    }
    return DEFAULT_LEFT_WIDTH
  })
  const isDraggingRef = useRef(false)
  const startXRef = useRef(0)
  const startPercentRef = useRef(0)

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    isDraggingRef.current = true
    startXRef.current = e.clientX
    startPercentRef.current = leftPercent
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }, [leftPercent])

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current || !containerRef.current)
        return
      const containerWidth = containerRef.current.offsetWidth
      const delta = e.clientX - startXRef.current
      const deltaPercent = (delta / containerWidth) * 100
      let next = startPercentRef.current + deltaPercent
      next = Math.max(MIN_WIDTH, Math.min(next, 100 - MIN_WIDTH))
      setLeftPercent(next)
    }
    const handleMouseUp = () => {
      if (!isDraggingRef.current)
        return
      isDraggingRef.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      localStorage.setItem(RESIZE_STORAGE_KEY, String(leftPercent))
    }
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [leftPercent])

  const loadErrorText = t('docMasking.previewLoadError', { ns: 'datasetDocuments' })
  const notFoundText = t('docMasking.noMaskedVersion', { ns: 'datasetDocuments' })

  const maskedName = maskedPath ? maskedPath.split(/[\\/]/).pop() : ''

  return (
    <div className="flex h-full flex-col">
      {/* Top bar: back button + titles */}
      <div className="flex shrink-0 items-center gap-3 border-b border-divider-subtle py-2 pr-3 pl-3">
        <button
          type="button"
          onClick={onBack}
          className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border-none bg-transparent px-2 text-sm text-text-secondary hover:bg-state-base-hover"
        >
          <span className="i-ri-arrow-left-line size-4" />
          {t('docMasking.back', { ns: 'datasetDocuments' })}
        </button>
        <div className="flex grow items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          {taskFileId && (
            <button
              type="button"
              onClick={() => setShowSidebar(v => !v)}
              className={`flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 text-sm transition-colors ${
                showSidebar
                  ? 'border-components-button-secondary-accent-border bg-state-accent-hover text-text-accent'
                  : 'border-components-button-secondary-border bg-components-button-secondary-bg text-text-secondary hover:bg-state-base-hover'
              }`}
              title={t('docMasking.toggleEntitySidebar', { ns: 'datasetDocuments' })}
            >
              <span className="i-ri-shield-user-line size-4" />
              {t('docMasking.entitySidebar', { ns: 'datasetDocuments' })}
            </button>
          )}
        </div>
      </div>

      {/* Previews + entity type sidebar */}
      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
        {/* Two preview panels */}
        <div
          ref={containerRef}
          className={`relative flex min-h-0 min-w-0 grow gap-1 ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
        >
          {/* Left: original */}
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <DocxPreview
                datasetId={datasetId}
                path={filePath}
                errorText={loadErrorText}
                mode="original"
                highlightEntities={highlightEntities}
                jumpTarget={jumpTarget}
                jumpNonce={jumpNonce}
                scrollRef={leftPreviewRef}
              />
            </div>
          </div>

          {/* Resizable divider */}
          <div
            onMouseDown={handleResizeStart}
            className={`group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center ${
              isDraggingRef.current ? 'bg-text-accent/30' : 'hover:bg-text-accent/20'
            }`}
          >
            <div className={`h-8 w-0.5 rounded-full transition-colors ${
              isDraggingRef.current ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent'
            }`}
            />
          </div>

          {/* Right: masked */}
          <div
            className="flex min-w-0 grow flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={maskedName}>
                {t('docMasking.maskedFileLabel', { ns: 'datasetDocuments', name: maskedName || '-' })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              {loadingMasked && <Loading type="area" />}
              {!loadingMasked && maskedNotFound && (
                <div className="flex h-full items-center justify-center p-4 system-sm-regular text-text-tertiary">
                  {notFoundText}
                </div>
              )}
              {!loadingMasked && !maskedNotFound && maskedPath && (
                <DocxPreview
                  datasetId={datasetId}
                  path={maskedPath}
                  errorText={loadErrorText}
                  mode="masked"
                  maskEntities={maskedHighlightEntities}
                  jumpTarget={jumpTarget}
                  jumpNonce={jumpNonce}
                  scrollRef={rightPreviewRef}
                />
              )}
            </div>
          </div>

          {/* Connecting line between the selected entity's highlights */}
          <ConnectionOverlay
            wrapperRef={containerRef}
            leftRef={leftPreviewRef}
            rightRef={rightPreviewRef}
            jumpTarget={jumpTarget}
            jumpNonce={jumpNonce}
            colorMap={entityColorMap}
          />
        </div>

        {/* Right: detected sensitive-type sidebar (mirrors detection page) */}
        {showSidebar && taskFileId && (
          <MaskingEntitySidebar
            entities={entities}
            loading={entitiesLoading}
            onEntityClick={handleEntityClick}
          />
        )}
      </div>
    </div>
  )
}

export default MaskingFileCompare
