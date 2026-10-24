'use client'
import type { CSSProperties, FC, ReactNode, RefObject } from 'react'
import type { UnifiedEntity } from './masking-entity-sidebar'
import type { MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { cn } from '@langgenius/dify-ui/cn'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { Switch } from '@langgenius/dify-ui/switch'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchLocalFileText } from '@/service/knowledge/sensitive-detection'
import MaskingEntitySidebar from './masking-entity-sidebar'

type TxtFileCompareProps = {
  datasetId: string
  filePath: string
  /** 指定预览的脱敏版本（task_file id）；缺省展示最新版本。 */
  taskFileId?: string | null
  onBack: () => void
  /**
   * 文档禁传检测 (detection-only mode, additive, default off): renders a
   * single original pane — no masked lookup, no right pane / linked
   * scrolling / connecting line — and takes the detected entities from
   * `entities` instead of querying the doc-masking result columns.
   */
  detectionOnly?: boolean
  /** External entity list for detectionOnly; skips the internal query. */
  entities?: UnifiedEntity[]
  entitiesLoading?: boolean
  /**
   * 文档上传管理 (file manager, additive): optional override for fetching the
   * original file's text. Omitted keeps the default
   * ``fetchLocalFileText(datasetId, filePath)`` behaviour.
   */
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<string>
  /** Extra react-query cache-key segment — pass a stable file id so same-name files never share cached text. */
  cacheKey?: string
}

/** Sidebar click target. TXT only has text entities (one per line span). */
type JumpTarget = {
  uid: string
  paragraphIndex: number
}

const LINE_ATTR = 'data-txt-line'
const TOKEN_ATTR = 'data-txt-uid'

type LineToken = {
  uid: string
  start: number
  end: number
  style: CSSProperties
}

/**
 * Split text into ``{content, ending, start}`` lines keeping the line
 * terminator, matching Python's ``str.splitlines(keepends=True)`` boundary
 * set exactly ("\r\n" is ONE boundary and is checked first) so the
 * frontend's line number N is identical to the backend's
 * ``paragraph_index`` — including on rare U+0085/U+2028/U+2029 separators.
 *
 * Implemented as a char-code scanner rather than a regex: Python's
 * separator set includes the U+001C–U+001E control characters, which the
 * project's regex lint rules disallow inside patterns.
 */
type TextLine = { content: string, ending: string, start: number }

const SINGLE_LINE_SEPARATOR_CODES = new Set([
  0x0A, // \n
  0x0D, // \r (the \r\n pair is handled before this)
  0x0B, // vertical tab
  0x0C, // form feed
  0x1C,
  0x1D,
  0x1E, // file/group/record separator
  0x85, // NEL
  0x2028, // line separator
  0x2029, // paragraph separator
])

function splitLinesKeepEnds(text: string): TextLine[] {
  const lines: TextLine[] = []
  let lineStart = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    let sepLen = 0
    if (code === 0x0D && text.charCodeAt(i + 1) === 0x0A)
      sepLen = 2
    else if (SINGLE_LINE_SEPARATOR_CODES.has(code))
      sepLen = 1
    if (sepLen === 0)
      continue
    const end = i + sepLen
    lines.push({ content: text.slice(lineStart, i), ending: text.slice(i, end), start: lineStart })
    lineStart = end
    i += sepLen - 1
  }
  if (lineStart < text.length || lines.length === 0)
    lines.push({ content: text.slice(lineStart), ending: '', start: lineStart })
  return lines
}

/** Hex colour used for the connecting line (falls back to Dify blue). */
function entityHexColor(code?: string | null, entityType?: string): string {
  const cfg = resolveEntityConfig(code, entityType)
  const match = /#(?:[0-9a-f]{3}){1,2}/i.exec(cfg.dotColor ?? '')
  return match ? match[0] : '#295eff'
}

/**
 * Token style for the original pane — coloured by entity type (same
 * palette/radius as the docx compare view).
 */
function entityTokenStyle(code?: string | null, entityType?: string): CSSProperties {
  return {
    ...resolveEntityConfig(code, entityType).style,
    padding: '0 6px',
    borderRadius: '4px',
    fontWeight: 500,
  }
}

/**
 * Token style for the masked pane: NO background colour. The masker has
 * already rewritten each sensitive char in-place on disk into the configured
 * half-/full-width replacement char (e.g. ``*`` / ``■``), so the right pane
 * must simply render those replacement glyphs as plain black text — adding a
 * CSS background here would fuse the per-character boxes into one solid bar
 * and hide the half-/full-width distinction the user configured. The span
 * still carries padding/radius and the data-txt-uid hook for sidebar jumps.
 */
function maskedTokenStyle(): CSSProperties {
  return {
    padding: '0 6px',
    borderRadius: '4px',
    fontWeight: 500,
  }
}

/**
 * Render one line's content, wrapping each entity interval in a coloured
 * token span. Intervals are line-local char offsets from the backend.
 * Overlapping/out-of-range intervals are skipped defensively; masking is
 * equal-length so line text stays exactly aligned between the two panes.
 */
function renderLineContent(lineIndex: number, content: string, tokens: LineToken[]): ReactNode {
  const valid = tokens
    .filter(t => t.start >= 0 && t.end > t.start && t.start < content.length && t.end <= content.length)
    .sort((a, b) => a.start - b.start)
  const nodes: ReactNode[] = []
  let cursor = 0
  let tokenIndex = 0
  for (const token of valid) {
    if (token.start < cursor)
      continue
    if (token.start > cursor)
      nodes.push(content.slice(cursor, token.start))
    nodes.push(
      <span
        key={`${lineIndex}-tok-${tokenIndex}`}
        {...{ [TOKEN_ATTR]: token.uid }}
        style={token.style}
      >
        {content.slice(token.start, token.end)}
      </span>,
    )
    cursor = token.end
    tokenIndex += 1
  }
  if (cursor < content.length)
    nodes.push(content.slice(cursor))
  if (nodes.length === 0)
    return content === '' ? ' ' : content
  return nodes
}

/**
 * One scrollable plain-text pane. Renders a line-number gutter plus
 * pre-wrapped content with entity token spans. Local files are fetched via
 * the authenticated console client (same endpoint as the docx compare view);
 * the backend always re-serves .txt bytes as UTF-8.
 */
const TxtPreview: FC<{
  datasetId: string
  path: string
  errorText: string
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<string>
  cacheKey?: string
  tokensByLine: Map<number, LineToken[]>
  jumpTarget: JumpTarget | null
  jumpNonce: number
  scrollRef: RefObject<HTMLDivElement | null>
}> = ({
  datasetId,
  path,
  errorText,
  dataLoader,
  cacheKey,
  tokensByLine,
  jumpTarget,
  jumpNonce,
  scrollRef,
}) => {
  // Read the optional fetch override through a ref: react-query keys cannot
  // hold function identities, and the loader is stable for a mounted panel.
  const dataLoaderRef = useRef(dataLoader)
  dataLoaderRef.current = dataLoader

  // dataLoader is constant for a mounted panel (callers remount via key) and
  // cacheKey carries the cache distinction, so it must not enter the queryKey.
  // eslint-disable-next-line @tanstack/query/exhaustive-deps
  const { data: text, isLoading, isError } = useQuery({
    queryKey: ['local-file-text', datasetId, path, cacheKey],
    queryFn: () => (dataLoaderRef.current ? dataLoaderRef.current() : fetchLocalFileText(datasetId, path)),
    enabled: !!path,
    staleTime: 30_000,
  })

  const lines = useMemo(() => (text == null ? [] : splitLinesKeepEnds(text)), [text])

  // Sidebar jump: centre the token (or its row as fallback) and run the same
  // masking-jump-highlight pulse the docx/xlsx compare views use.
  useEffect(() => {
    if (!jumpTarget || jumpNonce === 0)
      return
    const scroller = scrollRef.current
    if (!scroller)
      return
    const row = scroller.querySelector<HTMLElement>(`[${LINE_ATTR}="${jumpTarget.paragraphIndex}"]`)
    const target = row?.querySelector<HTMLElement>(`[${TOKEN_ATTR}="${jumpTarget.uid}"]`) ?? row
    if (!target)
      return
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.add('masking-jump-highlight')
    const timer = window.setTimeout(() => target.classList.remove('masking-jump-highlight'), 2500)
    return () => window.clearTimeout(timer)
  }, [jumpTarget, jumpNonce, scrollRef])

  // Always render the scrollable container so the parent's scroll-ref is
  // bound from the first paint (otherwise the linked-scroll effect runs
  // before the ref is set and never re-binds when text finishes loading).
  // Loading / error states are rendered inside the container.
  return (
    <div
      ref={scrollRef}
      className="dt-scroll h-full overflow-auto bg-components-panel-bg py-2"
    >
      {isLoading
        ? <Loading type="area" />
        : isError || text == null
          ? (
              <div className="flex h-full items-center justify-center p-4 system-sm-regular text-text-tertiary">
                {errorText}
              </div>
            )
          : (
              <div className="min-w-full font-mono text-[13px] leading-6">
                {lines.map((line, index) => (
                  <div
                    key={`line-${line.start}`}
                    {...{ [LINE_ATTR]: index }}
                    className="flex items-start hover:bg-state-base-hover/40"
                  >
                    <span className="sticky left-0 w-12 shrink-0 bg-components-panel-bg pr-2 pl-2 text-right text-[11px] leading-6 text-text-quaternary select-none">
                      {index + 1}
                    </span>
                    <span className="min-w-0 flex-1 pr-4 break-all whitespace-pre-wrap text-text-secondary">
                      {renderLineContent(index, line.content, tokensByLine.get(index) ?? [])}
                    </span>
                  </div>
                ))}
              </div>
            )}
    </div>
  )
}

/**
 * Single coloured S-curve between the selected entity's token in the
 * original pane and its masked placeholder. Copied (text-only branch) from
 * the docx compare's ConnectionOverlay: endpoints clip to each panel's
 * visible viewport and the line lives for the 2.5s pulse window.
 */
const ConnectionOverlay: FC<{
  wrapperRef: RefObject<HTMLDivElement | null>
  leftRef: RefObject<HTMLDivElement | null>
  rightRef: RefObject<HTMLDivElement | null>
  jumpTarget: JumpTarget | null
  jumpNonce: number
  colorMap: Map<string, string>
}> = ({ wrapperRef, leftRef, rightRef, jumpTarget, jumpNonce, colorMap }) => {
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
      const resolveBox = (panel: HTMLElement | null): DOMRect | null => {
        if (!panel)
          return null
        const el = panel.querySelector(`[${TOKEN_ATTR}="${jumpTarget.uid}"]`) as HTMLElement | null
        return el ? el.getBoundingClientRect() : null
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
      const dx = Math.max(60, Math.abs(x2 - x1) * 0.65)
      // Both panes align 1:1, so endpoints usually share one y — bow the
      // controls upward to keep the arched look instead of a flat line.
      const bow = Math.abs(y2 - y1) < 8 ? Math.min(32, Math.abs(x2 - x1) * 0.07) : 0
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1 - bow}, ${x2 - dx} ${y2 - bow}, ${x2} ${y2}`
      line.setAttribute('d', d)
      line.setAttribute('stroke', colorMap.get(jumpTarget.uid) ?? '#295eff')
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

const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'
const RESIZE_STORAGE_KEY = 'doc-masking-compare-left-width'
const DEFAULT_LEFT_WIDTH = 50
const MIN_WIDTH = 20

const TxtFileCompare: FC<TxtFileCompareProps> = ({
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
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)

  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    // Detection-only mode takes entities from props — no doc-masking query.
    enabled: !!taskFileId && !detectionOnly,
  })

  // TXT masking produces text entities only; the mapping mirrors the docx
  // compare view so the sidebar behaves identically.
  const queriedEntities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    return (entitiesData.text_entities || []).map((e: MaskedTextEntity, i) => ({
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
  }, [entitiesData])

  // Effective entity list: injected (detectionOnly) or queried (doc-masking).
  const entities = detectionOnly ? (externalEntities ?? []) : queriedEntities
  const effectiveEntitiesLoading = detectionOnly ? externalEntitiesLoading : entitiesLoading

  // Renderable entities only: cross-line (audit-only) entities carry no
  // mask_start/mask_end and their offsets live in batch space, so they
  // cannot be positioned inside one line — they still appear in the sidebar.
  const renderableEntities = useMemo(
    () => entities.filter(
      e => e.kind === 'text'
        && e.location?.paragraph_index != null
        && e.start != null
        && e.end != null
        // Detection results carry no mask offsets; only the compare mode
        // needs the rewritten sub-range to be highlightable.
        && (detectionOnly || (e.mask_start != null && e.mask_end != null)),
    ),
    [entities, detectionOnly],
  )

  // Original pane: highlight the whole detected entity span.
  const tokensByLineOriginal = useMemo(() => {
    const map = new Map<number, LineToken[]>()
    for (const e of renderableEntities) {
      const lineIndex = e.location!.paragraph_index
      const list = map.get(lineIndex) ?? []
      list.push({
        uid: e.key,
        start: e.start!,
        end: e.end!,
        style: entityTokenStyle(e.code, e.entity_type),
      })
      map.set(lineIndex, list)
    }
    return map
  }, [renderableEntities])

  // Masked pane: highlight the actually-rewritten sub-range (mask_char_rule
  // may mask only part of the entity). Every masked span renders as a uniform
  // solid black block regardless of entity type — see maskedTokenStyle().
  const tokensByLineMasked = useMemo(() => {
    const map = new Map<number, LineToken[]>()
    for (const e of renderableEntities) {
      const lineIndex = e.location!.paragraph_index
      const list = map.get(lineIndex) ?? []
      list.push({
        uid: e.key,
        start: e.mask_start!,
        end: e.mask_end!,
        style: maskedTokenStyle(),
      })
      map.set(lineIndex, list)
    }
    return map
  }, [renderableEntities])

  const entityColorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const e of renderableEntities)
      map.set(e.key, entityHexColor(e.code, e.entity_type))
    return map
  }, [renderableEntities])

  const leftPreviewRef = useRef<HTMLDivElement>(null)
  const rightPreviewRef = useRef<HTMLDivElement>(null)

  // Linked scrolling by line anchor: pick the line at 25% of the source
  // viewport, map it to the same-numbered line in the target pane and
  // interpolate within the line interval. Equal-length masking guarantees
  // identical line counts; ratio mapping is the fallback while panes are
  // still rendering. rAF-coalesced with a guard against ping-pong.
  useEffect(() => {
    const left = leftPreviewRef.current
    const right = rightPreviewRef.current
    // Detection-only mode has a single pane — no linked scrolling.
    if (!scrollSync || detectionOnly || !left || !right)
      return

    let applying = false
    let rafId = 0
    let settleTimer = 0
    let source: HTMLDivElement = left

    const syncFrom = (src: HTMLDivElement) => {
      const tgt = src === left ? right : left
      const srcLines = Array.from(src.querySelectorAll<HTMLElement>(`[${LINE_ATTR}]`))
      const tgtLines = Array.from(tgt.querySelectorAll<HTMLElement>(`[${LINE_ATTR}]`))
      const srcMax = src.scrollHeight - src.clientHeight
      const tgtMax = tgt.scrollHeight - tgt.clientHeight
      if (tgtMax <= 0)
        return
      let nextTop: number
      if (srcMax <= 0 || srcLines.length === 0 || tgtLines.length === 0 || srcLines.length !== tgtLines.length) {
        nextTop = srcMax > 0 ? (src.scrollTop / srcMax) * tgtMax : 0
      }
      else {
        const anchorOffset = src.clientHeight * 0.25
        const anchor = src.scrollTop + anchorOffset
        const srcRectTop = src.getBoundingClientRect().top
        const tgtRectTop = tgt.getBoundingClientRect().top
        const relTop = (el: HTMLElement, rectTop: number, scrollTop: number) =>
          el.getBoundingClientRect().top - rectTop + scrollTop
        const srcMarks = [0, ...srcLines.map(p => relTop(p, srcRectTop, src.scrollTop)), src.scrollHeight]
        const tgtMarks = [0, ...tgtLines.map(p => relTop(p, tgtRectTop, tgt.scrollTop)), tgt.scrollHeight]
        let k = 0
        while (k < srcMarks.length - 2 && anchor > (srcMarks[k + 1] ?? Number.POSITIVE_INFINITY))
          k++
        const srcFrom = srcMarks[k] ?? 0
        const srcTo = srcMarks[k + 1] ?? src.scrollHeight
        const tgtFrom = tgtMarks[k] ?? 0
        const tgtTo = tgtMarks[k + 1] ?? tgt.scrollHeight
        const span = srcTo - srcFrom
        const fraction = span > 0 ? Math.min(1, Math.max(0, (anchor - srcFrom) / span)) : 0
        nextTop = tgtFrom + fraction * (tgtTo - tgtFrom) - anchorOffset
      }
      applying = true
      tgt.scrollTop = Math.min(tgtMax, Math.max(0, nextTop))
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

    // Text panes render asynchronously — re-align once their line rows mount
    // and when the divider is dragged.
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
  }, [scrollSync, loadingMasked, maskedPath, maskedNotFound, detectionOnly])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    if (ent.kind !== 'text' || ent.location?.paragraph_index == null)
      return
    setJumpTarget({ uid: ent.key, paragraphIndex: ent.location.paragraph_index })
    setJumpNonce(n => n + 1)
  }, [])

  // Look up the latest masked output for this original file (same call as
  // the docx compare view).  Detection-only mode has no masked output.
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

  // ---- Resizable divider (copied from the docx compare view) ----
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
  const originalName = filePath.split(/[\\/]/).pop() || filePath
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
            <span className="i-ri-file-text-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          <div className="flex shrink-0 items-center">
            {/* Linked-scroll toggle needs two panes — hidden in detectionOnly. */}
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
        <div
          ref={containerRef}
          className={cn(
            'relative flex min-h-0 min-w-0 grow gap-1',
            isDraggingRef.current && 'cursor-col-resize select-none',
          )}
        >
          {/* Left: original */}
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: detectionOnly ? '100%' : `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-text-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {detectionOnly
                  ? originalName
                  : t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <TxtPreview
                datasetId={datasetId}
                path={filePath}
                errorText={loadErrorText}
                dataLoader={dataLoader}
                cacheKey={cacheKey}
                tokensByLine={tokensByLineOriginal}
                jumpTarget={jumpTarget}
                jumpNonce={jumpNonce}
                scrollRef={leftPreviewRef}
              />
            </div>
          </div>

          {/* Divider, masked pane and connecting line exist only in the
              compare mode; detection-only shows the original pane alone. */}
          {!detectionOnly && (
            <>
              {/* Resizable divider */}
              <div
                onMouseDown={handleResizeStart}
                className="group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center hover:bg-text-accent/20"
              >
                <div className="h-8 w-0.5 rounded-full bg-text-tertiary/50 transition-colors group-hover:bg-text-accent" />
              </div>

              {/* Right: masked */}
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
                    <TxtPreview
                      datasetId={datasetId}
                      path={maskedPath}
                      errorText={loadErrorText}
                      tokensByLine={tokensByLineMasked}
                      jumpTarget={jumpTarget}
                      jumpNonce={jumpNonce}
                      scrollRef={rightPreviewRef}
                    />
                  )}
                </div>
              </div>

              {/* Connecting line between the selected entity's tokens */}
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

export default TxtFileCompare
