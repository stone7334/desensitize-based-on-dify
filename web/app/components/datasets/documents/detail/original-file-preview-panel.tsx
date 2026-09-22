'use client'
import type { FC } from 'react'
import type { RawImportedImage, XlsxWorkbookLike } from '@/app/components/datasets/doc-masking/components/xlsx-highlight'
import { LocaleType } from '@univerjs/core'
import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core'
import UniverPresetSheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'
import UniverPresetSheetsCoreZhCN from '@univerjs/preset-sheets-core/locales/zh-CN'
import { createUniver } from '@univerjs/presets'
import { renderAsync } from 'docx-preview'
import { noop } from 'es-toolkit/function'
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { importFile } from 'univer-file-import'
import { PdfHighlighter, PdfLoader } from '@/app/components/base/file-uploader/pdf-highlighter-adapter'
import Loading from '@/app/components/base/loading'
import { buildSheetIndexMap, createImageOverlay, fixRowHeightUnits, getSheetIndex } from '@/app/components/datasets/doc-masking/components/xlsx-highlight'
import { fetchDocumentDownloadUrl } from '@/service/datasets'
import '@univerjs/preset-sheets-core/lib/index.css'

type OriginalFilePreviewPanelProps = {
  datasetId: string
  documentId: string
  /** Display-only document name (legacy .doc uploads keep their original name). */
  fileName: string
  /** Real stored format of the upload file (e.g. 'pdf' | 'docx'), decides the renderer. */
  extension: string
  onClose: () => void
}

type PreviewKind = 'pdf' | 'docx' | 'txt' | 'excel'

type PanelState = {
  fileUrl: string
  loading: boolean
  failed: boolean
}

const getPreviewKind = (extension: string): PreviewKind | null => {
  const ext = extension?.toLowerCase()
  if (ext === 'pdf')
    return 'pdf'
  if (ext === 'docx')
    return 'docx'
  if (ext === 'txt')
    return 'txt'
  if (ext === 'xls' || ext === 'xlsx')
    return 'excel'
  return null
}

/** Renders a .docx file into a scrollable container via docx-preview. */
const DocxPreview: FC<{ url: string, errorText: string }> = ({ url, errorText }) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const container = containerRef.current
    if (!container)
      return
    const controller = new AbortController()
    fetch(url, { signal: controller.signal })
      .then(res => res.arrayBuffer())
      .then(buffer => renderAsync(buffer, container, undefined, { inWrapper: true }))
      .catch(() => {
        // aborted requests reject too; only surface genuine failures
        if (!controller.signal.aborted)
          setFailed(true)
      })
    return () => {
      controller.abort()
      container.innerHTML = ''
    }
  }, [url])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  return <div ref={containerRef} className="h-full w-full overflow-auto px-4 py-3" />
}

/** Renders a plain-text file into a scrollable pre container. */
const TxtPreview: FC<{ url: string, errorText: string }> = ({ url, errorText }) => {
  const [content, setContent] = useState('')
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetch(url, { signal: controller.signal })
      .then(res => res.arrayBuffer())
      .then((buffer) => {
        // Files saved as GBK/ANSI (common on Windows zh-CN) fail strict UTF-8
        // decoding; fall back to gb18030 (superset of GBK) in that case.
        try {
          setContent(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
          setFailed(false)
        }
        catch {
          setContent(new TextDecoder('gb18030').decode(buffer))
          setFailed(false)
        }
      })
      .catch(() => {
        // aborted requests reject too; only surface genuine failures
        if (!controller.signal.aborted)
          setFailed(true)
      })
    return () => {
      controller.abort()
    }
  }, [url])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  return (
    <div className="h-full w-full overflow-auto px-4 py-3">
      <pre className="font-mono system-sm-regular leading-relaxed break-all whitespace-pre-wrap text-text-primary">{content}</pre>
    </div>
  )
}

/**
 * Renders an xls/xlsx file in an Excel-like Univer spreadsheet grid (row/column headers,
 * grid lines, sheet tabs). The original file is fetched from the signed download URL and
 * parsed client-side into Univer workbook data (univer-file-import); Univer runs in a
 * stripped-down chrome-less configuration for preview purposes.
 */
const ExcelPreview: FC<{ url: string, fileName: string, errorText: string }> = ({ url, fileName, errorText }) => {
  const [containerId] = useState(() => `univer-preview-${Math.random().toString(36).slice(2)}`)
  const [failed, setFailed] = useState(false)
  const { i18n } = useTranslation()
  const language = i18n.language

  useEffect(() => {
    let disposed = false
    let disposeUniver: (() => void) | null = null
    const controller = new AbortController()
    fetch(url, { signal: controller.signal })
      .then(res => res.arrayBuffer())
      .then(async (buffer) => {
        if (disposed)
          return
        const { workbookData, images } = await importFile(new File([buffer], fileName))
        if (disposed)
          return
        // exceljs bugs: overwrites defaultRowHeight AND leaves row heights in pt.
        fixRowHeightUnits(workbookData, new Uint8Array(buffer))
        const isZh = language?.toLowerCase().startsWith('zh')
        const { univerAPI } = createUniver({
          locale: isZh ? LocaleType.ZH_CN : LocaleType.EN_US,
          locales: {
            [LocaleType.ZH_CN]: UniverPresetSheetsCoreZhCN,
            [LocaleType.EN_US]: UniverPresetSheetsCoreEnUS,
          },
          presets: [
            UniverSheetsCorePreset({
              container: containerId,
              header: false,
              toolbar: false,
              contextMenu: false,
              formulaBar: false,
            }),
          ],
        })
        univerAPI.createWorkbook(workbookData)
        const workbook = univerAPI.getActiveWorkbook() as unknown as XlsxWorkbookLike
        const host = document.getElementById(containerId)
        const rawImages = (images ?? []) as RawImportedImage[]
        let overlayCtl: { stop: () => void, setSheet: (i: number) => void } | null = null
        let disposable: { dispose: () => void } | null = null
        if (host && rawImages.length > 0 && workbook?.getSheets) {
          const imgSheetMap = buildSheetIndexMap(workbook)
          // FWorkbook has no getActiveSheetIndex() in Univer 0.25.1 — resolve
          // the active sheet's ordinal via the shared getSheetIndex helper.
          const initialIdx = Math.max(0, getSheetIndex(workbook, workbook.getActiveSheet()?.getSheetId?.() ?? ''))
          overlayCtl = createImageOverlay(host, workbook, rawImages, imgSheetMap, initialIdx)
          disposable = univerAPI.addEvent(
            univerAPI.Event.ActiveSheetChanged,
            () => {
              const idx = Math.max(0, getSheetIndex(workbook, workbook.getActiveSheet()?.getSheetId?.() ?? ''))
              overlayCtl?.setSheet(idx)
            },
          )
        }
        disposeUniver = () => {
          disposable?.dispose()
          overlayCtl?.stop()
          univerAPI.disposeUnit(workbookData.id)
        }
      })
      .catch(() => {
        // aborted requests reject too; only surface genuine failures
        if (!controller.signal.aborted && !disposed)
          setFailed(true)
      })
    return () => {
      disposed = true
      controller.abort()
      disposeUniver?.()
    }
  }, [url, fileName, language, containerId])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  return <div id={containerId} className="h-full w-full" />
}

/**
 * Docked side panel rendering the original file (PDF / DOCX / TXT / Excel) of a dataset document.
 * PDF reuses the same react-pdf-highlighter stack as the chat-input PDF preview;
 * DOCX is rendered client-side via docx-preview. The signed URL comes from the
 * existing document download endpoint.
 */
const OriginalFilePreviewPanel: FC<OriginalFilePreviewPanelProps> = ({
  datasetId,
  documentId,
  fileName,
  extension,
  onClose,
}) => {
  const { t } = useTranslation()
  const [state, setState] = useState<PanelState>({ fileUrl: '', loading: true, failed: false })

  useEffect(() => {
    let cancelled = false
    fetchDocumentDownloadUrl({ datasetId, documentId })
      .then((res) => {
        if (!cancelled)
          setState({ fileUrl: res.url, loading: false, failed: false })
      })
      .catch(() => {
        if (!cancelled)
          setState({ fileUrl: '', loading: false, failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [datasetId, documentId])

  const { fileUrl, loading, failed } = state
  const kind = getPreviewKind(extension)
  const closeLabel = t('operation.close', { ns: 'common' })
  const errorText = t('detail.originalPreview.loadError', { ns: 'datasetDocuments' })

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg-blur">
      <div className="flex shrink-0 items-center gap-x-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
        <span
          aria-hidden="true"
          className={`${kind === 'docx' ? 'i-ri-file-word-line' : kind === 'txt' ? 'i-ri-file-text-line' : kind === 'excel' ? 'i-ri-file-excel-line' : 'i-ri-file-pdf-line'} size-4 shrink-0 text-text-tertiary`}
        />
        <div className="grow truncate system-sm-semibold text-text-secondary" title={fileName}>{fileName}</div>
        <button
          type="button"
          aria-label={closeLabel}
          title={closeLabel}
          className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border-none bg-transparent p-0 hover:bg-state-base-hover"
          onClick={onClose}
        >
          <span aria-hidden="true" className="i-ri-close-line size-4 text-text-tertiary" />
        </button>
      </div>
      <div className="relative min-h-0 grow">
        {loading && <Loading type="area" />}
        {!loading && (failed || !kind) && (
          <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
        )}
        {!loading && !failed && kind === 'pdf' && fileUrl && (
          <PdfLoader
            url={fileUrl}
            workerSrc="/pdf.worker.min.mjs"
            beforeLoad={<Loading type="area" />}
            errorMessage={<div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>}
          >
            {pdfDocument => (
              <PdfHighlighter
                pdfDocument={pdfDocument}
                enableAreaSelection={event => event.altKey}
                scrollRef={noop}
                onScrollChange={noop}
                onSelectionFinished={() => null}
                highlightTransform={() => <div />}
                highlights={[]}
              />
            )}
          </PdfLoader>
        )}
        {!loading && !failed && kind === 'docx' && fileUrl && (
          <DocxPreview url={fileUrl} errorText={errorText} />
        )}
        {!loading && !failed && kind === 'txt' && fileUrl && (
          <TxtPreview url={fileUrl} errorText={errorText} />
        )}
        {!loading && !failed && kind === 'excel' && fileUrl && (
          <ExcelPreview url={fileUrl} fileName={fileName} errorText={errorText} />
        )}
      </div>
    </div>
  )
}

export default OriginalFilePreviewPanel
