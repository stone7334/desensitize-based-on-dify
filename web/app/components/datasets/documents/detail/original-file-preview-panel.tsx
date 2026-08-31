'use client'
import type { FC } from 'react'
import { renderAsync } from 'docx-preview'
import { noop } from 'es-toolkit/function'
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PdfHighlighter, PdfLoader } from '@/app/components/base/file-uploader/pdf-highlighter-adapter'
import Loading from '@/app/components/base/loading'
import { fetchDocumentDownloadUrl } from '@/service/datasets'

type OriginalFilePreviewPanelProps = {
  datasetId: string
  documentId: string
  /** Display-only document name (legacy .doc uploads keep their original name). */
  fileName: string
  /** Real stored format of the upload file (e.g. 'pdf' | 'docx'), decides the renderer. */
  extension: string
  onClose: () => void
}

type PreviewKind = 'pdf' | 'docx'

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

/**
 * Docked side panel rendering the original file (PDF / DOCX) of a dataset document.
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
          className={`${kind === 'docx' ? 'i-ri-file-word-line' : 'i-ri-file-pdf-line'} size-4 shrink-0 text-text-tertiary`}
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
      </div>
    </div>
  )
}

export default OriginalFilePreviewPanel
