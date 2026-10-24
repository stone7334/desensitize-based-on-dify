'use client'
import type { ComponentProps, FC, MutableRefObject, RefObject } from 'react'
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
  /** 指定预览的脱敏版本（task_file id）；缺省展示最新版本。 */
  taskFileId?: string | null
  onBack: () => void
  /**
   * 文档禁传检测 (detection-only mode, additive, default off): renders a
   * single original panel — no masked lookup, no right panel / linked
   * scrolling / connecting line — and takes the detected entities from
   * `entities` instead of querying the doc-masking result columns.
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
  /** Extra react-query cache-key segment — pass a stable file id so same-name files never share cached bytes. */
  cacheKey?: string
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

/** Text entity located by searching the PDF text layer (pptx fallback). */
type TextGeometry = {
  pageNumber: number
  // Viewport (top-left origin), normalised to 0-1000.
  box: NormalBbox
  // Scale-1 viewport size — react-pdf-highlighter's Scaled contract.
  pageWidth: number
  pageHeight: number
}

type _PdfTextItem = {
  str: string
  width: number
  transform: number[]
}

type _PageTextIndex = {
  pageWidth: number
  pageHeight: number
  concat: string
  // Per-concatenated-char: owning text item index + offset inside that item.
  ownerItem: number[]
  ownerOffset: number[]
  items: _PdfTextItem[]
}

/**
 * Measure the exact rendered box of a text-layer match via a DOM Range.
 * The width interpolation in findTextGeometry assumes uniform glyph widths
 * and overshoots for mixed CJK/Latin runs (e.g. "身份证失效日期是 2040 年"
 * prices narrow digits at CJK width); a Range reports the true glyph
 * extents.  Fractions of the page element are scale-independent, so the
 * result lands in the same top-left 0-1000 normalised space.
 * Returns null when the page's text layer is not (yet) rendered or its
 * text differs from the pdfjs item concat (offsets would not transfer) —
 * the caller then falls back to the width interpolation.
 */
function measureTextLayerBox(
  rootEl: HTMLElement | null,
  pageNumber: number,
  concat: string,
  at: number,
  length: number,
  pageWidth: number,
  pageHeight: number,
): TextGeometry | null {
  const pageEl = rootEl?.querySelector(`.page[data-page-number="${pageNumber}"]`) as HTMLElement | null
  const textLayer = pageEl?.querySelector('.textLayer') as HTMLElement | null
  if (!pageEl || !textLayer)
    return null
  // Text-layer spans mirror the pdfjs items one-to-one; rebuild the page
  // text and require an exact match so item offsets map 1:1 onto DOM offsets.
  const nodes: { node: Text, start: number }[] = []
  let domConcat = ''
  for (const span of Array.from(textLayer.querySelectorAll('span'))) {
    const node = span.firstChild
    if (!node || node.nodeType !== Node.TEXT_NODE)
      continue
    nodes.push({ node: node as Text, start: domConcat.length })
    domConcat += node.nodeValue ?? ''
  }
  if (domConcat !== concat)
    return null
  const lastPos = at + length - 1
  const spanOf = (pos: number) => nodes.find(n => pos >= n.start && pos < n.start + (n.node.nodeValue?.length ?? 0))
  const startSpan = spanOf(at)
  const endSpan = spanOf(lastPos)
  if (!startSpan || !endSpan)
    return null
  const range = document.createRange()
  range.setStart(startSpan.node, at - startSpan.start)
  range.setEnd(endSpan.node, lastPos + 1 - endSpan.start)
  const rect = range.getBoundingClientRect()
  const pageRect = pageEl.getBoundingClientRect()
  if (!(rect.width > 0) || !(pageRect.width > 0) || !(pageRect.height > 0))
    return null
  const round = (v: number) => Math.round(v * 100) / 100
  return {
    pageNumber,
    box: {
      x1: round(((rect.left - pageRect.left) / pageRect.width) * 1000),
      y1: round(((rect.top - pageRect.top) / pageRect.height) * 1000),
      x2: round(((rect.right - pageRect.left) / pageRect.width) * 1000),
      y2: round(((rect.bottom - pageRect.top) / pageRect.height) * 1000),
    },
    pageWidth,
    pageHeight,
  }
}

/**
 * Locate ``needle`` by scanning each page's pdfjs text layer; returns its
 * FIRST occurrence.  Used for pptx text entities, which are detected on the
 * python-pptx paragraph layer and therefore carry no PDF page geometry.
 * Bounding rectangles are computed from the matched items' text matrices
 * (transform [a,b,c,d,e,f]: e/f = baseline-left in PDF space, |d| = font
 * size) and converted through the scale-1 viewport, so the result is in the
 * same top-left normalised space as burned image boxes.  Pages are indexed
 * lazily once per panel via ``cache`` (3-slide decks are cheap regardless).
 */
async function findTextGeometry(
  pdfDocument: PdfDocumentProxyLike,
  needle: string,
  cache: Map<number, _PageTextIndex>,
  rootEl: HTMLElement | null = null,
): Promise<TextGeometry | null> {
  const numPages = typeof pdfDocument.numPages === 'number' ? pdfDocument.numPages : 0
  if (!needle.trim() || numPages < 1)
    return null

  const indexPage = async (pageNumber: number): Promise<_PageTextIndex | null> => {
    const cached = cache.get(pageNumber)
    if (cached)
      return cached
    try {
      const page = await pdfDocument.getPage(pageNumber)
      const textContent = await page.getTextContent()
      const items = (textContent.items ?? []) as unknown as _PdfTextItem[]
      const ownerItem: number[] = []
      const ownerOffset: number[] = []
      let concat = ''
      items.forEach((it, itemIdx) => {
        const s = it.str ?? ''
        for (let k = 0; k < s.length; k++) {
          ownerItem.push(itemIdx)
          ownerOffset.push(k)
          concat += s.charAt(k)
        }
      })
      const viewport = page.getViewport({ scale: 1 })
      const index: _PageTextIndex = {
        pageWidth: viewport.width,
        pageHeight: viewport.height,
        concat,
        ownerItem,
        ownerOffset,
        items,
      }
      cache.set(pageNumber, index)
      return index
    }
    catch {
      return null
    }
  }

  for (let pageNumber = 1; pageNumber <= numPages; pageNumber++) {
    const index = await indexPage(pageNumber)
    if (!index)
      continue
    const at = index.concat.indexOf(needle)
    if (at === -1)
      continue
    const firstIdx = index.ownerItem[at] as number
    const lastPos = at + needle.length - 1
    const lastIdx = index.ownerItem[lastPos] as number
    const first = index.items[firstIdx]
    const last = index.items[lastIdx]
    if (!first || !last)
      continue
    // Exact box from the rendered text layer when available (uniform-width
    // interpolation below overshoots for mixed CJK/Latin runs).
    const measured = measureTextLayerBox(rootEl, pageNumber, index.concat, at, needle.length, index.pageWidth, index.pageHeight)
    if (measured)
      return measured
    const fs0 = Math.abs(first.transform[3] || 0) || Math.abs(first.transform[0] || 10)
    const fs1 = Math.abs(last.transform[3] || 0) || Math.abs(last.transform[0] || 10)
    const len0 = Math.max(1, (first.str ?? '').length)
    const len1 = Math.max(1, (last.str ?? '').length)
    const off0 = index.ownerOffset[at] as number
    const off1 = index.ownerOffset[lastPos] as number
    // PDF-space rect (bottom-left origin): baseline f, ascent ~ font size.
    const xLeft = (first.transform[4] ?? 0) + (off0 / len0) * (first.width || 0)
    const xRight = (last.transform[4] ?? 0) + ((off1 + 1) / len1) * (last.width || 0)
    const yBottom = Math.min(first.transform[5] ?? 0, last.transform[5] ?? 0) - 0.15 * Math.min(fs0, fs1)
    const yTop = Math.max(first.transform[5] ?? 0, last.transform[5] ?? 0) + 0.85 * Math.max(fs0, fs1)
    const leftPct = (Math.min(xLeft, xRight) / index.pageWidth) * 1000
    const rightPct = (Math.max(xLeft, xRight) / index.pageWidth) * 1000
    // Flip PDF bottom-left Y to the viewport top-left normalised space.
    const topPct = ((index.pageHeight - Math.max(yBottom, yTop)) / index.pageHeight) * 1000
    const bottomPct = ((index.pageHeight - Math.min(yBottom, yTop)) / index.pageHeight) * 1000
    return {
      pageNumber,
      box: {
        x1: Math.round(leftPct * 100) / 100,
        y1: Math.round(topPct * 100) / 100,
        x2: Math.round(rightPct * 100) / 100,
        y2: Math.round(bottomPct * 100) / 100,
      },
      pageWidth: index.pageWidth,
      pageHeight: index.pageHeight,
    }
  }
  return null
}

const noop = () => null

/** "#295eff" -> "41, 94, 255" (entity colours from the configs are hex). */
function hexToRgbChannels(hex: string): string {
  const raw = hex.replace('#', '')
  const full = raw.length === 3
    ? raw.split('').map(c => c + c).join('')
    : raw
  const n = Number.parseInt(full, 16)
  if (Number.isNaN(n) || full.length !== 6)
    return '41, 94, 255'
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`
}

/** Inner component: build scaled highlights once per pdf/entities, then run PdfHighlighter. */
const PdfReady: FC<{
  pdfDocument: PdfDocumentProxyLike
  mode: 'original' | 'masked'
  entities: UnifiedEntity[]
  jumpUid: string | null
  jumpNonce: number
  colorMap: Map<string, string>
  scrollToRef: MutableRefObject<((highlight: IHighlight) => void) | null>
  rootRef: MutableRefObject<HTMLDivElement | null>
  // pptx text entities arrive without PDF geometry; the original panel
  // locates them via text-layer search and shares the result here so the
  // masked panel (whose text is replaced by mask chars) reuses the same
  // page rectangle instead of searching in vain.
  textGeometry: Map<string, TextGeometry>
  onTextGeometryResolved?: (entries: Array<[string, TextGeometry]>) => void
  // Called whenever this panel programmatically scrolls during an entity
  // jump, so the parent can briefly suspend linked scrolling and stop the
  // two panels fighting over scrollTop.
  onJumpScroll?: () => void
}> = ({
  pdfDocument,
  mode,
  entities,
  jumpUid,
  jumpNonce,
  colorMap,
  scrollToRef,
  rootRef,
  textGeometry,
  onTextGeometryResolved,
  onJumpScroll,
}) => {
  const [built, setBuilt] = useState<IHighlight[] | null>(null)
  // Bumped whenever the highlight layer is missing but the pdfjs text
  // layer is already rendered — see self-heal effect below.
  const [renderTick, setRenderTick] = useState(0)
  // Per-panel page text index cache for pptx text-entity fallback search.
  const textIndexCacheRef = useRef<Map<number, _PageTextIndex>>(new Map())

  // Both panels build highlights from the same entity bboxes:
  // - original (left): visible semi-transparent colour blocks
  // - masked (right): fully transparent anchor nodes. The backend-burned
  //   black boxes (image pages) / replacement chars (text pages) are
  //   rendered as-is; the invisible anchors only mark the matching
  //   rectangle so the connection line and pulse can locate it regardless
  //   of panel width / linked-scroll state.
  // Both image-page entities (Qwen-VL / OCR on the rendered page) and
  // text-page entities (PDFium char boxes) carry a page ordinal + bbox.
  // Uses a string key so the effect only re-runs when entity content
  // actually changes — not when the parent re-renders with a new array
  // reference containing the same data.
  const entitiesKey = useMemo(
    () => entities.map(e => `${e.key}:${e.image_index ?? ''}`).join('|'),
    [entities],
  )
  const textGeometryKey = useMemo(
    () => Array.from(textGeometry.entries())
      .map(([k, g]) => `${k}@${g.pageNumber}:${g.box.x1},${g.box.y1}`)
      .join('|'),
    [textGeometry],
  )
  useEffect(() => {
    let cancelled = false
    const build = async () => {
      const out: IHighlight[] = []
      const handledKeys = new Set<string>()
      for (const ent of entities) {
        if (ent.image_index == null)
          continue
        const rawBox = normalizePdfBbox(ent.image_bbox)
        if (!rawBox)
          continue
        // Image-page bboxes use the rendered bitmap's TOP-left origin;
        // text-page bboxes come from PDFium char boxes in PDF coordinates
        // (BOTTOM-left origin). Flip the text-page Y axis so both map to
        // the viewport's top-left space.
        const box = ent.kind === 'text'
          ? { x1: rawBox.x1, y1: 1000 - rawBox.y2, x2: rawBox.x2, y2: 1000 - rawBox.y1 }
          : rawBox
        const pageNumber = ent.image_index + 1
        // Defensive: never let one out-of-range entity abort the loop.
        // A rejected getPage skips setBuilt() below, which leaves this
        // panel stuck on <Loading> forever (both panels looked blank for
        // pptx entities whose image_index was the global image-part
        // ordinal instead of the slide/page ordinal). Skip stale or
        // foreign entities that point beyond the loaded document.
        const numPages = pdfDocument.numPages
        if (typeof numPages === 'number' && (pageNumber < 1 || pageNumber > numPages))
          continue
        let page: Awaited<ReturnType<typeof pdfDocument.getPage>>
        try {
          page = await pdfDocument.getPage(pageNumber)
        }
        catch {
          continue
        }
        // react-pdf-highlighter treats Scaled.width/height as the FULL
        // unscaled page viewport size (its own viewportToScaled helper
        // stores viewport.width/height), not the rect's own size — the
        // library maps scaled -> viewport by ratio against these.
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
          width: viewport.width,
          height: viewport.height,
          pageNumber,
        }
        out.push({
          id: ent.key,
          content: { text: ent.entity_text },
          comment: { text: ent.entity_type, emoji: '' },
          position: { boundingRect: scaled, rects: [scaled], pageNumber },
        })
        handledKeys.add(ent.key)
      }

      // Fallback for text entities WITHOUT backend page geometry — pptx
      // text is detected on the python-pptx paragraph layer, which has no
      // relationship with the LibreOffice-rendered preview PDF. The
      // original (left) panel searches each page's pdfjs text layer for
      // the entity text and reports the first hit; the masked (right)
      // panel consumes that shared rectangle (its own text has been
      // replaced by equal-length mask chars and cannot be searched).
      // Entities genuinely absent from the pages (docProps metadata such
      // as last_modified_by) simply get no overlay.
      // Newly located geometries are batch-reported AFTER the loop so the
      // parent setState triggers a single rebuild of both panels instead
      // of one rebuild per entity.
      const resolved: Array<[string, TextGeometry]> = []
      for (const ent of entities) {
        if (cancelled)
          return
        if (ent.kind !== 'text' || handledKeys.has(ent.key))
          continue
        // Trim before searching: the pdfjs text layer may render boundary
        // whitespace differently (or drop it), which would make indexOf on
        // the raw entity text silently never match.
        const needle = (ent.entity_text ?? '').trim()
        if (!needle)
          continue
        let geo: TextGeometry | undefined = textGeometry.get(ent.key)
        if (!geo && mode === 'original') {
          geo = await findTextGeometry(pdfDocument, needle, textIndexCacheRef.current, rootRef.current) ?? undefined
          if (geo)
            resolved.push([ent.key, geo])
        }
        if (!geo)
          continue
        const scaled: Scaled = {
          x1: (geo.box.x1 / 1000) * geo.pageWidth,
          y1: (geo.box.y1 / 1000) * geo.pageHeight,
          x2: (geo.box.x2 / 1000) * geo.pageWidth,
          y2: (geo.box.y2 / 1000) * geo.pageHeight,
          width: geo.pageWidth,
          height: geo.pageHeight,
          pageNumber: geo.pageNumber,
        }
        out.push({
          id: ent.key,
          content: { text: needle },
          comment: { text: ent.entity_type, emoji: '' },
          position: { boundingRect: scaled, rects: [scaled], pageNumber: geo.pageNumber },
        })
      }
      if (resolved.length)
        onTextGeometryResolved?.(resolved)
      if (!cancelled)
        setBuilt(out)
    }
    build()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react/exhaustive-deps
  }, [pdfDocument, mode, entitiesKey, textGeometryKey, onTextGeometryResolved])

  // react-pdf-highlighter only paints highlight layers on mount/update
  // when its internal renderHighlightLayers() runs, and it never calls
  // it on mount itself — it relies on the pdfjs `textlayerrendered` event.
  // With React 19 strict-mode double-mounting / keyed remounts on an
  // already-loaded document that event can be delivered to an earlier,
  // unmounted viewer instance, so the blocks (and therefore the pulse
  // targets and line endpoints) are never created until an unrelated
  // scrollTo/selection triggers a repaint. Self-heal: watch this panel
  // root and, whenever text layers exist but our highlight nodes are
  // missing (initial load or a scale-driven text-layer rebuild while
  // dragging the splitter), hand the library a new highlights array
  // reference — its componentDidUpdate then repaints the layers.
  const renderHighlights = useMemo(
    () => (built ? [...built] : []),
    // renderTick deliberately bumps the array reference to force the
    // highlighter library to repaint its (imperative) highlight layers.
    // eslint-disable-next-line react/exhaustive-deps
    [built, renderTick],
  )
  useEffect(() => {
    if (!built)
      return
    const root = rootRef.current
    if (!root)
      return
    // Re-render is needed when a highlight node is missing OR stale.
    // pdfjs rescales pages when the panel resizes (sidebar opening,
    // splitter dragging, scrollbar appearing); if this panel misses the
    // textlayerrendered event the old transform nodes keep coordinates
    // from the previous scale. Layer-containment checks cannot catch
    // that — a shifted node is still inside a full-page text layer — so
    // recompute each highlight's expected rect from its page's CURRENT
    // rendered size (pdfjs tags pages with data-page-number; scaled
    // coords are scale-1 viewport units) and compare with the node.
    // Only rendered pages (text layer present, non-zero box) take part,
    // so lazy/unrendered pages of long PDFs don't trigger false bumps.
    let consecutiveBumps = 0
    let lastBumpAt = 0
    const check = () => {
      const el = rootRef.current
      if (!el)
        return
      let stale = false
      for (const h of built) {
        const page = el.querySelector<HTMLElement>(`.page[data-page-number="${h.position.pageNumber}"]`)
        if (!page || !page.querySelector('.textLayer'))
          continue
        const pr = page.getBoundingClientRect()
        if (pr.width < 2 || pr.height < 2)
          continue
        const node = el.querySelector<HTMLElement>(`[data-pdf-uid="${h.id}"]`)
        if (!node) {
          stale = true
          break
        }
        const s = h.position.boundingRect
        const expected = {
          left: pr.left + (s.x1 / s.width) * pr.width,
          top: pr.top + (s.y1 / s.height) * pr.height,
          width: ((s.x2 - s.x1) / s.width) * pr.width,
          height: ((s.y2 - s.y1) / s.height) * pr.height,
        }
        const nr = node.getBoundingClientRect()
        if (
          Math.abs(nr.left - expected.left) > 2
          || Math.abs(nr.top - expected.top) > 2
          || Math.abs(nr.width - expected.width) > 2
          || Math.abs(nr.height - expected.height) > 2
        ) {
          stale = true
          break
        }
      }
      if (!stale) {
        consecutiveBumps = 0
        return
      }
      const now = Date.now()
      if (consecutiveBumps >= 40 || now - lastBumpAt < 300) {
        return
      }
      consecutiveBumps += 1
      lastBumpAt = now
      setRenderTick(t => t + 1)
    }
    let raf = 0
    const schedule = () => {
      if (raf)
        return
      raf = requestAnimationFrame(() => {
        raf = 0
        check()
      })
    }
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true })
    // Safety net for mounts / scale changes with no further mutations;
    // cheap enough to keep alive for the panel's lifetime. The initial
    // check is rAF-deferred so its setState is not synchronous in the
    // effect commit.
    const poll = window.setInterval(check, 500)
    const initial = requestAnimationFrame(check)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(raf)
      cancelAnimationFrame(initial)
      window.clearInterval(poll)
    }
  }, [built, rootRef])

  // Sidebar click -> scroll the highlight into view (library scrollTo,
  // left panel only — it also drives pdfjs to fetch/render the target
  // page), then pulse the block/anchor inside THIS panel. A target page
  // may still be rendering in pdfjs after cross-page jumps, and pptx text
  // geometry may arrive later via the shared map, so poll briefly until
  // the node appears instead of querying the DOM once on a fixed timer.
  // Pulse mirrors the docx compare page (masking-jump-pulse): a 0 -> 6px
  // -> 10px box-shadow ring in the entity colour, 1.2s ease-in-out twice,
  // with the fill strengthening while the ring spreads.
  useEffect(() => {
    if (!jumpUid || !built)
      return
    const target = built.find(h => h.id === jumpUid)
    if (target && mode === 'original')
      scrollToRef.current?.(target)
    const rgb = hexToRgbChannels(colorMap.get(jumpUid) ?? '#295eff')
    const baseBg = mode === 'original' ? `rgba(${rgb}, 0.28)` : 'rgba(0, 0, 0, 0)'
    const pulseKeyframes = [
      { boxShadow: `0 0 0 0 rgba(${rgb}, 0.9)`, backgroundColor: baseBg },
      { boxShadow: `0 0 0 6px rgba(${rgb}, 0.7)`, backgroundColor: `rgba(${rgb}, 0.35)` },
      { boxShadow: `0 0 0 10px rgba(${rgb}, 0.55)`, backgroundColor: `rgba(${rgb}, 0.5)` },
      { boxShadow: `0 0 0 6px rgba(${rgb}, 0.7)`, backgroundColor: `rgba(${rgb}, 0.35)` },
      { boxShadow: `0 0 0 0 rgba(${rgb}, 0.9)`, backgroundColor: baseBg },
    ]
    let cancelled = false
    let timer = 0
    let correctTimer = 0
    let tries = 0
    let corrected = false

    // Centre THIS panel's own highlight node (vertical centre; horizontal
    // only adjusted when the node is off-screen). The library scrollTo
    // aligns its block 10px below the top with a hard-coded x=0, and the
    // masked panel never scrolls itself — relying on linked scrolling
    // alone leaves the entity out of view whenever the two separately
    // converted PDFs differ in page geometry. Computing from the real
    // node rect (not scrollIntoView, which would also scroll ancestor
    // containers) fixes both axes in both panels.
    const centerNode = (node: HTMLElement) => {
      const viewer = rootRef.current?.querySelector<HTMLElement>('.pdfViewer')
      const container = viewer?.parentElement
      if (!container)
        return
      const cRect = container.getBoundingClientRect()
      const nRect = node.getBoundingClientRect()
      if (cRect.height < 2 || nRect.height < 1)
        return
      onJumpScroll?.()
      const dy = (nRect.top + nRect.bottom) / 2 - (cRect.top + cRect.height / 2)
      if (Math.abs(dy) > 1)
        container.scrollTop += dy
      if (nRect.right > cRect.right || nRect.left < cRect.left) {
        const dx = (nRect.left + nRect.right) / 2 - (cRect.left + cRect.width / 2)
        if (Math.abs(dx) > 1)
          container.scrollLeft += dx
      }
    }

    // The highlight node only exists AFTER pdfjs renders the target page
    // (highlights are rendered per rendered page). Linked scrolling is
    // suspended during a jump, so this panel must reach the page under
    // its own power first — the bare .page node always exists from
    // pages-init regardless of render state. Scrolling it into view
    // triggers pdfjs lazy rendering; the highlight node appears on a
    // later tick and centreNode() refines onto the entity itself.
    const coarseCenterPage = () => {
      if (!target)
        return
      const pageNode = rootRef.current?.querySelector<HTMLElement>(
        `.page[data-page-number="${target.position.pageNumber}"]`,
      )
      if (pageNode)
        centerNode(pageNode)
    }

    // Bring the page into view immediately — do not wait for the first
    // 150ms tick, so lazy rendering (esp. in the masked panel, which gets
    // no library scrollTo) starts now.
    coarseCenterPage()

    const pulse = () => {
      const node = rootRef.current?.querySelector<HTMLElement>(`[data-pdf-uid="${jumpUid}"]`)
      if (node) {
        node.animate(pulseKeyframes, { duration: 1200, easing: 'ease-in-out', iterations: 2 })
        centerNode(node)
        // After a cross-page jump pdfjs may still correct the target
        // page's laid-out height (pages-init lays placeholders out from
        // page 1's viewport until the page's own getPage() resolves),
        // which shifts the node after centring — correct once more.
        if (!corrected) {
          corrected = true
          correctTimer = window.setTimeout(() => {
            if (cancelled)
              return
            const n = rootRef.current?.querySelector<HTMLElement>(`[data-pdf-uid="${jumpUid}"]`)
            if (n)
              centerNode(n)
          }, 220)
        }
        return true
      }
      // Node not rendered yet: keep the target page in view so pdfjs
      // renders it.
      coarseCenterPage()
      return false
    }
    const tick = () => {
      if (cancelled)
        return
      if (pulse() || ++tries >= 20)
        return
      timer = window.setTimeout(tick, 100)
    }
    timer = window.setTimeout(tick, 150)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      window.clearTimeout(correctTimer)
    }
  }, [jumpUid, jumpNonce, built, colorMap, scrollToRef, rootRef, mode, onJumpScroll])

  if (!built)
    return <Loading type="area" />

  return (
    <PdfHighlighter
      pdfDocument={pdfDocument}
      pdfScaleValue="page-width"
      enableAreaSelection={() => false}
      onSelectionFinished={() => null}
      highlights={renderHighlights}
      onScrollChange={noop}
      scrollRef={(scrollTo: (highlight: IHighlight) => void) => {
        scrollToRef.current = scrollTo
      }}
      highlightTransform={(highlight) => {
        // The library maps scaled coords back to current-viewport rects
        // before calling the transform — position the block from rects[0]
        // (falling back to the bounding rect), absolutely positioned
        // inside the page highlight layer.
        const rect = highlight.position.rects[0] ?? highlight.position.boundingRect
        const isOriginal = mode === 'original'
        return (
          <div
            // Key for the library's HighlightLayer map (it renders our
            // highlightTransform output without supplying a key itself).
            key={highlight.id}
            data-pdf-uid={highlight.id}
            style={{
              position: 'absolute',
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
              borderRadius: 4,
              pointerEvents: 'none',
              // rgba fill instead of element opacity so the pulse
              // box-shadow ring keeps full strength. The masked side
              // stays fully transparent (NOT opacity:0) so the ring still
              // shows around the backend black box.
              backgroundColor: isOriginal
                ? `rgba(${hexToRgbChannels(colorMap.get(highlight.id) ?? '#295eff')}, 0.28)`
                : 'transparent',
            }}
          />
        )
      }}
    />
  )
}

/**
 * One PDF panel: local bytes -> blob URL -> PdfLoader + PdfHighlighter.
 * The original (left) panel carries colour blocks; the masked (right)
 * panel renders the backend-masked PDF and carries transparent anchors.
 */
const PdfPreview: FC<{
  datasetId: string
  path: string
  errorText: string
  mode: 'original' | 'masked'
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<ArrayBuffer>
  cacheKey?: string
  entities?: UnifiedEntity[]
  jumpUid?: string | null
  jumpNonce: number
  colorMap: Map<string, string>
  onScrollContainer: (el: HTMLElement | null) => void
  textGeometry: Map<string, TextGeometry>
  onTextGeometryResolved?: (entries: Array<[string, TextGeometry]>) => void
  onJumpScroll?: () => void
}> = ({
  datasetId,
  path,
  errorText,
  mode,
  dataLoader,
  cacheKey,
  entities,
  jumpUid,
  jumpNonce,
  colorMap,
  onScrollContainer,
  textGeometry,
  onTextGeometryResolved,
  onJumpScroll,
}) => {
  const rootRef = useRef<HTMLDivElement>(null)
  const scrollToRef = useRef<((highlight: IHighlight) => void) | null>(null)
  // Read the optional fetch override through a ref: react-query keys cannot
  // hold function identities, and the loader is stable for a mounted panel.
  const dataLoaderRef = useRef(dataLoader)
  dataLoaderRef.current = dataLoader

  // dataLoader is constant for a mounted panel (callers remount via key) and
  // cacheKey carries the cache distinction, so it must not enter the queryKey.
  // eslint-disable-next-line @tanstack/query/exhaustive-deps
  const { data: buffer, error } = useQuery({
    queryKey: ['local-pdf-bytes', datasetId, path, cacheKey],
    queryFn: () => (dataLoaderRef.current ? dataLoaderRef.current() : fetchLocalDocxArrayBuffer(datasetId, path)),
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
              rootRef={rootRef}
              textGeometry={textGeometry}
              onTextGeometryResolved={onTextGeometryResolved}
              onJumpScroll={onJumpScroll}
            />
          )}
        </PdfLoader>
      )}
    </div>
  )
}

/** localStorage key for the linked-scrolling toggle (shared with docx compare). */
const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'

/**
 * Draws a single coloured line between the selected entity's colour block
 * in the original (left) PDF and its transparent anchor in the masked
 * (right) PDF. Endpoints come from the per-panel ``data-pdf-uid`` nodes,
 * so the line stays correct even when the divider was dragged to unequal
 * panel widths; endpoint centers are clipped to each panel's visible
 * viewport, so a scrolled-out target anchors the line to the panel edge.
 * The line lives only as long as the pulse (~2.5s).
 */
const PdfConnectionOverlay: FC<{
  wrapperRef: RefObject<HTMLDivElement | null>
  leftEl: HTMLElement | null
  rightEl: HTMLElement | null
  jumpUid: string | null
  jumpNonce: number
  colorMap: Map<string, string>
}> = ({ wrapperRef, leftEl, rightEl, jumpUid, jumpNonce, colorMap }) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const lineRef = useRef<SVGPathElement>(null)
  const visibleRef = useRef(false)

  useEffect(() => {
    if (jumpNonce === 0 || !jumpUid)
      return
    visibleRef.current = true
    lineRef.current?.setAttribute('visibility', 'visible')
    const timer = window.setTimeout(() => {
      visibleRef.current = false
      lineRef.current?.setAttribute('visibility', 'hidden')
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [jumpNonce, jumpUid])

  useEffect(() => {
    const draw = () => {
      const wrapper = wrapperRef.current
      const svg = svgRef.current
      const line = lineRef.current
      if (!wrapper || !svg || !line || !jumpUid || !visibleRef.current) {
        line?.setAttribute('visibility', 'hidden')
        return
      }
      const resolveBox = (panel: HTMLElement | null): DOMRect | null => {
        const node = panel?.querySelector(`[data-pdf-uid="${jumpUid}"]`)
        return node ? node.getBoundingClientRect() : null
      }
      const leftBox = resolveBox(leftEl)
      const rightBox = resolveBox(rightEl)
      if (!leftEl || !rightEl || !leftBox || !rightBox) {
        line.setAttribute('visibility', 'hidden')
        return
      }
      const wrapRect = wrapper.getBoundingClientRect()
      const leftView = leftEl.getBoundingClientRect()
      const rightView = rightEl.getBoundingClientRect()

      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
      const x1 = clamp((leftBox.left + leftBox.right) / 2, leftView.left, leftView.right) - wrapRect.left
      const y1 = clamp((leftBox.top + leftBox.bottom) / 2, leftView.top, leftView.bottom) - wrapRect.top
      const x2 = clamp((rightBox.left + rightBox.right) / 2, rightView.left, rightView.right) - wrapRect.left
      const y2 = clamp((rightBox.top + rightBox.bottom) / 2, rightView.top, rightView.bottom) - wrapRect.top

      svg.setAttribute('width', String(wrapRect.width))
      svg.setAttribute('height', String(wrapRect.height))
      // Same cubic S-curve as the docx compare page; when both endpoints
      // share one y (equal panel heights + linked scroll), bow the controls
      // upward so the path keeps its arched look instead of collapsing to a
      // straight line.
      const dx = Math.max(60, Math.abs(x2 - x1) * 0.65)
      const level = Math.abs(y2 - y1) < 8
      const bow = level ? Math.min(32, Math.abs(x2 - x1) * 0.07) : 0
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1 - bow}, ${x2 - dx} ${y2 - bow}, ${x2} ${y2}`
      line.setAttribute('d', d)
      line.setAttribute('stroke', colorMap.get(jumpUid) ?? '#295eff')
      line.setAttribute('visibility', 'visible')
    }

    let raf = 0
    const schedule = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(draw)
    }
    draw()

    leftEl?.addEventListener('scroll', schedule, { passive: true })
    rightEl?.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    if (leftEl)
      ro.observe(leftEl)
    if (rightEl)
      ro.observe(rightEl)
    if (wrapperRef.current)
      ro.observe(wrapperRef.current)
    window.addEventListener('resize', schedule)
    // After a cross-page click the target pdfjs pages may still be
    // rendering — retry for ~2s so the line appears once both anchors exist.
    let tries = 0
    const poll = window.setInterval(() => {
      tries += 1
      schedule()
      if (tries >= 20)
        window.clearInterval(poll)
    }, 100)
    return () => {
      cancelAnimationFrame(raf)
      leftEl?.removeEventListener('scroll', schedule)
      rightEl?.removeEventListener('scroll', schedule)
      ro.disconnect()
      window.removeEventListener('resize', schedule)
      window.clearInterval(poll)
    }
  }, [wrapperRef, leftEl, rightEl, jumpUid, jumpNonce, colorMap])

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

const PdfFileCompare: FC<PdfFileCompareProps> = ({
  datasetId,
  filePath,
  taskFileId: requestedTaskFileId = null,
  onBack,
  detectionOnly = false,
  entities: externalEntities,
  entitiesLoading: externalEntitiesLoading = false,
  dataLoader,
  cacheKey,
}) => {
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

  // While an entity-jump is positioning BOTH panels independently, linked
  // scrolling must ignore their programmatic scroll events — otherwise the
  // page-anchor mapping fights the centring and drags the other panel off
  // the entity. A timestamp (not a boolean) lets every centring pass
  // extend the window cheaply; read live by the linked-scroll listener.
  const linkSuspendUntilRef = useRef(0)
  const handleJumpScroll = useCallback(() => {
    linkSuspendUntilRef.current = Date.now() + 300
  }, [])

  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    // Detection-only mode takes entities from props — no doc-masking query.
    enabled: !!taskFileId && !detectionOnly,
  })

  const queriedEntities = useMemo<UnifiedEntity[]>(() => {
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

  // Effective entity list: injected (detectionOnly) or queried (doc-masking).
  const entities = detectionOnly ? (externalEntities ?? []) : queriedEntities
  const effectiveEntitiesLoading = detectionOnly ? externalEntitiesLoading : entitiesLoading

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

  // Latest masked output for this original file.  Detection-only mode has
  // no masked output to look up.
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

  // Linked scrolling. The two panels are NOT pixel-identical documents:
  // PPTX/Word previews are converted to PDF separately by LibreOffice (the
  // masked file is converted a second time), and masked PDF pages can
  // differ slightly too — so equal per-page pixel heights cannot be
  // assumed. A raw scrollTop copy accumulates the rounding difference of
  // every page until the panels end up on different pages.
  //
  // Anchor on PAGE NUMBER + in-page fraction instead: page k in the source
  // maps to page k in the target (same source document, same page count),
  // and the mapping error is confined to a single page instead of stacking
  // across all previous ones. Inter-page gaps are mapped proportionally as
  // part of the span leading into the next page; top/bottom overscroll
  // snaps both panels to 0 / max. When the two viewers do not expose the
  // same complete, contiguous set of pages yet (or ever), fall back to
  // scroll-ratio mapping. rAF-coalesced with a guard flag so programmatic
  // scrolls do not ping-pong.
  useEffect(() => {
    const left = leftContainer
    const right = rightContainer
    // Detection-only mode has a single panel — no linked scrolling.
    if (!scrollSync || detectionOnly || !left || !right)
      return

    let applying = false
    let rafId = 0
    let settleTimer = 0
    let source: HTMLElement = left

    type PageMark = { num: number, top: number, bottom: number }

    // pdfjs appends every `.page` node (with laid-out width/height) at
    // pages-init; canvas content is lazy but the node geometry exists.
    // Page 2..N nodes initially inherit page 1's viewport until their own
    // getPage() resolves, hence the resize observer below.
    const buildPageMarks = (container: HTMLElement): PageMark[] | null => {
      const viewer = container.querySelector<HTMLElement>('.pdfViewer')
      if (!viewer)
        return null
      const nodes = Array.from(viewer.querySelectorAll<HTMLElement>(':scope > .page'))
      if (nodes.length === 0)
        return null
      const containerTop = container.getBoundingClientRect().top
      const marks: PageMark[] = []
      for (const node of nodes) {
        const num = Number(node.dataset.pageNumber)
        if (!Number.isFinite(num))
          return null
        const rect = node.getBoundingClientRect()
        if (rect.height < 1)
          return null // pages-init/zoom layout has not settled yet
        marks.push({
          num,
          top: rect.top - containerTop + container.scrollTop,
          bottom: rect.bottom - containerTop + container.scrollTop,
        })
      }
      marks.sort((a, b) => a.num - b.num)
      // Require a complete, contiguous 1..N set: a missing (not-yet-created)
      // page would make array index != page-number pairing wrong.
      if (marks[0]?.num !== 1 || marks.some((m, i) => m.num !== i + 1))
        return null
      return marks
    }

    const syncFrom = (src: HTMLElement) => {
      const tgt = src === left ? right : left
      const srcMax = src.scrollHeight - src.clientHeight
      const tgtMax = tgt.scrollHeight - tgt.clientHeight
      if (tgtMax <= 0)
        return
      let nextTop: number
      const srcPages = buildPageMarks(src)
      const tgtPages = buildPageMarks(tgt)
      const firstSrc = srcPages?.[0]
      const lastSrc = srcPages?.[srcPages.length - 1]
      if (srcPages && tgtPages && firstSrc && lastSrc && srcPages.length === tgtPages.length) {
        const anchor = src.scrollTop + src.clientHeight * 0.25
        if (anchor <= firstSrc.top) {
          nextTop = 0
        }
        else if (anchor >= lastSrc.bottom) {
          nextTop = tgtMax
        }
        else {
          // Page whose span (itself + the gap to the next page) contains
          // the anchor. Spanning into the next page's top maps the
          // inter-page gap proportionally too.
          let k = 0
          while (k < srcPages.length - 1 && anchor >= (srcPages[k + 1]?.top ?? Number.POSITIVE_INFINITY))
            k++
          const sp = srcPages[k]
          const tp = tgtPages[k]
          if (!sp || !tp) {
            nextTop = srcMax > 0 ? (src.scrollTop / srcMax) * tgtMax : 0
          }
          else {
            const srcEnd = srcPages[k + 1]?.top ?? sp.bottom
            const tgtEnd = tgtPages[k + 1]?.top ?? tp.bottom
            const span = srcEnd - sp.top
            const fraction = span > 0 ? Math.min(1, Math.max(0, (anchor - sp.top) / span)) : 0
            const targetAnchor = tp.top + fraction * (tgtEnd - tp.top)
            nextTop = targetAnchor - tgt.clientHeight * 0.25
          }
        }
      }
      else {
        // Viewers not ready, or page counts differ: ratio fallback.
        nextTop = srcMax > 0 ? (src.scrollTop / srcMax) * tgtMax : 0
      }
      applying = true
      tgt.scrollTop = Math.min(tgtMax, Math.max(0, nextTop))
      tgt.scrollLeft = src.scrollLeft
      // The programmatic scroll event is dispatched before the next frame.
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
        // Observer-driven re-anchors (lazy page geometry corrections) must
        // also respect the entity-jump suspension window: otherwise they
        // fight the panels' own centring and drag the target off-centre
        // while it is flashing. The jump poll/220ms correction re-centres
        // both panels after the geometry has settled.
        if (Date.now() < linkSuspendUntilRef.current)
          return
        syncFrom(source)
      })
    }

    const onScroll = (e: Event) => {
      if (applying || Date.now() < linkSuspendUntilRef.current)
        return
      schedule(e.target === right ? right : left)
    }

    // Re-anchor when page nodes are added asynchronously (pages-init) and
    // when their geometry is corrected/zoomed (fit-to-width re-layout,
    // divider drag). A subtree-less childList observer ignores lazy canvas
    // inserts inside existing page nodes; the resize observer covers the
    // geometry corrections that do not change the node set.
    let knownPageTotal = -1
    const settle = () => {
      window.clearTimeout(settleTimer)
      settleTimer = window.setTimeout(() => schedule(left), 120)
    }
    const onViewerMutation: MutationCallback = () => {
      const total = left.querySelectorAll('.pdfViewer > .page').length
        + right.querySelectorAll('.pdfViewer > .page').length
      if (total !== knownPageTotal) {
        knownPageTotal = total
        settle()
      }
    }

    left.addEventListener('scroll', onScroll, { passive: true })
    right.addEventListener('scroll', onScroll, { passive: true })
    const resizeObserver = new ResizeObserver(settle)
    const mutationObserver = new MutationObserver(onViewerMutation)
    for (const panel of [left, right]) {
      const viewer = panel.querySelector<HTMLElement>('.pdfViewer')
      if (viewer) {
        resizeObserver.observe(viewer)
        mutationObserver.observe(viewer, { childList: true })
      }
    }

    // Align immediately (ratio fallback while pages are still building;
    // the observers re-anchor as soon as the page set is complete).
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
  }, [scrollSync, leftContainer, rightContainer, detectionOnly])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    // Suspend linked scrolling up front: the library scrollTo and the
    // panels' own centring run before the first onJumpScroll extension.
    linkSuspendUntilRef.current = Date.now() + 500
    setJumpUid(ent.key)
    setJumpNonce(n => n + 1)
  }, [])

  // pptx text entities have no backend page geometry: the original panel
  // finds their rectangle in the rendered PDF text layer and shares it here
  // so the masked panel anchors the connection line / pulse on the same
  // spot (its text has been replaced by mask chars and cannot be searched).
  const [textGeometry, setTextGeometry] = useState<Map<string, TextGeometry>>(() => new Map())
  const handleTextGeometryResolved = useCallback((entries: Array<[string, TextGeometry]>) => {
    setTextGeometry((prev) => {
      let changed = false
      const next = new Map(prev)
      for (const [entityKey, geometry] of entries) {
        if (!next.has(entityKey)) {
          next.set(entityKey, geometry)
          changed = true
        }
      }
      return changed ? next : prev
    })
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
            {/* Linked-scroll toggle needs two panels — hidden in detectionOnly. */}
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

      {/* Panels + sidebar */}
      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
        <div
          ref={containerRef}
          className={`relative flex min-h-0 min-w-0 grow gap-1 ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
        >
          {/* Left: original */}
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: detectionOnly ? '100%' : `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-pdf-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {detectionOnly
                  ? originalName
                  : t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <PdfPreview
                datasetId={datasetId}
                path={filePath}
                errorText={loadErrorText}
                mode="original"
                dataLoader={dataLoader}
                cacheKey={cacheKey}
                entities={entities}
                jumpUid={jumpUid}
                jumpNonce={jumpNonce}
                colorMap={colorMap}
                onScrollContainer={setLeftContainer}
                textGeometry={textGeometry}
                onTextGeometryResolved={handleTextGeometryResolved}
                onJumpScroll={handleJumpScroll}
              />
            </div>
          </div>

          {/* Divider, masked panel and connecting line exist only in the
              compare mode; detection-only shows the original panel alone. */}
          {!detectionOnly && (
            <>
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
                      entities={entities}
                      jumpUid={jumpUid}
                      jumpNonce={jumpNonce}
                      colorMap={colorMap}
                      onScrollContainer={setRightContainer}
                      textGeometry={textGeometry}
                      onJumpScroll={handleJumpScroll}
                    />
                  )}
                </div>
              </div>

              {/* Cross-panel connection line (last child so it paints above both panels) */}
              <PdfConnectionOverlay
                wrapperRef={containerRef}
                leftEl={leftContainer}
                rightEl={rightContainer}
                jumpUid={jumpUid}
                jumpNonce={jumpNonce}
                colorMap={colorMap}
              />
            </>
          )}
        </div>

        {/* Detection-only mode always offers the sidebar (entities come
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

export default PdfFileCompare
