'use client'
import type { CSSProperties, FC, Ref, RefObject } from 'react'
import type { HighlightEntityInput, ImageBboxInput, ImageHighlightInput, MaskEntityInput } from './docx-highlight'
import type { UnifiedEntity } from './masking-entity-sidebar'
import type { MaskedImageEntity, MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { cn } from '@langgenius/dify-ui/cn'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { Switch } from '@langgenius/dify-ui/switch'
import { useQuery } from '@tanstack/react-query'
import { renderAsync } from 'docx-preview'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import { applyDocxHighlights, applyDocxImageOverlays, applyDocxMaskHighlights, clearDocxImageOverlays, getDocxImages, getDocxParagraphElements, HIGHLIGHT_ATTR, IMAGE_OVERLAY_ATTR, imageBboxPulse, normalizeImageBbox, scrollAndPulse } from './docx-highlight'
import MaskingEntitySidebar from './masking-entity-sidebar'

type MaskingFileCompareProps = {
  datasetId: string
  filePath: string
  /** 指定预览的脱敏版本（task_file id）；缺省展示最新版本。 */
  taskFileId?: string | null
  onBack: () => void
  /**
   * 文档禁传检测（批量任务）detection-only mode (additive, default off):
   * renders a single original panel — no masked lookup, no right panel /
   * linked scrolling / connecting line — and takes the detected entities
   * from `entities` instead of querying the doc-masking result columns.
   * Omitted (=false) keeps the standard before/after compare behaviour.
   */
  detectionOnly?: boolean
  /** External entity list for detectionOnly; skips the internal query. */
  entities?: UnifiedEntity[]
  entitiesLoading?: boolean
  /**
   * 文档上传管理 (file manager, additive): optional override for fetching the
   * original file's bytes. Omitted keeps the default
   * ``fetchLocalDocxArrayBuffer(datasetId, filePath)`` behaviour.
   */
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<ArrayBuffer>
}

/** Sidebar click target, resolved differently per panel (see DocxPreview). */
type MaskingJumpTarget = {
  kind: 'text' | 'image'
  uid: string
  paragraphIndex?: number
  imageIndex?: number
  /**
   * 0–1000 normalised box, either flat [x1,y1,x2,y2] (Qwen2-VL) or a
   * four-point polygon [[x,y] × 4] (PP-OCR) — normalised at draw time.
   */
  imageBbox?: ImageBboxInput | null
  /** Entity fill color — both overlay highlight and pulse reuse it. */
  color?: string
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
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<ArrayBuffer>
  highlightEntities?: HighlightEntityInput[]
  maskEntities?: MaskEntityInput[]
  imageHighlightEntities?: ImageHighlightInput[]
  jumpTarget?: MaskingJumpTarget | null
  jumpNonce: number
  scrollRef?: Ref<HTMLDivElement>
}> = ({
  datasetId,
  path,
  errorText,
  mode,
  dataLoader,
  highlightEntities,
  maskEntities,
  imageHighlightEntities,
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
  // Read the optional fetch override through a ref so its (unstable) identity
  // never re-triggers the load effect below.
  const dataLoaderRef = useRef(dataLoader)
  dataLoaderRef.current = dataLoader

  const writeZoom = useCallback((zoom: number) => {
    const wrapper = containerRef.current?.querySelector('.docx-wrapper') as HTMLElement | null
    if (!wrapper)
      return
    // docx-preview renders at CSS zoom 1 natively; writing '' keeps that
    // path instead of forcing a '1' string (avoids needless re-layout).
    wrapper.style.zoom = zoom >= 0.999 ? '' : String(zoom)
  }, [])

  // Shrink the rendered docx to exactly the panel width so no horizontal
  // scrollbar appears at the initial state — the panel frame itself is
  // untouched.  ``zoom`` participates in layout, so scrollbars recompute
  // correctly; only shrinks, never enlarges.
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
    writeZoom(ratio)
  }, [writeZoom])

  useEffect(() => {
    if (!docRendered) {
      naturalWidthRef.current = 0
      return
    }
    fitToWidth()
    const container = containerRef.current
    if (!container)
      return
    // Re-fit on panel resize (divider drag / window resize) so the doc
    // always fills the panel width.
    const observer = new ResizeObserver(() => {
      fitToWidth()
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [docRendered, fitToWidth])

  useEffect(() => {
    const container = containerRef.current
    if (!container)
      return
    let aborted = false
    let controller: AbortController | null = null
    const fetchBuffer = dataLoaderRef.current
      ?? ((cb?: (c: AbortController) => void) => fetchLocalDocxArrayBuffer(datasetId, path, cb))
    fetchBuffer((c) => {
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

  // Image overlay panel: after render, stack a semi-transparent coloured
  // rectangle on top of every embedded docx image that carries a non-empty
  // image entity — same palette as the text-entity highlights.  Run on both
  // panels: the original shows what will be masked, the masked shows the
  // equivalent region that has already been burned by the backend.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !docRendered)
      return
    applyDocxImageOverlays(container, imageHighlightEntities ?? [])
    return () => clearDocxImageOverlays(container)
  }, [docRendered, imageHighlightEntities])

  // Sidebar click → scroll the target into view and pulse it.  Text
  // entities jump to their highlight span (original panel) / coloured star
  // placeholder (masked panel) when one was matched, falling back to the
  // recorded paragraph in BOTH panels otherwise so the click never dies
  // silently.  Image entities scroll to the correct <img> and pulse the
  // specific bbox region (not the whole image) so users can tell which
  // portion of a picture matched.
  useEffect(() => {
    const container = containerRef.current
    if (!container || !docRendered || !jumpTarget)
      return
    // Re-fit to the default width before jumping so the connecting line /
    // highlight always measure against the same initial layout.
    fitToWidth()
    if (jumpTarget.kind === 'image') {
      const img = getDocxImages(container)[jumpTarget.imageIndex ?? 0]
      if (img)
        imageBboxPulse(img, jumpTarget.imageBbox)
      return
    }
    let el: Element | null = container.querySelector(`[${HIGHLIGHT_ATTR}="${jumpTarget.uid}"]`)
    if (!el && jumpTarget.paragraphIndex != null)
      el = getDocxParagraphElements(container)[jumpTarget.paragraphIndex] ?? null
    if (el)
      scrollAndPulse(el)
  }, [jumpTarget, jumpNonce, docRendered, mode, fitToWidth])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  // Horizontal overflow stays hidden: the doc is always fit to the panel
  // width, so only vertical scrolling is ever needed.
  return (
    <div className="relative h-full w-full">
      {/* Fetch + docx-preview render take a moment — show the shared area
          spinner (same as the txt/pdf/xlsx panels) instead of a blank panel. */}
      {!docRendered && <Loading type="area" className="absolute inset-0 z-10" />}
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
    </div>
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
      if (!wrapper || !svg || !line || !jumpTarget || !visibleRef.current) {
        line?.setAttribute('visibility', 'hidden')
        return
      }
      // Resolve the entity's box inside one panel:
      // - text entities: the coloured highlight span
      // - image entities: the persistent bbox overlay div (same uid on both
      //   panels), falling back to <img> + the normalised bbox rect.
      const resolveBox = (panel: HTMLElement | null): DOMRect | null => {
        if (!panel)
          return null
        if (jumpTarget.kind === 'text') {
          const el = panel.querySelector(`[${HIGHLIGHT_ATTR}="${jumpTarget.uid}"]`) as HTMLElement | null
          return el ? el.getBoundingClientRect() : null
        }
        const overlay = panel.querySelector(`[${IMAGE_OVERLAY_ATTR}="${jumpTarget.uid}"]`) as HTMLElement | null
        if (overlay)
          return overlay.getBoundingClientRect()
        const img = getDocxImages(panel)[jumpTarget.imageIndex ?? 0]
        if (!img)
          return null
        const ir = img.getBoundingClientRect()
        // Accept both flat AABBs and OCR quad polygons; fall back to the
        // whole image when the entity carries no usable location.
        const box = normalizeImageBbox(jumpTarget.imageBbox)
        if (box) {
          const left = ir.left + (box.x1 / 1000) * ir.width
          const top = ir.top + (box.y1 / 1000) * ir.height
          const right = ir.left + (box.x2 / 1000) * ir.width
          const bottom = ir.top + (box.y2 / 1000) * ir.height
          return new DOMRect(left, top, right - left, bottom - top)
        }
        return ir
      }
      const leftBox = resolveBox(leftRef.current)
      const rightBox = resolveBox(rightRef.current)
      if (!leftBox || !rightBox) {
        line.setAttribute('visibility', 'hidden')
        return
      }
      const wrapRect = wrapper.getBoundingClientRect()
      const leftView = leftRef.current!.getBoundingClientRect()
      const rightView = rightRef.current!.getBoundingClientRect()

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
      // Image entities scroll the same picture to the centre of both
      // panels, so both endpoints usually share one y — same-y control
      // points would then collapse the cubic into a straight line.  Bow
      // the controls upward (proportional to the gap) to reproduce the
      // arched look text entities get from their natural height delta.
      const level = Math.abs(y2 - y1) < 8
      const bow = level ? Math.min(32, Math.abs(x2 - x1) * 0.07) : 0
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1 - bow}, ${x2 - dx} ${y2 - bow}, ${x2} ${y2}`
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
    // Fit-to-width re-computation (divider drag) changes the rendered
    // .docx-wrapper size without resizing the panel itself — observe it
    // so the line follows.
    left?.querySelectorAll('.docx-wrapper').forEach(el => ro.observe(el))
    right?.querySelectorAll('.docx-wrapper').forEach(el => ro.observe(el))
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
      className="pointer-events-none absolute top-0 left-0 z-20 overflow-visible"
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

/** localStorage key for the linked-scrolling toggle (default: on). */
const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'

const MaskingFileCompare: FC<MaskingFileCompareProps> = ({
  datasetId,
  filePath,
  taskFileId: requestedTaskFileId = null,
  onBack,
  detectionOnly = false,
  entities: externalEntities,
  entitiesLoading: externalEntitiesLoading = false,
  dataLoader,
}) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(true)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  // The matched masked task-file row (holds the detected-entity detail id).
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  // Entity type sidebar is closed by default (consistent with other pages).
  const [showSidebar, setShowSidebar] = useState(true)
  // Linked scrolling of the two preview panels, on by default; the choice
  // is persisted like the divider width.
  const [scrollSync, setScrollSync] = useState<boolean>(() => {
    if (typeof window !== 'undefined')
      return localStorage.getItem(SCROLL_SYNC_STORAGE_KEY) !== '0'
    return true
  })
  const toggleScrollSync = useCallback(() => {
    setScrollSync((prev) => {
      const next = !prev
      localStorage.setItem(SCROLL_SYNC_STORAGE_KEY, next ? '1' : '0')
      return next
    })
  }, [])
  // Currently jumped-to entity + a nonce so repeated clicks on the same
  // entity re-trigger the scroll/pulse.
  const [jumpTarget, setJumpTarget] = useState<MaskingJumpTarget | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)

  // Entities are fetched here (not in the sidebar) so both preview panels and
  // the sidebar share the same list.  In detectionOnly mode the entities are
  // injected via props and the masking query is skipped entirely.
  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    enabled: !!taskFileId && !detectionOnly,
  })

  const queriedEntities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    const text: UnifiedEntity[] = (entitiesData.text_entities || []).map((e: MaskedTextEntity, i) => ({
      key: `t-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      start: e.start,
      end: e.end,
      mask_start: e.mask_start,
      mask_end: e.mask_end,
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
      image_bbox: e.image_bbox,
    }))
    return [...text, ...image]
  }, [entitiesData])

  // Effective entity list: injected (detectionOnly) or queried (doc-masking).
  const entities = detectionOnly ? (externalEntities ?? []) : queriedEntities
  const effectiveEntitiesLoading = detectionOnly ? externalEntitiesLoading : entitiesLoading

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

  // Image highlight styles — same palette as text so users recognise the
  // same token family across both panels.  Both the original (what *will*
  // be masked) and the masked (what was *already* burned) panels render the
  // same set of overlays so they line up 1:1.
  const imageHighlightEntities = useMemo<ImageHighlightInput[]>(() => entities
    .filter(e => e.kind === 'image' && e.image_index != null && e.image_bbox != null)
    .map(e => ({
      uid: e.key,
      image_index: e.image_index!,
      image_bbox: e.image_bbox,
      style: entityTokenStyle(e.code, e.entity_type),
    })), [entities])

  // uid -> token background colour, used to tint the connecting line and
  // every image entity overlay / pulse the same palette as the text-entity
  // highlights.  Covers both text and image entities so handleEntityClick
  // can pick a stable colour without re-deriving the style on every render.
  const entityColorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const e of highlightEntities) {
      const bg = e.style.backgroundColor
      if (bg)
        map.set(e.uid, String(bg))
    }
    for (const e of imageHighlightEntities) {
      const bg = e.style.backgroundColor
      if (bg)
        map.set(e.uid, String(bg))
    }
    return map
  }, [highlightEntities, imageHighlightEntities])

  const leftPreviewRef = useRef<HTMLDivElement>(null)
  const rightPreviewRef = useRef<HTMLDivElement>(null)

  // Linked scrolling: scrolling one panel scrolls the other so the same
  // paragraph stays in view.  Plain scrollTop-ratio mapping drifts because
  // the panels can differ in width (resizable divider) and therefore in
  // line-wrapping/total height — instead we anchor on the matching body
  // paragraph (the masked doc keeps identical paragraph order) and
  // interpolate between adjacent ones.  rAF-coalesced with a guard flag so
  // the programmatic scroll does not ping-pong back.
  useEffect(() => {
    const left = leftPreviewRef.current
    const right = rightPreviewRef.current
    // Detection-only mode has a single panel — no linked scrolling.
    if (!scrollSync || detectionOnly || !left || !right)
      return

    let applying = false
    let rafId = 0
    let settleTimer = 0
    let source: HTMLDivElement = left

    const syncFrom = (src: HTMLDivElement) => {
      const tgt = src === left ? right : left
      const srcParagraphs = getDocxParagraphElements(src)
      const tgtParagraphs = getDocxParagraphElements(tgt)
      const srcMax = src.scrollHeight - src.clientHeight
      const tgtMax = tgt.scrollHeight - tgt.clientHeight
      if (tgtMax <= 0)
        return
      let nextTop: number
      if (srcMax <= 0 || srcParagraphs.length === 0 || tgtParagraphs.length === 0 || srcParagraphs.length !== tgtParagraphs.length) {
        // Still rendering, or structures do not line up: fall back to
        // scroll-ratio mapping.
        nextTop = srcMax > 0 ? (src.scrollTop / srcMax) * tgtMax : 0
      }
      else {
        // Anchor a quarter-way into the viewport — aligns the paragraph
        // the user is reading while tolerating per-panel height drift.
        const anchorOffset = src.clientHeight * 0.25
        const anchor = src.scrollTop + anchorOffset
        const srcRectTop = src.getBoundingClientRect().top
        const tgtRectTop = tgt.getBoundingClientRect().top
        const relTop = (el: HTMLElement, rectTop: number, scrollTop: number) =>
          el.getBoundingClientRect().top - rectTop + scrollTop
        // Virtual 0 / scrollHeight boundaries keep the mapping continuous
        // above the first and below the last paragraph (covers headings,
        // images and inter-paragraph gaps).
        const srcMarks = [0, ...srcParagraphs.map(p => relTop(p, srcRectTop, src.scrollTop)), src.scrollHeight]
        const tgtMarks = [0, ...tgtParagraphs.map(p => relTop(p, tgtRectTop, tgt.scrollTop)), tgt.scrollHeight]
        let k = 0
        while (k < srcMarks.length - 2 && anchor > (srcMarks[k + 1] ?? Number.POSITIVE_INFINITY))
          k++
        const srcFrom = srcMarks[k] ?? 0
        const srcTo = srcMarks[k + 1] ?? src.scrollHeight
        const tgtFrom = tgtMarks[k] ?? 0
        const tgtTo = tgtMarks[k + 1] ?? tgt.scrollHeight
        const span = srcTo - srcFrom
        const fraction = span > 0 ? Math.min(1, Math.max(0, (anchor - srcFrom) / span)) : 0
        const targetAnchor = tgtFrom + fraction * (tgtTo - tgtFrom)
        nextTop = targetAnchor - anchorOffset
      }
      applying = true
      tgt.scrollTop = Math.min(tgtMax, Math.max(0, nextTop))
      // The programmatic scroll event is dispatched before the next frame.
      requestAnimationFrame(() => {
        applying = false
      })
    }

    const schedule = (src: HTMLDivElement) => {
      source = src
      if (rafId)
        return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        syncFrom(source)
      })
    }

    const onScroll = (e: Event) => {
      if (applying)
        return
      schedule(e.target === right ? right : left)
    }

    // Re-align after async docx rendering / highlight wrapping, panel
    // resize (divider drag) and the resulting fit-to-width re-zoom;
    // debounced so bursts collapse into a single sync.
    const settle = () => {
      window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => schedule(left), 120)
    }

    left.addEventListener('scroll', onScroll, { passive: true })
    right.addEventListener('scroll', onScroll, { passive: true })
    const resizeObserver = new ResizeObserver(settle)
    resizeObserver.observe(left)
    resizeObserver.observe(right)
    const mutationObserver = new MutationObserver(settle)
    mutationObserver.observe(left, { childList: true, subtree: true })
    mutationObserver.observe(right, { childList: true, subtree: true })

    // Align immediately when linking is switched on.
    schedule(left)

    return () => {
      left.removeEventListener('scroll', onScroll)
      right.removeEventListener('scroll', onScroll)
      resizeObserver.disconnect()
      mutationObserver.disconnect()
      if (rafId)
        cancelAnimationFrame(rafId)
      window.clearTimeout(settleTimer)
    }
    // Re-bind once the masked panel finishes loading and mounts its ref.
  }, [scrollSync, loadingMasked, maskedPath, detectionOnly])

  // Masked-panel input: colour the placeholders the masker wrote.  Entities
  // carry the exact rewritten offsets (mask_start/mask_end) — no inference
  // from the replacement characters is involved anywhere.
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
      // Actual masked offsets (sub-range when a type has a mask_char_rule);
      // fall back to the full entity span so old masked files keep working.
      start: e.mask_start ?? e.start!,
      end: e.mask_end ?? e.end!,
      style: entityTokenStyle(e.code, e.entity_type),
    })), [entities])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    setJumpTarget({
      kind: ent.kind,
      uid: ent.key,
      paragraphIndex: ent.kind === 'text' ? ent.location?.paragraph_index : undefined,
      imageIndex: ent.kind === 'image' ? ent.image_index : undefined,
      imageBbox: ent.kind === 'image' ? ent.image_bbox ?? null : null,
      color: entityColorMap.get(ent.key),
    })
    setJumpNonce(n => n + 1)
  }, [entityColorMap])

  const originalName = filePath.split(/[\\/]/).pop() || filePath

  // Look up the latest masked output for this original file (skipped in
  // detectionOnly mode — the 文档禁传检测 pipeline has no masked output).
  useEffect(() => {
    if (detectionOnly)
      return
    let cancelled = false
    getMaskedFileByOriginalPath(datasetId, filePath, requestedTaskFileId)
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
  }, [datasetId, filePath, detectionOnly, requestedTaskFileId])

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
          <div className="flex shrink-0 items-center">
            {/* Linked-scroll status switch — same StatusDot + state text +
                Switch pattern as the tracing config popup. Detection-only
                mode has a single panel, so the toggle is hidden. */}
            {!detectionOnly && (
              <div
                className="flex h-8 items-center gap-1.5 rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg px-2.5 shadow-xs shadow-shadow-shadow-3 backdrop-blur-[5px]"
                title={t('docMasking.toggleScrollSync', { ns: 'datasetDocuments' })}
              >
                <StatusDot status={scrollSync ? 'success' : 'disabled'} />
                <span className={cn(
                  'system-xs-semibold-uppercase whitespace-nowrap',
                  scrollSync ? 'text-util-colors-green-green-600' : 'text-text-tertiary',
                )}
                >
                  {t('docMasking.scrollSync', { ns: 'datasetDocuments' })}
                </span>
                <Switch
                  className="ml-1"
                  checked={scrollSync}
                  onCheckedChange={toggleScrollSync}
                />
              </div>
            )}
            {(taskFileId || detectionOnly) && (
              <button
                type="button"
                aria-label={t('docMasking.toggleEntitySidebar', { ns: 'datasetDocuments' })}
                aria-pressed={showSidebar}
                title={t('docMasking.toggleEntitySidebar', { ns: 'datasetDocuments' })}
                onClick={() => setShowSidebar(v => !v)}
                className="ml-2 cursor-pointer rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg p-2 shadow-xs shadow-shadow-shadow-3 backdrop-blur-[5px] hover:border-components-button-secondary-border-hover hover:bg-components-button-secondary-bg-hover"
              >
                {showSidebar
                  ? <span className="i-ri-layout-left-2-line size-4 text-components-button-secondary-text" />
                  : <span className="i-ri-layout-right-2-line size-4 text-components-button-secondary-text" />}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Previews + entity type sidebar */}
      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
        {/* Two preview panels */}
        <div
          ref={containerRef}
          className={`relative flex min-h-0 min-w-0 grow gap-1 ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
        >
          {/* Left: original (detectionOnly: the only panel, full width) */}
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: detectionOnly ? '100%' : `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {detectionOnly
                  ? originalName
                  : t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <DocxPreview
                datasetId={datasetId}
                path={filePath}
                errorText={loadErrorText}
                mode="original"
                dataLoader={dataLoader}
                highlightEntities={highlightEntities}
                imageHighlightEntities={imageHighlightEntities}
                jumpTarget={jumpTarget}
                jumpNonce={jumpNonce}
                scrollRef={leftPreviewRef}
              />
            </div>
          </div>

          {!detectionOnly && (
            <>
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
                      imageHighlightEntities={imageHighlightEntities}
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
            </>
          )}
        </div>

        {/* Right: detected sensitive-type sidebar (mirrors detection page).
            Detection-only mode always offers the sidebar (entities come
            from the offline detection results via props). */}
        {showSidebar && (taskFileId || detectionOnly) && (
          <MaskingEntitySidebar
            entities={entities}
            loading={effectiveEntitiesLoading}
            onEntityClick={handleEntityClick}
          />
        )}
      </div>
    </div>
  )
}

export default MaskingFileCompare
