'use client'
import { use } from 'react'
import { useTranslation } from 'react-i18next'
import AudioFileCompare from '@/app/components/datasets/doc-masking/components/audio-file-compare'
import HtmlFileCompare from '@/app/components/datasets/doc-masking/components/html-file-compare'
import ImageFileCompare from '@/app/components/datasets/doc-masking/components/image-file-compare'
import MaskingFileCompare from '@/app/components/datasets/doc-masking/components/masking-file-compare'
import PdfFileCompare from '@/app/components/datasets/doc-masking/components/pdf-file-compare'
import TxtFileCompare from '@/app/components/datasets/doc-masking/components/txt-file-compare'
import XlsxFileCompare from '@/app/components/datasets/doc-masking/components/xlsx-file-compare'
import { useRouter, useSearchParams } from '@/next/navigation'

type IProps = {
  params: Promise<{ datasetId: string }>
}

const DocMaskingPreviewPage = (props: IProps) => {
  const { datasetId } = use(props.params)
  const router = useRouter()
  const searchParams = useSearchParams()
  const { t } = useTranslation()

  const filePath = searchParams.get('path') || ''
  // 橘色历史版本子行跳转时携带：指定展示该版本而非最新版本。
  const taskFileId = searchParams.get('task_file_id') || null

  const handleBack = () => {
    router.back()
  }

  if (!filePath) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        {t('docMasking.noMaskedVersion', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  // Dispatch by extension: xlsx files render in the Univer-based compare
  // view, pdf / pptx files in the react-pdf-highlighter-based view (pptx
  // is converted to .pdf on the fly by the backend), txt files in the
  // plain-text dual-pane view; everything else keeps the docx-preview
  // pipeline.  The entry URL is unchanged (only ``?path=``), so all
  // existing navigation keeps working.
  //
  // Audio and video share the same compare view: both render a player plus
  // the VAD transcript, and video additionally lists the 画面文字 entities
  // (方案A report) in the entity sidebar.  ``mediaKind`` only switches the
  // player element (<audio> vs <video>).
  const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
  // csv 复用 Univer 表格视图：csv_mask 的实体定位是 {row, col}（无
  // sheet_index），XlsxFileCompare 侧按单 sheet 处理，高亮/跳转对齐。
  if (extension === 'xlsx' || extension === 'xls' || extension === 'csv') {
    return (
      <XlsxFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        onBack={handleBack}
      />
    )
  }
  if (extension === 'pdf' || extension === 'pptx') {
    return (
      <PdfFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        onBack={handleBack}
      />
    )
  }
  if (['jpg', 'jpeg', 'png', 'bmp', 'webp', 'tif', 'tiff'].includes(extension)) {
    return (
      <ImageFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        onBack={handleBack}
      />
    )
  }
  if (extension === 'txt') {
    return (
      <TxtFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        onBack={handleBack}
      />
    )
  }
  if (extension === 'html' || extension === 'htm') {
    return (
      <HtmlFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        onBack={handleBack}
      />
    )
  }
  if (['wav', 'mp3', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'amr'].includes(extension)) {
    return (
      <AudioFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        onBack={handleBack}
      />
    )
  }
  if (['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'mpg', 'mpeg', 'ts'].includes(extension)) {
    return (
      <AudioFileCompare
        datasetId={datasetId}
        filePath={filePath}
        taskFileId={taskFileId}
        mediaKind="video"
        onBack={handleBack}
      />
    )
  }

  return (
    <MaskingFileCompare
      datasetId={datasetId}
      filePath={filePath}
      taskFileId={taskFileId}
      onBack={handleBack}
    />
  )
}

export default DocMaskingPreviewPage
