'use client'
import type { FC, RefObject } from 'react'
import type { UnifiedEntity } from './masking-entity-sidebar'
import { cn } from '@langgenius/dify-ui/cn'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { Switch } from '@langgenius/dify-ui/switch'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { API_PREFIX } from '@/config'
import { fetchHtmlPreviewText, getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import MaskingEntitySidebar from './masking-entity-sidebar'

type HtmlFileCompareProps = {
  datasetId: string
  filePath: string
  onBack: () => void
  /**
   * Detection-only mode (additive, default off): renders a single original
   * pane and takes the detected entities from `entities` instead of querying
   * the doc-masking result columns.
   */
  detectionOnly?: boolean
  entities?: UnifiedEntity[]
  entitiesLoading?: boolean
  /**
   * Detection task file id for offline-detection preview: drives the
   * backend html-preview highlight injection. In compare mode it instead
   * selects the exact masked version to render (「点哪行看哪行」);
   * omitted shows the latest version.
   */
  taskFileId?: string
  /**
   * 文档上传管理 (file manager, additive): optional override for fetching the
   * original pane's HTML text. Omitted keeps the default
   * ``fetchHtmlPreviewText(datasetId, filePath, panel, taskFileId)`` behaviour.
   */
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<string>
}

type JumpTarget = {
  uid: string
}

/** Span box in the iframe's client (visual) coordinate space. */
type Box = { left: number, right: number, top: number, bottom: number }

const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'
const RESIZE_STORAGE_KEY = 'doc-masking-compare-left-width'
const DEFAULT_LEFT_WIDTH = 50
const MIN_WIDTH = 20

/**
 * Insert a <base> tag so root-relative asset URLs resolve against the API
 * origin — matching what a direct cross-origin iframe src used to do.
 */
function injectHtmlBase(html: string, origin: string): string {
  if (/<base\s/i.test(html))
    return html
  const tag = `<base href="${origin}/">`
  if (/<head[^>]*>/i.test(html))
    return html.replace(/<head[^>]*>/i, m => `${m}${tag}`)
  if (/<html[^>]*>/i.test(html))
    return html.replace(/<html[^>]*>/i, m => `${m}<head>${tag}</head>`)
  if (/^<!doctype[^>]*>/i.test(html))
    return html.replace(/^(<!doctype[^>]*>)/i, m => `${m}${tag}`)
  return `${tag}${html}`
}

/**
 * Build the uid from an entity's sidebar key: ``t-{i}`` → ``html-ent-{i}``
 * (backend-injected text span), ``i-{i}`` → ``html-img-{i}`` (tagged <img>).
 */
function uidForEntity(ent: UnifiedEntity): string | null {
  const m = /^([ti])-(\d+)$/.exec(ent.key || '')
  if (!m)
    return null
  return m[1] === 't' ? `html-ent-${m[2]}` : `html-img-${m[2]}`
}

const HtmlPreviewPane: FC<{
  datasetId: string
  path: string
  panel: 'original' | 'masked'
  taskFileId: string | null
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<string>
  jumpTarget: JumpTarget | null
  jumpNonce: number
  iframeRef: RefObject<HTMLIFrameElement | null>
  onLoaded?: () => void
}> = ({ datasetId, path, panel, taskFileId, dataLoader, jumpTarget, jumpNonce, iframeRef, onLoaded }) => {
  const { t } = useTranslation()
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const blobUrlRef = useRef<string | null>(null)
  // Read the optional fetch override through a ref so its (unstable) identity
  // never re-triggers the load effect below.
  const dataLoaderRef = useRef(dataLoader)
  dataLoaderRef.current = dataLoader

  // The compare view reads the document DOM (zoom fit, jump highlight, scroll
  // sync), so the HTML is fetched with auth and loaded via a blob URL — a
  // direct cross-origin iframe src (web :3000 vs API :5001) would make
  // contentDocument/contentWindow access throw SecurityError. The <base>
  // injection keeps root-relative assets resolving against the API origin.
  useEffect(() => {
    let cancelled = false
    let controller: AbortController | null = null
    const fetchText = dataLoaderRef.current
      ?? ((cb?: (c: AbortController) => void) => fetchHtmlPreviewText(datasetId, path, panel, taskFileId, cb))
    fetchText((c) => {
      controller = c
    })
      .then((html) => {
        if (cancelled)
          return
        const baseOrigin = new URL(API_PREFIX, window.location.origin).origin
        // charset=utf-8 must be declared on the blob itself: without a
        // transport-level encoding the browser sniffs the document's stale
        // <meta charset> (often gb2312/gbk from the saved source page) and
        // decodes the backend's UTF-8 bytes as that — mojibake.
        const url = URL.createObjectURL(new Blob([injectHtmlBase(html, baseOrigin)], { type: 'text/html;charset=utf-8' }))
        blobUrlRef.current = url
        setSrc(url)
        setFailed(false)
      })
      .catch(() => {
        if (!cancelled) {
          setSrc(null)
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
      controller?.abort()
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current)
        blobUrlRef.current = null
      }
    }
  }, [datasetId, path, panel, taskFileId])

  // Fit-to-width: the previewed pages are authored for desktop widths and
  // overflow the pane horizontally. Same-origin access (sandbox
  // allow-same-origin) lets us zoom the document down so its natural width
  // exactly matches the iframe — no horizontal scrollbar. Only shrinks,
  // never upscales.
  // The natural width is measured ONCE per document load (reset zoom → read
  // scrollWidth → cache) plus a couple of delayed re-measures for late
  // images/webfonts. Divider dragging then only re-applies the cached ratio:
  // measuring scrollWidth per resize forced a synchronous layout of the whole
  // iframe document on every mousemove, which made the drag feel sticky.
  const naturalWidthRef = useRef<number | null>(null)

  const applyZoom = useCallback(() => {
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    const natural = naturalWidthRef.current
    if (!iframe || !doc || !natural)
      return
    const view = iframe.clientWidth
    const root = doc.documentElement
    root.style.zoom = view > 0 && natural > view + 1 ? String(view / natural) : ''
  }, [iframeRef])

  const measureNatural = useCallback(() => {
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    if (!iframe || !doc)
      return
    const root = doc.documentElement
    root.style.zoom = ''
    naturalWidthRef.current = root.scrollWidth || null
    applyZoom()
  }, [applyZoom, iframeRef])

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe)
      return
    const ro = new ResizeObserver(applyZoom)
    ro.observe(iframe)
    return () => ro.disconnect()
  }, [applyZoom, iframeRef])

  const remeasureTimersRef = useRef<number[]>([])
  useEffect(() => () => {
    remeasureTimersRef.current.forEach(t => window.clearTimeout(t))
  }, [])
  const handleLoad = useCallback(() => {
    onLoaded?.()
    measureNatural()
    remeasureTimersRef.current = [300, 1200].map(ms =>
      window.setTimeout(measureNatural, ms),
    )
    // Stylesheets/images may still be in flight when the iframe load event
    // fires (the API serves them one by one; the second pane's requests queue
    // behind the first pane's). Every late arrival reflows the document, so
    // re-measure on each resource load/error — a measurement taken before CSS
    // arrived froze the fit-to-width zoom at a wrong (tiny) ratio.
    const doc = iframeRef.current?.contentDocument
    if (!doc)
      return
    doc.querySelectorAll('link[rel="stylesheet"], img').forEach((el) => {
      el.addEventListener('load', measureNatural, { once: true })
      el.addEventListener('error', measureNatural, { once: true })
    })
  }, [measureNatural, iframeRef, onLoaded])

  // Sidebar jump: locate the backend-injected highlight span inside the
  // iframe document, centre it and run the masking-jump-highlight pulse.
  useEffect(() => {
    if (!jumpTarget || jumpNonce === 0)
      return
    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    if (!doc)
      return
    const target = doc.querySelector<HTMLElement>(`[data-html-uid="${jumpTarget.uid}"]`)
    if (!target)
      return
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.add('masking-jump-highlight')
    const timer = window.setTimeout(() => target.classList.remove('masking-jump-highlight'), 2500)
    return () => window.clearTimeout(timer)
  }, [jumpTarget, jumpNonce, iframeRef])

  if (failed) {
    return (
      <div className="flex h-full items-center justify-center p-4 system-sm-regular text-text-tertiary">
        {t('docMasking.previewLoadError', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  return (
    <iframe
      ref={iframeRef}
      title={`html-${panel}`}
      src={src ?? undefined}
      sandbox="allow-same-origin"
      onLoad={handleLoad}
      className="h-full w-full border-0 bg-white"
    />
  )
}

/**
 * Connecting line between the selected entity's span in the original iframe
 * and its masked counterpart. Geometry mirrors the txt/docx compare views.
 */
const ConnectionOverlay: FC<{
  wrapperRef: RefObject<HTMLDivElement | null>
  leftIframe: RefObject<HTMLIFrameElement | null>
  rightIframe: RefObject<HTMLIFrameElement | null>
  jumpTarget: JumpTarget | null
  jumpNonce: number
}> = ({ wrapperRef, leftIframe, rightIframe, jumpTarget, jumpNonce }) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const lineRef = useRef<SVGPathElement>(null)
  const visibleRef = useRef(false)

  useEffect(() => {
    if (jumpNonce === 0)
      return
    visibleRef.current = true
    lineRef.current?.setAttribute('visibility', 'visible')
    const timer = window.setTimeout(() => {
      visibleRef.current = false
      lineRef.current?.setAttribute('visibility', 'hidden')
    }, 2500)
    return () => window.clearTimeout(timer)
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
      // The fit-to-width CSS zoom on <html> means getBoundingClientRect
      // inside the iframe reports the document's unscaled CSS coordinates;
      // visual (client) coordinates are css * zoom. Verified live: with
      // zoom 0.06 / 0.22 the raw rect centers landed far outside the iframe
      // client box while css*zoom mapped exactly onto the visible span.
      const resolveBox = (iframe: HTMLIFrameElement | null): Box | null => {
        const doc = iframe?.contentDocument
        const el = doc?.querySelector<HTMLElement>(`[data-html-uid="${jumpTarget.uid}"]`)
        if (!doc || !el)
          return null
        const zoom = Number.parseFloat(doc.documentElement.style.zoom || '1') || 1
        const r = el.getBoundingClientRect()
        return {
          left: r.left * zoom,
          right: r.right * zoom,
          top: r.top * zoom,
          bottom: r.bottom * zoom,
        }
      }
      const leftBox = resolveBox(leftIframe.current)
      const rightBox = resolveBox(rightIframe.current)
      if (!leftBox || !rightBox) {
        line.setAttribute('visibility', 'hidden')
        return
      }
      const wrapRect = wrapper.getBoundingClientRect()
      const leftView = leftIframe.current!.getBoundingClientRect()
      const rightView = rightIframe.current!.getBoundingClientRect()
      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
      // Box is in the iframe's client space — translate by the iframe's
      // position in the parent viewport, then clamp into the visible view.
      const x1 = clamp(leftView.left + (leftBox.left + leftBox.right) / 2, leftView.left, leftView.right) - wrapRect.left
      const y1 = clamp(leftView.top + (leftBox.top + leftBox.bottom) / 2, leftView.top, leftView.bottom) - wrapRect.top
      const x2 = clamp(rightView.left + (rightBox.left + rightBox.right) / 2, rightView.left, rightView.right) - wrapRect.left
      const y2 = clamp(rightView.top + (rightBox.top + rightBox.bottom) / 2, rightView.top, rightView.bottom) - wrapRect.top
      svg.setAttribute('width', String(wrapRect.width))
      svg.setAttribute('height', String(wrapRect.height))
      const dx = Math.max(60, Math.abs(x2 - x1) * 0.65)
      const bow = Math.abs(y2 - y1) < 8 ? Math.min(32, Math.abs(x2 - x1) * 0.07) : 0
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1 - bow}, ${x2 - dx} ${y2 - bow}, ${x2} ${y2}`
      line.setAttribute('d', d)
      // SVG stroke defaults to `none` — without this the line draws invisible.
      line.setAttribute('stroke', '#295eff')
      line.setAttribute('visibility', 'visible')
    }

    let raf = 0
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }
    draw()
    window.addEventListener('resize', schedule)
    const ro = new ResizeObserver(schedule)
    if (wrapperRef.current)
      ro.observe(wrapperRef.current)
    const leftWin = leftIframe.current?.contentWindow
    const rightWin = rightIframe.current?.contentWindow
    leftWin?.addEventListener('scroll', schedule, { passive: true })
    rightWin?.addEventListener('scroll', schedule, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', schedule)
      ro.disconnect()
      // On unmount the iframe may already be detached: its contentWindow then
      // becomes a cross-origin Window proxy and even reading removeEventListener
      // throws SecurityError — swallow it, the listener is gone with the frame.
      try {
        leftWin?.removeEventListener('scroll', schedule)
      }
      catch { /* iframe already destroyed */ }
      try {
        rightWin?.removeEventListener('scroll', schedule)
      }
      catch { /* iframe already destroyed */ }
    }
  }, [wrapperRef, leftIframe, rightIframe, jumpTarget, jumpNonce])

  return (
    <svg
      ref={svgRef}
      className="pointer-events-none absolute top-0 left-0 z-20 overflow-visible"
      aria-hidden="true"
    >
      <path ref={lineRef} fill="none" strokeWidth={1.5} strokeLinecap="round" opacity={0.8} />
    </svg>
  )
}

const HtmlFileCompare: FC<HtmlFileCompareProps> = ({
  datasetId,
  filePath,
  onBack,
  detectionOnly = false,
  entities: externalEntities,
  entitiesLoading: externalEntitiesLoading = false,
  taskFileId: externalTaskFileId,
  dataLoader,
}) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(true)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  const [taskFileId, setTaskFileId] = useState<string | null>(detectionOnly ? (externalTaskFileId ?? null) : null)
  const [showSidebar, setShowSidebar] = useState(true)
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
  const [leftPercent, setLeftPercent] = useState<number>(() => {
    if (typeof window === 'undefined')
      return DEFAULT_LEFT_WIDTH
    const saved = Number(localStorage.getItem(RESIZE_STORAGE_KEY))
    return Number.isFinite(saved) ? Math.max(MIN_WIDTH, Math.min(100 - MIN_WIDTH, saved)) : DEFAULT_LEFT_WIDTH
  })
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)
  // Bumped on every pane iframe load: navigating an iframe replaces its
  // Window, so long-lived scroll listeners must be (re)attached AFTER load.
  const [paneLoadEpoch, setPaneLoadEpoch] = useState(0)
  const handlePaneLoaded = useCallback(() => setPaneLoadEpoch(n => n + 1), [])

  const leftIframeRef = useRef<HTMLIFrameElement>(null)
  const rightIframeRef = useRef<HTMLIFrameElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const isDraggingRef = useRef(false)
  const [isDragging, setIsDragging] = useState(false)
  const leftPercentRef = useRef(leftPercent)

  // Resolve the latest masked copy for the original file path.
  // eslint-disable-next-line @tanstack/query/exhaustive-deps
  useQuery({
    queryKey: ['doc-masking-by-file', datasetId, filePath, externalTaskFileId],
    queryFn: async () => {
      const res = await getMaskedFileByOriginalPath(datasetId, filePath, detectionOnly ? null : externalTaskFileId)
      const f = res.file
      if (f && f.status === 'masked' && f.output_path) {
        setMaskedPath(f.output_path)
        setTaskFileId(f.id)
      }
      else {
        setMaskedNotFound(true)
      }
      setLoadingMasked(false)
      return f
    },
    enabled: !detectionOnly && !!filePath,
    staleTime: 30_000,
  })

  const { data: entitiesData } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    enabled: !!taskFileId && !detectionOnly,
  })

  const queriedEntities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    const text: UnifiedEntity[] = (entitiesData.text_entities || []).map((e, i) => ({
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
    const image: UnifiedEntity[] = (entitiesData.image_entities || []).map((e, i) => ({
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

  const entities = detectionOnly ? (externalEntities ?? []) : queriedEntities
  const effectiveEntitiesLoading = detectionOnly ? externalEntitiesLoading : !entitiesData

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    const uid = uidForEntity(ent)
    if (!uid)
      return
    setJumpTarget({ uid })
    setJumpNonce(n => n + 1)
  }, [])

  // Linked scrolling between the two iframe content windows. Depends on
  // paneLoadEpoch, NOT taskFileId: the blob navigation replaces each pane's
  // Window, so listeners must attach after the final load, not at fetch start.
  useEffect(() => {
    if (!scrollSync || detectionOnly)
      return
    const leftWin = leftIframeRef.current?.contentWindow
    const rightWin = rightIframeRef.current?.contentWindow
    if (!leftWin || !rightWin)
      return
    let syncing = false
    const onLeft = () => {
      if (syncing)
        return
      syncing = true
      rightWin.scrollTo(0, leftWin.scrollY)
      requestAnimationFrame(() => {
        syncing = false
      })
    }
    const onRight = () => {
      if (syncing)
        return
      syncing = true
      leftWin.scrollTo(0, rightWin.scrollY)
      requestAnimationFrame(() => {
        syncing = false
      })
    }
    leftWin.addEventListener('scroll', onLeft, { passive: true })
    rightWin.addEventListener('scroll', onRight, { passive: true })
    return () => {
      // Same detached-iframe SecurityError guard as ConnectionOverlay above.
      try {
        leftWin.removeEventListener('scroll', onLeft)
      }
      catch { /* iframe already destroyed */ }
      try {
        rightWin.removeEventListener('scroll', onRight)
      }
      catch { /* iframe already destroyed */ }
    }
  }, [scrollSync, detectionOnly, paneLoadEpoch])

  // Resizable divider drag. While dragging, a full-container transparent
  // overlay is rendered above the iframes — without it the iframes swallow
  // mousemove events the instant the cursor crosses them (iframe events do
  // not bubble to the parent document) and the drag freezes mid-motion.
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isDraggingRef.current || !containerRef.current)
        return
      const rect = containerRef.current.getBoundingClientRect()
      const pct = ((e.clientX - rect.left) / rect.width) * 100
      const clamped = Math.max(MIN_WIDTH, Math.min(100 - MIN_WIDTH, pct))
      leftPercentRef.current = clamped
      setLeftPercent(clamped)
    }
    const handleMouseUp = () => {
      if (!isDraggingRef.current)
        return
      isDraggingRef.current = false
      setIsDragging(false)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      localStorage.setItem(RESIZE_STORAGE_KEY, String(leftPercentRef.current))
    }
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])
  const handleResizeStart = () => {
    isDraggingRef.current = true
    setIsDragging(true)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }

  const originalName = filePath.split(/[\\/]/).pop() || filePath
  const maskedName = maskedPath ? maskedPath.split(/[\\/]/).pop() : ''
  const notFoundText = t('docMasking.noMaskedVersion', { ns: 'datasetDocuments' })

  return (
    <div className="flex h-full flex-col">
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
            <span className="i-ri-file-text-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          <div className="flex shrink-0 items-center">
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
                <Switch className="ml-1" checked={scrollSync} onCheckedChange={toggleScrollSync} />
              </div>
            )}
            {(taskFileId || detectionOnly) && (
              <button
                type="button"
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

      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
        <div
          ref={containerRef}
          className={cn('relative flex min-h-0 min-w-0 grow gap-1', isDragging && 'cursor-col-resize select-none')}
        >
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: detectionOnly ? '100%' : `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-text-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {detectionOnly ? originalName : t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <HtmlPreviewPane
                datasetId={datasetId}
                path={filePath}
                panel="original"
                taskFileId={taskFileId}
                dataLoader={dataLoader}
                jumpTarget={jumpTarget}
                jumpNonce={jumpNonce}
                iframeRef={leftIframeRef}
                onLoaded={handlePaneLoaded}
              />
            </div>
          </div>

          {!detectionOnly && (
            <>
              <div
                onMouseDown={handleResizeStart}
                className="group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center hover:bg-text-accent/20"
              >
                <div className="h-8 w-0.5 rounded-full bg-text-tertiary/50 transition-colors group-hover:bg-text-accent" />
              </div>

              <div className="flex min-w-0 grow flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg">
                <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
                  <span className="i-ri-file-text-line size-4 shrink-0 text-text-tertiary" />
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
                    <HtmlPreviewPane
                      datasetId={datasetId}
                      path={maskedPath}
                      panel="masked"
                      taskFileId={taskFileId}
                      jumpTarget={jumpTarget}
                      jumpNonce={jumpNonce}
                      iframeRef={rightIframeRef}
                      onLoaded={handlePaneLoaded}
                    />
                  )}
                </div>
              </div>

              <ConnectionOverlay
                wrapperRef={containerRef}
                leftIframe={leftIframeRef}
                rightIframe={rightIframeRef}
                jumpTarget={jumpTarget}
                jumpNonce={jumpNonce}
              />
            </>
          )}

          {/* Drag shield: keeps mousemove on the parent document while the
              divider is being dragged across the iframes. */}
          {isDragging && (
            <div className="absolute inset-0 z-30 cursor-col-resize" />
          )}
        </div>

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

export default HtmlFileCompare
