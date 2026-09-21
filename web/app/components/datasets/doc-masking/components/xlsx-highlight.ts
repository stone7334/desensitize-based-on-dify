/**
 * Univer-canvas geometry / highlight helpers for the xlsx masking compare
 * view.
 *
 * Univer renders the spreadsheet grid on a <canvas>, so sensitive entities
 * cannot be wrapped as DOM spans the way docx-preview allows.  Instead a
 * single overlay layer is stacked above each Univer instance: one
 * absolutely-positioned div per entity cell, placed in the skeleton's
 * DOCUMENT coordinate space inside an inner wrapper whose CSS transform
 * applies the shared ``translate + scale`` that maps skeleton coords to
 * screen coords.  Scrolling / zooming therefore only rewrites ONE transform
 * string per animation frame — the per-entity children never move.
 *
 * Coordinate mapping (validated in the earlier PoC against Univer's own
 * attachPopup anchor, ≤1px error):
 *
 *   screen = canvasRect.left - hostRect.left + (cellRect.x - scrollX) * scaleX
 *
 * ``FRange.getCellRect()`` already includes the row/column header offsets
 * (rowHeaderWidthAndMarginLeft / columnHeaderHeightAndMarginTop), so they
 * must NOT be added again here.
 *
 * Entity overlays are filtered by the active sheet index and viewport
 * culled: off-screen divs stay in the DOM (cheap, they are absolutely
 * positioned out of flow) but get ``display:none`` so large workbooks keep
 * painting cheaply.
 */

// ---------------------------------------------------------------------------
// Minimal structural surface of the Univer 0.25 facade we rely on.  Declared
// locally so this module needs no imports from transitive @univerjs/*
// packages (the project depends on the preset packages only).
// ---------------------------------------------------------------------------

export type XlsxSkeletonLike = {
  scrollX: number
  scrollY: number
  scaleX: number
  scaleY: number
}

export type XlsxRangeLike = {
  /** Skeleton document coordinates (headers included, pre-scroll/scale). */
  getCellRect: () => DOMRect
}

export type XlsxSheetLike = {
  getSheetId: () => string
  getSheetName: () => string
  activate: () => unknown
  getMaxRows: () => number
  getMaxColumns: () => number
  getRange: (row: number, column: number) => XlsxRangeLike
  getSkeleton: () => XlsxSkeletonLike | null | undefined
  scrollToCell: (row: number, column: number, duration?: number) => unknown
}

export type XlsxWorkbookLike = {
  getSheets: () => XlsxSheetLike[]
  getActiveSheet: () => XlsxSheetLike
  setActiveSheet: (sheet: XlsxSheetLike | string) => XlsxSheetLike
}

/** Backend xlsx text-entity cell location (all fields 0-based). */
export type XlsxCellLocation = {
  sheet_index: number
  row: number
  col: number
}

/** One persistent cell highlight shared by the original / masked panels. */
export type XlsxOverlayEntity = {
  uid: string
  sheetIndex: number
  row: number
  col: number
  /** Opaque border / connecting-line colour (hex or rgb()). */
  color: string
  /** Translucent cell fill (rgba()). */
  fill: string
}

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

/** Convert a #rgb / #rrggbb hex colour to an rgba() string. */
export function hexToRgba(color: string | null | undefined, alpha: number): string | null {
  if (!color)
    return null
  const trimmed = color.trim()
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed)
  if (!m) {
    // Already an rgb()/rgba()/named colour — leave untouched.
    return trimmed
  }
  let hex = m[1]!
  if (hex.length === 3)
    hex = hex.split('').map(ch => ch + ch).join('')
  const r = Number.parseInt(hex.slice(0, 2), 16)
  const g = Number.parseInt(hex.slice(2, 4), 16)
  const b = Number.parseInt(hex.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

// ---------------------------------------------------------------------------
// Workbook-data truncation (per-sheet browser render limit)
// ---------------------------------------------------------------------------

type PrimitiveMatrix<T> = { [row: number]: { [col: number]: T } }
type PrimitiveArray<T> = { [row: number]: T }

type ImportedSheetData = {
  rowCount?: number
  cellData?: PrimitiveMatrix<unknown>
  rowData?: PrimitiveArray<unknown>
  mergeData?: Array<{ startRow: number, endRow: number, startColumn: number, endColumn: number }>
}

type ImportedWorkbookData = {
  id?: string
  sheets?: Record<string, ImportedSheetData>
}

/**
 * Cap every worksheet of freshly-imported workbook data at ``limit`` rows
 * BEFORE the workbook is created, so the browser never lays out / renders
 * rows beyond the configured per-sheet render limit.  Backend masking
 * always processes every row regardless — this affects preview only.
 *
 * Truncates the rowCount, drops cell/row payloads past the limit and
 * clamps merged ranges.  Mutates and returns the same object.
 */
export function clampWorkbookRows<T extends ImportedWorkbookData>(workbookData: T, limit: number): T {
  if (!Number.isFinite(limit) || limit <= 0 || !workbookData.sheets)
    return workbookData
  for (const sheet of Object.values(workbookData.sheets)) {
    if (typeof sheet.rowCount === 'number')
      sheet.rowCount = Math.min(sheet.rowCount, limit)
    const prune = (record?: Record<string, unknown>) => {
      if (!record)
        return
      for (const key of Object.keys(record)) {
        if (Number.parseInt(key, 10) >= limit)
          delete record[key]
      }
    }
    prune(sheet.cellData)
    prune(sheet.rowData)
    if (Array.isArray(sheet.mergeData)) {
      sheet.mergeData = sheet.mergeData
        .filter(range => range.startRow < limit)
        .map(range => ({ ...range, endRow: Math.min(range.endRow, limit - 1) }))
    }
  }
  return workbookData
}

// ---------------------------------------------------------------------------
// DOM / geometry helpers
// ---------------------------------------------------------------------------

/**
 * Locate the main sheet viewport canvas inside a Univer host.
 *
 * Univer stacks several canvases (main grid, row header, column header,
 * frozen-panels…).  The main grid canvas is the largest element whose box
 * sits fully inside the host (header canvases are wide-but-short or
 * tall-but-narrow).  Geometric filtering avoids depending on Univer's
 * internal class names.
 */
export function findMainCanvas(host: HTMLElement): HTMLCanvasElement | null {
  const canvases = Array.from(host.querySelectorAll('canvas')) as HTMLCanvasElement[]
  const hostRect = host.getBoundingClientRect()
  let best: HTMLCanvasElement | null = null
  let bestArea = 0
  for (const canvas of canvases) {
    if (canvas.offsetWidth < 50 || canvas.offsetHeight < 50)
      continue
    const r = canvas.getBoundingClientRect()
    const fullyInside = r.left >= hostRect.left - 1
      && r.top >= hostRect.top - 1
      && r.right <= hostRect.right + 1
      && r.bottom <= hostRect.bottom + 1
    if (!fullyInside)
      continue
    const area = r.width * r.height
    if (area > bestArea) {
      bestArea = area
      best = canvas
    }
  }
  return best
}

/** Ordinal index of a sheet inside its workbook (matches openpyxl order). */
export function getSheetIndex(workbook: XlsxWorkbookLike, sheetId: string): number {
  return workbook.getSheets().findIndex(sheet => sheet.getSheetId() === sheetId)
}

/**
 * Screen-space rect of a cell relative to ``host`` (the panel's relative
 * wrapper).  Returns null when:
 * - the target sheet is not the active one (Univer only renders the active
 *   worksheet's skeleton; ``getCellRect`` throws for inactive sheets),
 * - the skeleton / main canvas is not ready yet,
 * - the location falls outside the render-truncated sheet.
 */
export function getCellRectInHost(
  host: HTMLElement,
  workbook: XlsxWorkbookLike,
  loc: XlsxCellLocation,
): DOMRect | null {
  const sheet = workbook.getSheets()[loc.sheet_index]
  if (!sheet)
    return null
  const active = workbook.getActiveSheet()
  if (!active || active.getSheetId() !== sheet.getSheetId())
    return null
  if (loc.row >= sheet.getMaxRows() || loc.col >= sheet.getMaxColumns())
    return null
  const skeleton = sheet.getSkeleton()
  const canvas = findMainCanvas(host)
  if (!skeleton || !canvas)
    return null
  let cell: DOMRect
  try {
    cell = sheet.getRange(loc.row, loc.col).getCellRect()
  }
  catch {
    return null
  }
  if (!(cell.width > 0 && cell.height > 0))
    return null
  const hr = host.getBoundingClientRect()
  const cr = canvas.getBoundingClientRect()
  const left = cr.left - hr.left + (cell.x - skeleton.scrollX) * skeleton.scaleX
  const top = cr.top - hr.top + (cell.y - skeleton.scrollY) * skeleton.scaleY
  return new DOMRect(left, top, cell.width * skeleton.scaleX, cell.height * skeleton.scaleY)
}

// ---------------------------------------------------------------------------
// Persistent highlight layer (one instance per Univer panel)
// ---------------------------------------------------------------------------

const CULL_MARGIN_PX = 100
/** Same-cell duplicate rings, inset in skeleton units (rebuilt on zoom). */
const DUP_INSET_SCREEN_PX = 2.5
const DUP_BORDER_SCREEN_PX = 1.5
const MAX_DUP_RINGS = 6

type ChildRecord = {
  el: HTMLDivElement
  sheetIndex: number
  row: number
  col: number
  dupIndex: number
  color: string
  fill: string
  /** Skeleton-coordinate box, resolved lazily against the active sheet. */
  box: { x: number, y: number, w: number, h: number } | null
}

export class XlsxHighlightLayer {
  private readonly root: HTMLDivElement
  private readonly inner: HTMLDivElement
  private entities: XlsxOverlayEntity[] = []
  private children: ChildRecord[] = []
  private workbook: XlsxWorkbookLike | null = null
  private rafId = 0
  private running = false
  private lastScale = 1
  private lastSignature = ''
  private readonly host: HTMLElement

  constructor(host: HTMLElement) {
    this.host = host
    this.root = document.createElement('div')
    this.root.setAttribute('data-xlsx-highlight-root', '')
    this.root.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:20;'
    this.inner = document.createElement('div')
    this.inner.style.cssText = 'position:absolute;top:0;left:0;transform-origin:0 0;will-change:transform;'
    this.root.appendChild(this.inner)
    this.host.appendChild(this.root)
  }

  attach(workbook: XlsxWorkbookLike) {
    this.workbook = workbook
    this.lastSignature = ''
    this.start()
  }

  setEntities(entities: XlsxOverlayEntity[]) {
    this.entities = entities
    this.buildChildren()
    this.lastSignature = ''
  }

  private buildChildren() {
    this.inner.innerHTML = ''
    this.children = []
    // Duplicate counters per (sheet,row,col): entities sharing one cell get
    // nested rings so every type colour stays distinguishable.
    const cellCounts = new Map<string, number>()
    for (const ent of this.entities) {
      const key = `${ent.sheetIndex}:${ent.row}:${ent.col}`
      const dupIndex = cellCounts.get(key) ?? 0
      cellCounts.set(key, dupIndex + 1)
      if (dupIndex >= MAX_DUP_RINGS)
        continue
      const el = document.createElement('div')
      el.dataset.uid = ent.uid
      el.style.cssText = 'position:absolute;box-sizing:border-box;border-style:solid;pointer-events:none;display:none;'
      el.style.borderColor = ent.color
      el.style.backgroundColor = ent.fill
      this.inner.appendChild(el)
      this.children.push({
        el,
        sheetIndex: ent.sheetIndex,
        row: ent.row,
        col: ent.col,
        dupIndex,
        color: ent.color,
        fill: ent.fill,
        box: null,
      })
    }
  }

  start() {
    if (this.running)
      return
    this.running = true
    const loop = () => {
      if (!this.running)
        return
      this.frame()
      this.rafId = requestAnimationFrame(loop)
    }
    this.rafId = requestAnimationFrame(loop)
  }

  stop() {
    this.running = false
    cancelAnimationFrame(this.rafId)
  }

  destroy() {
    this.stop()
    this.root.remove()
  }

  private frame() {
    const workbook = this.workbook
    if (!workbook || this.children.length === 0)
      return
    const active = workbook.getActiveSheet()
    const activeIndex = getSheetIndex(workbook, active.getSheetId())
    const skeleton = active.getSkeleton()
    const canvas = findMainCanvas(this.host)
    if (!skeleton || !canvas)
      return
    const scale = skeleton.scaleX || 1
    const signature = `${activeIndex}|${skeleton.scrollX.toFixed(2)}|${skeleton.scrollY.toFixed(2)}|${skeleton.scaleX.toFixed(4)}|${skeleton.scaleY.toFixed(4)}`
    if (signature === this.lastSignature)
      return
    const scaleChanged = scale !== this.lastScale
    this.lastScale = scale
    this.lastSignature = signature

    const hr = this.host.getBoundingClientRect()
    const cr = canvas.getBoundingClientRect()
    // Maps skeleton coords (inner-space px) to host-space px.
    const tx = cr.left - hr.left - skeleton.scrollX * skeleton.scaleX
    const ty = cr.top - hr.top - skeleton.scrollY * skeleton.scaleY
    this.inner.style.transform = `translate(${tx}px, ${ty}px) scale(${skeleton.scaleX}, ${skeleton.scaleY})`

    // Cull window in HOST-space px (main canvas box).
    const viewLeft = cr.left - hr.left - CULL_MARGIN_PX
    const viewTop = cr.top - hr.top - CULL_MARGIN_PX
    const viewRight = cr.right - hr.left + CULL_MARGIN_PX
    const viewBottom = cr.bottom - hr.top + CULL_MARGIN_PX

    const inset = DUP_INSET_SCREEN_PX / scale
    const border = DUP_BORDER_SCREEN_PX / scale
    for (const child of this.children) {
      if (child.sheetIndex !== activeIndex) {
        if (child.el.style.display !== 'none')
          child.el.style.display = 'none'
        continue
      }
      if (scaleChanged || !child.box) {
        try {
          if (child.row < active.getMaxRows() && child.col < active.getMaxColumns()) {
            const rect = active.getRange(child.row, child.col).getCellRect()
            if (rect.width > 0 && rect.height > 0) {
              child.box = { x: rect.x, y: rect.y, w: rect.width, h: rect.height }
            }
          }
        }
        catch {
          // Skeleton not ready for this range this frame — retry later.
        }
      }
      const box = child.box
      if (!box) {
        child.el.style.display = 'none'
        continue
      }
      const x = box.x + inset * child.dupIndex
      const y = box.y + inset * child.dupIndex
      const w = Math.max(1, box.w - inset * 2 * child.dupIndex)
      const h = Math.max(1, box.h - inset * 2 * child.dupIndex)
      // Host-space position for viewport culling.
      const screenX = tx + x * skeleton.scaleX
      const screenY = ty + y * skeleton.scaleY
      const screenW = w * skeleton.scaleX
      const screenH = h * skeleton.scaleY
      const inView = screenX + screenW > viewLeft
        && screenX < viewRight
        && screenY + screenH > viewTop
        && screenY < viewBottom
      child.el.style.display = inView ? 'block' : 'none'
      child.el.style.left = `${x}px`
      child.el.style.top = `${y}px`
      child.el.style.width = `${w}px`
      child.el.style.height = `${h}px`
      child.el.style.borderWidth = `${border}px`
      child.el.style.borderRadius = `${3 / scale}px`
    }
  }
}

// ---------------------------------------------------------------------------
// Jump pulse (sidebar click) — host-space box following canvas scroll
// ---------------------------------------------------------------------------

const PULSE_DURATION_MS = 2500

/**
 * Activate (if needed) and scroll to a cell, then flash a pulse ring over
 * it for 2.5s (same lifetime as the docx ``masking-jump-highlight``).  The
 * box is repositioned every animation frame, so it tracks Univer's smooth
 * scroll / sheet-switch animation exactly.  No-op when the location is
 * outside the render-truncated sheet.
 */
export function pulseXlsxCell(
  host: HTMLElement,
  workbook: XlsxWorkbookLike,
  loc: XlsxCellLocation,
): void {
  const sheet = workbook.getSheets()[loc.sheet_index]
  if (!sheet)
    return
  if (workbook.getActiveSheet().getSheetId() !== sheet.getSheetId())
    workbook.setActiveSheet(sheet)
  if (loc.row >= sheet.getMaxRows() || loc.col >= sheet.getMaxColumns())
    return
  try {
    sheet.scrollToCell(loc.row, loc.col, 200)
  }
  catch {
    // Scroll animation unsupported mid-render — the pulse alone is enough.
  }

  const pulse = document.createElement('div')
  pulse.className = 'xlsx-masking-jump-highlight'
  pulse.style.cssText = 'position:absolute;box-sizing:border-box;pointer-events:none;z-index:30;display:none;'
  host.appendChild(pulse)

  let rafId = 0
  const tick = () => {
    const rect = getCellRectInHost(host, workbook, loc)
    if (rect) {
      pulse.style.display = 'block'
      pulse.style.left = `${rect.left}px`
      pulse.style.top = `${rect.top}px`
      pulse.style.width = `${rect.width}px`
      pulse.style.height = `${rect.height}px`
    }
    else {
      pulse.style.display = 'none'
    }
    rafId = requestAnimationFrame(tick)
  }
  rafId = requestAnimationFrame(tick)
  window.setTimeout(() => {
    cancelAnimationFrame(rafId)
    pulse.remove()
  }, PULSE_DURATION_MS)
}
