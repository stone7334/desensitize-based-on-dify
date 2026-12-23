'use client'
import { use, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import HtmlFileCompare from '@/app/components/datasets/doc-masking/components/html-file-compare'
import MaskingFileCompare from '@/app/components/datasets/doc-masking/components/masking-file-compare'
import PdfFileCompare from '@/app/components/datasets/doc-masking/components/pdf-file-compare'
import TxtFileCompare from '@/app/components/datasets/doc-masking/components/txt-file-compare'
import XlsxFileCompare from '@/app/components/datasets/doc-masking/components/xlsx-file-compare'
import ImagePreview from '@/app/components/datasets/file-manager/image-preview'
import MediaPreview from '@/app/components/datasets/file-manager/media-preview'
import { useRouter, useSearchParams } from '@/next/navigation'
import { fetchFileManagerPreviewArrayBuffer, fetchFileManagerPreviewText } from '@/service/knowledge/file-manager'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'

type IProps = {
  params: Promise<{ datasetId: string }>
}

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'bmp', 'webp', 'tif', 'tiff']
const AUDIO_EXTS = ['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus']
const VIDEO_EXTS = ['mp4', 'mov', 'm4v', 'webm']

/**
 * 文档上传管理 file preview. Dispatch by extension, mirroring the doc-masking
 * preview page: document formats reuse the doc-masking compare renderers in
 * detectionOnly mode, fed bytes through their optional ``dataLoader`` prop.
 *
 * 两条取数通道：
 * - fileId 通道（原路径）：doc / docx / xlsx / csv / pdf / txt / html，
 *   走 file-manager 的 preview 接口直出（csv 复用 xlsx 的 Univer 表格视图；
 *   doc 由后端转成 docx 字节后复用 docx 预览渲染）。
 * - path 通道（走 doc-masking 的 local-file-download，后端可做格式转换）：
 *   pptx → 后端 LibreOffice 转 PDF，前端复用 PdfFileCompare 渲染。
 *   path 用 `filemanager://<fileId>/<name>` 标识指向文档库存储对象——
 *   与 doc-masking 批次页预览文档库文件完全同构。
 *
 * Images / audio / video use thin dedicated previews because the doc-masking
 * media compare views have no detectionOnly mode.
 *
 * ``key={fileId}`` remounts a renderer when navigating between files, and the
 * loaders are useCallback-stable so the panels never refetch on re-render.
 */
const FileManagerPreviewPage = (props: IProps) => {
  const { datasetId } = use(props.params)
  const router = useRouter()
  const searchParams = useSearchParams()
  const { t } = useTranslation()

  const fileId = searchParams.get('fileId') || ''
  const name = searchParams.get('name') || ''

  const handleBack = useCallback(() => {
    router.back()
  }, [router])

  const arrayBufferLoader = useCallback(
    (getAbortController?: (controller: AbortController) => void) =>
      fetchFileManagerPreviewArrayBuffer(datasetId, fileId, getAbortController),
    [datasetId, fileId],
  )
  const textLoader = useCallback(
    (getAbortController?: (controller: AbortController) => void) =>
      fetchFileManagerPreviewText(datasetId, fileId, getAbortController),
    [datasetId, fileId],
  )
  // pptx 走 doc-masking 的 local-file-download 通道：后端用 LibreOffice 即时
  // 把 pptx 转成 PDF（slide N → page N），前端复用 PdfFileCompare 渲染。
  // path 用 filemanager://<fileId>/<name> 标识指向文档库存储对象。
  const pptxLoader = useCallback(
    (getAbortController?: (controller: AbortController) => void) =>
      fetchLocalDocxArrayBuffer(datasetId, `filemanager://${fileId}/${name}`, getAbortController),
    [datasetId, fileId, name],
  )

  if (!fileId || !name) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        {t('fileManager.preview.loadFailed', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  const extension = name.split('.').pop()?.toLowerCase() ?? ''
  // csv 复用 Univer 电子表格视图（univer-file-import 原生支持 csv），
  // 比纯文本展示更直观。
  if (extension === 'xlsx' || extension === 'csv') {
    return (
      <XlsxFileCompare
        key={fileId}
        datasetId={datasetId}
        filePath={name}
        onBack={handleBack}
        detectionOnly
        dataLoader={arrayBufferLoader}
      />
    )
  }
  if (extension === 'pdf') {
    return (
      <PdfFileCompare
        key={fileId}
        datasetId={datasetId}
        filePath={name}
        onBack={handleBack}
        detectionOnly
        dataLoader={arrayBufferLoader}
        cacheKey={fileId}
      />
    )
  }
  if (extension === 'pptx') {
    return (
      <PdfFileCompare
        key={fileId}
        datasetId={datasetId}
        filePath={name}
        onBack={handleBack}
        detectionOnly
        dataLoader={pptxLoader}
        cacheKey={fileId}
      />
    )
  }
  if (IMAGE_EXTS.includes(extension)) {
    return (
      <ImagePreview
        datasetId={datasetId}
        fileId={fileId}
        name={name}
        onBack={handleBack}
      />
    )
  }
  if (extension === 'txt') {
    return (
      <TxtFileCompare
        key={fileId}
        datasetId={datasetId}
        filePath={name}
        onBack={handleBack}
        detectionOnly
        dataLoader={textLoader}
        cacheKey={fileId}
      />
    )
  }
  if (extension === 'html' || extension === 'htm') {
    return (
      <HtmlFileCompare
        key={fileId}
        datasetId={datasetId}
        filePath={name}
        onBack={handleBack}
        detectionOnly
        dataLoader={textLoader}
      />
    )
  }
  if (AUDIO_EXTS.includes(extension)) {
    return (
      <MediaPreview
        kind="audio"
        datasetId={datasetId}
        fileId={fileId}
        name={name}
        onBack={handleBack}
      />
    )
  }
  if (VIDEO_EXTS.includes(extension)) {
    return (
      <MediaPreview
        kind="video"
        datasetId={datasetId}
        fileId={fileId}
        name={name}
        onBack={handleBack}
      />
    )
  }
  if (extension === 'docx' || extension === 'doc') {
    return (
      <MaskingFileCompare
        key={fileId}
        datasetId={datasetId}
        filePath={name}
        onBack={handleBack}
        detectionOnly
        dataLoader={arrayBufferLoader}
      />
    )
  }

  // Direct-URL fallback: the file list only links dispatchable extensions
  // (PREVIEWABLE_EXTS), so this is reachable only by hand-crafted URLs.
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-divider-subtle py-2 pr-3 pl-3">
        <button
          type="button"
          onClick={handleBack}
          className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border-none bg-transparent px-2 text-sm text-text-secondary hover:bg-state-base-hover"
        >
          <span className="i-ri-arrow-left-line size-4" />
          {t('fileManager.preview.back', { ns: 'datasetDocuments' })}
        </button>
        <span className="truncate system-sm-semibold text-text-secondary" title={name}>{name}</span>
      </div>
      <div className="flex min-h-0 grow items-center justify-center text-sm text-text-tertiary">
        {t('fileManager.preview.unsupported', { ns: 'datasetDocuments' })}
      </div>
    </div>
  )
}

export default FileManagerPreviewPage
