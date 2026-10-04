'use client'
import type { ComponentProps, FC, MutableRefObject } from 'react'
import type { IHighlight, Scaled } from 'react-pdf-highlighter'
import type { UnifiedEntity } from './masking-entity-sidebar'
import { cn } from '@langgenius/dify-ui/cn'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { Switch } from '@langgenius/dify-ui/switch'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PdfHighlighter, PdfLoader } from '@/app/components/base/file-uploader/pdf-highlighter-adapter'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import MaskingEntitySidebar from './masking-entity-sidebar'

type PdfFileCompareProps = {
  datasetId: string
  filePath: string
  onBack: () => void
}

/** Normalised 0–1000 bbox extents (flat AABB or four-point polygon). */
type NormalBbox = { x1: number, y1: number, x2: number, y2: number }

// PdfDocument type extracted from the highlighter props — avoids importing
// "pdfjs-dist" directly (it is a transitive dependency under pnpm).
type PdfDocumentProxyLike = ComponentProps<typeof PdfHighlighter>['pdfDocument']

function normalizePdfBbox(bbox: unknown): NormalBbox | null {
  if (!Array.isArray(bbox) || bbox.length === 0)
    return null
  // Flat [x1,y1,x2,y2]
  if (typeof bbox[0] === 'number') {
    const flat = bbox as number[]
    const x1 = flat[0]
    const y1 = flat[1]
    const x2 = flat[2]
    const y2 = flat[3]
    if (typeof x1 !== 'number' || typeof y1 !== 'number' || typeof x2 !== 'number' || typeof y2 !== 'number')
      return null
    return { x1, y1, x2, y2 }
  }
  // Four-point polygon [[x,y] × 4]
  const xs: number[] = []
  const ys: number[] = []
  for (const point of bbox as unknown[]) {
    if (!Array.isArray(point) || typeof point[0] !== 'number' || typeof point[1] !== 'number')
      return null
    xs.push(point[0])
    ys.push(point[1])
  }
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) }
}

const noop = () => null

/** Inner component: build scaled highlights once per pdf/entities, then run PdfHighlighter. */
const PdfReady: FC<{
  pdfDocument: PdfDocumentProxyLike
  mode: 'original' | 'masked'
  entities: UnifiedEntity[]
  jumpUid: string | null
  jumpNonce: number
  colorMap: Map<string, string>
  scrollToRef: MutableRefObject<((highlight: IHighlight) => void) | null>
}> = ({
  pdfDocument,
  mode,
  entities,
  jumpUid,
  jumpNonce,
  colorMap,
  scrollToRef,
}) => {
  const [built, setBuilt] = useState<IHighlight[] | null>(mode === 'masked' ? [] : null)

  // Only the original panel shows injected highlights; the masked panel
  // renders the backend PDF as-is (replacement text on text pages, black
  // boxes on scanned/image pages).
  // Uses a string key so the effect only re-runs when entity content
  // actually changes — not when the parent re-renders with a new array
  // reference containing the same data.
  const entitiesKey = useMemo(
    () => entities.map(e => `${e.key}:${e.image_index ?? ''}`).join('|'),
    [entities],
  )
  useEffect(() => {
    if (mode !== 'original')
      return
    let cancelled = false
    const build = async () => {
      const out: IHighlight[] = []
      for (const ent of entities) {
        if (ent.kind !== 'image' || ent.image_index == null)
          continue
        const box = normalizePdfBbox(ent.image_bbox)
        if (!box)
          continue
        const pageNumber = ent.image_index + 1
        const page = await pdfDocument.getPage(pageNumber)
        const viewport = page.getViewport({ scale: 1 })
        const x1 = (box.x1 / 1000) * viewport.width
        const x2 = (box.x2 / 1000) * viewport.width
        const y1 = (box.y1 / 1000) * viewport.height
        const y2 = (box.y2 / 1000) * viewport.height
        const scaled: Scaled = {
          x1,
          y1,
          x2,
          y2,
          width: x2 - x1,
          height: y2 - y1,
          pageNumber,
        }
        out.push({
          id: ent.key,
          content: { text: ent.entity_text },
          comment: { text: ent.entity_type, emoji: '' },
          position: { boundingRect: scaled, rects: [scaled], pageNumber },
        })
      }
      if (!cancelled)
        setBuilt(out)
    }
    build()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react/exhaustive-deps
  }, [pdfDocument, mode, entitiesKey])

  // Sidebar click -> scroll the highlight into view (library scrollTo),
  // then pulse its colour block.
  useEffect(() => {
    if (!jumpUid || !built)
      return
    const target = built.find(h => h.id === jumpUid)
    if (target)
      scrollToRef.current?.(target)
    const color = colorMap.get(jumpUid) ?? '#295eff'
    const timer = window.setTimeout(() => {
      const node = document.querySelector(`[data-pdf-uid="${jumpUid}"]`)
      node?.animate(
        [{ outline: `2px solid ${color}` }, { outline: '2px solid transparent' }],
        { duration: 900, iterations: 2 },
      )
    }, 200)
    return () => window.clearTimeout(timer)
  }, [jumpUid, jumpNonce, built, colorMap, scrollToRef])

  if (!built)
    return <Loading type="area" />

  return (
    <PdfHighlighter
      pdfDocument={pdfDocument}
      pdfScaleValue="page-width"
      enableAreaSelection={() => false}
      onSelectionFinished={() => null}
      highlights={built}
      onScrollChange={noop}
      scrollRef={(scrollTo: (highlight: IHighlight) => void) => {
        scrollToRef.current = scrollTo
      }}
      highlightTransform={highlight => (
        <div
          data-pdf-uid={highlight.id}
          style={{
            width: '100%',
            height: '100%',
            backgroundColor: colorMap.get(highlight.id) ?? '#295eff',
            opacity: 0.28,
          }}
        />
      )}
    />
  )
}

/**
 * One PDF panel: local bytes -> blob URL -> PdfLoader + PdfHighlighter.
 * The original (left) panel carries colour highlights; the masked (right)
 * panel renders the backend-masked PDF with no injected data.
 */
const PdfPreview: FC<{
  datasetId: string
  path: string
  errorText: string
  mode: 'original' | 'masked'
  entities?: UnifiedEntity[]
  jumpUid?: string | null
  jumpNonce: number
  colorMap: Map<string, string>
  onScrollContainer: (el: HTMLElement | null) => void
}> = ({
  datasetId,
  path,
  errorText,
  mode,
  entities,
  jumpUid,
  jumpNonce,
  colorMap,
  onScrollContainer,
}) => {
  const rootRef = useRef<HTMLDivElement>(null)
  const scrollToRef = useRef<((highlight: IHighlight) => void) | null>(null)

  const { data: buffer, error } = useQuery({
    queryKey: ['local-pdf-bytes', datasetId, path],
    queryFn: () => fetchLocalDocxArrayBuffer(datasetId, path),
    enabled: !!path,
    staleTime: 5 * 60 * 1000,
  })

  // Blob URL for the PDF bytes. Created in a microtask (kept out of the
  // synchronous effect body) and revoked when replaced or unmounted.
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!buffer)
      return
    let cancelled = false
    let url = ''
    queueMicrotask(() => {
      if (cancelled)
        return
      url = URL.createObjectURL(new Blob([buffer], { type: 'application/pdf' }))
      setBlobUrl(url)
    })
    return () => {
      cancelled = true
      if (url)
        URL.revokeObjectURL(url)
    }
  }, [buffer])

  // PdfHighlighter's scroll node lives inside the lib (CSS-module class),
  // so resolve it as the parent of the pdfjs `.pdfViewer` node.
  // Uses a ref to skip redundant state updates when the element hasn't
  // actually changed — prevents re-render loops.
  const lastContainerRef = useRef<HTMLElement | null>(null)
  const resolveContainer = useCallback(() => {
    const viewer = rootRef.current?.querySelector('.pdfViewer')
    const container = viewer?.parentElement instanceof HTMLElement
      ? viewer.parentElement
      : null
    if (container !== lastContainerRef.current) {
      lastContainerRef.current = container
      // Apply scrollbar-gutter: stable to the *actual* scroll container
      // (not the outer root div) so the scrollbar space is always reserved.
      // This prevents width feedback loops: content renders → scrollbar
      // appears → width shrinks → pdfjs rescales → scrollbar disappears →
      // width grows → rescale again → flicker.
      if (container)
        container.style.scrollbarGutter = 'stable'
      onScrollContainer(container)
    }
  }, [onScrollContainer])

  // Watch for pdfjs inserting its DOM nodes (it renders asynchronously),
  // then resolve the scroll container.  Disconnects once found — no
  // ongoing observation that could cause layout thrash on image-heavy
  // (scan-type) PDFs where pdfjs mutates DOM frequently per page render.
  useEffect(() => {
    const root = rootRef.current
    if (!root || !blobUrl)
      return
    resolveContainer()
    if (lastContainerRef.current)
      return // container already found, no need to observe
    const observer = new MutationObserver(resolveContainer)
    observer.observe(root, { childList: true, subtree: true })
    // Safety timeout — stop observing after 10s regardless.
    const stop = window.setTimeout(() => observer.disconnect(), 10000)
    return () => {
      window.clearTimeout(stop)
      observer.disconnect()
    }
  }, [blobUrl, resolveContainer])

  if (error)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>

  return (
    <div ref={rootRef} className="relative h-full w-full" style={{ scrollbarGutter: 'stable' }}>
      {!blobUrl && <Loading type="area" />}
      {blobUrl && (
        <PdfLoader
          url={blobUrl}
          workerSrc="/pdf.worker.min.mjs"
          beforeLoad={<Loading type="area" />}
          errorMessage={<div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>}
        >
          {pdfDocument => (
            <PdfReady
              key={`${blobUrl}:${mode}:${(entities ?? []).map(e => e.key).join('|')}`}
              pdfDocument={pdfDocument}
              mode={mode}
              entities={entities ?? []}
              jumpUid={jumpUid ?? null}
              jumpNonce={jumpNonce}
              colorMap={colorMap}
              scrollToRef={scrollToRef}
            />
          )}
        </PdfLoader>
      )}
    </div>
  )
}

/** localStorage key for the linked-scrolling toggle (shared with docx compare). */
const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'

const PdfFileCompare: FC<PdfFileCompareProps> = ({ datasetId, filePath, onBack }) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(true)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  const [showSidebar, setShowSidebar] = useState(true)
  const [jumpUid, setJumpUid] = useState<string | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)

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

  // Scroll containers resolved by each panel.
  const [leftContainer, setLeftContainer] = useState<HTMLElement | null>(null)
  const [rightContainer, setRightContainer] = useState<HTMLElement | null>(null)

  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    enabled: !!taskFileId,
  })

  const entities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    const textEnts = (entitiesData.text_entities || []).map((e, i) => ({
      key: `t-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      prob: e.prob,
      source: e.source,
      kind: 'text' as const,
      image_index: e.image_index,
      image_bbox: e.image_bbox,
    }))
    const imageEnts = (entitiesData.image_entities || []).map((e, i) => ({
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
    return [...textEnts, ...imageEnts]
  }, [entitiesData])

  // uid -> highlight colour, reused by colour blocks, pulse and mapping.
  const colorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const e of entities) {
      const bg = resolveEntityConfig(e.code, e.entity_type).style.backgroundColor
      if (bg)
        map.set(e.key, String(bg))
    }
    return map
  }, [entities])

  // Latest masked output for this original file.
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

  // Linked scrolling. Both panels render the same PDF (identical page sizes),
  // so scrollTop / scrollLeft map 1:1 — rAF coalesced with a guard flag so
  // programmatic scrolls do not ping-pong.
  useEffect(() => {
    const left = leftContainer
    const right = rightContainer
    if (!scrollSync || !left || !right)
      return

    let applying = false
    let rafId = 0
    let source: HTMLElement = left

    const syncFrom = (src: HTMLElement) => {
      const tgt = src === left ? right : left
      applying = true
      tgt.scrollTop = src.scrollTop
      tgt.scrollLeft = src.scrollLeft
      requestAnimationFrame(() => {
        applying = false
      })
    }
    const schedule = (src: HTMLElement) => {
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
      schedule(e.target as HTMLElement)
    }

    left.addEventListener('scroll', onScroll, { passive: true })
    right.addEventListener('scroll', onScroll, { passive: true })
    schedule(left)

    return () => {
      left.removeEventListener('scroll', onScroll)
      right.removeEventListener('scroll', onScroll)
      if (rafId)
        cancelAnimationFrame(rafId)
    }
  }, [scrollSync, leftContainer, rightContainer])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    setJumpUid(ent.key)
    setJumpNonce(n => n + 1)
  }, [])

  const originalName = filePath.split(/[\\/]/).pop() || filePath
  const maskedName = maskedPath ? maskedPath.split(/[\\/]/).pop() : ''
  const loadErrorText = t('docMasking.previewLoadError', { ns: 'datasetDocuments' })
  const notFoundText = t('docMasking.noMaskedVersion', { ns: 'datasetDocuments' })

  // ---- Resizable divider (identical behaviour to the docx compare page) ----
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
      const deltaPercent = ((e.clientX - startXRef.current) / containerRef.current.offsetWidth) * 100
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

  return (
    <div className="flex h-full flex-col">
      {/* Top bar */}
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
            <span className="i-ri-file-pdf-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          <div className="flex shrink-0 items-center">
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
            {taskFileId && (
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

      {/* Panels + sidebar */}
      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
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
              <span className="i-ri-file-pdf-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <PdfPreview
                datasetId={datasetId}
                path={filePath}
                errorText={loadErrorText}
                mode="original"
                entities={entities}
                jumpUid={jumpUid}
                jumpNonce={jumpNonce}
                colorMap={colorMap}
                onScrollContainer={setLeftContainer}
              />
            </div>
          </div>

          {/* Divider */}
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
          <div className="flex min-w-0 grow flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg">
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-pdf-line size-4 shrink-0 text-text-tertiary" />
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
                <PdfPreview
                  datasetId={datasetId}
                  path={maskedPath}
                  errorText={loadErrorText}
                  mode="masked"
                  jumpUid={null}
                  jumpNonce={0}
                  colorMap={colorMap}
                  onScrollContainer={setRightContainer}
                />
              )}
            </div>
          </div>
        </div>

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

export default PdfFileCompare
