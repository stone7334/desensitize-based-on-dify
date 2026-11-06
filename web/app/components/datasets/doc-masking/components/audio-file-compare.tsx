'use client'
import type { CSSProperties, FC, RefObject } from 'react'
import type { UnifiedEntity } from './masking-entity-sidebar'
import type { FrameOcrSegment, MaskedImageEntity, MaskedTextEntity, TranscriptSegment } from '@/service/knowledge/doc-masking-tasks'
import { cn } from '@langgenius/dify-ui/cn'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { Switch } from '@langgenius/dify-ui/switch'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchTextMaskStyleSettings, TEXT_MASK_STYLE_DEFAULTS } from '@/service/knowledge/ner'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import MaskingEntitySidebar from './masking-entity-sidebar'

type AudioFileCompareProps = {
  datasetId: string
  filePath: string
  /** 指定预览的脱敏版本（task_file id）；缺省展示最新版本。 */
  taskFileId?: string | null
  onBack: () => void
  /**
   * ``'audio'`` (default) renders an <audio> player; ``'video'`` renders a
   * <video> player for a video masked copy (方案A).  Everything else — the
   * transcript panes, seek/highlight plumbing and the entity sidebar — is
   * shared, because video masking reuses the audio pipeline for its track.
   */
  mediaKind?: 'audio' | 'video'
  /**
   * 文档敏感信息检测（批次）detection-only mode (default off):
   * renders a single original panel — no masked lookup, no right panel /
   * linked scrolling / connecting line — and takes the detected entities
   * from the optional injected ``entities`` instead of querying the
   * doc-masking result columns.
   */
  detectionOnly?: boolean
  /** External entity list for detectionOnly; skips the internal query. */
  entities?: UnifiedEntity[]
  entitiesLoading?: boolean
  /** DetectionOnly: VAD sentence segments, same shape the masking pipeline stores. */
  transcriptSegments?: TranscriptSegment[]
  /** DetectionOnly: video PP-OCR keyframe report. */
  frameOcrSegments?: FrameOcrSegment[]
}

const TWO_DIGIT = (n: number) => String(n).padStart(2, '0')

/** 1234567 ms → "20:34" (hours append naturally as 1:20:34). */
const formatMs = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const h = Math.floor(total / 3600)
  return h > 0 ? `${h}:${TWO_DIGIT(m)}:${TWO_DIGIT(s)}` : `${TWO_DIGIT(m)}:${TWO_DIGIT(s)}`
}

/** Sidebar click target. Audio only has text entities (one per char span). */
type JumpTarget = {
  uid: string
}

const SEG_ATTR = 'data-audio-seg'
const TOKEN_ATTR = 'data-audio-uid'

// Shared with the docx/txt compare views so pane widths and the scroll-sync
// choice stay consistent across the compare family.
const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'
const RESIZE_STORAGE_KEY = 'doc-masking-compare-left-width'
const DEFAULT_LEFT_WIDTH = 50
const MIN_WIDTH = 20

/** Hex colour used for the connecting line (falls back to Dify blue). */
function entityHexColor(code?: string | null, entityType?: string): string {
  const cfg = resolveEntityConfig(code, entityType)
  const match = /#(?:[0-9a-f]{3}){1,2}/i.exec(cfg.dotColor ?? '')
  return match ? match[0] : '#295eff'
}

/**
 * Token style shared with the docx compare view: resolveEntityConfig palette
 * plus the same padding/radius so audio tokens read as the same family.
 * Used in BOTH panes — the original (detected span) and the masked pane
 * (equal-length masked placeholders), like the docx compare's masked panel.
 */
const entityTokenStyle = (code?: string | null, entityType?: string) => ({
  ...resolveEntityConfig(code, entityType).style,
  padding: '0 6px',
  borderRadius: '4px',
  fontWeight: 500,
} as CSSProperties)

/**
 * One piece of a rendered segment row: plain text or an entity span. In the
 * masked pane the entity span text is the equal-length masked placeholder.
 */
type SegmentPiece = {
  key: string
  text: string
  ent?: UnifiedEntity
}

// East-Asian wide/full-width code-point ranges (Unicode EastAsianWidth W/F).
// JS mirror of the backend's width classifier — masking_common.pick_mask_char
// is the single authoritative rule shared by the docx/xlsx/txt maskers, and
// the audio masked transcript must produce the same glyphs.
const EAST_ASIAN_WIDE_RANGES: Array<[number, number]> = [
  [0x1100, 0x115F],
  [0x2E80, 0x303E],
  [0x3041, 0x33FF],
  [0x3400, 0x4DBF],
  [0x4E00, 0x9FFF],
  [0xA000, 0xA4CF],
  [0xA960, 0xA97F],
  [0xAC00, 0xD7A3],
  [0xF900, 0xFAFF],
  [0xFE10, 0xFE19],
  [0xFE30, 0xFE6B],
  [0xFF01, 0xFF60],
  [0xFFE0, 0xFFE6],
  [0x1F300, 0x1F64F],
  [0x1F680, 0x1F6FF],
  [0x1F900, 0x1F9FF],
  [0x1FA70, 0x1FAFF],
  [0x20000, 0x2FFFD],
  [0x30000, 0x3FFFD],
]

function isEastAsianWide(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  return EAST_ASIAN_WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)
}

/**
 * Equal-length masked text for one char span: each original code point is
 * replaced by exactly one configured replacement character, width-class
 * aware (CJK/full-width → fullChar, everything else → halfChar) — the
 * client-side twin of the backend's masking_common.build_mask_text. Code
 * points are iterated via Array.from so surrogate pairs map to one glyph.
 */
function buildMaskedText(original: string, fullChar: string, halfChar: string): string {
  return Array.from(original)
    .map(ch => (isEastAsianWide(ch) ? fullChar : halfChar))
    .join('')
}

type AudioBlobState = {
  status: 'idle' | 'ready' | 'failed'
  url: string | null
}

const AUDIO_BLOB_IDLE: AudioBlobState = { status: 'idle', url: null }

/** Centre one segment row inside its pane's scroll container. */
function scrollPaneToSegment(
  container: HTMLDivElement | null,
  rows: Record<number, HTMLDivElement | null>,
  segIndex: number,
) {
  const row = rows[segIndex]
  if (!container || !row)
    return
  const rowTop = row.offsetTop
  const target = rowTop - container.clientHeight / 2 + row.clientHeight / 2
  container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' })
}

/**
 * Single coloured S-curve between the selected entity's token in the
 * original pane and its masked placeholder. Copied (text-only branch) from
 * the txt compare's ConnectionOverlay: endpoints clip to each panel's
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

/**
 * Audio masking compare view (音频脱敏预览).
 *
 * Two-pane layout mirroring the docx/txt compare views, each pane a complete
 * audio preview: LEFT = original audio player + original transcript, RIGHT =
 * masked audio player (sensitive spans silenced) + masked transcript. The
 * two players are independent — each drives its own pane's playback highlight
 * and auto-scroll.
 *
 * The masked transcript is derived client-side: each entity's masked char
 * range (mask_start/mask_end, falling back to start/end) is rewritten with
 * the configured full-/half-width replacement chars (文本类脱敏后样式
 * settings, width-class aware) — audio masking silences the waveform and
 * never produces a masked text file to render.
 *
 * Clicking a segment/token in a pane seeks that pane's player; sidebar
 * clicks seek BOTH players AND draw the connecting line between the
 * entity's token (left) and its masked placeholder (right).
 *
 * Audio bytes are fetched through the authenticated console API client and
 * played from blob URLs — the endpoint streams the file as-is with its real
 * MIME type (no server-side conversion, unlike doc/pptx/tiff previews).
 */
const AudioFileCompare: FC<AudioFileCompareProps> = ({
  datasetId,
  filePath,
  taskFileId: requestedTaskFileId = null,
  onBack,
  mediaKind = 'audio',
  detectionOnly = false,
  entities: externalEntities,
  entitiesLoading: externalEntitiesLoading = false,
  transcriptSegments: externalTranscript,
  frameOcrSegments: externalFrameOcr,
}) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(!detectionOnly)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  const [showSidebar, setShowSidebar] = useState(true)
  // Video only: which text list each pane shows. 「音轨文字」is the audio
  // transcript; 「画面文字」is the complete OCR text saved per stable picture.
  const [leftTextTab, setLeftTextTab] = useState<'audio' | 'frame'>('audio')
  const [rightTextTab, setRightTextTab] = useState<'audio' | 'frame'>('audio')

  // Linked scrolling of the two transcript panes, on by default.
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

  // Sidebar jump target for the connecting line + token pulse.
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)

  // Same masked-output lookup as the other compare views. Skipped entirely
  // in detection-only mode — 文档敏感信息检测（批次）produces no masked copy.
  useEffect(() => {
    if (detectionOnly)
      return
    let cancelled = false
    getMaskedFileByOriginalPath(datasetId, filePath, requestedTaskFileId)
      .then((res) => {
        if (cancelled)
          return
        setTaskFileId(res.file?.id ?? null)
        if (res.file?.output_path)
          setMaskedPath(res.file.output_path)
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
  }, [datasetId, filePath, requestedTaskFileId, detectionOnly])

  // Entities are fetched here so both preview panels and the sidebar share
  // the same list. In detectionOnly mode the entities are injected via props
  // and the masking query is skipped entirely.
  const { data: entitiesData, isLoading: entitiesQueryLoading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    enabled: !!taskFileId && !detectionOnly,
  })

  // 文本类脱敏后样式 (knowledge settings): the configured full-/half-width
  // replacement chars drive the masked transcript's glyphs, exactly like the
  // backend applies them to TXT/DOCX masked files. Defaults while loading.
  const { data: maskStyle } = useQuery({
    queryKey: ['text-mask-style'],
    queryFn: fetchTextMaskStyleSettings,
  })
  const fullChar = maskStyle?.fullChar || TEXT_MASK_STYLE_DEFAULTS.fullChar
  const halfChar = maskStyle?.halfChar || TEXT_MASK_STYLE_DEFAULTS.halfChar

  // detectionOnly gets the transcript / frame-OCR from the detection API
  // (parent page passes them down); masking mode still reads from the
  // masking-task file entities columns.
  const transcript = useMemo<TranscriptSegment[]>(
    () => (detectionOnly ? (externalTranscript ?? []) : (entitiesData?.transcript_segments ?? [])),
    [detectionOnly, externalTranscript, entitiesData],
  )

  // Video only: the complete OCR text of every stable picture, saved by the
  // video masker regardless of whether that picture hit a sensitive entity.
  const frameOcrSegments = useMemo<FrameOcrSegment[]>(
    () => (detectionOnly ? (externalFrameOcr ?? []) : (entitiesData?.frame_ocr_segments ?? [])),
    [detectionOnly, externalFrameOcr, entitiesData],
  )
  const isVideo = mediaKind === 'video'

  // Text entities come from the transcript (one per char span); video runs add
  // the 画面文字 report as image entities carrying ``frame_start_ms``.  Both
  // kinds share this list so the sidebar, the colour map and the click handler
  // work unchanged — frame entities simply have no char span, which keeps them
  // out of ``segmentEntities`` below (their location is the timeline, not a
  // sentence).
  // In detection-only mode the entities come from the injected props (the
  // parent page resolved them from the 文档敏感信息检测（批次）pipeline);
  // otherwise we derive them from the masking result columns.
  const queriedEntities = useMemo<UnifiedEntity[]>(() => {
    const text: UnifiedEntity[] = (entitiesData?.text_entities || []).map((e: MaskedTextEntity, i) => ({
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
    const frames: UnifiedEntity[] = (entitiesData?.image_entities || []).map((e: MaskedImageEntity, i) => ({
      key: `f-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      prob: e.prob,
      source: e.source,
      kind: 'image' as const,
      image_index: e.image_index,
      image_bbox: e.image_bbox,
      frameStartMs: e.frame_start_ms,
      frameUnmatched: e.frame_unmatched,
    }))
    return mediaKind === 'video' ? [...text, ...frames] : text
  }, [entitiesData, mediaKind])

  // Effective entity list: injected (detectionOnly) or queried (doc-masking).
  const entities = detectionOnly ? (externalEntities ?? []) : queriedEntities
  const effectiveEntitiesLoading = detectionOnly ? externalEntitiesLoading : entitiesQueryLoading

  const entityColorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const e of entities)
      map.set(e.key, entityHexColor(e.code, e.entity_type))
    return map
  }, [entities])

  // segment_index → that segment's entities, sorted by char offset.
  const segmentEntities = useMemo(() => {
    const map = new Map<number, UnifiedEntity[]>()
    for (const e of entities) {
      const segIdx = e.location?.segment_index ?? e.location?.paragraph_index
      if (segIdx == null)
        continue
      const list = map.get(segIdx) ?? []
      list.push(e)
      map.set(segIdx, list)
    }
    for (const list of map.values())
      list.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
    return map
  }, [entities])

  // ---- Per-pane audio blob loading (independent players) -----------------
  // State is written only from async callbacks; blob URLs are revoked when
  // the path changes or the pane unmounts.
  const [leftAudio, setLeftAudio] = useState<AudioBlobState>(AUDIO_BLOB_IDLE)
  const [rightAudio, setRightAudio] = useState<AudioBlobState>(AUDIO_BLOB_IDLE)
  // HTMLMediaElement (not HTMLAudioElement) so the same ref/seek plumbing
  // serves both the <audio> and the <video> player chosen by ``mediaKind``.
  const leftAudioRef = useRef<HTMLMediaElement>(null)
  const rightAudioRef = useRef<HTMLMediaElement>(null)
  const [currentTimeLeft, setCurrentTimeLeft] = useState(0)
  const [currentTimeRight, setCurrentTimeRight] = useState(0)

  useEffect(() => {
    let aborted = false
    let controller: AbortController | null = null
    let url: string | null = null
    fetchLocalDocxArrayBuffer(datasetId, filePath, (c) => {
      controller = c
    })
      .then((buffer) => {
        if (aborted)
          return
        url = URL.createObjectURL(new Blob([buffer]))
        setLeftAudio({ status: 'ready', url })
      })
      .catch(() => {
        if (!aborted)
          setLeftAudio({ status: 'failed', url: null })
      })
    return () => {
      aborted = true
      controller?.abort()
      if (url)
        URL.revokeObjectURL(url)
    }
  }, [datasetId, filePath])

  useEffect(() => {
    if (!maskedPath)
      return
    let aborted = false
    let controller: AbortController | null = null
    let url: string | null = null
    fetchLocalDocxArrayBuffer(datasetId, maskedPath, (c) => {
      controller = c
    })
      .then((buffer) => {
        if (aborted)
          return
        url = URL.createObjectURL(new Blob([buffer]))
        setRightAudio({ status: 'ready', url })
      })
      .catch(() => {
        if (!aborted)
          setRightAudio({ status: 'failed', url: null })
      })
    return () => {
      aborted = true
      controller?.abort()
      if (url)
        URL.revokeObjectURL(url)
    }
  }, [datasetId, maskedPath])

  const handleTimeUpdateLeft = useCallback(() => {
    const el = leftAudioRef.current
    if (el)
      setCurrentTimeLeft(el.currentTime * 1000)
  }, [])

  const handleTimeUpdateRight = useCallback(() => {
    const el = rightAudioRef.current
    if (el)
      setCurrentTimeRight(el.currentTime * 1000)
  }, [])

  const seekLeft = useCallback((ms: number) => {
    const el = leftAudioRef.current
    if (!el)
      return
    el.currentTime = ms / 1000
    setCurrentTimeLeft(ms)
  }, [])

  const seekRight = useCallback((ms: number) => {
    const el = rightAudioRef.current
    if (!el)
      return
    el.currentTime = ms / 1000
    setCurrentTimeRight(ms)
  }, [])

  // Entity time = linear interpolation of its char offsets inside the host
  // segment — the exact inverse of the masker's mapping.
  const entityTimeMs = useCallback((ent: UnifiedEntity, seg: TranscriptSegment) => {
    const segLen = seg.text.length
    const start = ent.start ?? 0
    if (segLen <= 0 || seg.end_ms <= seg.start_ms)
      return seg.start_ms
    return seg.start_ms + Math.floor((start / segLen) * (seg.end_ms - seg.start_ms))
  }, [])

  // Currently playing segment per pane: the one covering that player's
  // currentTime. Between segments (silence gaps) nothing is marked active.
  const activeSegIndexLeft = useMemo(() => {
    return transcript.findIndex(
      s => currentTimeLeft >= s.start_ms && currentTimeLeft < s.end_ms,
    )
  }, [transcript, currentTimeLeft])

  const activeSegIndexRight = useMemo(() => {
    return transcript.findIndex(
      s => currentTimeRight >= s.start_ms && currentTimeRight < s.end_ms,
    )
  }, [transcript, currentTimeRight])

  // ---- Transcript containers + auto-scroll to the active segment ----
  const leftTranscriptRef = useRef<HTMLDivElement>(null)
  const rightTranscriptRef = useRef<HTMLDivElement>(null)
  const leftRowRef = useRef<Record<number, HTMLDivElement | null>>({})
  const rightRowRef = useRef<Record<number, HTMLDivElement | null>>({})
  const lastScrolledLeftRef = useRef<number | null>(null)
  const lastScrolledRightRef = useRef<number | null>(null)

  useEffect(() => {
    // The 画面文字 tab has its own rows; there is nothing to auto-scroll to.
    if (leftTextTab !== 'audio')
      return
    if (activeSegIndexLeft < 0 || activeSegIndexLeft === lastScrolledLeftRef.current)
      return
    lastScrolledLeftRef.current = activeSegIndexLeft
    scrollPaneToSegment(leftTranscriptRef.current, leftRowRef.current, activeSegIndexLeft)
  }, [activeSegIndexLeft, leftTextTab])

  useEffect(() => {
    if (rightTextTab !== 'audio')
      return
    if (activeSegIndexRight < 0 || activeSegIndexRight === lastScrolledRightRef.current)
      return
    lastScrolledRightRef.current = activeSegIndexRight
    scrollPaneToSegment(rightTranscriptRef.current, rightRowRef.current, activeSegIndexRight)
  }, [activeSegIndexRight, rightTextTab])

  // Sidebar jump: centre the token (or its masked placeholder) in both panes
  // and run the same masking-jump-highlight pulse the docx/txt views use.
  useEffect(() => {
    if (!jumpTarget || jumpNonce === 0)
      return
    const targets = [leftTranscriptRef.current, rightTranscriptRef.current]
      .map(panel => panel?.querySelector<HTMLElement>(`[${TOKEN_ATTR}="${jumpTarget.uid}"]`))
      .filter((el): el is HTMLElement => !!el)
    for (const el of targets) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      el.classList.add('masking-jump-highlight')
    }
    const timer = window.setTimeout(() => {
      for (const el of targets)
        el.classList.remove('masking-jump-highlight')
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [jumpTarget, jumpNonce])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    // Frame entity with no located OCR line (model-detected but unmatched):
    // no timeline anchor to seek to and no token to pulse — sidebar click is
    // intentionally a no-op beyond keeping it visible.
    if (ent.kind === 'image' && ent.frameStartMs == null)
      return
    // Video frame entities (方案A 画面文字报告) have no sentence to jump to:
    // their anchor is the picture's start time, so both players simply seek
    // there — the two panes then show the same picture with the original vs
    // silenced audio (方案A leaves the picture untouched).
    if (ent.frameStartMs != null) {
      // Auto-switch both panes to the 「画面文字」tab so the clicked entity's
      // report row is actually visible (otherwise the click looks dead when
      // a pane is still showing the transcript).
      if (isVideo) {
        setLeftTextTab('frame')
        if (!detectionOnly)
          setRightTextTab('frame')
      }
      seekLeft(ent.frameStartMs)
      if (!detectionOnly)
        seekRight(ent.frameStartMs)
      // Trigger the jump-highlight pulse + connecting line on the freshly
      // rendered 画面文字 tokens (same mechanism as transcript entities).
      setJumpTarget({ uid: ent.key })
      setJumpNonce(n => n + 1)
      return
    }
    const segIdx = ent.location?.segment_index ?? ent.location?.paragraph_index
    if (segIdx == null)
      return
    const seg = transcript.find(s => s.index === segIdx)
    if (!seg)
      return
    // Audio transcript entity: make sure both panes show 「音轨文字」so the
    // jump-highlight targets are rendered before we scroll to them.
    if (isVideo) {
      setLeftTextTab('audio')
      if (!detectionOnly)
        setRightTextTab('audio')
    }
    // Seek both players so original vs silenced audio can be compared at
    // the same spot, then draw the connecting line.
    const ms = entityTimeMs(ent, seg)
    seekLeft(ms)
    if (!detectionOnly)
      seekRight(ms)
    setJumpTarget({ uid: ent.key })
    setJumpNonce(n => n + 1)
  }, [transcript, seekLeft, seekRight, entityTimeMs, isVideo, detectionOnly])

  /** Validated entities of one segment (char offsets re-checked against text). */
  const segmentValidatedEntities = (seg: TranscriptSegment) => {
    return (segmentEntities.get(seg.index) ?? []).filter(e =>
      e.start != null && e.end != null
      && e.start >= 0 && (e.end as number) <= seg.text.length
      && seg.text.slice(e.start as number, e.end as number) === e.entity_text,
    )
  }

  /** Split one segment's text into plain/entity pieces for a pane. */
  const buildSegmentPieces = (seg: TranscriptSegment, mode: 'original' | 'masked'): SegmentPiece[] => {
    const pieces: SegmentPiece[] = []
    let cursor = 0
    for (const ent of segmentValidatedEntities(seg)) {
      if (mode === 'original') {
        const s = ent.start as number
        const e = ent.end as number
        if (s < cursor)
          continue
        if (s > cursor)
          pieces.push({ key: `p-${seg.index}-${cursor}`, text: seg.text.slice(cursor, s) })
        pieces.push({ key: `p-${seg.index}-${s}`, text: seg.text.slice(s, e), ent })
        cursor = e
      }
      else {
        // Masked pane: rewrite the actually-masked char range (mask_char_rule
        // may mask only a sub-range) with the configured replacement chars —
        // width-class aware per the 文本类脱敏后样式 settings, the same
        // glyphs the backend writes into TXT/DOCX masked files.
        const mStart = ent.mask_start ?? (ent.start as number)
        const mEnd = ent.mask_end ?? (ent.end as number)
        if (mStart < cursor || mStart < 0 || mEnd <= mStart || mEnd > seg.text.length)
          continue
        if (mStart > cursor)
          pieces.push({ key: `p-${seg.index}-${cursor}`, text: seg.text.slice(cursor, mStart) })
        pieces.push({
          key: `p-${seg.index}-m-${mStart}`,
          text: buildMaskedText(seg.text.slice(mStart, mEnd), fullChar, halfChar),
          ent,
        })
        cursor = mEnd
      }
    }
    if (cursor < seg.text.length)
      pieces.push({ key: `p-${seg.index}-${cursor}`, text: seg.text.slice(cursor) })
    return pieces
  }

  /** One segment row: time chip + text pieces (tokens where validated). */
  const renderSegment = (seg: TranscriptSegment, mode: 'original' | 'masked') => {
    const pieces = buildSegmentPieces(seg, mode)
    const activeSegIndex = mode === 'original' ? activeSegIndexLeft : activeSegIndexRight
    const currentTime = mode === 'original' ? currentTimeLeft : currentTimeRight
    const rowRefs = mode === 'original' ? leftRowRef : rightRowRef
    const seek = mode === 'original' ? seekLeft : seekRight
    const isActive = seg.index === activeSegIndex
    // The active row keeps a light-blue base; the walking fill lives on an
    // INLINE span around the text (default box-decoration-break: slice), so
    // the blue follows READING ORDER across wrapped lines — line 1 fills
    // first, then continues onto line 2 — restarting per segment.
    // background-size (not background-position) so the 200ms linear
    // transition animates the leading edge smoothly between timeupdates.
    // Verified in Chrome: slice semantics fill wrapped inline text in
    // reading order; `clone` would restart the fill on every line.
    const segSpan = seg.end_ms - seg.start_ms
    const progress = isActive && segSpan > 0
      ? Math.min(1, Math.max(0, (currentTime - seg.start_ms) / segSpan))
      : 0
    const fillStyle: CSSProperties | undefined = isActive
      ? {
          // 25% of the accent blue (same hue as the time chip) — clearly
          // deeper than the row's base tint while keeping dark text
          // readable; the theme var keeps it correct in dark mode.
          backgroundImage: 'linear-gradient(color-mix(in srgb, var(--color-text-accent) 25%, transparent), color-mix(in srgb, var(--color-text-accent) 25%, transparent))',
          backgroundSize: `${progress * 100}% 100%`,
          backgroundRepeat: 'no-repeat',
        }
      : undefined
    return (
      <div
        key={seg.index}
        {...{ [SEG_ATTR]: seg.index }}
        ref={(node) => { rowRefs.current[seg.index] = node }}
        onClick={() => seek(seg.start_ms)}
        className={cn(
          'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 transition-colors',
          isActive ? 'bg-state-accent-hover' : 'hover:bg-state-base-hover',
        )}
      >
        <span
          className={cn(
            'mt-0.5 shrink-0 rounded px-1 py-0.5 font-mono text-xs tabular-nums',
            isActive ? 'bg-text-accent text-text-primary-on-surface' : 'bg-components-button-secondary-bg text-text-tertiary',
          )}
          title={formatMs(seg.start_ms)}
        >
          {formatMs(seg.start_ms)}
        </span>
        <p className="min-w-0 flex-1 text-sm leading-6 text-text-primary">
          {pieces.length === 0 && <span className="text-text-quaternary">…</span>}
          {/* Inline fill wrapper: the walking progress background (see
              fillStyle above) paints across this span's wrapped lines in
              reading order. Entity tokens keep their own type colour on
              top of it. */}
          <span
            style={fillStyle}
            className={cn(isActive && 'transition-[background-size] duration-200 ease-linear')}
          >
            {pieces.map(p => p.ent
              ? (
                  <span
                    key={p.key}
                    {...{ [TOKEN_ATTR]: p.ent.key }}
                    style={entityTokenStyle(p.ent.code, p.ent.entity_type)}
                    title={t('docMasking.jumpToEntity', { ns: 'datasetDocuments' })}
                    onClick={(ev) => {
                      ev.stopPropagation()
                      seek(entityTimeMs(p.ent!, seg))
                    }}
                  >
                    {p.text}
                  </span>
                )
              : <span key={p.key}>{p.text}</span>)}
          </span>
        </p>
      </div>
    )
  }

  /**
   * 画面文字 row pieces: split one picture's OCR text into plain/entity spans
   * so sidebar clicks get the same jump-highlight pulse and connecting line
   * the transcript tokens have (the token spans carry ``TOKEN_ATTR``, which
   * both the pulse effect and ConnectionOverlay query).  In the masked pane
   * the entity span shows the configured replacement glyphs — but only when
   * the video was actually painted (``images_masked_count > 0``); with
   * 画面涂抹 off the masked file is untouched, so the original text is shown.
   * ``buildMaskedText`` is equal-length, so the sequential offsets stay valid.
   */
  const buildFramePieces = (seg: FrameOcrSegment, painted: boolean): SegmentPiece[] => {
    const frameEntities = entities.filter(
      e => e.kind === 'image' && e.frameStartMs === seg.start_ms && e.entity_text,
    )
    if (frameEntities.length === 0)
      return [{ key: `f-${seg.index}-all`, text: seg.text }]
    const pieces: SegmentPiece[] = []
    let cursor = 0
    for (const ent of frameEntities) {
      const at = seg.text.indexOf(ent.entity_text, cursor)
      if (at < 0)
        continue
      if (at > cursor)
        pieces.push({ key: `f-${seg.index}-${cursor}`, text: seg.text.slice(cursor, at) })
      pieces.push({
        key: `f-${seg.index}-${at}`,
        text: painted ? buildMaskedText(ent.entity_text, fullChar, halfChar) : seg.text.slice(at, at + ent.entity_text.length),
        ent,
      })
      cursor = at + ent.entity_text.length
    }
    if (cursor < seg.text.length)
      pieces.push({ key: `f-${seg.index}-${cursor}`, text: seg.text.slice(cursor) })
    return pieces
  }

  /** Tab strip for video panes: 音轨文字 (transcript) vs 画面文字 (OCR). */
  const renderTextTabs = (active: 'audio' | 'frame', onChange: (tab: 'audio' | 'frame') => void) => (
    <div className="flex shrink-0 items-center gap-1 border-b border-divider-subtle px-2 py-1">
      {(['audio', 'frame'] as const).map(tab => (
        <button
          key={tab}
          type="button"
          onClick={() => onChange(tab)}
          className={cn(
            'cursor-pointer rounded-md px-2 py-0.5 system-xs-medium transition-colors',
            active === tab
              ? 'bg-state-accent-hover text-text-accent'
              : 'text-text-tertiary hover:bg-state-base-hover',
          )}
        >
          {t(tab === 'audio' ? 'docMasking.textTabAudio' : 'docMasking.textTabFrame', { ns: 'datasetDocuments' })}
        </button>
      ))}
    </div>
  )

  /** Scrollable 画面文字 list: one row per stable picture (click seeks). */
  const renderFrameOcr = (mode: 'original' | 'masked', scrollRef: RefObject<HTMLDivElement | null>) => {
    const seek = mode === 'original' ? seekLeft : seekRight
    const currentTime = mode === 'original' ? currentTimeLeft : currentTimeRight
    // Pixels are only painted when 画面涂抹 is on; otherwise both panes show
    // the same recognized text.
    const painted = mode === 'masked' && (entitiesData?.images_masked_count ?? 0) > 0
    return (
      <div ref={scrollRef} className="min-h-0 grow overflow-y-auto px-2 py-2">
        {effectiveEntitiesLoading && taskFileId && <Loading type="area" />}
        {!effectiveEntitiesLoading && frameOcrSegments.length === 0 && (
          <div className="flex h-full items-center justify-center p-4 system-sm-regular text-text-tertiary">
            {t('docMasking.frameOcrEmpty', { ns: 'datasetDocuments' })}
          </div>
        )}
        {!effectiveEntitiesLoading && frameOcrSegments.map((seg) => {
          const isActive = currentTime >= seg.start_ms && currentTime < seg.end_ms
          return (
            <div
              key={seg.index}
              onClick={() => seek(seg.start_ms)}
              className={cn(
                'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 transition-colors',
                isActive ? 'bg-state-accent-hover' : 'hover:bg-state-base-hover',
              )}
            >
              <span
                className={cn(
                  'mt-0.5 shrink-0 rounded px-1 py-0.5 font-mono text-xs tabular-nums',
                  isActive
                    ? 'bg-text-accent text-text-primary-on-surface'
                    : 'bg-components-button-secondary-bg text-text-tertiary',
                )}
                title={formatMs(seg.start_ms)}
              >
                {formatMs(seg.start_ms)}
              </span>
              <p className="min-w-0 flex-1 text-sm leading-6 whitespace-pre-wrap text-text-primary">
                {buildFramePieces(seg, painted).map(p =>
                  p.ent
                    ? (
                        <span
                          key={p.key}
                          {...{ [TOKEN_ATTR]: p.ent.key }}
                          style={entityTokenStyle(p.ent.code, p.ent.entity_type)}
                          title={t('docMasking.jumpToEntity', { ns: 'datasetDocuments' })}
                          onClick={(ev) => {
                            ev.stopPropagation()
                            seek(seg.start_ms)
                          }}
                        >
                          {p.text}
                        </span>
                      )
                    : <span key={p.key}>{p.text}</span>)}
              </p>
            </div>
          )
        })}
      </div>
    )
  }

  /** Scrollable transcript list for one pane (rows carry SEG_ATTR). */
  const renderTranscript = (mode: 'original' | 'masked', scrollRef: RefObject<HTMLDivElement | null>) => {
    return (
      <div ref={scrollRef} className="min-h-0 grow overflow-y-auto px-2 py-2">
        {effectiveEntitiesLoading && taskFileId && <Loading type="area" />}
        {!effectiveEntitiesLoading && transcript.length === 0 && (
          <div className="flex h-full items-center justify-center p-4 system-sm-regular text-text-tertiary">
            {t('docMasking.entityEmpty', { ns: 'datasetDocuments' })}
          </div>
        )}
        {!effectiveEntitiesLoading && transcript.map(seg => renderSegment(seg, mode))}
      </div>
    )
  }

  /**
   * Inline player area for one pane (loading / failed / ready).
   *
   * ``<audio>`` for audio files, ``<video>`` for videos (方案A) — the picture
   * is bit-identical to the source (video stream copied, not re-encoded) and
   * only the track is silenced, so the two panes compare "original sound" vs
   * "silenced sound" on the same picture.
   */
  const renderPlayer = (audio: AudioBlobState, audioRef: RefObject<HTMLMediaElement | null>, onTimeUpdate: () => void) => {
    const loadErrorText = t('docMasking.previewLoadError', { ns: 'datasetDocuments' })
    return (
      <div className="flex shrink-0 items-center justify-center border-b border-divider-subtle px-4 py-3">
        {audio.status === 'idle' && <Loading type="area" className="h-10" />}
        {audio.status === 'failed' && (
          <div className="system-sm-regular text-text-tertiary">{loadErrorText}</div>
        )}
        {audio.status === 'ready' && audio.url && (
          mediaKind === 'video'
            ? (
                <video
                  // Callback ref: React's <video> expects Ref<HTMLVideoElement>
                  // while the shared pane ref is HTMLMediaElement (it serves
                  // the <audio> variant too), so the element is assigned
                  // explicitly instead of casting a foreign ref.
                  ref={(el) => { audioRef.current = el }}
                  src={audio.url}
                  controls
                  preload="metadata"
                  // 高度跟随宽度按原生宽高比缩放（h-auto）。脱敏侧双面板里
                  // 左面板宽度默认 50%，视频 w-full 撑满那个 50% 正好；
                  // detectionOnly 左面板是 100%，video 撑满会比脱敏侧大一倍，
                  // 所以加 max-w-[480px] 对齐脱敏侧的视觉尺寸。
                  className={cn(
                    'block h-auto bg-black',
                    detectionOnly ? 'max-w-[480px]' : 'w-full',
                  )}
                  onTimeUpdate={onTimeUpdate}
                />
              )
            : (
                <audio
                  ref={audioRef}
                  src={audio.url}
                  controls
                  className="w-full"
                  onTimeUpdate={onTimeUpdate}
                />
              )
        )}
      </div>
    )
  }

  // Linked scrolling by segment anchor: pick the segment row at 25% of the
  // source viewport, map it to the same-numbered row in the target pane and
  // interpolate within the row interval. Equal-length masking guarantees
  // identical row counts; ratio mapping is the fallback while panes are
  // still rendering. rAF-coalesced with a guard against ping-pong.
  useEffect(() => {
    const left = leftTranscriptRef.current
    const right = rightTranscriptRef.current
    if (!scrollSync || !left || !right)
      return

    let applying = false
    let rafId = 0
    let settleTimer = 0
    let source: HTMLDivElement = left

    const syncFrom = (src: HTMLDivElement) => {
      const tgt = src === left ? right : left
      const srcRows = Array.from(src.querySelectorAll<HTMLElement>(`[${SEG_ATTR}]`))
      const tgtRows = Array.from(tgt.querySelectorAll<HTMLElement>(`[${SEG_ATTR}]`))
      const srcMax = src.scrollHeight - src.clientHeight
      const tgtMax = tgt.scrollHeight - tgt.clientHeight
      if (tgtMax <= 0)
        return
      let nextTop: number
      if (srcMax <= 0 || srcRows.length === 0 || tgtRows.length === 0 || srcRows.length !== tgtRows.length) {
        nextTop = srcMax > 0 ? (src.scrollTop / srcMax) * tgtMax : 0
      }
      else {
        const anchorOffset = src.clientHeight * 0.25
        const anchor = src.scrollTop + anchorOffset
        const srcRectTop = src.getBoundingClientRect().top
        const tgtRectTop = tgt.getBoundingClientRect().top
        const relTop = (el: HTMLElement, rectTop: number, scrollTop: number) =>
          el.getBoundingClientRect().top - rectTop + scrollTop
        const srcMarks = [0, ...srcRows.map(p => relTop(p, srcRectTop, src.scrollTop)), src.scrollHeight]
        const tgtMarks = [0, ...tgtRows.map(p => relTop(p, tgtRectTop, tgt.scrollTop)), tgt.scrollHeight]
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

    // Rows render asynchronously (entities query) — re-align once they mount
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
  }, [scrollSync, loadingMasked, maskedPath, maskedNotFound, effectiveEntitiesLoading])

  // ---- Resizable divider (copied from the docx/txt compare views) ----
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

  const originalName = filePath.split(/[\\/]/).pop() || filePath
  const maskedName = maskedPath ? maskedPath.split(/[\\/]/).pop() : ''
  const notFoundText = t('docMasking.noMaskedVersion', { ns: 'datasetDocuments' })

  return (
    <div className="flex h-full flex-col">
      {/* Top bar: back button + titles (mirrors masking-file-compare) */}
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
            <span className="i-ri-music-2-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          <div className="flex shrink-0 items-center">
            {/* Linked-scroll toggle — hidden in detectionOnly (no right panel). */}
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
            {/* Sidebar toggle — same gate as masking-file-compare / pdf / html /
                txt / xlsx: taskFileId (masking mode) OR detectionOnly
                (detection preview always offers the sidebar). */}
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

      {/* Two audio preview panes + entity type sidebar */}
      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
        <div
          ref={containerRef}
          className={cn(
            'relative flex min-h-0 min-w-0 grow gap-1',
            isDraggingRef.current && 'cursor-col-resize select-none',
            detectionOnly && 'gap-0',
          )}
        >
          {/* Left: original audio player + original transcript */}
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: detectionOnly ? '100%' : `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-music-2-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            {renderPlayer(leftAudio, leftAudioRef, handleTimeUpdateLeft)}
            {isVideo && renderTextTabs(leftTextTab, setLeftTextTab)}
            {isVideo && leftTextTab === 'frame'
              ? renderFrameOcr('original', leftTranscriptRef)
              : renderTranscript('original', leftTranscriptRef)}
          </div>

          {/* Resizable divider + right panel + ConnectionOverlay — all hidden
              in detection-only mode because there is no masked copy. */}
          {!detectionOnly && (
            <>
              {/* Resizable divider */}
              <div
                onMouseDown={handleResizeStart}
                className="group relative flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center hover:bg-text-accent/20"
              >
                <div className="h-8 w-0.5 rounded-full bg-text-tertiary/50 transition-colors group-hover:bg-text-accent" />
              </div>

              {/* Right: masked audio player + masked transcript */}
              <div className="flex min-w-0 grow flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg">
                <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
                  <span className="i-ri-music-2-line size-4 shrink-0 text-text-tertiary" />
                  <span className="truncate system-sm-semibold text-text-secondary" title={maskedName}>
                    {t('docMasking.maskedFileLabel', { ns: 'datasetDocuments', name: maskedName || '-' })}
                  </span>
                </div>
                {loadingMasked && <Loading type="area" />}
                {!loadingMasked && maskedNotFound && (
                  <div className="flex min-h-0 grow items-center justify-center p-4 system-sm-regular text-text-tertiary">
                    {notFoundText}
                  </div>
                )}
                {!loadingMasked && !maskedNotFound && (
                  <>
                    {renderPlayer(rightAudio, rightAudioRef, handleTimeUpdateRight)}
                    {isVideo && renderTextTabs(rightTextTab, setRightTextTab)}
                    {isVideo && rightTextTab === 'frame'
                      ? renderFrameOcr('masked', rightTranscriptRef)
                      : renderTranscript('masked', rightTranscriptRef)}
                  </>
                )}
              </div>

              {/* Connecting line between the selected entity's token and
                  its masked placeholder */}
              <ConnectionOverlay
                wrapperRef={containerRef}
                leftRef={leftTranscriptRef}
                rightRef={rightTranscriptRef}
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

export default AudioFileCompare
