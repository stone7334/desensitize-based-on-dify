'use client'
import type { FC, Ref } from 'react'
import type { ImageBboxInput, NormalizedBbox } from './docx-highlight'
import type { UnifiedEntity } from './masking-entity-sidebar'
import type { MaskedImageEntity } from '@/service/knowledge/doc-masking-tasks'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import { IMAGE_OVERLAY_ATTR, normalizeImageBbox } from './docx-highlight'
import MaskingEntitySidebar from './masking-entity-sidebar'

type ImageFileCompareProps = {
  datasetId: string
  filePath: string
  /** 指定预览的脱敏版本（task_file id）；缺省展示最新版本。 */
  taskFileId?: string | null
  onBack: () => void
  /**
   * 检测预览模式（文档敏感信息检测（批次））：该管线不产出脱敏副本、也没有
   * task_file 行，因此只渲染左栏原文，实体改为使用 externalEntities 注入。
   * 默认 false，脱敏侧行为完全不变。
   */
  detectionOnly?: boolean
  /** 检测侧已取回的实体（detectionOnly 时使用）。 */
  externalEntities?: UnifiedEntity[]
  externalEntitiesLoading?: boolean
}

/** "#295eff" -> "41, 94, 255" (entity config colours are hex). */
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

/**
 * rgba() with the entity's own palette colour — same conversion pdf compare
 *  uses for its bbox fills / pulse rings.
 */
function rgba(hex: string, alpha: number): string {
  return `rgba(${hexToRgbChannels(hex)}, ${alpha})`
}

type ImageOverlayInput = {
  uid: string
  box: NormalizedBbox
  /** Entity palette hex — fill alpha is decided per panel (see ImagePreview). */
  hex: string
}

/**
 * Renders one image inside a scrollable panel.
 *
 * Persistent overlay visual deliberately matches the PDF compare view (the
 * closest raster-content precedent), NOT a bordered rectangle:
 *  - original (left) panel: a soft translucent entity-colour FILL only, no
 *    border — it marks what *will* be masked;
 *  - masked (right) panel: fully transparent anchors (the backend-burned
 *    black blocks already speak for themselves); the divs still exist so
 *    sidebar jumps and the connecting line can resolve their geometry.
 * docx embedded images behave the same in practice (their nominal border is
 * invalid CSS and never renders) — only the click-time pulse ring is shown.
 *
 * ``imageOrientation: 'none'`` is critical: the backend burns masks in the
 * raw (non-EXIF-rotated) coordinate space, so the browser must NOT apply its
 * default EXIF rotation or every bbox would be misaligned on phone photos.
 *
 * Sidebar jumps mirror the docx embedded-image interaction exactly: scroll
 * the bbox to the centre and append a short-lived pulse div
 * (``masking-image-jump-highlight``) sized over the overlay; the SVG
 * connecting line between the two panels lives in the parent.
 */
const ImagePreview: FC<{
  datasetId: string
  path: string
  mode: 'original' | 'masked'
  errorText: string
  overlays: ImageOverlayInput[]
  jumpUid: string | null
  jumpNonce: number
  scrollRef?: Ref<HTMLDivElement>
}> = ({ datasetId, path, mode, errorText, overlays, jumpUid, jumpNonce, scrollRef }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const blobUrlRef = useRef<string | null>(null)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let controller: AbortController | null = null
    fetchLocalDocxArrayBuffer(datasetId, path, (c) => {
      controller = c
    })
      .then((buffer) => {
        if (cancelled)
          return
        const url = URL.createObjectURL(new Blob([buffer]))
        blobUrlRef.current = url
        setBlobUrl(url)
      })
      .catch(() => {
        if (!cancelled)
          setFailed(true)
      })
    return () => {
      cancelled = true
      controller?.abort()
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current)
        blobUrlRef.current = null
      }
    }
  }, [datasetId, path])

  // Sidebar click → scroll the bbox into view and blink it.  Identical
  // contract to docx-highlight.imageBboxPulse: a transient pulse div is
  // appended over the persistent overlay (copying its percentage geometry),
  // then removed after 2.5s (matches the CSS 1.2s × 2 animation + slack and
  // the connecting-line lifetime in the parent).
  useEffect(() => {
    if (!jumpUid || jumpNonce === 0 || !blobUrl || !containerRef.current)
      return
    const host = containerRef.current.querySelector('div.relative')
    const overlay = containerRef.current.querySelector(
      `[${IMAGE_OVERLAY_ATTR}="${jumpUid}"]`,
    ) as HTMLElement | null
    const img = host?.querySelector('img')
    // Always scroll the picture into view, even when the entity carried no
    // field-level bbox (whole-frame boxes are filtered out upstream) — same
    // fallback contract as docx imageBboxPulse.
    img?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    if (!overlay || !host)
      return
    const pulse = document.createElement('div')
    pulse.className = 'masking-image-jump-highlight'
    pulse.style.position = 'absolute'
    pulse.style.boxSizing = 'border-box'
    pulse.style.borderRadius = '3px'
    pulse.style.pointerEvents = 'none'
    pulse.style.zIndex = '2'
    pulse.style.left = overlay.style.left
    pulse.style.top = overlay.style.top
    pulse.style.width = overlay.style.width
    pulse.style.height = overlay.style.height
    host.appendChild(pulse)
    const timer = setTimeout(() => pulse.remove(), 2500)
    return () => clearTimeout(timer)
  }, [jumpUid, jumpNonce, blobUrl])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>

  return (
    <div
      ref={(node) => {
        containerRef.current = node
        if (typeof scrollRef === 'function')
          scrollRef(node)
        else if (scrollRef)
          scrollRef.current = node
      }}
      className="h-full w-full overflow-auto px-4 py-3"
    >
      <div className="relative inline-block">
        {blobUrl
          ? (
              <img
                src={blobUrl}
                alt=""
                style={{ imageOrientation: 'none', display: 'block', maxWidth: '100%' }}
              />
            )
          : (
              <Loading type="area" />
            )}
        {blobUrl && overlays.map((ov) => {
          const box = ov.box
          return (
            <div
              key={ov.uid}
              {...{ [IMAGE_OVERLAY_ATTR]: ov.uid }}
              className="pointer-events-none absolute"
              style={{
                left: `${(box.x1 / 1000) * 100}%`,
                top: `${(box.y1 / 1000) * 100}%`,
                width: `${((box.x2 - box.x1) / 1000) * 100}%`,
                height: `${((box.y2 - box.y1) / 1000) * 100}%`,
                // Soft fill on the original only; transparent anchor on the
                // masked panel. Never a border.
                backgroundColor: mode === 'original' ? rgba(ov.hex, 0.22) : 'transparent',
                borderRadius: '3px',
                boxSizing: 'border-box',
                zIndex: 1,
              }}
            />
          )
        })}
      </div>
    </div>
  )
}

/**
 * Draws one coloured line between the jumped-to entity's overlay in the
 * original (left) panel and the same overlay in the masked (right) panel.
 * Geometry ported 1:1 from masking-file-compare's ConnectionOverlay:
 * endpoints are clipped to each panel's visible viewport so a scrolled-out
 * bbox still anchors the line to the edge, and a same-y pair gets an upward
 * bow so the cubic never collapses into a straight line.
 */
const ConnectionOverlay: FC<{
  wrapperRef: React.RefObject<HTMLDivElement | null>
  leftRef: React.RefObject<HTMLDivElement | null>
  rightRef: React.RefObject<HTMLDivElement | null>
  jumpUid: string | null
  jumpNonce: number
  colorMap: Map<string, string>
}> = ({ wrapperRef, leftRef, rightRef, jumpUid, jumpNonce, colorMap }) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const lineRef = useRef<SVGPathElement>(null)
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
      if (!wrapper || !svg || !line || !jumpUid || !visibleRef.current) {
        line?.setAttribute('visibility', 'hidden')
        return
      }
      const resolveBox = (panel: HTMLElement | null): DOMRect | null => {
        if (!panel)
          return null
        const overlay = panel.querySelector(
          `[${IMAGE_OVERLAY_ATTR}="${jumpUid}"]`,
        ) as HTMLElement | null
        // Whole-frame bboxes are dropped (no overlay) — anchor the line on
        // the picture itself, mirroring the docx overlay's img fallback.
        if (overlay)
          return overlay.getBoundingClientRect()
        return panel.querySelector('img')?.getBoundingClientRect() ?? null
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

    const left = leftRef.current
    const right = rightRef.current
    left?.addEventListener('scroll', schedule, { passive: true })
    right?.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    if (left) {
      ro.observe(left)
      left.querySelectorAll('img').forEach(el => ro.observe(el))
    }
    if (right) {
      ro.observe(right)
      right.querySelectorAll('img').forEach(el => ro.observe(el))
    }
    const wrapper = wrapperRef.current
    if (wrapper)
      ro.observe(wrapper)
    // Overlays/imgs are inserted async (blob fetch) — redraw once they land.
    const mo = new MutationObserver(schedule)
    if (left)
      mo.observe(left, { childList: true, subtree: true })
    if (right)
      mo.observe(right, { childList: true, subtree: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(raf)
      left?.removeEventListener('scroll', schedule)
      right?.removeEventListener('scroll', schedule)
      ro.disconnect()
      mo.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [wrapperRef, leftRef, rightRef, jumpUid, jumpNonce, colorMap])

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

const RESIZE_STORAGE_KEY = 'doc-masking-compare-left-width'
const DEFAULT_LEFT_WIDTH = 50
const MIN_WIDTH = 20

const ImageFileCompare: FC<ImageFileCompareProps> = ({
  datasetId,
  filePath,
  taskFileId: requestedTaskFileId = null,
  onBack,
  detectionOnly = false,
  externalEntities,
  externalEntitiesLoading = false,
}) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(!detectionOnly)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  const [showSidebar, setShowSidebar] = useState(true)
  const [jumpUid, setJumpUid] = useState<string | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)

  const { data: entitiesData } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    enabled: !!taskFileId && !detectionOnly,
  })

  const entities = useMemo<UnifiedEntity[]>(() => {
    if (detectionOnly)
      return externalEntities ?? []
    if (!entitiesData)
      return []
    return (entitiesData.image_entities || []).map((e: MaskedImageEntity, i) => ({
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
  }, [detectionOnly, externalEntities, entitiesData])

  // uid -> entity palette hex, reused by the persistent overlays, the pulse
  // colour family and the connecting line stroke.
  const entityColorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const e of entities) {
      const hex = resolveEntityConfig(e.code, e.entity_type).style.color
      if (hex)
        map.set(e.key, hex)
    }
    return map
  }, [entities])

  const overlays = useMemo<ImageOverlayInput[]>(() => entities
    .map((e) => {
      const box = normalizeImageBbox((e.image_bbox ?? null) as ImageBboxInput | null)
      if (!box)
        return null
      const hex = entityColorMap.get(e.key) ?? '#295eff'
      return {
        uid: e.key,
        box,
        hex,
      }
    })
    .filter(Boolean) as ImageOverlayInput[], [entities, entityColorMap])

  const leftPreviewRef = useRef<HTMLDivElement>(null)
  const rightPreviewRef = useRef<HTMLDivElement>(null)

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    setJumpUid(ent.key)
    setJumpNonce(n => n + 1)
  }, [])

  const originalName = filePath.split(/[\\/]/).pop() || filePath

  useEffect(() => {
    // 检测预览没有脱敏副本，跳过“找脱敏版本”的查询。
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
  }, [datasetId, filePath, requestedTaskFileId, detectionOnly])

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
            <span className="i-ri-image-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          <div className="flex shrink-0 items-center">
            {(taskFileId || detectionOnly) && (
              <button
                type="button"
                aria-label={t('docMasking.toggleEntitySidebar', { ns: 'datasetDocuments' })}
                aria-pressed={showSidebar}
                title={t('docMasking.toggleEntitySidebar', { ns: 'datasetDocuments' })}
                onClick={() => setShowSidebar(v => !v)}
                className="cursor-pointer rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg p-2 shadow-xs shadow-shadow-shadow-3 backdrop-blur-[5px] hover:border-components-button-secondary-border-hover hover:bg-components-button-secondary-bg-hover"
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
          className={`relative flex min-h-0 min-w-0 grow gap-1 ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
        >
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: detectionOnly ? '100%' : `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-image-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <ImagePreview
                datasetId={datasetId}
                path={filePath}
                mode="original"
                errorText={loadErrorText}
                overlays={overlays}
                jumpUid={jumpUid}
                jumpNonce={jumpNonce}
                scrollRef={leftPreviewRef}
              />
            </div>
          </div>

          {!detectionOnly && (
            <>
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

              <div className="flex min-w-0 grow flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg">
                <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
                  <span className="i-ri-image-line size-4 shrink-0 text-text-tertiary" />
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
                    <ImagePreview
                      datasetId={datasetId}
                      path={maskedPath}
                      mode="masked"
                      errorText={loadErrorText}
                      overlays={overlays}
                      jumpUid={jumpUid}
                      jumpNonce={jumpNonce}
                      scrollRef={rightPreviewRef}
                    />
                  )}
                </div>
              </div>

              {/* Connecting line between the selected entity's two overlays */}
              <ConnectionOverlay
                wrapperRef={containerRef}
                leftRef={leftPreviewRef}
                rightRef={rightPreviewRef}
                jumpUid={jumpUid}
                jumpNonce={jumpNonce}
                colorMap={entityColorMap}
              />
            </>
          )}
        </div>

        {showSidebar && (detectionOnly ? !externalEntitiesLoading : !!taskFileId) && (
          <MaskingEntitySidebar
            entities={entities}
            onEntityClick={handleEntityClick}
          />
        )}
      </div>
    </div>
  )
}

export default ImageFileCompare
