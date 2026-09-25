import type { CSSProperties } from 'react'
import { bboxToAABB } from '@/app/components/base/image-gallery/bbox-utils'

/**
 * DOM post-processing helpers for the docx-preview rendered documents in the
 * masking compare view.  docx-preview builds a real DOM (not canvas/iframe),
 * so sensitive entities from the masking pipeline can be highlighted after
 * render and jumped to from the entity sidebar — mirroring the detection
 * page's click-to-scroll interaction.
 *
 * docx text is split across multiple runs; docx-preview preserves those run
 * boundaries as separate <span> elements, so matching must concatenate the
 * text nodes inside each paragraph and may wrap several adjacent nodes.
 */

export const HIGHLIGHT_ATTR = 'data-masking-entity-id'

/** One highlightable text entity: stable id + literal text + inline style. */
export type HighlightEntityInput = {
  uid: string
  text: string
  style: CSSProperties
  /**
   * Backend paragraph ordinal and paragraph-relative char offset of the
   * recorded occurrence — used to highlight exactly that one spot.
   */
  paragraphIndex?: number
  start?: number
}

/** Mirror React's numeric-px behaviour when writing CSSProperties to DOM. */
const UNITLESS_PROPS = new Set(['zIndex', 'opacity', 'fontWeight', 'lineHeight'])

function applyElementStyle(el: HTMLElement, style: CSSProperties) {
  for (const [key, value] of Object.entries(style)) {
    if (value == null || value === '')
      continue
    const dash = key.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)
    const str = typeof value === 'number' && !UNITLESS_PROPS.has(key) ? `${value}px` : String(value)
    el.style.setProperty(dash, str)
  }
}

/** Unwrap every highlight span previously added by applyDocxHighlights. */
export function clearDocxHighlights(container: HTMLElement) {
  container.querySelectorAll(`span[${HIGHLIGHT_ATTR}]`).forEach((span) => {
    const parent = span.parentNode
    if (!parent)
      return
    while (span.firstChild) parent.insertBefore(span.firstChild, span)
    span.remove()
  })
  container.normalize()
}

/**
 * Highlight exactly the recorded occurrence of each entity: scope the search
 * to the entity's recorded paragraph (same enumeration as the masking
 * pipeline) and pick the occurrence closest to the recorded char offset.
 * Falls back to the first occurrence in document order when the paragraph
 * cannot be resolved at all (legacy rows without offsets) or does not
 * contain the entity text (e.g. a LibreOffice round-trip shifting the DOM
 * enumeration versus the recorded index) — an entity is never silently
 * left unhighlighted.
 */
export function applyDocxHighlights(container: HTMLElement, entities: HighlightEntityInput[]) {
  clearDocxHighlights(container)
  if (entities.length === 0)
    return
  const paragraphs = getDocxParagraphElements(container)
  for (const ent of entities) {
    if (!ent.text)
      continue
    if (ent.paragraphIndex != null) {
      const paragraph = paragraphs[ent.paragraphIndex]
      if (paragraph && wrapRecordedOccurrence(paragraph as HTMLElement, ent))
        continue
    }
    wrapFirstOccurrence(container, ent)
  }
}

function collectTextNodes(paragraph: HTMLElement) {
  const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parentEl = (node as Text).parentElement
      return parentEl?.closest(`[${HIGHLIGHT_ATTR}]`) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
    },
  })
  const spans: { node: Text, start: number, end: number }[] = []
  let full = ''
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    const start = full.length
    full += node.nodeValue ?? ''
    spans.push({ node, start, end: full.length })
  }
  return { spans, full }
}

/** Wrap the occurrence nearest to the recorded offset within one paragraph. */
function wrapRecordedOccurrence(paragraph: HTMLElement, ent: HighlightEntityInput): boolean {
  const { spans, full } = collectTextNodes(paragraph)
  if (!full)
    return false
  const ranges: [number, number][] = []
  let from = 0
  for (;;) {
    const idx = full.indexOf(ent.text, from)
    if (idx === -1)
      break
    ranges.push([idx, idx + ent.text.length])
    from = idx + ent.text.length
  }
  if (ranges.length === 0)
    return false
  // Tabs/line-breaks can shift the DOM text slightly versus the python-docx
  // offsets, so pick the closest occurrence instead of requiring an exact one.
  const best = ent.start != null
    ? ranges.reduce((a, b) => (Math.abs(b[0] - ent.start!) < Math.abs(a[0] - ent.start!) ? b : a))
    : ranges[0]!
  wrapRange(spans, best[0], best[1], ent)
  return true
}

/** Fallback: wrap the first occurrence in document order. */
function wrapFirstOccurrence(container: HTMLElement, ent: HighlightEntityInput) {
  for (const p of Array.from(container.querySelectorAll('p'))) {
    const { spans, full } = collectTextNodes(p as HTMLElement)
    const idx = full.indexOf(ent.text)
    if (idx !== -1) {
      wrapRange(spans, idx, idx + ent.text.length, ent)
      return
    }
  }
}

/** Masked-panel entity: recorded paragraph + original char span + token style. */
export type MaskEntityInput = {
  uid: string
  paragraphIndex: number
  start: number
  end: number
  style: CSSProperties
}

/** Any run of consecutive mask stars (half-width and/or full-width). */
const STAR_RUN_RE = /[*＊]+/g
/** Legacy files were written with exactly five half-width stars per span. */
const LEGACY_MARKER = '*****'

type StarRun = { start: number, end: number }
type Cluster = { start: number, end: number, anchor: MaskEntityInput }
type ClusterRunMapping = { cluster: Cluster, run: StarRun }

function findStarRuns(text: string): StarRun[] {
  const runs: StarRun[] = []
  for (const match of text.matchAll(STAR_RUN_RE))
    runs.push({ start: match.index!, end: match.index! + match[0].length })
  return runs
}

/**
 * Map each merged cluster to its mask star run for equal-length masking.
 * Every cluster claims the NEAREST unused star run whose length equals the
 * recorded merged-span length: the masker replaces each span with the same
 * number of characters, so the star run sits at the recorded offsets (tabs
 * or line-breaks rendered by docx-preview may shift them by a few chars,
 * hence nearest instead of an exact match). Unclaimed runs are stars the
 * document itself contained and stay uncoloured. Returns null when any
 * cluster cannot be anchored, so the caller can leave the paragraph
 * untouched rather than colour the wrong spot.
 */
function anchorStarRuns(clusters: Cluster[], starRuns: StarRun[]): ClusterRunMapping[] | null {
  const claimed = new Set<number>()
  const mappings: ClusterRunMapping[] = []
  for (const cluster of clusters) {
    const spanLength = cluster.end - cluster.start
    let bestIndex = -1
    let bestDistance = Number.POSITIVE_INFINITY
    starRuns.forEach((run, index) => {
      if (claimed.has(index) || run.end - run.start !== spanLength)
        return
      const distance = Math.abs(run.start - cluster.start)
      if (distance < bestDistance) {
        bestDistance = distance
        bestIndex = index
      }
    })
    if (bestIndex === -1)
      return null
    claimed.add(bestIndex)
    mappings.push({ cluster, run: starRuns[bestIndex]! })
  }
  return mappings
}

/**
 * Masked panel: colour the star placeholders left by the masker.
 * Stored entities are pre-merge, while the masker wrote ONE star run per
 * merged (overlapping/adjacent) span — entities are first clustered by
 * interval union and each cluster is mapped to a star run:
 * - equal-length masking (current): anchor by the recorded offsets plus an
 *   exact star-run length check (see ``anchorStarRuns``);
 * - legacy fixed-marker files (five half-width stars per span): map cluster
 *   K to the K-th run in document order, only when counts match.
 * When the mapping is ambiguous (e.g. the document itself contains stars)
 * the paragraph is left untouched and sidebar jumps keep falling back to
 * the paragraph pulse.
 */
export function applyDocxMaskHighlights(container: HTMLElement, entities: MaskEntityInput[]) {
  clearDocxHighlights(container)
  if (entities.length === 0)
    return
  const paragraphs = getDocxParagraphElements(container)
  const byParagraph = new Map<number, MaskEntityInput[]>()
  for (const ent of entities) {
    const list = byParagraph.get(ent.paragraphIndex) ?? []
    list.push(ent)
    byParagraph.set(ent.paragraphIndex, list)
  }
  for (const [paragraphIndex, list] of byParagraph) {
    const paragraph = paragraphs[paragraphIndex] as HTMLElement | undefined
    if (!paragraph)
      continue
    const clusters: Cluster[] = []
    for (const ent of [...list].sort((a, b) => a.start - b.start)) {
      const last = clusters[clusters.length - 1]
      // Overlapping AND end-to-start-adjacent entities were merged into one
      // mask run by the backend (start <= lastEnd), so mirror that exactly.
      if (last && ent.start <= last.end)
        last.end = Math.max(last.end, ent.end)
      else
        clusters.push({ start: ent.start, end: ent.end, anchor: ent })
    }
    const { spans, full } = collectTextNodes(paragraph)
    if (!full)
      continue
    const starRuns = findStarRuns(full)
    if (starRuns.length === 0)
      continue

    // Legacy fixed-width files: every run is exactly the five-half-width
    // marker and length carries no span information, so ordinal mapping is
    // the only option (and requires equal counts).
    const isLegacy = starRuns.every(run => full.slice(run.start, run.end) === LEGACY_MARKER)
    let mappings: ClusterRunMapping[] | null
    if (isLegacy) {
      mappings = starRuns.length === clusters.length
        ? clusters.map((cluster, k) => ({ cluster, run: starRuns[k]! }))
        : null
    }
    else {
      mappings = anchorStarRuns(clusters, starRuns)
    }
    if (!mappings)
      continue
    // Wrap in DESCENDING order: wrapRange splits text nodes, which would
    // invalidate the collected offsets of later runs — descending keeps
    // every not-yet-wrapped run's offsets valid.
    for (const { cluster, run } of [...mappings].sort((a, b) => b.run.start - a.run.start)) {
      wrapRange(spans, run.start, run.end, {
        uid: cluster.anchor.uid,
        text: full.slice(run.start, run.end),
        style: cluster.anchor.style,
      })
    }
  }
}

function wrapRange(
  spans: { node: Text, start: number, end: number }[],
  matchStart: number,
  matchEnd: number,
  ent: HighlightEntityInput,
) {
  for (const { node, start, end } of spans) {
    if (end <= matchStart || start >= matchEnd)
      continue
    let target = node
    let localStart = matchStart - start
    let localEnd = matchEnd - start
    const len = target.nodeValue?.length ?? 0
    if (localEnd <= 0 || localStart >= len)
      continue
    localEnd = Math.min(localEnd, len)
    if (localStart > 0) {
      target = target.splitText(localStart)
      localEnd -= localStart
      localStart = 0
    }
    if (localEnd < (target.nodeValue?.length ?? 0))
      target.splitText(localEnd)
    const wrap = document.createElement('span')
    wrap.setAttribute(HIGHLIGHT_ATTR, ent.uid)
    applyElementStyle(wrap, ent.style)
    target.parentNode?.insertBefore(wrap, target)
    wrap.appendChild(target)
  }
}

/**
 * Enumerate rendered body paragraphs in the same order as the masking
 * pipeline's ``paragraph_index`` (masker._iter_annotated_paragraphs):
 * ALL top-level paragraphs first, then ALL tables row by row, each row's
 * grid columns expanded (merged cells repeat, mirroring python-docx
 * ``row.cells``), cell paragraphs before nested tables.  The paragraph and
 * table passes must stay separate: pushing tables inline in document order
 * would shift every table cell's index whenever a table is followed by
 * body paragraphs (including the empty paragraph Word forces after a
 * trailing table), so recorded indices would land on the wrong paragraph
 * and table-cell entities would silently lose their highlight.
 */
export function getDocxParagraphElements(container: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  const sections = Array.from(container.querySelectorAll('.docx-wrapper > section'))
  const pushTable = (table: HTMLTableElement) => {
    for (const row of Array.from(table.rows)) {
      for (const cell of Array.from(row.cells)) {
        // python-docx repeats merged cells per grid column — expand colSpan.
        const gridSpan = Math.max(1, cell.colSpan)
        for (let i = 0; i < gridSpan; i++) {
          Array.from(cell.querySelectorAll(':scope > p')).forEach(p => out.push(p as HTMLElement))
          Array.from(cell.querySelectorAll(':scope > table')).forEach(t => pushTable(t as HTMLTableElement))
        }
      }
    }
  }
  const roots = sections.length > 0 ? sections : [container]
  // docx-preview 0.4.x renders body content inside an <article> under each
  // page <section>; other layouts put paragraphs directly in the section.
  const scopes: Element[] = []
  for (const root of roots) {
    const articles = Array.from(root.children).filter(c => c.tagName === 'ARTICLE')
    scopes.push(...(articles.length > 0 ? articles : [root]))
  }
  // Pass 1: every top-level paragraph across all scopes, in document order.
  for (const scope of scopes) {
    for (const child of Array.from(scope.children)) {
      if (child.tagName === 'P')
        out.push(child as HTMLElement)
    }
  }
  // Pass 2: every top-level table across all scopes, in document order.
  for (const scope of scopes) {
    for (const child of Array.from(scope.children)) {
      if (child.tagName === 'TABLE')
        pushTable(child as HTMLTableElement)
    }
  }
  return out
}

/**
 * Scroll an element into view and pulse it (masking-page specific pulse,
 *  kept separate from the detection page's shared sensitive-jump-highlight).
 */
export function scrollAndPulse(el: Element) {
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.classList.add('masking-jump-highlight')
  setTimeout(() => el.classList.remove('masking-jump-highlight'), 2500)
}

// ---------------------------------------------------------------------------
// Image entity overlays — normalised 0–1000 bbox → absolutely-positioned
// divs stacked on top of each embedded docx <img>.  Geometry is derived
// from the <img>'s own rect (percentages of its parent wrapper), so every
// box stays correctly placed across fit-to-width re-computations and
// resizeObserver-driven panel width changes; overlays only need to be
// (re)built when the image entity set itself changes (new file loaded).

export const IMAGE_OVERLAY_ATTR = 'data-masking-image-overlay'
/** Matches backend _BBOX_NORM (1000.0) — normalised image bbox space. */
const NORM = 1000

/**
 * Backend bbox payloads come in two shapes depending on the detection
 * engine:
 *   - Qwen2-VL: flat axis-aligned [x1, y1, x2, y2]
 *   - PP-OCR:   four-point polygon [[x,y] × 4] (OCR rows may be trapezoids)
 * Both arrive in the same 0–1000 normalised space.
 */
export type ImageBboxInput = number[] | number[][]

/** Axis-aligned rect in 0–1000 space, normalised from either bbox shape. */
export type NormalizedBbox = { x1: number, y1: number, x2: number, y2: number }

export function normalizeImageBbox(bbox: ImageBboxInput | null | undefined): NormalizedBbox | null {
  // Single source of truth for the flat-vs-polygon discrimination — shared
  // with the detection pages' BboxLayer / image preview.  It returns a
  // plain tuple in both cases (polygon vertices → min/max AABB).  Runtime
  // validation below covers the looser wire shape (number[]) we accept.
  const aabb = bboxToAABB(
    bbox as [number, number, number, number] | [number, number][] | null,
  )
  if (!aabb)
    return null
  const [rx1, ry1, rx2, ry2] = aabb
  if (![rx1, ry1, rx2, ry2].every(Number.isFinite))
    return null
  if (!(rx2 > rx1 && ry2 > ry1))
    return null
  // Defensive: never highlight the whole image (VL occasionally returns the
  // document-level frame instead of a field-level box).
  if (rx1 <= 0 && ry1 <= 0 && rx2 >= NORM - 1 && ry2 >= NORM - 1)
    return null
  const clamp = (v: number) => Math.min(NORM, Math.max(0, v))
  return { x1: clamp(rx1), y1: clamp(ry1), x2: clamp(rx2), y2: clamp(ry2) }
}

/**
 * Embedded document images in visual order, restricted to body content.
 * docx-preview also renders header/footer images inside the same rendered
 * container (section > .docx-header/.docx-footer), but the backend's
 * ``image_index`` covers body images only — counting header imgs would
 * shift every index.  Fall back to every <img> if the expected structure
 * is absent (defensive across docx-preview versions).
 */
export function getDocxImages(container: HTMLElement): HTMLImageElement[] {
  const bodyImgs = container.querySelectorAll('.docx-wrapper section article img')
  const nodes = bodyImgs.length ? bodyImgs : container.querySelectorAll('img')
  return Array.from(nodes) as HTMLImageElement[]
}

/**
 * Absolutely position a box over the given <img>.
 *
 * Percentages are resolved against the img's *parent* wrapper (the
 * containing block), but they are computed from the img's own rect so
 * the box stays correct even when the wrapper is wider/taller than the
 * picture (centered images, block-level paragraphs).  All measurements
 * come from getBoundingClientRect and are ratio-based, so the fit-to-width
 * CSS zoom factor cancels out automatically.
 */
function positionEntityBox(el: HTMLElement, img: HTMLImageElement, box: NormalizedBbox): boolean {
  const wrapper = img.parentElement
  if (!wrapper)
    return false
  const ir = img.getBoundingClientRect()
  const wr = wrapper.getBoundingClientRect()
  if (!(wr.width > 0 && wr.height > 0))
    return false
  if (getComputedStyle(wrapper).position === 'static')
    wrapper.style.position = 'relative'
  const offsetX = (ir.left - wr.left) / wr.width * 100
  const offsetY = (ir.top - wr.top) / wr.height * 100
  const scaleX = ir.width / wr.width
  const scaleY = ir.height / wr.height
  el.style.left = `${offsetX + (box.x1 / NORM) * 100 * scaleX}%`
  el.style.top = `${offsetY + (box.y1 / NORM) * 100 * scaleY}%`
  el.style.width = `${((box.x2 - box.x1) / NORM) * 100 * scaleX}%`
  el.style.height = `${((box.y2 - box.y1) / NORM) * 100 * scaleY}%`
  return true
}

export type ImageHighlightInput = {
  uid: string
  image_index: number
  image_bbox?: ImageBboxInput | null
  style: CSSProperties
}

/**
 * Stack a semi-transparent coloured overlay on every embedded docx image
 * that has at least one valid-location image entity.  The panel must
 * already be rendered (docx-preview DOM present) when this runs — call it
 * from a `useEffect` gated on `docRendered`.
 */
export function applyDocxImageOverlays(container: HTMLElement, imageEntities: ImageHighlightInput[]) {
  // Remove any overlays left behind from the previous render.
  clearDocxImageOverlays(container)
  if (!imageEntities.length)
    return
  const images = getDocxImages(container)
  for (const ent of imageEntities) {
    if (ent.image_index == null)
      continue
    const box = normalizeImageBbox(ent.image_bbox)
    if (!box)
      continue
    const img = images[ent.image_index]
    if (!img)
      continue
    const overlay = document.createElement('div')
    overlay.setAttribute(IMAGE_OVERLAY_ATTR, ent.uid)
    overlay.style.position = 'absolute'
    overlay.style.boxSizing = 'border-box'
    // Light coloured fill with a matching border — matches the text-entity
    // highlight palette so users recognise the same token on both panels.
    const bg = (ent.style.background as string | undefined) ?? 'rgba(59, 130, 246, 0.22)'
    const border = (ent.style.background as string | undefined) ?? 'rgba(59, 130, 246, 0.8)'
    overlay.style.backgroundColor = bg
    overlay.style.border = `1px solid ${border}`
    overlay.style.borderRadius = '3px'
    overlay.style.pointerEvents = 'none'
    overlay.style.zIndex = '1'
    if (!positionEntityBox(overlay, img, box))
      continue
    img.parentElement!.appendChild(overlay)
  }
}

export function clearDocxImageOverlays(container: HTMLElement) {
  container.querySelectorAll(`[${IMAGE_OVERLAY_ATTR}]`).forEach(el => el.remove())
}

/**
 * Scroll a specific bbox of an embedded docx image into view and blink the
 * highlighted region — the amber sibling of the text entity's
 * ``masking-jump-highlight`` pulse (same 1.2s × 2 rhythm), used when the
 * entity sidebar jumps to an image entity.
 */
export function imageBboxPulse(img: HTMLImageElement, bbox: ImageBboxInput | null | undefined) {
  img.scrollIntoView({ behavior: 'smooth', block: 'center' })
  const box = normalizeImageBbox(bbox)
  if (!box)
    return
  const pulse = document.createElement('div')
  pulse.className = 'masking-image-jump-highlight'
  pulse.style.position = 'absolute'
  pulse.style.boxSizing = 'border-box'
  pulse.style.borderRadius = '3px'
  pulse.style.pointerEvents = 'none'
  pulse.style.zIndex = '2'
  if (!positionEntityBox(pulse, img, box))
    return
  img.parentElement!.appendChild(pulse)
  // Matches the text pulse / connecting-line lifetime (2 × 1.2s + slack).
  setTimeout(() => pulse.remove(), 2500)
}
