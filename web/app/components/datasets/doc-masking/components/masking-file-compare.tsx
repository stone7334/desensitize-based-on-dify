'use client'
import type { FC } from 'react'
import { renderAsync } from 'docx-preview'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { getMaskedFileByOriginalPath } from '@/service/knowledge/doc-masking-tasks'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'
import MaskingEntitySidebar from './masking-entity-sidebar'

type MaskingFileCompareProps = {
  datasetId: string
  filePath: string
  onBack: () => void
}

/**
 * Renders a single docx file into a scrollable container via docx-preview.
 * Local files must be fetched through the authenticated console API client
 * (cookie/CORS handled by the shared base fetch); a hand-rolled fetch would
 * miss credentials and get 401.
 */
const DocxPreview: FC<{ datasetId: string, path: string, errorText: string }> = ({
  datasetId,
  path,
  errorText,
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const container = containerRef.current
    if (!container)
      return
    let aborted = false
    let controller: AbortController | null = null
    fetchLocalDocxArrayBuffer(datasetId, path, (c) => {
      controller = c
    })
      .then((buffer) => {
        if (!aborted)
          return renderAsync(buffer, container, undefined, { inWrapper: true })
      })
      .catch(() => {
        if (!aborted)
          setFailed(true)
      })
    return () => {
      aborted = true
      controller?.abort()
      container.innerHTML = ''
    }
  }, [datasetId, path])

  if (failed)
    return <div className="p-4 system-sm-regular text-text-tertiary">{errorText}</div>
  return <div ref={containerRef} className="h-full w-full overflow-auto px-4 py-3" />
}

const MaskingFileCompare: FC<MaskingFileCompareProps> = ({ datasetId, filePath, onBack }) => {
  const { t } = useTranslation()
  const [maskedPath, setMaskedPath] = useState<string | null>(null)
  const [loadingMasked, setLoadingMasked] = useState(true)
  const [maskedNotFound, setMaskedNotFound] = useState(false)
  // The matched masked task-file row (holds the detected-entity detail id).
  const [taskFileId, setTaskFileId] = useState<string | null>(null)
  // Entity type sidebar is closed by default (consistent with other pages).
  const [showSidebar, setShowSidebar] = useState(false)

  const originalName = filePath.split(/[\\/]/).pop() || filePath

  // Look up the latest masked output for this original file
  useEffect(() => {
    let cancelled = false
    getMaskedFileByOriginalPath(datasetId, filePath)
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
  }, [datasetId, filePath])

  // ---- Resizable divider between the two panels ----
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
            <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
            <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>{originalName}</span>
          </div>
          {taskFileId && (
            <button
              type="button"
              onClick={() => setShowSidebar(v => !v)}
              className={`flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 text-sm transition-colors ${
                showSidebar
                  ? 'border-components-button-secondary-accent-border bg-state-accent-hover text-text-accent'
                  : 'border-components-button-secondary-border bg-components-button-secondary-bg text-text-secondary hover:bg-state-base-hover'
              }`}
              title={t('docMasking.toggleEntitySidebar', { ns: 'datasetDocuments' })}
            >
              <span className="i-ri-shield-user-line size-4" />
              {t('docMasking.entitySidebar', { ns: 'datasetDocuments' })}
            </button>
          )}
        </div>
      </div>

      {/* Previews + entity type sidebar */}
      <div className="flex min-h-0 grow gap-2 p-3 pt-2">
        {/* Two preview panels */}
        <div
          ref={containerRef}
          className={`flex min-h-0 min-w-0 grow gap-1 ${isDraggingRef.current ? 'cursor-col-resize select-none' : ''}`}
        >
          {/* Left: original */}
          <div
            className="flex min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
            style={{ width: `${leftPercent}%` }}
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
              <span className="truncate system-sm-semibold text-text-secondary" title={originalName}>
                {t('docMasking.originalFileLabel', { ns: 'datasetDocuments', name: originalName })}
              </span>
            </div>
            <div className="relative min-h-0 grow">
              <DocxPreview datasetId={datasetId} path={filePath} errorText={loadErrorText} />
            </div>
          </div>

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
          <div
            className="flex min-w-0 grow flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg"
          >
            <div className="flex shrink-0 items-center gap-1.5 border-b border-divider-subtle py-2 pr-2 pl-3">
              <span className="i-ri-file-word-line size-4 shrink-0 text-text-tertiary" />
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
                <DocxPreview datasetId={datasetId} path={maskedPath} errorText={loadErrorText} />
              )}
            </div>
          </div>
        </div>

        {/* Right: detected sensitive-type sidebar (mirrors detection page) */}
        {showSidebar && taskFileId && (
          <MaskingEntitySidebar datasetId={datasetId} fileId={taskFileId} />
        )}
      </div>
    </div>
  )
}

export default MaskingFileCompare
