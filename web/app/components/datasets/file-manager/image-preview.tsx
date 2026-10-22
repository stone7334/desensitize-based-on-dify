'use client'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { fetchFileManagerPreviewArrayBuffer } from '@/service/knowledge/file-manager'

type ImagePreviewProps = {
  datasetId: string
  fileId: string
  name: string
  onBack: () => void
}

/**
 * 文档上传管理 image preview. Loading pattern mirrors the doc-masking
 * ImagePreview (authenticated fetch -> blob URL, revoked on unmount); no
 * entity overlays / sidebar — the doc-masking image compare view has no
 * detectionOnly mode, so this thin renderer stands alone.
 */
const ImagePreview: FC<ImagePreviewProps> = ({ datasetId, fileId, name, onBack }) => {
  const { t } = useTranslation()
  const blobUrlRef = useRef<string | null>(null)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let controller: AbortController | null = null
    fetchFileManagerPreviewArrayBuffer(datasetId, fileId, (c) => {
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
  }, [datasetId, fileId])

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-divider-subtle py-2 pr-3 pl-3">
        <button
          type="button"
          onClick={onBack}
          className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border-none bg-transparent px-2 text-sm text-text-secondary hover:bg-state-base-hover"
        >
          <span className="i-ri-arrow-left-line size-4" />
          {t('fileManager.preview.back', { ns: 'datasetDocuments' })}
        </button>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="i-ri-image-line size-4 shrink-0 text-text-tertiary" />
          <span className="truncate system-sm-semibold text-text-secondary" title={name}>{name}</span>
        </div>
      </div>
      <div className="relative min-h-0 grow overflow-auto">
        {!blobUrl && !failed && <Loading type="area" />}
        {failed && (
          <div className="flex h-full items-center justify-center system-sm-regular text-text-tertiary">
            {t('fileManager.preview.loadFailed', { ns: 'datasetDocuments' })}
          </div>
        )}
        {blobUrl && !failed && (
          <div className="flex min-h-full items-center justify-center p-4">
            {/* Raw <img>: blob URL is incompatible with next/image optimization. */}
            <img src={blobUrl} alt={name} className="max-w-full object-contain" />
          </div>
        )}
      </div>
    </div>
  )
}

export default ImagePreview
