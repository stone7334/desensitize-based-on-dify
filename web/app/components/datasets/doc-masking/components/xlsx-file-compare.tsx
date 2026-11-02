'use client'
import type { FC, RefObject } from 'react'
import type { UnifiedEntity } from './masking-entity-sidebar'
import type { XlsxCellLocation, XlsxEntityCell, XlsxScrollTuple, XlsxWorkbookLike } from './xlsx-highlight'
import type { MaskedImageEntity, MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { cn } from '@langgenius/dify-ui/cn'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { Switch } from '@langgenius/dify-ui/switch'
import { useQuery } from '@tanstack/react-query'
import { LocaleType } from '@univerjs/core'
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core'
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import UniverPresetSheetsCoreZhCN from '@univerjs/preset-sheets-core/locales/zh-CN'
import { UniverSheetsDrawingPreset } from '@univerjs/preset-sheets-drawing'
import UniverPresetSheetsDrawingEnUS from '@univerjs/preset-sheets-drawing/locales/en-US'
import UniverPresetSheetsDrawingZhCN from '@univerjs/preset-sheets-drawing/locales/zh-CN'
import { createUniver } from '@univerjs/presets'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { addImagesToWorkbook, importFile } from 'univer-file-import'
import Loading from '@/app/components/base/loading'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedFileByOriginalPath, getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'
import { fetchXlsxRowRenderLimit } from '@/service/knowledge/ner'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import MaskingEntitySidebar from './masking-entity-sidebar'
import { applyEntityCellFills, blendWithWhite, clampWorkbookRows, fixColumnWidthUnits, fixFloatingImageAnchors, fixFormulaObjectValues, fixRichTextBodyFormat, fixRowHeightUnits, getCellRectInHost, getSheetIndex, pulseXlsxCell, reshapeSheetDrawingResource } from './xlsx-highlight'
import '@univerjs/preset-sheets-core/lib/index.css'
import '@univerjs/preset-sheets-drawing/lib/index.css'

// ---------------------------------------------------------------------------
// Wire types (backend xlsx entity payload, step 1)
// ---------------------------------------------------------------------------

type XlsxTextLocation = {
  sheet_index: number
  row: number
  col: number
  in_cell_start?: number
  in_cell_end?: number
  mask_start?: number
  mask_end?: number
}

type XlsxTextEntityWire = Omit<MaskedTextEntity, 'location'> & {
  location: XlsxTextLocation
}

type XlsxImageEntityWire = MaskedImageEntity & {
  sheet_index?: number
}

// ---------------------------------------------------------------------------
// openpyxl drawing-XML normalisation (import-compatibility shim)
// ---------------------------------------------------------------------------
//
// openpyxl writes ``xl/drawings/*.xml`` with the spreadsheetDrawing namespace
// as the DEFAULT namespace (unprefixed ``<oneCellAnchor>``), while the exceljs
// build bundled in univer-file-import only recognises Excel's ``xdr:``-prefixed
// tags and crashes ("Cannot read properties of undefined (reading 'anchors')")
// while reconciling drawings.  Masked outputs are re-saved by openpyxl, so
// every masked workbook embedding pictures would otherwise fail to load here.
// The shim rewrites those entries to ``xdr:``-prefixed form; native
// Excel/WPS files already carry the prefix and pass through byte-unchanged.

const SPREADSHEET_DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const DRAWING_ENTRY_RE = /^xl\/drawings\/drawing\d+\.xml$/

function addXdrPrefix(xml: string): string {
  // Rewrite the root element, then prefix every tag name without an existing
  // prefix (``a:``/``r:`` and the freshly rewritten ``xdr:`` tags are skipped).
  let out = xml
    .replace('<wsDr', '<xdr:wsDr')
    .replace(`xmlns="${SPREADSHEET_DRAWING_NS}"`, `xmlns:xdr="${SPREADSHEET_DRAWING_NS}"`)
  out = out.replace(/<(\/)?([a-z]\w*)(?![\w:])/gi, '<$1xdr:$2')
  return out
}

/** Rewrite openpyxl default-namespace drawing parts; identity for other files. */
function normalizeOpenpyxlDrawings(buffer: ArrayBuffer): Uint8Array {
  const entries = unzipSync(new Uint8Array(buffer))
  let changed = false
  for (const entryPath of Object.keys(entries)) {
    const entry = entries[entryPath]
    if (entry instanceof Uint8Array && DRAWING_ENTRY_RE.test(entryPath)) {
      const xml = strFromU8(entry)
      if (xml.includes(`xmlns="${SPREADSHEET_DRAWING_NS}"`)) {
        entries[entryPath] = strToU8(addXdrPrefix(xml))
        changed = true
      }
    }
  }
  return changed ? zipSync(entries) : new Uint8Array(buffer)
}

// ---------------------------------------------------------------------------
// Floating-image anchors extracted from the imported SHEET_DRAWING_PLUGIN
// resource (univer-file-import turns xlsx drawings into workbook resources
// keyed per worksheet).  The backend ``image_index`` is per-sheet, following
// openpyxl's ``_images`` order, which matches the importer's drawing order.
// ---------------------------------------------------------------------------

type XlsxImageAnchor = {
  row: number
  col: number
  toRow: number
  toCol: number
  rowOffset: number
  colOffset: number
  toRowOffset: number
  toColOffset: number
}
type XlsxImageAnchorMap = Map<number, XlsxImageAnchor[]>

type ImportedDrawingResource = { name?: string, data?: string }
type ImportedDrawing = {
  subUnitId?: string
  drawingType?: number
  sheetTransform?: {
    from?: { row?: number, column?: number, rowOffset?: number, columnOffset?: number }
    to?: { row?: number, column?: number, rowOffset?: number, columnOffset?: number }
  }
}
type ImportedWorkbookWithResources = {
  resources?: ImportedDrawingResource[]
}

function extractImageAnchors(
  workbookData: ImportedWorkbookWithResources,
  workbook: XlsxWorkbookLike,
  /**
   * Pre-reshape raw `SHEET_DRAWING_PLUGIN` data (flat
   * ``{drawings, drawingsOrder}`` shape).  ``reshapeSheetDrawingResource``
   * mutates ``resource.data`` in place into the subUnits map shape BEFORE we
   * get here, so we must read anchors from a snapshot captured before that
   * call — otherwise ``parsed.drawings`` is undefined and the map is empty,
   * which breaks sidebar → image jump (no pulse / no connecting line).
   */
  drawingRawData?: string,
): XlsxImageAnchorMap {
  const map: XlsxImageAnchorMap = new Map()
  const resources = workbookData.resources ?? []
  const dataStrings: string[] = []
  if (drawingRawData)
    dataStrings.push(drawingRawData)
  for (const resource of resources) {
    if (resource.name !== 'SHEET_DRAWING_PLUGIN' || !resource.data)
      continue
    dataStrings.push(resource.data)
  }
  for (const raw of dataStrings) {
    let parsed: {
      drawings?: Record<string, ImportedDrawing>
      drawingsOrder?: string[]
      subUnits?: Record<string, { data?: Record<string, ImportedDrawing>, order?: string[] }>
    }
    try {
      parsed = JSON.parse(raw)
    }
    catch {
      continue
    }
    // Pre-reshape flat shape (univer-file-import output).
    let drawings: Record<string, ImportedDrawing> | undefined = parsed.drawings
    let order: string[] | undefined = parsed.drawingsOrder
    if (!drawings && parsed.subUnits) {
      // Already-reshaped subUnits map: flatten all buckets in order.
      const flat: Record<string, ImportedDrawing> = {}
      const flatOrder: string[] = []
      for (const bucket of Object.values(parsed.subUnits)) {
        for (const drawingId of bucket.order ?? []) {
          const d = bucket.data?.[drawingId]
          if (d) {
            flat[drawingId] = d
            flatOrder.push(drawingId)
          }
        }
      }
      drawings = flat
      order = flatOrder
    }
    if (!drawings)
      continue
    for (const drawingId of order ?? Object.keys(drawings)) {
      const drawing = drawings[drawingId]
      const from = drawing?.sheetTransform?.from
      const to = drawing?.sheetTransform?.to
      if (drawing?.drawingType !== 1 || !drawing.subUnitId
        || typeof from?.row !== 'number' || typeof from.column !== 'number') {
        continue
      }
      const sheetIndex = getSheetIndex(workbook, drawing.subUnitId)
      if (sheetIndex < 0)
        continue
      const list = map.get(sheetIndex) ?? []
      const toRow = typeof to?.row === 'number' ? to.row : from.row
      const toCol = typeof to?.column === 'number' ? to.column : from.column
      list.push({
        row: from.row,
        col: from.column,
        toRow,
        toCol,
        rowOffset: typeof from.rowOffset === 'number' ? from.rowOffset : 0,
        colOffset: typeof from.columnOffset === 'number' ? from.columnOffset : 0,
        toRowOffset: typeof to?.rowOffset === 'number' ? to.rowOffset : 0,
        toColOffset: typeof to?.columnOffset === 'number' ? to.columnOffset : 0,
      })
      map.set(sheetIndex, list)
    }
  }
  return map
}

// ---------------------------------------------------------------------------
// Imperative handle exposed by each Univer preview panel
// ---------------------------------------------------------------------------

export type XlsxPreviewHandle = {
  getActiveSheetIndex: () => number
  /**
   * Switch to ``index``; when ``scroll`` is provided the panel waits for the
   * new sheet's skeleton and lands on the tuple with a smooth animation.
   */
  activateSheet: (index: number, scroll?: XlsxScrollTuple | null) => void
  jumpTo: (loc: XlsxCellLocation) => void
  /**
   * Activate / scroll / pulse at the cell that overlaps the picture's
   * detected-text bbox. When ``bbox`` is absent the picture's top-left anchor
   * cell is used (legacy fallback).
   */
  jumpToImage: (
    sheetIndex: number,
    imageIndex: number,
    bbox?: number[] | number[][] | null,
    charBboxes?: number[][] | null,
  ) => XlsxCellLocation | null
  getEntityRect: (loc: XlsxCellLocation) => DOMRect | null
  /** Current scroll tuple of the active sheet (null if not ready). */
  getScrollTuple: () => XlsxScrollTuple | null
  /** Pixel-exact scroll; ``duration`` ms enables Univer's smooth scroll. */
  applyScroll: (scroll: XlsxScrollTuple, duration?: number) => void
}

type XlsxUniverPreviewProps = {
  datasetId: string
  path: string
  /** 文档上传管理 (file manager, additive): optional bytes-fetch override; omitted keeps fetchLocalDocxArrayBuffer. */
  dataLoader?: (getAbortController?: (controller: AbortController) => void) => Promise<ArrayBuffer>
  rowLimit: number
  errorText: string
  /**
   * True once the entity query settled (success OR error) — the workbook
   *  build bakes entity cell fills, so it must wait for the final list.
   */
  entitiesReady: boolean
  entities: XlsxEntityCell[]
  onActiveSheetChange: (sheetIndex: number) => void
  /** Fired (rAF-coalesced) for every local/user-driven scroll position change. */
  onScrollChange: (scroll: XlsxScrollTuple) => void
  onReadyChange: (ready: boolean) => void
  /** React 19 style callback ref: receives the imperative handle on mount, null on unmount. */
  handleRef: (handle: XlsxPreviewHandle | null) => void
}

const fileNameOf = (path: string) => path.split(/[\\/]/).pop() || path

/** Facade API surface of a live Univer instance. */
type UniverAPIInstance = ReturnType<typeof createUniver>['univerAPI']

const SET_SCROLL_COMMAND_ID = 'sheet.operation.set-scroll'
// Smooth scroll duration (ms) when landing on a position after a sheet
// switch — the only case with a large positional jump.
const SHEET_SWITCH_SCROLL_MS = 200
// Max frames to wait for the new sheet's skeleton after a forced switch.
const SKELETON_WAIT_MAX_FRAMES = 40

const tupleSame = (a: XlsxScrollTuple, b: XlsxScrollTuple): boolean =>
  a.sheetViewStartRow === b.sheetViewStartRow
  && a.sheetViewStartColumn === b.sheetViewStartColumn
  && Math.abs(a.offsetX - b.offsetX) <= 0.1
  && Math.abs(a.offsetY - b.offsetY) <= 0.1

const tupleCloseTo = (a: XlsxScrollTuple, b: XlsxScrollTuple): boolean =>
  a.sheetViewStartRow === b.sheetViewStartRow
  && a.sheetViewStartColumn === b.sheetViewStartColumn
  && Math.abs(a.offsetX - b.offsetX) <= 0.5
  && Math.abs(a.offsetY - b.offsetY) <= 0.5

/** Read the active sheet's current scroll tuple (null until the skeleton is ready). */
const readScrollTuple = (workbook: XlsxWorkbookLike): XlsxScrollTuple | null => {
  const sheet = workbook.getActiveSheet()
  const skeleton = sheet?.getSkeleton()
  if (!sheet || !skeleton)
    return null
  try {
    const off = skeleton.getOffsetRelativeToRowCol(skeleton.scrollX, skeleton.scrollY)
    return {
      sheetViewStartRow: off.row,
      sheetViewStartColumn: off.column,
      offsetX: off.columnOffset,
      offsetY: off.rowOffset,
    }
  }
  catch {
    return null
  }
}

/**
 * One side of the xlsx compare view: a chrome-less Univer workbook whose
 * entity cells carry a baked-in background fill (see applyEntityCellFills).
 * Two instances run independently (original / masked); sheet switching and
 * cell jumps are coordinated by the parent through the imperative handle.
 */
const XlsxUniverPreview = ({
  datasetId,
  path,
  dataLoader,
  rowLimit,
  errorText,
  entitiesReady,
  entities,
  onActiveSheetChange,
  onScrollChange,
  onReadyChange,
  handleRef,
}: XlsxUniverPreviewProps) => {
  const hostRef = useRef<HTMLDivElement>(null)
  const [containerId] = useState(() => `univer-xlsx-${Math.random().toString(36).slice(2)}`)
  const [failed, setFailed] = useState(false)
  const workbookRef = useRef<XlsxWorkbookLike | null>(null)
  // Facade API of the live Univer instance (set-scroll command execution).
  const univerAPIInstanceRef = useRef<UniverAPIInstance | null>(null)
  // Per-sheet floating-image anchor cells, indexed by backend image_index.
  const imageAnchorsRef = useRef<XlsxImageAnchorMap>(new Map())
  // Latest-prop refs so the one-time init effect always reads current values.
  const entitiesRef = useRef(entities)
  entitiesRef.current = entities
  const dataLoaderRef = useRef(dataLoader)
  dataLoaderRef.current = dataLoader
  const sheetChangeCbRef = useRef(onActiveSheetChange)
  sheetChangeCbRef.current = onActiveSheetChange
  const scrollChangeCbRef = useRef(onScrollChange)
  scrollChangeCbRef.current = onScrollChange
  const readyCbRef = useRef(onReadyChange)
  readyCbRef.current = onReadyChange
  // Last scroll tuple observed/reported by the rAF watcher.  Null means
  // "first frame of a fresh workbook" — swallowed (both panels start at 0).
  const lastScrollRef = useRef<XlsxScrollTuple | null>(null)
  // While set, the watcher treats scroll changes as the echo of an
  // externally applied target and must not report them back.  Scoped to a
  // sheet id so pre-switch frames on the old sheet never converge early.
  const externalScrollRef = useRef<{ sheetId: string, scroll: XlsxScrollTuple } | null>(null)
  // Timestamp (ms) until which locally observed scroll changes are treated
  // as the panel's own sidebar-jump animation and must not be reported.
  const suppressScrollUntilRef = useRef(0)
  const { i18n } = useTranslation()

  useEffect(() => {
    // The workbook build bakes entity cell fills into the workbook data, so
    // it must not start before the entity query has settled.
    if (!entitiesReady)
      return
    let disposed = false
    let disposeUniver: (() => void) | null = null
    let controller: AbortController | null = null
    readyCbRef.current(false)
    const name = fileNameOf(path)

    const isCsv = name.toLowerCase().endsWith('.csv')
    const fetchBuffer = dataLoaderRef.current
      ?? ((cb?: (c: AbortController) => void) => fetchLocalDocxArrayBuffer(datasetId, path, cb))
    fetchBuffer((c) => {
      controller = c
    })
      .then(async (buffer) => {
        // openpyxl-style drawing parts must be rewritten before import or
        // univer-file-import's exceljs layer crashes on picture-bearing files.
        // CSV is not a zip archive: skip every XML/zip-backed fixup below.
        let bytes: Uint8Array
        try {
          bytes = isCsv ? new Uint8Array(buffer) : normalizeOpenpyxlDrawings(buffer)
        }
        catch {
          bytes = new Uint8Array(buffer)
        }
        const { workbookData, images } = await importFile(new File([new Uint8Array(bytes)], name))
        if (disposed)
          return
        // Single unzip shared across the three XML-backed fixups below
        // (xlsx only — CSV bytes are not a zip archive).
        const sharedEntries = isCsv ? undefined : unzipSync(bytes)
        if (sharedEntries) {
          // exceljs bugs: overwrites defaultRowHeight AND leaves row heights in pt.
          fixRowHeightUnits(workbookData, bytes, sharedEntries)
          // exceljs bug: 列宽用 charWidth * 7.5 近似公式,与 OOXML 官方公式有
          // 线性偏差;默认列宽还写死 73px 而不读 <sheetFormatPr>。重算列宽。
          fixColumnWidthUnits(workbookData, bytes, sharedEntries)
        }
        // univer-file-import 的 convertRichText 产出 p={ dataStream, textRuns }
        // 但 Univer 期望 p={ body: { dataStream+'\r\n', textRuns, paragraphs, ... } }
        // 缺 body 层导致 Univer 读不到 textRuns,回退到单元格级样式,丢失 per-run 字体。
        fixRichTextBodyFormat(workbookData)
        // openpyxl drops formula cached results; univer-file-import then
        // puts the formula descriptor object into v ("[object Object]").
        // Strip it so Univer's WHEN_EMPTY mode recalculates on load.
        fixFormulaObjectValues(workbookData)
        clampWorkbookRows(workbookData, rowLimit)
        // Bake entity highlights into cell backgrounds BEFORE workbook
        // creation: entity cells get the type colour as their real cell
        // fill (merged with existing styles), on both compare panels.
        applyEntityCellFills(workbookData, entitiesRef.current)
        // univer-file-import 用写死的 73px 列宽 / 24px 行高把锚点小数换算成
        // 像素,与实际导入网格不一致,会导致浮动图片位置偏移、双锚点图片尺寸
        // 偏差。依据 xlsx 原始 EMU 锚点 + 实际网格几何重算图片 position/size。
        if (sharedEntries)
          fixFloatingImageAnchors(images ?? [], workbookData, bytes, sharedEntries)
        const language = i18n.language
        const isZh = language?.toLowerCase().startsWith('zh')
        // 快照 SHEET_DRAWING_PLUGIN 的 flat 数据 —— reshapeSheetDrawingResource
        // 会就地改写 resource.data 为 subUnits map 形状，导致之后
        // extractImageAnchors 读不到 drawings/ drawingsOrder 而返回空表，
        // 侧边栏点击图片实体时就拿不到锚点、没有脉冲和连线。
        const drawingResource = workbookData.resources?.find(r => r.name === 'SHEET_DRAWING_PLUGIN')
        const drawingRawData = drawingResource?.data
        // 把 univer-file-import 的 SHEET_DRAWING_PLUGIN resource 从 flat
        // { drawings, drawingsOrder } 形状重写成 drawing preset 的 onLoad
        // 期望的 subUnits map 形状,否则 preset 加载时 initializeNotification
        // 会抛 Object.keys(undefined) 错误。
        if (workbookData.id)
          reshapeSheetDrawingResource(workbookData.resources, workbookData.id)
        const { univerAPI } = createUniver({
          locale: isZh ? LocaleType.ZH_CN : LocaleType.EN_US,
          locales: {
            [LocaleType.ZH_CN]: { ...UniverPresetSheetsCoreZhCN, ...UniverPresetSheetsDrawingZhCN },
            [LocaleType.EN_US]: { ...UniverPresetSheetsCoreEnUS, ...UniverPresetSheetsDrawingEnUS },
          },
          presets: [
            UniverSheetsCorePreset({
              container: containerId,
              header: false,
              toolbar: false,
              contextMenu: false,
              formulaBar: false,
            }),
            UniverSheetsDrawingPreset({}),
          ],
        })
        univerAPIInstanceRef.current = univerAPI
        univerAPI.createWorkbook(workbookData)
        // univer-file-import 把浮动图片放进 SHEET_DRAWING_PLUGIN resource,但该
        // resource 的 onLoad 只把数据注册到 SheetDrawingService,渲染层不会据此
        // 画图。必须通过 facade API (newOverGridImage + insertImages) 重新插入,
        // 才会走 skeleton→transform→DrawingManagerService 的完整渲染流程,图片才显示。
        await addImagesToWorkbook(univerAPI, images ?? [])
        if (disposed) {
          if (workbookData.id)
            univerAPI.disposeUnit(workbookData.id)
          return
        }
        const workbook = univerAPI.getActiveWorkbook() as unknown as XlsxWorkbookLike
        workbookRef.current = workbook
        imageAnchorsRef.current = extractImageAnchors(
          workbookData as ImportedWorkbookWithResources,
          workbook,
          drawingRawData,
        )

        // Report user-driven (and programmatic) sheet tab changes so the
        // parent can force the other panel onto the same sheet.
        const disposable = univerAPI.addEvent(
          univerAPI.Event.ActiveSheetChanged,
          (params: { activeSheet?: { getSheetId?: () => string } }) => {
            const id = params.activeSheet?.getSheetId?.()
            if (id != null) {
              const idx = getSheetIndex(workbook, id)
              sheetChangeCbRef.current(idx)
            }
          },
        )

        // Per-frame scroll watcher.  Univer scrolls its canvas internally
        // (no DOM scroll event), so positions are polled: local/user-driven
        // changes are reported to the parent, echoes of externally applied
        // scroll — and the brief jump animation from sidebar clicks — are
        // suppressed so no feedback ping-pong occurs.
        let scrollRaf = 0
        const watchScroll = () => {
          scrollRaf = requestAnimationFrame(watchScroll)
          const wb = workbookRef.current
          if (!wb)
            return
          const cur = readScrollTuple(wb)
          if (!cur)
            return
          if (performance.now() < suppressScrollUntilRef.current) {
            lastScrollRef.current = cur
            externalScrollRef.current = null
            return
          }
          const ext = externalScrollRef.current
          if (ext) {
            if (wb.getActiveSheet().getSheetId() === ext.sheetId) {
              lastScrollRef.current = cur
              if (tupleCloseTo(cur, ext.scroll))
                externalScrollRef.current = null
            }
            return
          }
          const last = lastScrollRef.current
          if (!last) {
            // First frame of a fresh workbook — swallow; both panels open
            // at their saved (0,0) position.
            lastScrollRef.current = cur
          }
          else if (!tupleSame(last, cur)) {
            lastScrollRef.current = cur
            scrollChangeCbRef.current(cur)
          }
        }
        scrollRaf = requestAnimationFrame(watchScroll)

        const unitId = workbookData.id
        disposeUniver = () => {
          cancelAnimationFrame(scrollRaf)
          disposable.dispose()
          if (unitId != null)
            univerAPI.disposeUnit(unitId)
        }
        readyCbRef.current(true)
      })
      .catch(() => {
        if (!disposed && !(controller?.signal.aborted ?? false))
          setFailed(true)
      })

    return () => {
      disposed = true
      controller?.abort()
      readyCbRef.current(false)
      workbookRef.current = null
      univerAPIInstanceRef.current = null
      imageAnchorsRef.current = new Map()
      lastScrollRef.current = null
      externalScrollRef.current = null
      suppressScrollUntilRef.current = 0
      disposeUniver?.()
      document.getElementById(containerId)?.replaceChildren()
    }
    // rowLimit intentionally included: a changed setting rebuilds the
    // workbook with the new truncation; locale switches rebuild too.
    // entitiesReady gates the build (fills need the final entity list).
  }, [datasetId, path, rowLimit, i18n.language, containerId, entitiesReady])

  // Stable imperative handle (refs always read the live workbook).
  const handle = useMemo<XlsxPreviewHandle>(() => {
    // The panel's own jump (sidebar entity click) animates the view for
    // ~200ms on BOTH panels independently; suppress reporting that window.
    const armJumpSuppress = () => {
      suppressScrollUntilRef.current = performance.now() + 300
    }
    const applyScrollLocal = (scroll: XlsxScrollTuple, duration?: number) => {
      const workbook = workbookRef.current
      const api = univerAPIInstanceRef.current
      const sheet = workbook?.getActiveSheet()
      if (!workbook || !api || !sheet)
        return
      const targetSheetId = sheet.getSheetId()
      // Arm echo suppression scoped to the sheet the command targets.
      externalScrollRef.current = { sheetId: targetSheetId, scroll }
      lastScrollRef.current = scroll
      // Sheet-level services (e.g. SheetScrollManagerService) are only
      // registered after the sheet's skeleton is built. Guard against the
      // timing window where the panel reports "ready" but the active sheet's
      // skeleton hasn't finished wiring its redi services.
      const execute = () => {
        const wb = workbookRef.current
        const active = wb?.getActiveSheet()
        if (active?.getSheetId() !== targetSheetId)
          return
        void api.executeCommand(SET_SCROLL_COMMAND_ID, {
          unitId: wb!.getId(),
          sheetId: targetSheetId,
          sheetViewStartRow: scroll.sheetViewStartRow,
          sheetViewStartColumn: scroll.sheetViewStartColumn,
          offsetX: scroll.offsetX,
          offsetY: scroll.offsetY,
          duration,
        }).catch(() => {
          // Swallow redi DI / command errors so a late-failing scroll sync
          // never surfaces as an unhandled rejection.
        })
      }
      if (sheet.getSkeleton()) {
        execute()
      }
      else {
        let frames = 0
        const tryApply = () => {
          frames++
          const wb = workbookRef.current
          const active = wb?.getActiveSheet()
          const ready = active?.getSheetId() === targetSheetId && !!active?.getSkeleton()
          if (ready || frames > SKELETON_WAIT_MAX_FRAMES)
            execute()
          else
            requestAnimationFrame(tryApply)
        }
        requestAnimationFrame(tryApply)
      }
    }
    return {
      getActiveSheetIndex: () => {
        const workbook = workbookRef.current
        if (!workbook)
          return 0
        return getSheetIndex(workbook, workbook.getActiveSheet().getSheetId())
      },
      activateSheet: (index, scroll) => {
        const workbook = workbookRef.current
        const sheet = workbook?.getSheets()[index]
        if (!workbook || !sheet)
          return
        if (workbook.getActiveSheet().getSheetId() === sheet.getSheetId()) {
          if (scroll)
            applyScrollLocal(scroll, SHEET_SWITCH_SCROLL_MS)
          return
        }
        if (scroll) {
        // Arm up-front: frames emitted while the switch animation runs
        // (including old-sheet frames) must never be reported back.
          externalScrollRef.current = { sheetId: sheet.getSheetId(), scroll }
          lastScrollRef.current = scroll
        }
        workbook.setActiveSheet(sheet)
        if (scroll) {
        // Wait for the new sheet's skeleton, then land on the tuple with
        // a smooth animation. Bounded fallback keeps state unstuck.
          let frames = 0
          const tryApply = () => {
            frames++
            const wb = workbookRef.current
            const active = wb?.getActiveSheet()
            const ready = active?.getSheetId() === sheet.getSheetId() && !!active?.getSkeleton()
            if (ready || frames > SKELETON_WAIT_MAX_FRAMES)
              applyScrollLocal(scroll, SHEET_SWITCH_SCROLL_MS)
            else
              requestAnimationFrame(tryApply)
          }
          requestAnimationFrame(tryApply)
        }
      },
      jumpTo: (loc) => {
        const host = hostRef.current
        const workbook = workbookRef.current
        if (host && workbook) {
          armJumpSuppress()
          pulseXlsxCell(host, workbook, loc)
        }
      },
      jumpToImage: (sheetIndex, imageIndex, bbox, charBboxes) => {
        const host = hostRef.current
        const workbook = workbookRef.current
        const anchor = imageAnchorsRef.current.get(sheetIndex)?.[imageIndex]
        if (!host || !workbook || !anchor)
          return null
        // Resolve the target point (normalised 0–1000 within the picture).
        // Prefer per-character boxes (OCR): their centre lands exactly on the
        // detected text rather than the middle of the whole OCR row, which
        // matters when the row sits off-centre inside a wide picture. Fall
        // back to the whole-row bbox (Qwen2-VL flat box or OCR row polygon).
        let cx = -1
        let cy = -1
        if (Array.isArray(charBboxes) && charBboxes.length > 0) {
          let sx = 0
          let sy = 0
          let n = 0
          for (const cb of charBboxes) {
            if (Array.isArray(cb) && cb.length === 4 && typeof cb[0] === 'number') {
              sx += (cb[0] + cb[2]) / 2
              sy += (cb[1] + cb[3]) / 2
              n++
            }
          }
          if (n > 0) {
            cx = sx / n
            cy = sy / n
          }
        }
        if (cx < 0 && bbox) {
          if (Array.isArray(bbox) && bbox.length === 4 && typeof bbox[0] === 'number') {
            // Flat [x1, y1, x2, y2] (Qwen2-VL).
            cx = (bbox[0] + bbox[2]) / 2
            cy = (bbox[1] + bbox[3]) / 2
          }
          else if (Array.isArray(bbox) && bbox.length > 0 && Array.isArray(bbox[0])) {
            // Four-point polygon [[x, y] × 4] (PP-OCR row) — centroid.
            let sx = 0
            let sy = 0
            let n = 0
            for (const p of bbox) {
              if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number') {
                sx += p[0]
                sy += p[1]
                n++
              }
            }
            if (n > 0) {
              cx = sx / n
              cy = sy / n
            }
          }
        }
        let row = anchor.row
        let col = anchor.col
        if (cx >= 0 && cy >= 0) {
          const sheet = workbook.getSheets()[sheetIndex]
          // Activate the target sheet first so getCellRect() works (it throws
          // for inactive sheets). pulseXlsxCell would activate it anyway, but
          // we need it ready for the pixel mapping below.
          if (sheet && workbook.getActiveSheet()?.getSheetId() !== sheet.getSheetId())
            workbook.setActiveSheet(sheet)
          let mapped = false
          if (sheet) {
            try {
              const fromRect = sheet.getRange(anchor.row, anchor.col).getCellRect()
              const toRect = sheet.getRange(anchor.toRow, anchor.toCol).getCellRect()
              const imgLeft = fromRect.x + anchor.colOffset
              const imgTop = fromRect.y + anchor.rowOffset
              const imgRight = toRect.x + anchor.toColOffset
              const imgBottom = toRect.y + anchor.toRowOffset
              const imgW = imgRight - imgLeft
              const imgH = imgBottom - imgTop
              if (imgW > 0 && imgH > 0) {
                const bx = imgLeft + (cx / 1000) * imgW
                const by = imgTop + (cy / 1000) * imgH
                for (let c = anchor.col; c <= anchor.toCol; c++) {
                  const r = sheet.getRange(anchor.row, c).getCellRect()
                  if (bx >= r.x && bx < r.x + r.width) {
                    col = c
                    break
                  }
                }
                for (let r2 = anchor.row; r2 <= anchor.toRow; r2++) {
                  const r = sheet.getRange(r2, anchor.col).getCellRect()
                  if (by >= r.y && by < r.y + r.height) {
                    row = r2
                    break
                  }
                }
                mapped = true
              }
            }
            catch {
              // getCellRect unavailable — fall through to index interpolation.
            }
          }
          if (!mapped) {
            const spanCol = anchor.toCol - anchor.col
            const spanRow = anchor.toRow - anchor.row
            col = anchor.col + Math.round((cx / 1000) * spanCol)
            row = anchor.row + Math.round((cy / 1000) * spanRow)
          }
        }
        const loc: XlsxCellLocation = {
          sheet_index: sheetIndex,
          row,
          col,
        }
        armJumpSuppress()
        pulseXlsxCell(host, workbook, loc)
        return loc
      },
      getEntityRect: (loc) => {
        const host = hostRef.current
        const workbook = workbookRef.current
        return host && workbook ? getCellRectInHost(host, workbook, loc) : null
      },
      getScrollTuple: () => {
        const workbook = workbookRef.current
        return workbook ? readScrollTuple(workbook) : null
      },
      applyScroll: applyScrollLocal,
    }
  }, [])

  useEffect(() => {
    handleRef(handle)
    return () => handleRef(null)
  }, [handle, handleRef])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  return (
    <div ref={hostRef} className="relative h-full w-full overflow-hidden">
      <div id={containerId} className="absolute inset-0" />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Connecting line between the two panels (rAF-driven: Univer scrolls its
// canvas internally, there is no DOM scroll event to subscribe to)
// ---------------------------------------------------------------------------

type XlsxJumpTarget = XlsxCellLocation & { uid: string }

const XlsxConnectionOverlay: FC<{
  wrapperRef: RefObject<HTMLDivElement | null>
  leftPanelRef: RefObject<HTMLDivElement | null>
  rightPanelRef: RefObject<HTMLDivElement | null>
  leftHandle: RefObject<XlsxPreviewHandle | null>
  rightHandle: RefObject<XlsxPreviewHandle | null>
  jumpTarget: XlsxJumpTarget | null
  jumpNonce: number
  colorMap: Map<string, string>
}> = ({ wrapperRef, leftPanelRef, rightPanelRef, leftHandle, rightHandle, jumpTarget, jumpNonce, colorMap }) => {
  const svgRef = useRef<SVGSVGElement>(null)
  const lineRef = useRef<SVGPathElement>(null)
  const visibleRef = useRef(false)

  // Show for the same 2.5s window as the jump pulse.
  useEffect(() => {
    if (jumpNonce === 0)
      return
    visibleRef.current = true
    const line = lineRef.current
    line?.setAttribute('visibility', 'visible')
    const timer = window.setTimeout(() => {
      visibleRef.current = false
      line?.setAttribute('visibility', 'hidden')
    }, 2500)
    return () => window.clearTimeout(timer)
  }, [jumpNonce])

  useEffect(() => {
    let raf = 0
    const draw = () => {
      const wrapper = wrapperRef.current
      const svg = svgRef.current
      const line = lineRef.current
      raf = 0
      if (!wrapper || !svg || !line || !jumpTarget || !visibleRef.current) {
        line?.setAttribute('visibility', 'hidden')
        return
      }
      // Resolve the entity cell in one panel.  Univer only renders the
      // active sheet's skeleton, so a null rect (different sheet / row
      // past the render limit) hides the line.
      const resolve = (
        panel: RefObject<HTMLDivElement | null>,
        handle: RefObject<XlsxPreviewHandle | null>,
      ): { x: number, y: number } | null => {
        const panelEl = panel.current
        const rect = handle.current?.getEntityRect(jumpTarget)
        if (!panelEl || !rect)
          return null
        const wrapRect = wrapper.getBoundingClientRect()
        const view = panelEl.getBoundingClientRect()
        const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
        const localCenterX = rect.left + rect.width / 2
        const localCenterY = rect.top + rect.height / 2
        return {
          x: clamp(view.left + localCenterX, view.left, view.right) - wrapRect.left,
          y: clamp(view.top + localCenterY, view.top, view.bottom) - wrapRect.top,
        }
      }
      const p1 = resolve(leftPanelRef, leftHandle)
      const p2 = resolve(rightPanelRef, rightHandle)
      if (!p1 || !p2) {
        line.setAttribute('visibility', 'hidden')
        return
      }
      const wrapRect = wrapper.getBoundingClientRect()
      svg.setAttribute('width', String(wrapRect.width))
      svg.setAttribute('height', String(wrapRect.height))
      // Same horizontal S-curve as the docx overlay.
      const dx = Math.max(60, Math.abs(p2.x - p1.x) * 0.65)
      const level = Math.abs(p2.y - p1.y) < 8
      const bow = level ? Math.min(32, Math.abs(p2.x - p1.x) * 0.07) : 0
      const d = `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y - bow}, ${p2.x - dx} ${p2.y - bow}, ${p2.x} ${p2.y}`
      line.setAttribute('d', d)
      line.setAttribute('stroke', colorMap.get(jumpTarget.uid) ?? '#295eff')
      line.setAttribute('visibility', 'visible')
    }
    const schedule = () => {
      if (!raf) {
        raf = requestAnimationFrame(function loop() {
          draw()
          if (visibleRef.current)
            raf = requestAnimationFrame(loop)
          else
            raf = 0
        })
      }
    }
    schedule()
    return () => cancelAnimationFrame(raf)
  }, [wrapperRef, leftPanelRef, rightPanelRef, leftHandle, rightHandle, jumpTarget, jumpNonce, colorMap])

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

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

type XlsxFileCompareProps = {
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
}

/** localStorage key for the linked-scrolling toggle (shared with docx compare). */
const SCROLL_SYNC_STORAGE_KEY = 'doc-masking-compare-scroll-sync'

const XlsxFileCompare: FC<XlsxFileCompareProps> = ({
  datasetId,
  filePath,
  taskFileId: requestedTaskFileId = null,
  onBack,
  detectionOnly = false,
  entities: externalEntities,
  entitiesLoading: externalEntitiesLoading = false,
  dataLoader,
}) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(true)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  const [showSidebar, setShowSidebar] = useState(true)
  const [jumpTarget, setJumpTarget] = useState<XlsxJumpTarget | null>(null)
  const [jumpNonce, setJumpNonce] = useState(0)
  const [leftReady, setLeftReady] = useState(false)
  const [rightReady, setRightReady] = useState(false)
  // Per-sheet browser render limit (settings → Excel 分段策略).
  const [rowLimit, setRowLimit] = useState<number | null>(null)
  // Linked scrolling of the two panels, on by default; same preference key
  // as the docx compare page so the choice carries across both file kinds.
  const [scrollSync, setScrollSync] = useState<boolean>(() => {
    if (typeof window !== 'undefined')
      return localStorage.getItem(SCROLL_SYNC_STORAGE_KEY) !== '0'
    return true
  })

  const leftHandleRef = useRef<XlsxPreviewHandle | null>(null)
  const rightHandleRef = useRef<XlsxPreviewHandle | null>(null)
  const leftPanelRef = useRef<HTMLDivElement | null>(null)
  const rightPanelRef = useRef<HTMLDivElement | null>(null)
  // Re-entrancy guard for forced left/right sheet-tab synchronisation.
  const syncingSheetRef = useRef(false)
  // True during a sheet-switch settle window: per-frame scroll reports are
  // replaced by the tuple carried with activateSheet (avoids mid-switch
  // frame echoes); released on a bounded timeout so state cannot stick.
  const sheetSwitchingRef = useRef(false)

  useEffect(() => {
    fetchXlsxRowRenderLimit().then(setRowLimit).catch(() => setRowLimit(5000))
  }, [])

  const toggleScrollSync = useCallback(() => {
    setScrollSync((prev) => {
      const next = !prev
      localStorage.setItem(SCROLL_SYNC_STORAGE_KEY, next ? '1' : '0')
      return next
    })
  }, [])

  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['doc-masking-file-entities-xlsx', datasetId, taskFileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, taskFileId as string),
    // Detection-only mode takes entities from props — no doc-masking query.
    enabled: !!taskFileId && !detectionOnly,
  })

  const queriedEntities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    // CSV entities carry {row, col} without sheet_index — the imported csv
    // workbook is single-sheet, so they always land on sheet 0.
    const isCsv = fileNameOf(filePath).toLowerCase().endsWith('.csv')
    const text: UnifiedEntity[] = (entitiesData.text_entities ?? [])
      .map((raw, i) => {
        const e = raw as unknown as XlsxTextEntityWire
        const loc = e.location
        return {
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
          sheetIndex: loc?.sheet_index ?? (isCsv ? 0 : undefined),
          sheetRow: loc?.row,
          sheetCol: loc?.col,
        }
      })
      .filter(e => e.sheetIndex != null && e.sheetRow != null && e.sheetCol != null)
    const image: UnifiedEntity[] = (entitiesData.image_entities ?? [])
      .map((raw, i) => {
        const e = raw as unknown as XlsxImageEntityWire
        return {
          key: `i-${i}`,
          entity_text: e.entity_text,
          entity_type: e.entity_type,
          code: e.code,
          prob: e.prob,
          source: e.source,
          kind: 'image' as const,
          image_index: e.image_index,
          image_bbox: e.image_bbox,
          image_char_bboxes: e.image_char_bboxes,
          sheetIndex: e.sheet_index,
        }
      })
    return [...text, ...image]
  }, [entitiesData, filePath])

  // Effective entity list: injected (detectionOnly) or queried (doc-masking).
  const entities = detectionOnly ? (externalEntities ?? []) : queriedEntities
  const effectiveEntitiesLoading = detectionOnly ? externalEntitiesLoading : entitiesLoading

  // Entity cell fills — identical on both panels: masking rewrites cell
  // values in place, so every entity keeps the same sheet/row/col.  The
  // fill is the type colour blended with white (solid pastel hex — Univer
  // cell backgrounds take no alpha).
  const entityCells = useMemo<XlsxEntityCell[]>(() => entities
    .filter(e => e.kind === 'text' && e.sheetIndex != null)
    .map((e) => {
      const config = resolveEntityConfig(e.code, e.entity_type)
      const color = typeof config.style.color === 'string' ? config.style.color : '#295eff'
      return {
        uid: e.key,
        sheetIndex: e.sheetIndex!,
        row: e.sheetRow!,
        col: e.sheetCol!,
        color,
        fill: blendWithWhite(color, 0.16),
      }
    }), [entities])

  // True once the entity list is final (query settled, or the injected list
  // finished loading in detectionOnly) — the panel builds the workbook with
  // baked-in fills, so it waits for this.
  const entitiesReady = detectionOnly
    ? !externalEntitiesLoading
    : (!taskFileId || !entitiesLoading)

  const entityColorMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const ent of entityCells)
      map.set(ent.uid, ent.color)
    return map
  }, [entityCells])

  // Force the other panel onto the same sheet tab (multisheet workbooks),
  // carrying the source panel's scroll tuple on the new sheet so the other
  // panel lands on the identical row/column after the switch.
  const handleSheetChange = useCallback((panel: 'left' | 'right', index: number) => {
    if (syncingSheetRef.current)
      return
    const sourceHandle = panel === 'left' ? leftHandleRef.current : rightHandleRef.current
    const other = panel === 'left' ? rightHandleRef.current : leftHandleRef.current
    const sourceScroll = sourceHandle?.getScrollTuple() ?? null
    if (!other || other.getActiveSheetIndex() === index)
      return
    syncingSheetRef.current = true
    sheetSwitchingRef.current = true
    other.activateSheet(index, sourceScroll)
    // Both Univer instances emit their ActiveSheetChanged asynchronously;
    // a short window swallows the echo regardless of which arrives first.
    window.setTimeout(() => {
      syncingSheetRef.current = false
    }, 120)
    // Release the per-frame blackout once the 200ms landing animation has
    // finished, then catch up to the source's final position in case the
    // user kept scrolling during the switch.
    window.setTimeout(() => {
      sheetSwitchingRef.current = false
      if (scrollSync) {
        const src = panel === 'left' ? leftHandleRef.current : rightHandleRef.current
        const scroll = src?.getScrollTuple()
        if (scroll)
          other.applyScroll(scroll)
      }
    }, 350)
  }, [scrollSync])

  // Forward one panel's user-driven scroll position to the other. The
  // receiving panel suppresses its own echo while it converges.
  const handleScrollChange = useCallback((panel: 'left' | 'right', scroll: XlsxScrollTuple) => {
    if (!scrollSync || sheetSwitchingRef.current)
      return
    const other = panel === 'left' ? rightHandleRef.current : leftHandleRef.current
    other?.applyScroll(scroll)
  }, [scrollSync])

  // Re-align immediately after linking is switched on / both panels ready.
  useEffect(() => {
    if (!scrollSync || !leftReady || !rightReady)
      return
    const scroll = leftHandleRef.current?.getScrollTuple()
    if (scroll)
      rightHandleRef.current?.applyScroll(scroll)
  }, [scrollSync, leftReady, rightReady])

  const handleEntityClick = useCallback((ent: UnifiedEntity) => {
    if (ent.kind === 'text' && ent.sheetIndex != null && ent.sheetRow != null && ent.sheetCol != null) {
      const loc: XlsxCellLocation = {
        sheet_index: ent.sheetIndex,
        row: ent.sheetRow,
        col: ent.sheetCol,
      }
      leftHandleRef.current?.jumpTo(loc)
      rightHandleRef.current?.jumpTo(loc)
      setJumpTarget({ uid: ent.key, ...loc })
      setJumpNonce(n => n + 1)
    }
    else if (ent.kind === 'image' && ent.sheetIndex != null && ent.image_index != null) {
      // Floating pictures keep identical anchors on both sides (masking
      // edits the image in place), so jump to the same anchor cell and
      // show the pulse / connecting line just like text entities.
      const sheetIndex = ent.sheetIndex
      const imageIndex = ent.image_index
      const bbox = ent.image_bbox
      const charBboxes = ent.image_char_bboxes
      let anchor: XlsxCellLocation | null | undefined
      anchor = leftHandleRef.current?.jumpToImage(sheetIndex, imageIndex, bbox, charBboxes)
      if (anchor)
        rightHandleRef.current?.jumpToImage(sheetIndex, imageIndex, bbox, charBboxes)
      else
        anchor = rightHandleRef.current?.jumpToImage(sheetIndex, imageIndex, bbox, charBboxes)
      if (anchor) {
        setJumpTarget({ uid: ent.key, ...anchor })
        setJumpNonce(n => n + 1)
      }
      else {
        // Drawings unavailable (unsupported image source / not imported):
        // fall back to simply switching to the owning worksheet.
        leftHandleRef.current?.activateSheet(sheetIndex)
        rightHandleRef.current?.activateSheet(sheetIndex)
      }
    }
  }, [])

  // Look up the latest masked output for this original file (same endpoint
  // as the docx compare page).  Detection-only mode has no masked output.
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

  // ---- Resizable divider (copied from the docx compare page, same key so
  // the user's preferred split carries across both file kinds) ----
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
      const delta = e.clientX - startXRef.current
      const deltaPercent = delta / containerRef.current.offsetWidth * 100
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
  const originalName = fileNameOf(filePath)
  const maskedName = maskedPath ? fileNameOf(maskedPath) : ''

  const setLeftRef = useCallback((node: XlsxPreviewHandle | null) => {
    leftHandleRef.current = node
  }, [])
  const setRightRef = useCallback((node: XlsxPreviewHandle | null) => {
    rightHandleRef.current = node
  }, [])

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
            <span className="i-ri-file-excel-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          <div className="flex shrink-0 items-center">
            {/* Linked-scroll status switch — same StatusDot + state text +
                Switch pattern as the docx compare page. */}
            {!loadingMasked && !maskedNotFound && maskedPath && (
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
                className="flex h-8 shrink-0 cursor-pointer items-center rounded-lg border-[0.5px] border-components-button-secondary-border bg-components-button-secondary-bg p-2 shadow-xs shadow-shadow-shadow-3 backdrop-blur-[5px] hover:border-components-button-secondary-border-hover hover:bg-components-button-secondary-bg-hover"
              >
                {showSidebar
                  ? <span className="i-ri-layout-left-2-line size-4 text-components-button-secondary-text" />
                  : <span className="i-ri-layout-right-2-line size-4 text-components-button-secondary-text" />}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Previews + entity sidebar */}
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
              <span className="i-ri-file-excel-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {detectionOnly
                  ? originalName
                  : t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              {!rowLimit && <Loading type="area" />}
              {rowLimit && (
                <div ref={leftPanelRef} className="absolute inset-0">
                  {!leftReady && <Loading type="area" />}
                  <XlsxUniverPreview
                    handleRef={setLeftRef}
                    datasetId={datasetId}
                    path={filePath}
                    dataLoader={dataLoader}
                    rowLimit={rowLimit}
                    errorText={loadErrorText}
                    entitiesReady={entitiesReady}
                    entities={entityCells}
                    onActiveSheetChange={idx => handleSheetChange('left', idx)}
                    onScrollChange={scroll => handleScrollChange('left', scroll)}
                    onReadyChange={setLeftReady}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Divider, masked panel and connecting line exist only in the
              compare mode; detection-only shows the original panel alone. */}
          {!detectionOnly && (
            <>
              {/* Resizable divider */}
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
                  <span className="i-ri-file-excel-line size-4 shrink-0 text-text-tertiary" />
                  <span className="truncate system-sm-semibold text-text-secondary" title={maskedName}>
                    {t('docMasking.maskedFileLabel', { ns: 'datasetDocuments', name: maskedName || '-' })}
                  </span>
                </div>
                <div className="relative min-h-0 grow">
                  {(loadingMasked || !rowLimit) && <Loading type="area" />}
                  {!loadingMasked && maskedNotFound && (
                    <div className="flex h-full items-center justify-center p-4 system-sm-regular text-text-tertiary">
                      {notFoundText}
                    </div>
                  )}
                  {!loadingMasked && !maskedNotFound && maskedPath && rowLimit && (
                    <div ref={rightPanelRef} className="absolute inset-0">
                      {!rightReady && <Loading type="area" />}
                      <XlsxUniverPreview
                        handleRef={setRightRef}
                        datasetId={datasetId}
                        path={maskedPath}
                        rowLimit={rowLimit}
                        errorText={loadErrorText}
                        entitiesReady={entitiesReady}
                        entities={entityCells}
                        onActiveSheetChange={idx => handleSheetChange('right', idx)}
                        onScrollChange={scroll => handleScrollChange('right', scroll)}
                        onReadyChange={setRightReady}
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Connecting line between the selected entity's cells */}
              <XlsxConnectionOverlay
                wrapperRef={containerRef}
                leftPanelRef={leftPanelRef}
                rightPanelRef={rightPanelRef}
                leftHandle={leftHandleRef}
                rightHandle={rightHandleRef}
                jumpTarget={jumpTarget}
                jumpNonce={jumpNonce}
                colorMap={entityColorMap}
              />
            </>
          )}
        </div>

        {/* Right: detected sensitive-type sidebar (shared with docx compare).
            Detection-only mode always offers it (entities come from the
            offline detection results via props). */}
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

export default XlsxFileCompare
