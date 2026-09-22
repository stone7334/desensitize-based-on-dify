import { strFromU8, unzipSync } from 'fflate'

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
  defaultRowHeight?: number
}

type ImportedWorkbookData = {
  id?: string
  sheets?: ImportedSheetData[] | Record<string, ImportedSheetData>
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
// exceljs post-import fixups.
//
// Bug A — exceljs changes defaultRowHeight:
//   The xlsx XML carries the real default row height in
//   `<sheetFormatPr defaultRowHeight="15"/>` (unit: pt).  exceljs sometimes
//   overwrites this with its own default (e.g. 24), so rows that should share
//   the same height end up different when one of them has a custom ht.
//   Fix: re-read the real defaultRowHeight from each sheet's XML.
//
// Bug B — exceljs doesn't convert row-height units:
//   Column widths are converted from Excel character units → Univer pixels,
//   but row heights are left in Excel points (pt) while Univer expects px.
//   Fix: multiply every row height (pt) by `96/72` (pt→px).
//
// We do NOT touch custom row heights (exceljs reads those correctly), nor
// column widths (exceljs converts them correctly).
// ---------------------------------------------------------------------------

const PT_TO_PX = 96 / 72

export function fixRowHeightUnits(workbookData: ImportedWorkbookData, xlsxBytes: Uint8Array): void {
  const sheets = workbookData?.sheets
  if (!sheets)
    return
  const sheetList = Array.isArray(sheets) ? sheets : Object.values(sheets)

  // Pre-extract real defaultRowHeight per sheet from xlsx XML (exceljs sometimes
  // overwrites this with its own default like 24 instead of the real value).

  // Pre-extract real defaultRowHeight per sheet from xlsx XML (exceljs sometimes
  // overwrites this with its own default like 24 instead of the real value).
  const realDefaultHeights: (number | undefined)[] = []
  try {
    const entries = unzipSync(xlsxBytes)
    const sheetFiles = Object.keys(entries)
      .filter(p => /^xl\/worksheets\/sheet\d+\.xml$/.test(p))
      .sort((a, b) => {
        const na = Number.parseInt(a.match(/sheet(\d+)/)?.[1] ?? '0', 10)
        const nb = Number.parseInt(b.match(/sheet(\d+)/)?.[1] ?? '0', 10)
        return na - nb
      })
    const parser = new DOMParser()
    for (const path of sheetFiles) {
      const entry = entries[path]
      if (!(entry instanceof Uint8Array)) {
        realDefaultHeights.push(undefined)
        continue
      }
      const xml = strFromU8(entry)
      const doc = parser.parseFromString(xml, 'text/xml')
      const sheetFormatPr = doc.getElementsByTagName('sheetFormatPr')[0]
      const dflt = sheetFormatPr?.getAttribute('defaultRowHeight')
      realDefaultHeights.push(dflt ? Number.parseFloat(dflt) : undefined)
    }
  }
  catch { /* best-effort, non-fatal */ }

  for (let si = 0; si < sheetList.length; si++) {
    const rawSheet = sheetList[si]
    if (!rawSheet)
      continue

    // Fix 1: overwrite exceljs's possibly-wrong defaultRowHeight with the
    // real XML value (still in pt — converted below).
    const realDfltPt = realDefaultHeights[si]
    if (realDfltPt != null) {
      rawSheet.defaultRowHeight = realDfltPt
    }

    // Fix 2: pt → px for every explicit row height AND the default.
    // Column widths are already correctly converted by exceljs — do NOT touch.
    const rowData = rawSheet.rowData as unknown as Record<string, { h?: number }> | undefined
    if (rowData && typeof rowData === 'object') {
      for (const key of Object.keys(rowData)) {
        const row = rowData[key]
        if (row && typeof row.h === 'number') {
          row.h = Math.round(row.h * PT_TO_PX)
        }
      }
    }
    if (typeof rawSheet.defaultRowHeight === 'number') {
      rawSheet.defaultRowHeight = Math.round(rawSheet.defaultRowHeight * PT_TO_PX)
    }
  }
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

// ---------------------------------------------------------------------------
// HTML overlay image renderer (no Drawing preset needed, zero crash risk)
// ---------------------------------------------------------------------------

export type RawImportedImage = {
  id: string
  type?: string
  sheetId: string
  position?: { row?: number, column?: number, rowOffset?: number, columnOffset?: number }
  endPosition?: { row?: number, column?: number, rowOffset?: number, columnOffset?: number }
  size?: { width?: number, height?: number }
  source: string
}

const IMAGE_OVERLAY_CLASS = 'xlsx-floating-images-overlay'

type ImageOverlayChild = {
  el: HTMLImageElement
  row: number
  col: number
  rowOffset: number
  colOffset: number
  width: number
  height: number
  sheetIndex: number
  endCol: number
  endRow: number
  endColOffset: number
  endRowOffset: number
}

type ImageOverlayController = {
  stop: () => void
  setSheet: (index: number) => void
}

/**
 * Create a rAF-driven HTML overlay that keeps floating images anchored to
 * their cells as the user scrolls / zooms.  Returns a controller to stop
 * the loop or switch active sheet.
 */
export function createImageOverlay(
  host: HTMLElement,
  workbook: XlsxWorkbookLike,
  images: RawImportedImage[],
  sheetIdMap: Map<string, number>,
  initialSheetIndex: number,
): ImageOverlayController {
  let overlay = host.querySelector<HTMLDivElement>(`:scope > .${IMAGE_OVERLAY_CLASS}`)
  if (!overlay) {
    overlay = document.createElement('div')
    overlay.className = IMAGE_OVERLAY_CLASS
    Object.assign(overlay.style, {
      position: 'absolute',
      inset: '0',
      pointerEvents: 'none',
      overflow: 'hidden',
      zIndex: '5',
    })
    host.style.position = host.style.position || 'relative'
    host.appendChild(overlay)
  }

  const children: ImageOverlayChild[] = []
  let activeSheetIndex = initialSheetIndex
  let rafId = 0
  let running = true

  // Build DOM children (one <img> per image, sized/positioned by CSS later).
  // univer-file-import anchors are already 0-based (same coordinate space as
  // Univer getRange()) — use them as-is, no offset needed.
  for (const img of images) {
    const sheetIdx = sheetIdMap.get(img.sheetId)
    if (sheetIdx === undefined)
      continue
    const pos = img.position
    const endPos = img.endPosition
    const row = Math.max(0, pos?.row ?? 0)
    const col = Math.max(0, pos?.column ?? 0)
    const rowOffset = pos?.rowOffset ?? 0
    const colOffset = pos?.columnOffset ?? 0
    const w = img.size?.width ?? 100
    const h = img.size?.height ?? 100
    const endCol = Math.max(col, endPos?.column ?? col)
    const endRow = Math.max(row, endPos?.row ?? row)
    const endColOffset = endPos?.columnOffset ?? colOffset
    const endRowOffset = endPos?.rowOffset ?? rowOffset
    const el = document.createElement('img')
    el.src = img.source
    Object.assign(el.style, {
      position: 'absolute',
      pointerEvents: 'auto',
      userSelect: 'none',
      draggable: 'false',
      display: 'none',
    })
    overlay.appendChild(el)
    children.push({
      el,
      row,
      col,
      rowOffset,
      colOffset,
      width: w,
      height: h,
      endCol,
      endRow,
      endColOffset,
      endRowOffset,
      sheetIndex: sheetIdx,
    })
  }

  const frame = () => {
    if (!running)
      return
    rafId = requestAnimationFrame(frame)
    const activeSheet = workbook.getActiveSheet()
    const activeId = activeSheet?.getSheetId?.()
    const active = workbook.getSheets()[activeSheetIndex]
    if (!active || active.getSheetId() !== activeId)
      return

    const hostRect = host.getBoundingClientRect()
    const canvas = findMainCanvas(host)
    if (!canvas)
      return
    const canvasRect = canvas.getBoundingClientRect()
    const skeleton = active.getSkeleton?.()
    const scaleX = skeleton?.scaleX ?? 1
    const scaleY = skeleton?.scaleY ?? 1
    const scrollX = skeleton?.scrollX ?? 0
    const scrollY = skeleton?.scrollY ?? 0

    for (const c of children) {
      if (c.sheetIndex !== activeSheetIndex) {
        c.el.style.display = 'none'
        continue
      }
      let cell: DOMRect
      let endCell: DOMRect | null = null
      try {
        cell = active.getRange(c.row, c.col).getCellRect()
      }
      catch {
        c.el.style.display = 'none'
        continue
      }
      try {
        endCell = active.getRange(c.endRow, c.endCol).getCellRect()
      }
      catch { /* end cell unavailable */ }

      // Anchor (x,y) in univer pixel coords (skeleton x/y of start cell + offset)
      const sx = cell.x + c.colOffset
      const sy = cell.y + c.rowOffset
      const ex = endCell ? endCell.x + c.endColOffset : sx + c.width
      const ey = endCell ? endCell.y + c.endRowOffset : sy + c.height

      const left = (sx - scrollX) * scaleX + (canvasRect.left - hostRect.left)
      const top = (sy - scrollY) * scaleY + (canvasRect.top - hostRect.top)
      const width = Math.max(1, (ex - sx) * scaleX)
      const height = Math.max(1, (ey - sy) * scaleY)

      c.el.style.display = 'block'
      c.el.style.left = `${left}px`
      c.el.style.top = `${top}px`
      c.el.style.width = `${width}px`
      c.el.style.height = `${height}px`
    }
  }

  rafId = requestAnimationFrame(frame)
  return {
    stop: () => {
      running = false
      cancelAnimationFrame(rafId)
      overlay?.remove()
    },
    setSheet: (index: number) => { activeSheetIndex = index },
  }
}

export function clearImageOverlay(host: HTMLElement): void {
  host.querySelector<HTMLDivElement>(`:scope > .${IMAGE_OVERLAY_CLASS}`)?.remove()
}

export function buildSheetIndexMap(workbook: XlsxWorkbookLike): Map<string, number> {
  const map = new Map<string, number>()
  const sheets = workbook.getSheets() ?? []
  for (let i = 0; i < sheets.length; i++) {
    const sheet = sheets[i]
    const id = sheet?.getSheetId?.()
    if (id)
      map.set(id, i)
  }
  return map
}

// ---------------------------------------------------------------------------
// SHEET_DRAWING_PLUGIN resource 形状 shim
// ---------------------------------------------------------------------------
//
// univer-file-import@1.2.3 把 SHEET_DRAWING_PLUGIN resource 写成 flat
// ``{ drawings, drawingsOrder }`` 形状(顶层 drawings map,drawing id 为键)。
// Univer 的 drawing plugin onLoad 处理器期望 resource 是 subUnits map:
// ``{ [subUnitId]: { unitId, subUnitId, data, order } }``
// (见 @univerjs/sheets-drawing/lib/es/index.js onLoad + @univerjs/drawing
// initializeNotification)。形状不匹配会让 initializeNotification 调
// ``Object.keys(subUnitData.data)`` 时 subUnitData.data === undefined,抛
// ``Cannot convert undefined or null to object at Object.keys``。
//
// 本 shim 把 resource 重写成期望的 subUnits map 形状,让 drawing preset
// 能注册 drawing 数据。浮动图片的实际渲染由 addImagesToWorkbook 通过
// facade API 插入完成(见调用处注释),本 shim 仅防止 onLoad 报错。
//
// 形状是从 univer-file-import 1.2.3 的 minified bundle 推断的;drawing
// 对象的 ``subUnitId`` 字段用于按 sheet 分桶(与 extractImageAnchors 一致)。

type FlatDrawing = { subUnitId?: string, [key: string]: unknown }

type FlatDrawingResource = {
  drawings?: Record<string, FlatDrawing>
  drawingsOrder?: string[]
}

type SubUnitDrawingBucket = {
  unitId: string
  subUnitId: string
  data: Record<string, FlatDrawing>
  order: string[]
}

/**
 * 把 univer-file-import 的 SHEET_DRAWING_PLUGIN resource 从 flat
 * ``{ drawings, drawingsOrder }`` 形状重写成 Univer drawing plugin 期望的
 * subUnits map 形状。resource 缺失或已是 subUnits 形状时为 no-op
 * (跨 univer-file-import 升级仍安全)。
 */
export function reshapeSheetDrawingResource(
  resources: { name?: string, data?: string }[] | undefined,
  unitId: string,
): void {
  const res = resources?.find(r => r.name === 'SHEET_DRAWING_PLUGIN')
  if (!res?.data)
    return
  let parsed: FlatDrawingResource
  try {
    parsed = JSON.parse(res.data)
  }
  catch {
    return
  }
  // 只重写 flat (univer-file-import) 形状。如果 resource 已是 subUnits map
  // (比如新版 importer 改了形状),保持不动 —— flat 形状的 drawing 对象在
  // .drawings 下,而 subUnits map 的值是 { unitId, subUnitId, data, order }。
  if (!parsed || typeof parsed !== 'object' || !parsed.drawings)
    return

  const reshaped: Record<string, SubUnitDrawingBucket> = {}
  const order = parsed.drawingsOrder ?? Object.keys(parsed.drawings)
  for (const drawingId of order) {
    const d = parsed.drawings[drawingId]
    if (!d || !d.subUnitId)
      continue
    let bucket = reshaped[d.subUnitId]
    if (!bucket) {
      bucket = { unitId, subUnitId: d.subUnitId, data: {}, order: [] }
      reshaped[d.subUnitId] = bucket
    }
    bucket.data[drawingId] = d
    bucket.order.push(drawingId)
  }
  res.data = JSON.stringify(reshaped)
}
