'use client'
import type { FC } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { fetchFileManagerPreviewArrayBuffer } from '@/service/knowledge/file-manager'

type MediaPreviewProps = {
  kind: 'audio' | 'video'
  datasetId: string
  fileId: string
  name: string
  onBack: () => void
}

/** Extension → MIME for the Blob constructor (fed by name, trusted source). */
const MIME_BY_EXT: Record<string, string> = {
  // audio
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  // video
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
}

/**
 * 文档上传管理 audio/video preview.
 *
 * 用同源 fetch 拉 bytes → Blob URL 喂给 <audio>/<video>，而不是把后端
 * preview endpoint URL 直接塞给 src。原因：后端端点声明了
 * ``Accept-Ranges: bytes`` 但没真返回 206 切片，Chromium 的
 * <audio preload="metadata"> 先发一个 Range: bytes=0- 探测头，后端回
 * 200 OK 全量 body，播放器就挂在 0:00 / 0:00 不加载时长。Blob URL 不
 * 发 Range，完全绕过这条要求——批次页 audio-file-compare 也是同一路。
 *
 * 100MB 上传上限确保了全量进内存可控；cleanup 里 revokeObjectURL 回收。
 */
const MediaPreview: FC<MediaPreviewProps> = ({ kind, datasetId, fileId, name, onBack }) => {
  const { t } = useTranslation()
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let controller: AbortController | null = null
    let url = ''
    const ext = name.split('.').pop()?.toLowerCase() ?? ''
    const mime = MIME_BY_EXT[ext] ?? (kind === 'video' ? 'video/*' : 'audio/*')
    fetchFileManagerPreviewArrayBuffer(datasetId, fileId, (c) => {
      controller = c
    })
      .then((buffer) => {
        if (cancelled)
          return
        url = URL.createObjectURL(new Blob([buffer], { type: mime }))
        setBlobUrl(url)
      })
      .catch(() => {
        if (!cancelled)
          setFailed(true)
      })
    return () => {
      cancelled = true
      controller?.abort()
      if (url)
        URL.revokeObjectURL(url)
    }
  }, [datasetId, fileId, name, kind])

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
        {failed && (
          <div className="system-sm-regular text-text-tertiary">
            {t('fileManager.preview.loadFailed', { ns: 'datasetDocuments' })}
          </div>
        )}
        {!failed && !blobUrl && <Loading type="area" className="h-16 w-full max-w-xl" />}
        {!failed && blobUrl && (
          kind === 'video'
            ? (
                // Blob URL 下浏览器会自己发 Range 切片（浏览器内部处理），
                // 所以 seek 不需要重缓冲——不再是同源直塞 URL 的情况。
                <video controls preload="metadata" src={blobUrl} className="max-h-full max-w-full rounded-lg" />
              )
            : (
                <audio controls preload="metadata" src={blobUrl} className="w-full max-w-xl" />
              )
        )}
      </div>
    </div>
  )
}

export default MediaPreview
