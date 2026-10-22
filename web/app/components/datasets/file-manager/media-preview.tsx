'use client'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import { buildPreviewUrl } from '@/service/knowledge/file-manager'

type MediaPreviewProps = {
  kind: 'audio' | 'video'
  datasetId: string
  fileId: string
  name: string
  onBack: () => void
}

/**
 * 文档上传管理 audio/video preview. Streams directly from the file-manager
 * preview endpoint (inline disposition, cookie auth through the same-origin
 * API proxy) instead of buffering the whole file into a blob URL — videos
 * may reach the 100MB upload cap. The doc-masking media compare view has no
 * detectionOnly mode, hence this thin renderer.
 */
const MediaPreview: FC<MediaPreviewProps> = ({ kind, datasetId, fileId, name, onBack }) => {
  const { t } = useTranslation()
  const src = buildPreviewUrl(datasetId, fileId)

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
          <span className={`size-4 shrink-0 text-text-tertiary ${kind === 'video' ? 'i-ri-video-line' : 'i-ri-music-2-line'}`} />
          <span className="truncate system-sm-semibold text-text-secondary" title={name}>{name}</span>
        </div>
      </div>
      <div className="flex min-h-0 grow items-center justify-center p-6">
        {kind === 'video'
          ? (
              // No Range support on the preview endpoint yet — seeking re-buffers.
              <video controls preload="metadata" src={src} className="max-h-full max-w-full rounded-lg" />
            )
          : (
              <audio controls preload="metadata" src={src} className="w-full max-w-xl" />
            )}
      </div>
    </div>
  )
}

export default MediaPreview
