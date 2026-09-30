import { strFromU8, unzipSync } from 'fflate'

/** Union of all entry value types produced by `unzipSync`. */
type XlsxEntries = Record<string, Uint8Array | string>

/**
 * Open and cache an xlsx archive once.  All fixup helpers take an optional
 * ``entries`` argument so a single unzip can be shared across fixRowHeightUnits
 * / fixColumnWidthUnits / fixFloatingImageAnchors.  When the caller does
 * not pre-unzip (e.g. original-file-preview-panel.tsx only needs row heights),
 * the helper falls back to unzipping on its own.
 */
function openXlsxEntries(bytes: Uint8Array): XlsxEntries {
  return unzipSync(bytes)
}

/** Ordered ``xl/worksheets/sheetN.xml`` paths, ascending by sheet ordinal. */
function listSheetFiles(entries: XlsxEntries): string[] {
  return Object.keys(entries)
    .filter(p => /^xl\/worksheets\/sheet\d+\.xml$/.test(p))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/sheet(\d+)/)?.[1] ?? '0', 10)
      const nb = Number.parseInt(b.match(/sheet(\d+)/)?.[1] ?? '0', 10)
      return na - nb
    })
}

/**
 * Univer-canvas geometry helpers for the xlsx masking compare view.
 *
 * Univer renders the spreadsheet grid on a <canvas>, so sensitive entities
 * cannot be wrapped as DOM spans the way docx-preview allows.  Entity
 * highlights are therefore baked into the WORKBOOK DATA before creation:
 * ``applyEntityCellFills`` paints every entity cell's background with the
 * type colour (solid pastel, pre-blended with white), so the grid itself
 * renders the highlight — no overlay layer, no per-frame sync.
 *
 * Coordinate mapping (validated in the earlier PoC against Univer's own
 * attachPopup anchor, ≤1px error):
 *
 *   screen = canvasRect.left - hostRect.left + (cellRect.x - scrollX) * scaleX
 *
 * ``FRange.getCellRect()`` already includes the row/column header offsets
 * (rowHeaderWidthAndMarginLeft / columnHeaderHeightAndMarginTop), so they
 * must NOT be added again here.  It still backs ``getCellRectInHost`` and
 * the sidebar jump pulse (``pulseXlsxCell``).
 */

// ---------------------------------------------------------------------------
// Minimal structural surface of the Univer 0.25 facade we rely on.  Declared
// locally so this module needs no imports from transitive @univerjs/*
// packages (the project depends on the preset packages only).
// ---------------------------------------------------------------------------

/**
 * Univer scroll tuple: first fully/partially visible row & column plus the
 * sub-cell pixel offset inside it.  ``scrollX/Y`` are converted into this
 * tuple via ``getOffsetRelativeToRowCol`` and the tuple round-trips through
 * the ``sheet.operation.set-scroll`` command — it is the canonical,
 * pixel-exact position shared between the two compare panels.
 */
export type XlsxScrollTuple = {
  sheetViewStartRow: number
  sheetViewStartColumn: number
  offsetX: number
  offsetY: number
}

type XlsxRowColOffset = {
  row: number
  column: number
  columnOffset: number
  rowOffset: number
}

export type XlsxSkeletonLike = {
  scrollX: number
  scrollY: number
  scaleX: number
  scaleY: number
  /**
   * Inverse-map pixel scroll positions back to { row, column, sub-cell
   * offset } (native WorkbookSkeleton method, core 0.25).
   */
  getOffsetRelativeToRowCol: (scrollX: number, scrollY: number) => XlsxRowColOffset
  /**
   * Cumulative row heights in skeleton px: [h(row0), h(row0)+h(row1), …].
   * Backs the frozen-scroll pixel correction (Univer scroll math counts
   * rows, but the frozen panel overlaps rows by their actual PIXEL height).
   */
  rowHeightAccumulation?: number[]
}

export type XlsxRangeLike = {
  /** Skeleton document coordinates (headers included, pre-scroll/scale). */
  getCellRect: () => DOMRect
}

/** Worksheet freeze state (mirror of Univer's IFreeze). */
export type XlsxFreezeLike = {
  /** First non-frozen row index; frozen rows are 0 … ySplit-1. */
  ySplit?: number
  /** First non-frozen column index. */
  xSplit?: number
}

export type XlsxSheetLike = {
  getSheetId: () => string
  getSheetName: () => string
  activate: () => unknown
  getMaxRows: () => number
  getMaxColumns: () => number
  getRange: (row: number, column: number) => XlsxRangeLike
  getSkeleton: () => XlsxSkeletonLike | null | undefined
  getFreeze?: () => XlsxFreezeLike | null | undefined
  scrollToCell: (row: number, column: number, duration?: number) => unknown
}

export type XlsxWorkbookLike = {
  /** Facade workbook id (FWorkbook.getId, equals the OOXML unit id). */
  getId: () => string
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

/**
 * One entity-highlighted cell, shared by the original / masked panels.
 * Masking rewrites cell values in place so every entity keeps the same
 * sheet/row/col on both sides; the highlight itself is baked into the
 * workbook cell background (``applyEntityCellFills``) instead of an overlay.
 */
export type XlsxEntityCell = {
  uid: string
  sheetIndex: number
  row: number
  col: number
  /** Border / connecting-line colour (hex). */
  color: string
  /** Solid pastel cell background (hex, pre-blended with white). */
  fill: string
}

/** Minimal cell surface needed to rewrite a style id (Univer ICellData.s). */
type FillCellData = { s?: string | number | Record<string, unknown> }

/**
 * Bake entity highlights into workbook cell backgrounds BEFORE the workbook
 * is created: every entity cell's style gets ``bg = { rgb: fill }``, merged
 * with whatever style the cell already carries (font / alignment preserved).
 *
 * - Cells beyond the render truncation (pruned by ``clampWorkbookRows``) are
 *   skipped — they are not rendered anyway.
 * - Entity cells inside a merged range tint the WHOLE range, since Univer
 *   paints each underlying cell with its own background.
 * - Mutates ``workbookData`` in place.
 */
export function applyEntityCellFills(
  workbookData: ImportedWorkbookData,
  cells: XlsxEntityCell[],
): void {
  if (!cells.length || !workbookData.sheets)
    return
  const sheetList = Array.isArray(workbookData.sheets) ? workbookData.sheets : Object.values(workbookData.sheets)
  // Univer 0.25: styles are a string-keyed map and ICellData.s carries the id.
  const styles = (workbookData.styles ??= {}) as Record<string, Record<string, unknown> | null>
  let nextStyleId = 0
  const allocateStyleId = (): string => {
    while (styles[String(nextStyleId)] !== undefined)
      nextStyleId++
    return String(nextStyleId++)
  }

  for (const cell of cells) {
    const sheet = sheetList[cell.sheetIndex] as ImportedSheetData | undefined
    if (!sheet)
      continue
    const cellData = sheet.cellData as PrimitiveMatrix<FillCellData> | undefined
    const row = cellData?.[cell.row]
    if (!row)
      continue
    const anchor = row[cell.col]
    if (!anchor || typeof anchor !== 'object')
      continue

    // A merged range expands one entity cell to every cell it covers.
    const merge = sheet.mergeData?.find(m =>
      cell.row >= m.startRow && cell.row <= m.endRow
      && cell.col >= m.startColumn && cell.col <= m.endColumn)
    const targets: Array<{ r: number, c: number }> = []
    if (merge) {
      for (let r = merge.startRow; r <= merge.endRow; r++) {
        for (let c = merge.startColumn; c <= merge.endColumn; c++)
          targets.push({ r, c })
      }
    }
    else {
      targets.push({ r: cell.row, c: cell.col })
    }

    for (const { r, c } of targets) {
      const target = cellData?.[r]?.[c]
      if (!target || typeof target !== 'object')
        continue
      // Preserve the existing style (id reference or inline object) and
      // register a merged copy carrying the entity background.
      const baseStyle: Record<string, unknown>
        = target.s == null
          ? {}
          : typeof target.s === 'object'
            ? { ...target.s }
            : { ...(styles[String(target.s)] ?? {}) }
      const styleId = allocateStyleId()
      styles[styleId] = { ...baseStyle, bg: { rgb: cell.fill } }
      target.s = styleId
    }
  }
}

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

/** Convert a #rgb / #rrggbb hex colour to an rgb() tuple; null on parse failure. */
function hexToRgbTuple(color: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
  if (!m)
    return null
  let hex = m[1]!
  if (hex.length === 3)
    hex = hex.split('').map(ch => ch + ch).join('')
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
  ]
}

/**
 * Blend a hex colour with white — the solid-hex equivalent of drawing that
 * colour at ``ratio`` alpha over a white surface.  Used for entity cell
 * fills: Univer's ``bg.rgb`` expects a hex string (no rgba), so the old
 * translucent overlay look (16% colour over white) is baked into a solid
 * pastel value instead.
 */
export function blendWithWhite(color: string, ratio: number): string {
  const rgb = hexToRgbTuple(color)
  if (!rgb)
    return '#ffffff'
  const channel = (c: number) => Math.round(255 * (1 - ratio) + c * ratio)
  const [r, g, b] = rgb.map(channel) as [number, number, number]
  return `#${[r, g, b].map(c => c.toString(16).padStart(2, '0')).join('')}`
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
  /**
   * Loose mirror of Univer's ``Record<string, Nullable<IStyleData>>``.
   * Declared with an ``unknown`` value type because Univer's ``IStyleData``
   * is an interface (no implicit index signature) and would otherwise not
   * be assignable to ``Record<string, Record<string, unknown>>``.
   */
  styles?: { [key: string]: unknown }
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

/** Minimal cell surface touched by fixFormulaObjectValues. */
type ObjectValueCell = {
  v?: unknown
  t?: unknown
  f?: string
  si?: string
}

/**
 * Repair formula cells imported from an openpyxl-resaved workbook.
 *
 * openpyxl drops every formula's cached result on save, so exceljs exposes
 * the cell as ``{ formula: '...' }`` with no result.  univer-file-import
 * then falls back to putting the formula DESCRIPTOR OBJECT itself into the
 * cell's ``v`` field, which Univer renders as the literal text
 * ``[object Object]``.
 *
 * Fix (before workbook creation): every cell whose ``v`` is an object loses
 * ``v`` and any stale type marker.  With the formula (``f`` or shared id
 * ``si``) preserved and no ``v``, Univer's default WHEN_EMPTY calculation
 * mode (``initialFormulaComputing=1``) computes the cell automatically on
 * workbook load — no manual recalculation command is needed.  A cell with
 * neither value nor formula is meaningless and is removed entirely.
 * Mutates in place; returns the number of repaired cells.
 */
export function fixFormulaObjectValues(workbookData: ImportedWorkbookData): number {
  if (!workbookData.sheets)
    return 0
  let fixed = 0
  for (const sheet of Object.values(workbookData.sheets)) {
    const cellData = sheet.cellData as PrimitiveMatrix<ObjectValueCell> | undefined
    if (!cellData)
      continue
    for (const row of Object.values(cellData)) {
      if (!row)
        continue
      for (const [colKey, cell] of Object.entries(row)) {
        if (!cell || cell.v === null || typeof cell.v !== 'object')
          continue
        delete cell.v
        delete cell.t
        fixed++
        if (!cell.f && !cell.si)
          delete row[colKey as unknown as number]
      }
    }
  }
  return fixed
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

export function fixRowHeightUnits(
  workbookData: ImportedWorkbookData,
  xlsxBytes: Uint8Array,
  /** Optional pre-opened xlsx archive — callers can share one unzip across fixups. */
  entries?: XlsxEntries,
): void {
  const sheets = workbookData?.sheets
  if (!sheets)
    return
  const sheetList = Array.isArray(sheets) ? sheets : Object.values(sheets)

  // Pre-extract real defaultRowHeight per sheet from xlsx XML (exceljs sometimes
  // overwrites this with its own default like 24 instead of the real value).
  const realDefaultHeights: (number | undefined)[] = []
  try {
    const ents = entries ?? openXlsxEntries(xlsxBytes)
    const sheetFiles = listSheetFiles(ents)
    const parser = new DOMParser()
    for (const path of sheetFiles) {
      const entry = ents[path]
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
// exceljs post-import fixup (column widths).
//
// Bug D — univer-file-import converts Excel character-unit column widths to
// pixels via ``charWidth * 7.5``, a rough linear approximation of the OOXML
// formula ``Truncate(Truncate(w * 256 + 128) / 256 * maxDigitWidth) + 5``.
// The approximation diverges: it underestimates narrow columns (< ~10 chars)
// and overestimates wide ones, with error ~0.5px per character unit.  The
// default column width is additionally hardcoded to 73px instead of being
// read from ``<sheetFormatPr>`` (Excel default 8.43 chars ≈ 67px).
//
// Fix: re-read ``<sheetFormatPr>`` (default) and ``<cols>`` (custom) from
// each sheet's XML, re-convert using the correct OOXML formula with
// maxDigitWidth = 7 (Calibri 11pt default font).  Non-fatal on parse error.
// ---------------------------------------------------------------------------

const COL_MAX_DIGIT_WIDTH = 7
const COL_PADDING = 5
const COL_DEFAULT_CHAR_WIDTH = 8.43

/** OOXML character-unit → pixel conversion for column widths. */
function charWidthToPx(charWidth: number): number {
  return Math.trunc((Math.trunc(charWidth * 256 + 128) / 256) * COL_MAX_DIGIT_WIDTH) + COL_PADDING
}

export function fixColumnWidthUnits(
  workbookData: ImportedWorkbookData,
  xlsxBytes: Uint8Array,
  /** Optional pre-opened xlsx archive — callers can share one unzip across fixups. */
  entries?: XlsxEntries,
): void {
  const sheets = workbookData?.sheets
  if (!sheets)
    return
  const sheetList = Array.isArray(sheets) ? sheets : Object.values(sheets)

  const realDefaultChars: (number | undefined)[] = []
  const customWidthsPerSheet: (Map<number, number> | undefined)[] = []

  try {
    const ents = entries ?? openXlsxEntries(xlsxBytes)
    const sheetFiles = listSheetFiles(ents)
    const parser = new DOMParser()
    for (const path of sheetFiles) {
      const entry = ents[path]
      if (!(entry instanceof Uint8Array)) {
        realDefaultChars.push(undefined)
        customWidthsPerSheet.push(undefined)
        continue
      }
      const xml = strFromU8(entry)
      const doc = parser.parseFromString(xml, 'text/xml')

      // <sheetFormatPr defaultColWidth="8.43" baseColWidth="8.43"/>
      const sheetFormatPr = doc.getElementsByTagName('sheetFormatPr')[0]
      const defaultColAttr = sheetFormatPr?.getAttribute('defaultColWidth')
      const baseColAttr = sheetFormatPr?.getAttribute('baseColWidth')
      let defaultChar: number | undefined
      if (defaultColAttr) {
        const parsed = Number.parseFloat(defaultColAttr)
        if (Number.isFinite(parsed) && parsed > 0)
          defaultChar = parsed
      }
      if (defaultChar == null && baseColAttr) {
        const parsed = Number.parseFloat(baseColAttr)
        if (Number.isFinite(parsed) && parsed > 0)
          defaultChar = parsed
      }
      realDefaultChars.push(defaultChar)

      // <cols><col min="1" max="1" width="8.43" customWidth="1"/></cols>
      const colsEl = doc.getElementsByTagName('cols')[0]
      const customWidths = new Map<number, number>()
      if (colsEl) {
        for (const colEl of Array.from(colsEl.getElementsByTagName('col'))) {
          const min = Number.parseInt(colEl.getAttribute('min') ?? '1', 10)
          const max = Number.parseInt(colEl.getAttribute('max') ?? String(min), 10)
          const widthAttr = colEl.getAttribute('width')
          if (!widthAttr)
            continue
          const width = Number.parseFloat(widthAttr)
          if (!Number.isFinite(width) || width <= 0)
            continue
          // min/max are 1-based; columnData keys are 0-based
          for (let c = Math.max(0, min - 1); c <= max - 1; c++)
            customWidths.set(c, width)
        }
      }
      customWidthsPerSheet.push(customWidths.size > 0 ? customWidths : undefined)
    }
  }
  catch { /* best-effort, non-fatal */ }

  for (let si = 0; si < sheetList.length; si++) {
    const rawSheet = sheetList[si] as ImageFixSheetData | undefined
    if (!rawSheet)
      continue

    // Fix 1: overwrite the hardcoded 73px default with the real XML value.
    const realDefaultChar = realDefaultChars[si] ?? COL_DEFAULT_CHAR_WIDTH
    rawSheet.defaultColumnWidth = charWidthToPx(realDefaultChar)

    // Fix 2: re-convert each custom column width using the correct formula.
    const customWidths = customWidthsPerSheet[si]
    const columnData = rawSheet.columnData as Record<string, { w?: number }> | undefined
    if (customWidths && columnData && typeof columnData === 'object') {
      for (const key of Object.keys(columnData)) {
        const col = Number.parseInt(key, 10)
        const charWidth = customWidths.get(col)
        const colInfo = columnData[key]
        if (colInfo && charWidth != null && charWidth > 0)
          colInfo.w = charWidthToPx(charWidth)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// exceljs post-import fixup (rich-text cell `p` body format).
//
// Bug E — univer-file-import's convertRichText() produces cell `p` fields in
// the shape ``{ dataStream, textRuns }`` — a flat structure without the
// ``body`` wrapper, ``paragraphs`` array, or trailing ``\r\n`` paragraph
// terminator that Univer 0.2x's DocumentDataModel expects.  When Univer
// reads ``p.body.textRuns`` it gets ``undefined``, falls back to the
// cell-level style (``s``) + plain text (``v``), and all per-run fonts,
// colors, and emphasis are lost.
//
// Fix: iterate every cell with a ``p`` field; if ``p.body`` is missing,
// re-wrap into ``{ body: { dataStream + '\r\n', textRuns, paragraphs,
// sectionBreaks, ... } }``.  Cells without ``p`` are untouched.
//
// Note on the three RichText* aliases below: Univer's DocumentBodySnapshot
// is NOT exported from @univerjs/core's public API.  These are a deliberate,
// tightly-scoped mirror of the shape Univer actually serialises into the
// workbook JSON (verified against Univer 0.25 source).  They live here
// rather than in a separate types file because they are only consumed by
// this fixup module and must evolve in lockstep with it.
// ---------------------------------------------------------------------------

/** Mirror of Univer 0.25's internal DocumentBodySnapshot (not exported). */
type RichTextBody = {
  dataStream: string
  textRuns: Array<{ st: number, ed: number, ts?: Record<string, unknown> }>
  paragraphs: Array<{ startIndex: number }>
  customBlocks: unknown[]
  tables: unknown[]
  sectionBreaks: Array<{ startIndex: number }>
}

type RichTextP = {
  dataStream?: string
  textRuns?: Array<{ st: number, ed: number, ts?: Record<string, unknown> }>
  body?: RichTextBody
}

type RichTextCell = {
  p?: RichTextP
  v?: unknown
  s?: unknown
}

export function fixRichTextBodyFormat(workbookData: ImportedWorkbookData): void {
  const sheets = workbookData?.sheets
  if (!sheets)
    return
  const sheetList = Array.isArray(sheets) ? sheets : Object.values(sheets)

  for (const sheet of sheetList) {
    const cellData = (sheet as ImportedSheetData).cellData as
      | PrimitiveMatrix<RichTextCell>
      | undefined
    if (!cellData || typeof cellData !== 'object')
      continue

    for (const rowKey of Object.keys(cellData)) {
      const row = cellData[Number(rowKey)]
      if (!row || typeof row !== 'object')
        continue
      for (const colKey of Object.keys(row)) {
        const cell = row[Number(colKey)]
        if (!cell || typeof cell !== 'object')
          continue
        const p = cell.p
        if (!p || typeof p !== 'object')
          continue
        // Already has body — correct format or already fixed
        if (p.body)
          continue

        const stream = `${p.dataStream ?? ''}\r\n`
        p.body = {
          dataStream: stream,
          textRuns: p.textRuns ?? [],
          paragraphs: [{ startIndex: 0 }],
          customBlocks: [],
          tables: [],
          sectionBreaks: [{ startIndex: stream.length - 1 }],
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// exceljs post-import fixup (floating-image anchor geometry).
//
// Bug C — univer-file-import computes image offsets / spans with two hard
// coded constants (73px column / 24px row), turning exceljs's fractional
// anchor coordinates back into pixels via ``fraction * 73`` / ``fraction * 24``.
// The fractions are actually ``EMU offset / real column width in EMU``
// (default column denominator ≈ 64px, custom columns use their own width), so
// the multiplication only happens to be right when every crossed column is
// exactly 73px and every row 24px.  The imported grid, however, carries real
// per-column widths (columnData[].w) and — after fixRowHeightUnits — real
// per-row heights, so pictures land slightly off their anchor cells and
// twoCell-anchored pictures get subtly wrong sizes.
//
// Fix: re-read the raw ``xl/drawings/drawingN.xml`` anchors (from/to markers
// with nativeCol/nativeRow + colOff/rowOff in EMU, or absolute pos + ext) and
// recompute pixel geometry against the SAME grid the workbook will render:
//   left = Σ columnData[0..col).w (default 73) + colOff / 9525
//   top  = Σ rowData[0..row).h     (default 20) + rowOff / 9525
// oneCell/absolute anchors take their physical size from <ext cx/cy> (EMU);
// twoCell anchors span from the tl marker to the br marker, matching Excel's
// initial "move and size with cells" layout.  Only the ``images`` array
// consumed by addImagesToWorkbook is rewritten; on any parse mismatch the
// image keeps its importer-computed values (safe fallback).
// ---------------------------------------------------------------------------

const DRAWING_EMU_PER_PIXEL = 9525
const DRAWING_MIN_IMAGE_PX = 20
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

type FloatingImageLike = {
  sheetId: string
  position: { column: number, row: number, columnOffset: number, rowOffset: number }
  endPosition?: { column: number, row: number, columnOffset: number, rowOffset: number }
  size: { width: number, height: number }
}

type ImageFixSheetData = ImportedSheetData & {
  defaultColumnWidth?: number
  columnData?: PrimitiveArray<{ w?: number }>
}

type AnchorMarker = { col: number, row: number, colOff: number, rowOff: number }

type RawPicAnchor
  = | { kind: 'twoCell', tl: AnchorMarker, br: AnchorMarker }
    | { kind: 'oneCell', tl: AnchorMarker, cx: number, cy: number }
    | { kind: 'absolute', x: number, y: number, cx: number, cy: number }

const localChild = (el: Element | null, name: string): Element | null => {
  if (!el)
    return null
  for (const child of Array.from(el.children)) {
    if (child.localName === name)
      return child
  }
  return null
}

const localTextInt = (el: Element | null, name: string): number => {
  const text = localChild(el, name)?.textContent?.trim()
  const value = text ? Number.parseInt(text, 10) : Number.NaN
  return Number.isFinite(value) ? value : 0
}

const attrInt = (el: Element | null, name: string): number => {
  const value = el?.getAttribute(name)
  const parsed = value != null ? Number.parseInt(value, 10) : Number.NaN
  return Number.isFinite(parsed) ? parsed : 0
}

const relIdAttr = (el: Element | null): string | null =>
  el?.getAttributeNS(REL_NS, 'id') ?? el?.getAttribute('r:id') ?? null

/** Resolve a relationship Target against the directory of its rels part. */
function resolveZipPath(relsEntryPath: string, target: string): string {
  // Absolute package path ("/xl/drawings/x") or external URL.
  if (target.startsWith('/'))
    return target.slice(1)
  if (/^[a-z]+:\/\//i.test(target))
    return target
  const relsDir = relsEntryPath.slice(0, relsEntryPath.lastIndexOf('/') + 1)
  // xl/worksheets/_rels/ + ../drawings/x -> xl/worksheets/../drawings/x
  const baseDir = relsDir.replace(/(^|\/)_rels\//, '$1')
  const parts = (baseDir + target).split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (part === '..')
      stack.pop()
    else if (part !== '.' && part !== '')
      stack.push(part)
  }
  return stack.join('/')
}

function parseAnchorMarker(el: Element | null): AnchorMarker {
  return {
    col: localTextInt(el, 'col'),
    row: localTextInt(el, 'row'),
    colOff: localTextInt(el, 'colOff'),
    rowOff: localTextInt(el, 'rowOff'),
  }
}

function anchorContainsPic(anchorEl: Element): boolean {
  return Array.from(anchorEl.getElementsByTagName('*'))
    .some(el => el.localName === 'pic')
}

/** Extract picture anchors from one drawing XML, in file order. */
function parsePicAnchors(xml: string): RawPicAnchor[] {
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  const root = doc.documentElement
  const anchors: RawPicAnchor[] = []
  for (const anchorEl of Array.from(root.children)) {
    if (!anchorContainsPic(anchorEl))
      continue
    if (anchorEl.localName === 'twoCellAnchor') {
      anchors.push({
        kind: 'twoCell',
        tl: parseAnchorMarker(localChild(anchorEl, 'from')),
        br: parseAnchorMarker(localChild(anchorEl, 'to')),
      })
    }
    else if (anchorEl.localName === 'oneCellAnchor') {
      const ext = localChild(anchorEl, 'ext')
      anchors.push({
        kind: 'oneCell',
        tl: parseAnchorMarker(localChild(anchorEl, 'from')),
        cx: attrInt(ext, 'cx'),
        cy: attrInt(ext, 'cy'),
      })
    }
    else if (anchorEl.localName === 'absoluteAnchor') {
      const pos = localChild(anchorEl, 'pos')
      const ext = localChild(anchorEl, 'ext')
      anchors.push({
        kind: 'absolute',
        x: attrInt(pos, 'x'),
        y: attrInt(pos, 'y'),
        cx: attrInt(ext, 'cx'),
        cy: attrInt(ext, 'cy'),
      })
    }
  }
  return anchors
}

/** Parse ``Id -> Target`` (optionally filtered by Type suffix) from a rels XML. */
function parseRelationships(
  xml: string,
  typeSuffix?: string,
): Map<string, string> {
  const map = new Map<string, string>()
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  for (const rel of Array.from(doc.getElementsByTagName('Relationship'))) {
    const id = rel.getAttribute('Id')
    const target = rel.getAttribute('Target')
    if (!id || !target)
      continue
    if (typeSuffix) {
      const type = rel.getAttribute('Type') ?? ''
      if (!type.endsWith(typeSuffix))
        continue
    }
    map.set(id, target)
  }
  return map
}

/**
 * Build ``workbook sheet ordinal -> picture anchors (ordered)`` by following
 * workbook.xml -> worksheet rels -> drawing parts, mirroring how the importer
 * enumerates sheets and images.
 */
function extractPicAnchorsPerSheet(
  xlsxBytes: Uint8Array,
  entries?: XlsxEntries,
): RawPicAnchor[][] {
  const ents = entries ?? openXlsxEntries(xlsxBytes)
  const readXml = (path: string): string | null => {
    const entry = ents[path]
    return entry instanceof Uint8Array ? strFromU8(entry) : null
  }

  // Ordered worksheet part paths (xl/worksheets/sheetN.xml).
  let worksheetPaths: string[] = []
  const workbookXml = readXml('xl/workbook.xml')
  if (workbookXml) {
    const workbookRelsXml = readXml('xl/_rels/workbook.xml.rels')
    const rels = workbookRelsXml ? parseRelationships(workbookRelsXml) : new Map<string, string>()
    const wbDoc = new DOMParser().parseFromString(workbookXml, 'text/xml')
    for (const sheetEl of Array.from(wbDoc.getElementsByTagName('sheet'))) {
      const rid = relIdAttr(sheetEl)
      const target = rid ? rels.get(rid) : null
      if (target)
        worksheetPaths.push(resolveZipPath('xl/_rels/workbook.xml.rels', target))
    }
  }
  if (worksheetPaths.length === 0) {
    // Fallback: sheetN.xml numeric order (same convention as fixRowHeightUnits).
    worksheetPaths = listSheetFiles(ents)
  }

  const result: RawPicAnchor[][] = []
  for (const sheetPath of worksheetPaths) {
    const dir = sheetPath.slice(0, sheetPath.lastIndexOf('/') + 1)
    const baseName = sheetPath.slice(dir.length)
    const relsPath = `${dir}_rels/${baseName}.rels`
    const relsXml = readXml(relsPath)
    if (!relsXml) {
      result.push([])
      continue
    }
    // Prefer the drawing relationship referenced by the worksheet; otherwise
    // take the unique /drawing-typed target.
    let drawingTarget: string | null = null
    const sheetXml = readXml(sheetPath)
    const drawingRid = sheetXml
      ? relIdAttr(new DOMParser().parseFromString(sheetXml, 'text/xml').getElementsByTagName('drawing')[0] ?? null)
      : null
    const rels = parseRelationships(relsXml, '/drawing')
    if (drawingRid && rels.has(drawingRid))
      drawingTarget = rels.get(drawingRid)!
    else if (rels.size === 1)
      drawingTarget = [...rels.values()][0]!
    if (!drawingTarget) {
      result.push([])
      continue
    }
    const drawingPath = resolveZipPath(relsPath, drawingTarget)
    const drawingXml = readXml(drawingPath)
    result.push(drawingXml ? parsePicAnchors(drawingXml) : [])
  }
  return result
}

/**
 * Recompute every floating picture's anchor offsets and size from the xlsx's
 * native EMU anchors against the imported grid's real column/row geometry.
 * Mutates ``images`` in place; no-ops (per image) when a matching anchor
 * cannot be resolved.  Must run AFTER fixRowHeightUnits so row heights are px.
 */
export function fixFloatingImageAnchors(
  images: FloatingImageLike[],
  workbookData: ImportedWorkbookData,
  xlsxBytes: Uint8Array,
  /** Optional pre-opened xlsx archive — callers can share one unzip across fixups. */
  entries?: XlsxEntries,
): void {
  if (!Array.isArray(images) || images.length === 0 || !workbookData.sheets)
    return

  let anchorsPerSheet: RawPicAnchor[][]
  try {
    anchorsPerSheet = extractPicAnchorsPerSheet(xlsxBytes, entries)
  }
  catch {
    return
  }

  // Sheet key order is the importer's sheet processing order (workbook order).
  const sheetRecords = Array.isArray(workbookData.sheets)
    ? workbookData.sheets
    : Object.values(workbookData.sheets)
  const ordinalBySheetId = new Map<string, number>()
  if (Array.isArray(workbookData.sheets))
    workbookData.sheets.forEach((_, i) => ordinalBySheetId.set(String(i), i))
  else
    Object.keys(workbookData.sheets).forEach((id, i) => ordinalBySheetId.set(id, i))
  const consumedPerSheet = new Map<number, number>()

  const colWidth = (sheet: ImageFixSheetData, col: number): number =>
    sheet.columnData?.[col]?.w ?? sheet.defaultColumnWidth ?? 73
  const rowHeight = (sheet: ImportedSheetData, row: number): number => {
    const rowData = sheet.rowData as PrimitiveArray<{ h?: number }> | undefined
    // Fallback to Excel's real default (15pt → 20px), NOT exceljs's hardcoded
    // 24px (18pt) — consistent with what fixRowHeightUnits writes after it
    // reads <sheetFormatPr>.  Only hits when fixRowHeightUnits failed / was
    // skipped; normal case takes sheet.defaultRowHeight (already px).
    return rowData?.[row]?.h ?? sheet.defaultRowHeight ?? Math.round(15 * PT_TO_PX)
  }
  // Cumulative distance from row/column 0 to the start of ``index``.
  const prefixCols = (sheet: ImageFixSheetData, index: number): number => {
    let total = 0
    for (let i = 0; i < index; i++)
      total += colWidth(sheet, i)
    return total
  }
  const prefixRows = (sheet: ImportedSheetData, index: number): number => {
    let total = 0
    for (let i = 0; i < index; i++)
      total += rowHeight(sheet, i)
    return total
  }
  const round2 = (value: number): number => Math.round(value * 100) / 100

  for (const image of images) {
    const sheetOrdinal = ordinalBySheetId.get(image.sheetId)
    if (sheetOrdinal == null)
      continue
    const anchors = anchorsPerSheet[sheetOrdinal]
    if (!anchors || anchors.length === 0)
      continue
    const anchorIndex = consumedPerSheet.get(sheetOrdinal) ?? 0
    if (anchorIndex >= anchors.length)
      continue
    consumedPerSheet.set(sheetOrdinal, anchorIndex + 1)
    const anchor = anchors[anchorIndex]
    if (!anchor)
      continue

    const sheet = sheetRecords[sheetOrdinal] as ImageFixSheetData | undefined
    if (!sheet)
      continue

    if (anchor.kind === 'twoCell') {
      const { tl, br } = anchor
      const left = prefixCols(sheet, tl.col) + tl.colOff / DRAWING_EMU_PER_PIXEL
      const top = prefixRows(sheet, tl.row) + tl.rowOff / DRAWING_EMU_PER_PIXEL
      const right = prefixCols(sheet, br.col) + br.colOff / DRAWING_EMU_PER_PIXEL
      const bottom = prefixRows(sheet, br.row) + br.rowOff / DRAWING_EMU_PER_PIXEL
      if (right <= left || bottom <= top)
        continue
      image.position.column = tl.col
      image.position.row = tl.row
      image.position.columnOffset = round2(tl.colOff / DRAWING_EMU_PER_PIXEL)
      image.position.rowOffset = round2(tl.rowOff / DRAWING_EMU_PER_PIXEL)
      image.endPosition = {
        column: br.col,
        row: br.row,
        columnOffset: round2(br.colOff / DRAWING_EMU_PER_PIXEL),
        rowOffset: round2(br.rowOff / DRAWING_EMU_PER_PIXEL),
      }
      image.size.width = round2(Math.max(right - left, DRAWING_MIN_IMAGE_PX))
      image.size.height = round2(Math.max(bottom - top, DRAWING_MIN_IMAGE_PX))
    }
    else {
      // oneCell: tl marker + fixed EMU ext; absolute: EMU pos from A1.
      const col = anchor.kind === 'oneCell' ? anchor.tl.col : 0
      const row = anchor.kind === 'oneCell' ? anchor.tl.row : 0
      const colOff = anchor.kind === 'oneCell' ? anchor.tl.colOff : anchor.x
      const rowOff = anchor.kind === 'oneCell' ? anchor.tl.rowOff : anchor.y
      image.position.column = col
      image.position.row = row
      image.position.columnOffset = round2(colOff / DRAWING_EMU_PER_PIXEL)
      image.position.rowOffset = round2(rowOff / DRAWING_EMU_PER_PIXEL)
      image.size.width = round2(Math.max(anchor.cx / DRAWING_EMU_PER_PIXEL, DRAWING_MIN_IMAGE_PX))
      image.size.height = round2(Math.max(anchor.cy / DRAWING_EMU_PER_PIXEL, DRAWING_MIN_IMAGE_PX))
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
// Jump pulse (sidebar click) — host-space box following canvas scroll
// ---------------------------------------------------------------------------

const PULSE_DURATION_MS = 2500
const SCROLL_DURATION_MS = 200

/**
 * Compute the row to pass to ``sheet.scrollToCell`` so the target row ends
 * up BELOW the (pixel-height) frozen panel, with one extra row of breathing
 * room — instead of Univer's default ``targetRow - ySplit`` math, which
 * counts rows and breaks whenever frozen rows have non-uniform heights.
 *
 * Why an adjusted INPUT works: Univer's facade scrollToCell subtracts
 * ``freeze.ySplit`` from the row argument to derive ``sheetViewStartRow``.
 * So passing ``s + ySplit`` makes the actual start row ``s``, which we
 * derive here from real cumulative row heights.
 *
 * Geometry (skeleton px, pre-scale): with start row ``s`` the viewport
 * scroll offset is ``acc[s-1]`` (0 for s=0), so the target row's top edge
 * sits at ``targetTop - offset(s)`` relative to the grid.  It clears the
 * frozen panel when that is >= frozenHeight + margin.  We pick the LARGEST
 * ``s`` satisfying the inequality (scroll just enough, no more).
 *
 * Returns the original target row when correction is unavailable
 * (no freeze / no height data / target itself frozen) — old behaviour.
 */
function frozenSafeScrollRow(sheet: XlsxSheetLike, targetRow: number): number {
  const freeze = sheet.getFreeze?.()
  const ySplit = freeze?.ySplit ?? 0
  if (ySplit <= 0)
    return targetRow
  // Target lives inside the frozen panel — scrolling cannot reveal it.
  if (targetRow < ySplit)
    return targetRow
  const acc = sheet.getSkeleton()?.rowHeightAccumulation
  if (!acc || acc.length === 0)
    return targetRow

  const rowTop = (r: number): number => (r > 0 ? acc[r - 1] ?? Number.NaN : 0)
  const frozenHeight = rowTop(ySplit)
  const targetTop = rowTop(targetRow)
  if (!Number.isFinite(frozenHeight) || !Number.isFinite(targetTop))
    return targetRow

  // One row of margin below the frozen line: prefer the first scrollable
  // row's height (a "normal" row), else the target row's height.
  const rowHeight = (r: number): number => {
    const top = rowTop(r)
    const bottom = acc[r] ?? Number.NaN
    return Number.isFinite(top) && Number.isFinite(bottom) ? bottom - top : Number.NaN
  }
  let margin = rowHeight(ySplit)
  if (!Number.isFinite(margin) || margin <= 0)
    margin = rowHeight(targetRow)
  if (!Number.isFinite(margin) || margin <= 0)
    margin = 0

  // offset(s) = cumulative height scrolled away; must be <= limit.
  const limit = targetTop - frozenHeight - margin
  if (limit < 0)
    return ySplit // best effort: s=0 — target flushes against the panel edge.
  // Largest s with offset(s) <= limit.  For s>=1 offset(s)=acc[s-1], so
  // binary-search the cumulative array for the last value <= limit.
  let lo = 0
  let hi = Math.min(acc.length, sheet.getMaxRows())
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if ((acc[mid - 1] ?? Number.POSITIVE_INFINITY) <= limit)
      lo = mid
    else
      hi = mid - 1
  }
  const startRow = lo // s: lo counts rows, acc[lo-1] is its offset.
  return startRow + ySplit
}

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
    // Pixel-corrected row: clears the frozen panel (non-uniform frozen row
    // heights) plus one row of margin.  Column is passed unchanged.
    sheet.scrollToCell(frozenSafeScrollRow(sheet, loc.row), loc.col, SCROLL_DURATION_MS)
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
