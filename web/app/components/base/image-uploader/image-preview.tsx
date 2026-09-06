import type { FC } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogContent } from '@langgenius/dify-ui/dialog'
import { toast } from '@langgenius/dify-ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import { noop } from 'es-toolkit/function'
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useHotkeys } from 'react-hotkeys-hook'
import { useTranslation } from 'react-i18next'
import { downloadUrl } from '@/utils/download'
import { bboxToPolygon, maskedImageUrl, uuidOf } from '../image-gallery/bbox-utils'

type ImagePreviewProps = {
  url: string
  title: string
  onCancel: () => void
  onPrev?: () => void
  onNext?: () => void
  entities?: SensitiveEntity[]
}

const isBase64 = (str: string): boolean => {
  try {
    return btoa(atob(str)) === str
  }
  catch {
    return false
  }
}

const ImagePreview: FC<ImagePreviewProps> = ({
  url,
  title,
  onCancel,
  onPrev,
  onNext,
  entities,
}) => {
  const { t } = useTranslation()
  const [scale, setScale] = useState(1)
  const [position, setPosition] = useState({ x: 0, y: 0 })
  const [isDragging, setIsDragging] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const dragStartRef = useRef({ x: 0, y: 0 })
  const [isCopied, setIsCopied] = useState(false)
  const openInNewTab = () => {
    // Open in a new window, considering the case when the page is inside an iframe
    if (url.startsWith('http') || url.startsWith('https')) {
      window.open(url, '_blank')
    }
    else if (url.startsWith('data:image')) {
      // Base64 image
      const win = window.open()
      win?.document.write(`<img src="${url}" alt="${title}" />`)
    }
    else {
      toast.error(`Unable to open image: ${url}`)
    }
  }

  const downloadImage = () => {
    // Open in a new window, considering the case when the page is inside an iframe
    if (url.startsWith('http') || url.startsWith('https') || url.startsWith('data:image')) {
      downloadUrl({ url, fileName: title, target: '_blank' })
      return
    }
    toast.error(`Unable to open image: ${url}`)
  }

  const zoomIn = () => {
    setScale(prevScale => Math.min(prevScale * 1.2, 15))
  }

  const zoomOut = () => {
    setScale((prevScale) => {
      const newScale = Math.max(prevScale / 1.2, 0.5)
      if (newScale === 1)
        setPosition({ x: 0, y: 0 }) // Reset position when fully zoomed out

      return newScale
    })
  }

  const imageBase64ToBlob = (base64: string, type = 'image/png'): Blob => {
    const byteCharacters = atob(base64)
    const byteArrays = []

    for (let offset = 0; offset < byteCharacters.length; offset += 512) {
      const slice = byteCharacters.slice(offset, offset + 512)
      const byteNumbers = Array.from({ length: slice.length })
      for (let i = 0; i < slice.length; i++)
        byteNumbers[i] = slice.charCodeAt(i)

      const byteArray = new Uint8Array(byteNumbers as number[])
      byteArrays.push(byteArray)
    }

    return new Blob(byteArrays, { type })
  }

  const imageCopy = useCallback(() => {
    const shareImage = async () => {
      try {
        const base64Data = url.split(',')[1]
        const blob = imageBase64ToBlob(base64Data!, 'image/png')

        await navigator.clipboard.write([
          new ClipboardItem({
            [blob.type]: blob,
          }),
        ])
        setIsCopied(true)

        toast.success(t('operation.imageCopied', { ns: 'common' }))
      }
      catch (err) {
        console.error('Failed to copy image:', err)

        downloadUrl({ url, fileName: `${title}.png` })

        toast.info(t('operation.imageDownloaded', { ns: 'common' }))
      }
    }
    shareImage()
  }, [t, title, url])

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0)
      zoomIn()
    else
      zoomOut()
  }, [])

  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (scale > 1) {
      setIsDragging(true)
      dragStartRef.current = { x: e.clientX - position.x, y: e.clientY - position.y }
    }
  }, [scale, position])

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (isDragging && scale > 1) {
      const deltaX = e.clientX - dragStartRef.current.x
      const deltaY = e.clientY - dragStartRef.current.y

      // Calculate boundaries
      const imgRect = imgRef.current?.getBoundingClientRect()
      const containerRect = imgRef.current?.parentElement?.getBoundingClientRect()

      if (imgRect && containerRect) {
        const maxX = (imgRect.width * scale - containerRect.width) / 2
        const maxY = (imgRect.height * scale - containerRect.height) / 2

        setPosition({
          x: Math.max(-maxX, Math.min(maxX, deltaX)),
          y: Math.max(-maxY, Math.min(maxY, deltaY)),
        })
      }
    }
  }, [isDragging, scale])

  const handleMouseUp = useCallback(() => {
    setIsDragging(false)
  }, [])

  useEffect(() => {
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [handleMouseUp])

  useHotkeys('up', zoomIn)
  useHotkeys('down', zoomOut)
  useHotkeys('left', onPrev || noop)
  useHotkeys('right', onNext || noop)

  const copyImageLabel = t('operation.copyImage', { ns: 'common' })
  const zoomOutLabel = t('operation.zoomOut', { ns: 'common' })
  const zoomInLabel = t('operation.zoomIn', { ns: 'common' })
  const downloadLabel = t('operation.download', { ns: 'common' })
  const openInNewTabLabel = t('operation.openInNewTab', { ns: 'common' })
  const cancelLabel = t('operation.cancel', { ns: 'common' })

  // 当前图片对应的 bbox 实体（用 uuid 匹配 URL）
  // 两种 bbox 格式（VL 两点 / OCR 四点）的合法性校验统一走 bboxToPolygon。
  const currentBboxEntities = useMemo(() => {
    if (!entities)
      return []
    const imgUuid = uuidOf(url)
    return entities.filter((e) => {
      if (!e.image_url)
        return false
      if (uuidOf(e.image_url) !== imgUuid)
        return false
      return bboxToPolygon(e.image_bbox) !== null
    })
  }, [entities, url])

  // 烧录遮盖副本直显（所见即所得）：有 bbox 实体的图片优先加载后端烧录副本
  // （遮盖已画进像素）；加载失败（404 等）显示报错占位，不回退原图。
  const [retryKey, setRetryKey] = useState(0)
  const maskedSrc = useMemo(() => maskedImageUrl(url), [url, retryKey])
  const [failedUrl, setFailedUrl] = useState<string>('')
  // 切换图片（上一张/下一张）时重置失败标记，重新尝试遮盖图
  if (failedUrl && failedUrl !== url)
    setFailedUrl('')
  const maskedError = failedUrl === url
  const useMasked = !!maskedSrc && currentBboxEntities.length > 0

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open)
          onCancel()
      }}
      disablePointerDismissal
    >
      <DialogContent
        className="image-preview-container inset-0! top-0! left-0! flex h-dvh! max-h-none! w-screen! max-w-none! translate-0! items-center justify-center overflow-hidden! rounded-none! border-none! bg-black/80 p-8! shadow-none!"
        backdropClassName="bg-transparent!"
      >
        <div
          aria-label={title}
          data-testid="image-preview-container"
          tabIndex={-1}
          className="flex size-full items-center justify-center"
          onClick={e => e.stopPropagation()}
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          style={{ cursor: scale > 1 ? 'move' : 'default' }}
        >
          <div className="relative inline-block max-h-full max-w-full">
            {maskedError
              ? (
                  <div
                    className="flex flex-col items-center justify-center gap-3 rounded-lg border border-[#fda29b] bg-[#fff5f5] px-8 py-12 text-center"
                    style={{ minWidth: '300px', minHeight: '200px' }}
                  >
                    <span className="i-ri-error-warning-line text-3xl text-[#f04438]" />
                    <span className="text-sm text-[#d92d20]">{t('operation.maskedImageLoadFailed', { ns: 'common' })}</span>
                    <Button
                      variant="secondary"
                      tone="destructive"
                      size="small"
                      className="mt-1"
                      onClick={() => {
                        setFailedUrl('')
                        setRetryKey(k => k + 1)
                      }}
                    >
                      {t('operation.retry', { ns: 'common' })}
                    </Button>
                  </div>
                )
              : (
                  <img
                    ref={imgRef}
                    alt={title}
                    src={isBase64(url) ? `data:image/png;base64,${url}` : useMasked ? maskedSrc! : url}
                    onError={() => {
                    // 遮盖图加载失败 → 显示报错占位，不回退原图
                      if (useMasked)
                        setFailedUrl(url)
                    }}
                    className="block max-h-full max-w-full"
                    style={{
                      transform: `scale(${scale}) translate(${position.x}px, ${position.y}px)`,
                      transition: isDragging ? 'none' : 'transform 0.2s ease-in-out',
                    }}
                    data-testid="image-preview-image"
                  />
                )}
          </div>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                aria-label={copyImageLabel}
                className="absolute top-6 right-48 flex size-8 cursor-pointer items-center justify-center rounded-lg"
                onClick={imageCopy}
              >
                {isCopied
                  ? <span className="i-ri-file-copy-line size-4 text-green-500" aria-hidden="true" />
                  : <span className="i-ri-file-copy-line size-4 text-gray-500" aria-hidden="true" />}
              </button>
            )}
          />
          <TooltipContent>
            {copyImageLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                aria-label={zoomOutLabel}
                className="absolute top-6 right-40 flex size-8 cursor-pointer items-center justify-center rounded-lg"
                onClick={zoomOut}
              >
                <span className="i-ri-zoom-out-line size-4 text-gray-500" aria-hidden="true" />
              </button>
            )}
          />
          <TooltipContent>
            {zoomOutLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                aria-label={zoomInLabel}
                className="absolute top-6 right-32 flex size-8 cursor-pointer items-center justify-center rounded-lg"
                onClick={zoomIn}
              >
                <span className="i-ri-zoom-in-line size-4 text-gray-500" aria-hidden="true" />
              </button>
            )}
          />
          <TooltipContent>
            {zoomInLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                aria-label={downloadLabel}
                className="absolute top-6 right-24 flex size-8 cursor-pointer items-center justify-center rounded-lg"
                onClick={downloadImage}
              >
                <span className="i-ri-download-cloud-2-line size-4 text-gray-500" aria-hidden="true" />
              </button>
            )}
          />
          <TooltipContent>
            {downloadLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                aria-label={openInNewTabLabel}
                className="absolute top-6 right-16 flex size-8 cursor-pointer items-center justify-center rounded-lg"
                onClick={openInNewTab}
              >
                <span className="i-ri-add-box-line size-4 text-gray-500" aria-hidden="true" />
              </button>
            )}
          />
          <TooltipContent>
            {openInNewTabLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                aria-label={cancelLabel}
                className="absolute top-6 right-6 flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg bg-white/8 backdrop-blur-[2px]"
                onClick={onCancel}
              >
                <span className="i-ri-close-line size-4 text-gray-500" aria-hidden="true" />
              </button>
            )}
          />
          <TooltipContent>
            {cancelLabel}
          </TooltipContent>
        </Tooltip>
      </DialogContent>
    </Dialog>
  )
}

export default ImagePreview
