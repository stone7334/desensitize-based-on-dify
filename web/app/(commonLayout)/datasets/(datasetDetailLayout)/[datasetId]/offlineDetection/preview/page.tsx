'use client'
import type { UnifiedEntity } from '@/app/components/datasets/doc-masking/components/masking-entity-sidebar'
import type { MaskedImageEntity, MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { useQuery } from '@tanstack/react-query'
import { use, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import HtmlFileCompare from '@/app/components/datasets/doc-masking/components/html-file-compare'
import MaskingFileCompare from '@/app/components/datasets/doc-masking/components/masking-file-compare'
import PdfFileCompare from '@/app/components/datasets/doc-masking/components/pdf-file-compare'
import TxtFileCompare from '@/app/components/datasets/doc-masking/components/txt-file-compare'
import XlsxFileCompare from '@/app/components/datasets/doc-masking/components/xlsx-file-compare'
import { useRouter, useSearchParams } from '@/next/navigation'
import {
  fetchDetectionHtmlPreviewText,
  getDetectedFileByPath,
  getDetectionTaskFileEntities,
} from '@/service/knowledge/detection-tasks'
import {
  fetchFileManagerPreviewArrayBuffer,
  fetchFileManagerPreviewText,
} from '@/service/knowledge/file-manager'
import { fetchLocalDocxArrayBuffer } from '@/service/knowledge/sensitive-detection'

type IProps = {
  params: Promise<{ datasetId: string }>
}

/** MaskedTextEntityLocation may carry xlsx sheet/cell fields — narrow them out. */
type XlsxLocationFields = { sheet_index?: number, row?: number, col?: number }

/**
 * 文档禁传检测（批量任务）detection-result preview window.
 *
 * Mirrors the doc-masking preview page's extension dispatch (doc/docx →
 * docx-preview, pdf → react-pdf-highlighter, txt → plain text,
 * xls/xlsx/csv → Univer) but runs every compare component in its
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
  // 扩展名提前解析，供下方 loader 选择转换通道。
  const extension = filePath.split('.').pop()?.toLowerCase() ?? ''

  // 文档库文件标识 ``filemanager://<file_id>/<name>``：原文内容走文档管理
  // 现成的 preview 接口，不依赖本地磁盘路径。
  const LIBRARY_FILE_PREFIX = 'filemanager://'
  const libraryFileId = filePath.startsWith(LIBRARY_FILE_PREFIX)
    ? filePath.slice(LIBRARY_FILE_PREFIX.length).split('/')[0]
    : null
  const bufferLoader = useMemo(() => {
    if (!libraryFileId)
      return undefined
    // legacy .doc 必须复用 文档敏感信息脱敏(批次) 的 ``local-file-download``
    // 通道：该接口用 convert_doc_to_docx 即时转成 .docx 再流式返回。
    // file-manager 的原始 preview 接口会原样返回二进制 .doc，docx-preview
    // 解析失败 → 预览空白、敏感信息高亮无法渲染。
    if (extension === 'doc') {
      return (getAbortController?: (controller: AbortController) => void) =>
        fetchLocalDocxArrayBuffer(datasetId, filePath, getAbortController)
    }
    return (getAbortController?: (controller: AbortController) => void) =>
      fetchFileManagerPreviewArrayBuffer(datasetId, libraryFileId, getAbortController)
  }, [datasetId, libraryFileId, extension, filePath])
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

  // html 预览必须走检测侧 html-preview 接口（与脱敏侧 doc-masking-tasks/html-preview
  // 同构）：后端用 DetectionTaskFile 的 sensitive_*_entities 注入高亮 span。
  // 脱敏接口按 DocMaskingTaskFile 主键查 task_file_id，检测行 id 查不到 → 零高亮；
  // file-manager 原文通道同样不注入实体。因此本地/文档库 html 统一改用该 loader。
  const htmlLoader = useMemo(
    () => (getAbortController?: (controller: AbortController) => void) =>
      fetchDetectionHtmlPreviewText(datasetId, filePath, taskFile?.id ?? null, getAbortController),
    [datasetId, filePath, taskFile?.id],
  )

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
        // csv 兜底与脱敏侧 XlsxFileCompare 内部映射一致：csv_mask 的实体
        // 定位是 {row, col}（无 sheet_index），导入后是单 sheet，落到 sheet 0。
        sheetIndex: loc?.sheet_index ?? (extension === 'csv' ? 0 : undefined),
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
  }, [entitiesData, extension])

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
  // ``extension`` 已在函数开头解析（loader 选择需要它），此处直接复用。
  // csv 也走 Univer 表格视图（univer-file-import 原生支持 csv）：csv_mask
  // 的实体定位是 {row, col}（无 sheet_index），上方映射已兜底到 sheet 0，
  // XlsxFileCompare 按单 sheet 处理，高亮/跳转与脱敏预览对齐。
  if (extension === 'xlsx' || extension === 'xls' || extension === 'csv') {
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
  if (extension === 'txt') {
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
    // HtmlFileCompare 的 taskFileId 是挂载时的 useState 快照，而检测行 id 来自
    // 异步 by-file 查询——必须等查询落地后再挂载，否则 html-preview 请求拿不到
    // task_file_id，后端无法注入高亮。未检测过的文件查询同样会返回
    // {task_file: null} 结束加载态，不影响「未检测也可预览」。
    if (!fileRes)
      return <Loading type="area" />
    return (
      <HtmlFileCompare
        datasetId={datasetId}
        filePath={filePath}
        onBack={handleBack}
        detectionOnly
        entities={entities}
        entitiesLoading={entitiesLoading}
        taskFileId={taskFile?.id}
        dataLoader={htmlLoader}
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
