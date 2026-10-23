'use client'
import type { UnifiedEntity } from '@/app/components/datasets/doc-masking/components/masking-entity-sidebar'
import type { MaskedImageEntity, MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { useQuery } from '@tanstack/react-query'
import { use, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import HtmlFileCompare from '@/app/components/datasets/doc-masking/components/html-file-compare'
import MaskingFileCompare from '@/app/components/datasets/doc-masking/components/masking-file-compare'
import PdfFileCompare from '@/app/components/datasets/doc-masking/components/pdf-file-compare'
import TxtFileCompare from '@/app/components/datasets/doc-masking/components/txt-file-compare'
import XlsxFileCompare from '@/app/components/datasets/doc-masking/components/xlsx-file-compare'
import { useRouter, useSearchParams } from '@/next/navigation'
import {
  getDetectedFileByPath,
  getDetectionTaskFileEntities,
} from '@/service/knowledge/detection-tasks'
import {
  fetchFileManagerPreviewArrayBuffer,
  fetchFileManagerPreviewText,
} from '@/service/knowledge/file-manager'

type IProps = {
  params: Promise<{ datasetId: string }>
}

/** MaskedTextEntityLocation may carry xlsx sheet/cell fields — narrow them out. */
type XlsxLocationFields = { sheet_index?: number, row?: number, col?: number }

/**
 * 文档禁传检测（批量任务）detection-result preview window.
 *
 * Mirrors the doc-masking preview page's extension dispatch (doc/docx →
 * docx-preview, pdf → react-pdf-highlighter, txt/csv → plain text,
 * xls/xlsx → Univer) but runs every compare component in its
 * `detectionOnly` single-panel mode: only the original file is rendered,
 * with the sensitive-entity highlights + type sidebar coming from the
 * offline pipeline's stored entities (by-file → entities). No masked
 * preview exists for this pipeline.
 */
const OfflineDetectionPreviewPage = (props: IProps) => {
  const { datasetId } = use(props.params)
  const router = useRouter()
  const searchParams = useSearchParams()
  const { t } = useTranslation()

  const filePath = searchParams.get('path') || ''

  // 文档库文件标识 ``filemanager://<file_id>/<name>``：原文内容走文档管理
  // 现成的 preview 接口，不依赖本地磁盘路径。
  const LIBRARY_FILE_PREFIX = 'filemanager://'
  const libraryFileId = filePath.startsWith(LIBRARY_FILE_PREFIX)
    ? filePath.slice(LIBRARY_FILE_PREFIX.length).split('/')[0]
    : null
  const bufferLoader = useMemo(
    () => libraryFileId
      ? (getAbortController?: (controller: AbortController) => void) =>
          fetchFileManagerPreviewArrayBuffer(datasetId, libraryFileId, getAbortController)
      : undefined,
    [datasetId, libraryFileId],
  )
  const textLoader = useMemo(
    () => libraryFileId
      ? (getAbortController?: (controller: AbortController) => void) =>
          fetchFileManagerPreviewText(datasetId, libraryFileId, getAbortController)
      : undefined,
    [datasetId, libraryFileId],
  )

  // Resolve the latest DETECTED offline task-file row for this path.
  const { data: fileRes } = useQuery({
    queryKey: ['offlineDetectionFileByPath', datasetId, filePath],
    queryFn: () => getDetectedFileByPath(datasetId, filePath),
    enabled: !!filePath,
  })
  const taskFile = fileRes?.task_file ?? null

  // Load the detected-entity detail for the resolved row.
  const { data: entitiesData, isFetching: entitiesLoading } = useQuery({
    queryKey: ['offlineDetectionFileEntities', datasetId, taskFile?.id],
    queryFn: () => getDetectionTaskFileEntities(datasetId, taskFile!.id),
    enabled: !!taskFile?.id,
  })

  // Raw masker-stats entities → UnifiedEntity, one generic mapping covering
  // all formats: docx/txt keep location.paragraph_index, xlsx lifts
  // sheet_index/row/col, pdf text carries image_index/image_bbox.
  const entities = useMemo<UnifiedEntity[]>(() => {
    if (!entitiesData)
      return []
    const text: UnifiedEntity[] = (entitiesData.text_entities || []).map((e: MaskedTextEntity, i) => {
      const loc = e.location as (MaskedTextEntity['location'] & XlsxLocationFields) | undefined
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
        location: e.location,
        sheetIndex: loc?.sheet_index,
        sheetRow: loc?.row,
        sheetCol: loc?.col,
        image_index: e.image_index,
        image_bbox: e.image_bbox,
      }
    })
    const image: UnifiedEntity[] = (entitiesData.image_entities || []).map((e: MaskedImageEntity, i) => ({
      key: `i-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      prob: e.prob,
      source: e.source,
      kind: 'image' as const,
      image_index: e.image_index,
      image_bbox: e.image_bbox,
      sheetIndex: (e as MaskedImageEntity & XlsxLocationFields).sheet_index,
    }))
    return [...text, ...image]
  }, [entitiesData])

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

  // 未检测过的文件也能预览：taskFile 为 null 时 entities 查询不启用，
  // 空实体渲染纯原文（无高亮、侧边栏计数为 0）。
  // Extension dispatch mirrors docMasking/preview/page.tsx; every component
  // runs in detectionOnly single-panel mode with injected entities.
  const extension = filePath.split('.').pop()?.toLowerCase() ?? ''
  if (extension === 'xlsx' || extension === 'xls') {
    return (
      <XlsxFileCompare
        datasetId={datasetId}
        filePath={filePath}
        onBack={handleBack}
        detectionOnly
        entities={entities}
        entitiesLoading={entitiesLoading}
        dataLoader={bufferLoader}
      />
    )
  }
  if (extension === 'pdf') {
    return (
      <PdfFileCompare
        datasetId={datasetId}
        filePath={filePath}
        onBack={handleBack}
        detectionOnly
        entities={entities}
        entitiesLoading={entitiesLoading}
        dataLoader={bufferLoader}
      />
    )
  }
  if (extension === 'txt' || extension === 'csv') {
    return (
      <TxtFileCompare
        datasetId={datasetId}
        filePath={filePath}
        onBack={handleBack}
        detectionOnly
        entities={entities}
        entitiesLoading={entitiesLoading}
        dataLoader={textLoader}
      />
    )
  }
  if (extension === 'html' || extension === 'htm') {
    return (
      <HtmlFileCompare
        datasetId={datasetId}
        filePath={filePath}
        onBack={handleBack}
        detectionOnly
        entities={entities}
        entitiesLoading={entitiesLoading}
        taskFileId={taskFile?.id}
        dataLoader={textLoader}
      />
    )
  }

  return (
    <MaskingFileCompare
      datasetId={datasetId}
      filePath={filePath}
      onBack={handleBack}
      detectionOnly
      entities={entities}
      entitiesLoading={entitiesLoading}
      dataLoader={bufferLoader}
    />
  )
}

export default OfflineDetectionPreviewPage
