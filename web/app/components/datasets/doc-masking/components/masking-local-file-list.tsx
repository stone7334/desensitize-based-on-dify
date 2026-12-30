'use client'
import type { FC } from 'react'
import type { MaskingMappingOutput } from '@/service/knowledge/doc-masking-tasks'
import type { LocalFileInfo } from '@/service/knowledge/sensitive-detection'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancelButton,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { CheckboxGroup } from '@langgenius/dify-ui/checkbox-group'
import { cn } from '@langgenius/dify-ui/cn'
import { Pagination } from '@langgenius/dify-ui/pagination'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { toast } from '@langgenius/dify-ui/toast'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { Fragment, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import FileTypeIcon from '@/app/components/base/file-uploader/file-type-icon'
import { FileAppearanceTypeEnum } from '@/app/components/base/file-uploader/types'
import { isStandaloneImageFile, useAudioModelLabel, useDetectionModeLabel, useFaceModelLabel, useImageEngineLabel } from '@/app/components/datasets/hooks/use-detection-mode-label'
import { deleteDocMaskingTaskFile, getMaskingMappings } from '@/service/knowledge/doc-masking-tasks'
import { ollamaModeModel, openAICompatibleModeModel } from '@/service/knowledge/ner'
import { formatTime } from '@/utils/time'

const EXT_TO_FILE_TYPE: Record<string, FileAppearanceTypeEnum> = {
  pdf: FileAppearanceTypeEnum.pdf,
  docx: FileAppearanceTypeEnum.word,
  doc: FileAppearanceTypeEnum.word,
  txt: FileAppearanceTypeEnum.document,
  md: FileAppearanceTypeEnum.markdown,
  xlsx: FileAppearanceTypeEnum.excel,
  xls: FileAppearanceTypeEnum.excel,
  csv: FileAppearanceTypeEnum.excel,
  pptx: FileAppearanceTypeEnum.ppt,
  jpg: FileAppearanceTypeEnum.image,
  jpeg: FileAppearanceTypeEnum.image,
  png: FileAppearanceTypeEnum.image,
  bmp: FileAppearanceTypeEnum.image,
  webp: FileAppearanceTypeEnum.image,
  tif: FileAppearanceTypeEnum.image,
  tiff: FileAppearanceTypeEnum.image,
  wav: FileAppearanceTypeEnum.audio,
  mp3: FileAppearanceTypeEnum.audio,
  flac: FileAppearanceTypeEnum.audio,
  m4a: FileAppearanceTypeEnum.audio,
  aac: FileAppearanceTypeEnum.audio,
  ogg: FileAppearanceTypeEnum.audio,
  opus: FileAppearanceTypeEnum.audio,
  amr: FileAppearanceTypeEnum.audio,
  // Video containers (方案A): the same list feeds the 音视频 folder, where the
  // player chosen by the preview page depends on the extension.
  mp4: FileAppearanceTypeEnum.video,
  mov: FileAppearanceTypeEnum.video,
  m4v: FileAppearanceTypeEnum.video,
  mkv: FileAppearanceTypeEnum.video,
  avi: FileAppearanceTypeEnum.video,
  webm: FileAppearanceTypeEnum.video,
  flv: FileAppearanceTypeEnum.video,
  wmv: FileAppearanceTypeEnum.video,
  mpg: FileAppearanceTypeEnum.video,
  mpeg: FileAppearanceTypeEnum.video,
  ts: FileAppearanceTypeEnum.video,
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0)
    return '-'
  const KB = 1024
  if (bytes < KB)
    return `${bytes} B`
  const MB = KB * KB
  if (bytes < MB)
    return `${(bytes / KB).toFixed(1)} KB`
  const GB = MB * KB
  if (bytes < GB)
    return `${(bytes / MB).toFixed(1)} MB`
  return `${(bytes / GB).toFixed(2)} GB`
}

type MaskingPaginationProps = {
  className?: string
  current: number
  total: number
  limit?: number
  onChange: (page: number) => void
  onLimitChange?: (limit: number) => void
}

type MaskingLocalFileListProps = {
  datasetId: string
  files: LocalFileInfo[]
  selectedPaths: string[]
  onSelectedPathsChange: (next: string[]) => void
  isDetecting: boolean
  onPreviewFile: (file: LocalFileInfo) => void
  /** 橘色版本行点击按钮查看该任务的参数快照（自定义/基础参数，只读）。 */
  onViewCustomParams: (taskId: string) => void
  /** 列头排序：值直接使用后端白名单列名（original_name / size_bytes / updated_at）。 */
  sortBy: string
  sortDir: 'asc' | 'desc'
  onSortChange: (field: string) => void
  /** 分页（样式与「敏感信息检测（批次）」页一致）。 */
  pagination: MaskingPaginationProps
}

const MaskingLocalFileList: FC<MaskingLocalFileListProps> = ({
  datasetId,
  files = [],
  selectedPaths,
  onSelectedPathsChange,
  isDetecting,
  onPreviewFile,
  onViewCustomParams,
  sortBy,
  sortDir,
  onSortChange,
  pagination,
}) => {
  const { t } = useTranslation()
  const { t: tDataset } = useTranslation('dataset')
  const formatModeLabel = useDetectionModeLabel()
  const formatImageEngineLabel = useImageEngineLabel()
  const formatAudioModelLabel = useAudioModelLabel()
  const formatFaceModelLabel = useFaceModelLabel()
  const pageSize = pagination.limit ?? 50
  const totalPages = Math.max(Math.ceil(pagination.total / pageSize), 1)

  // Filter out Word temp lock files (~$...)
  const visibleFiles = useMemo(
    () => files.filter(f => !f.name.startsWith('~$')),
    [files],
  )

  const allPaths = useMemo(() => visibleFiles.map(f => f.absolute_path), [visibleFiles])

  // 版本明细懒加载：列表接口已返回 masked_version_count 供「x 个版本」角标
  // 直接展示；只有用户点击展开某一行时，才按单个源文件拉取版本明细，
  // 避免整页路径拼成超长请求，也支持大目录（服务端分页）场景。
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set())
  const toggleExpanded = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path))
        next.delete(path)
      else
        next.add(path)
      return next
    })
  }, [])

  const expandedFiles = useMemo(
    () => visibleFiles.filter(f => f.masked && expandedPaths.has(f.absolute_path)),
    [visibleFiles, expandedPaths],
  )
  // Backend keys mappings by the normcase'd path (lowercased on Windows);
  // accept the exact key as well so non-Windows deployments keep matching.
  const { versionsByPath, versionsLoadingPaths } = useQueries({
    queries: expandedFiles.map(file => ({
      queryKey: ['doc-masking-mappings', datasetId, file.absolute_path],
      queryFn: () => getMaskingMappings(datasetId, [file.absolute_path]),
      staleTime: 30_000,
    })),
    combine: (results) => {
      const versionsByPath = new Map<string, MaskingMappingOutput[]>()
      const versionsLoadingPaths = new Set<string>()
      expandedFiles.forEach((file, index) => {
        const result = results[index]
        if (result?.isLoading)
          versionsLoadingPaths.add(file.absolute_path)
        const data = result?.data
        if (!data)
          return
        const mappings = data.mappings
        versionsByPath.set(
          file.absolute_path,
          mappings[file.absolute_path] ?? mappings[file.absolute_path.toLowerCase()] ?? [],
        )
      })
      return { versionsByPath, versionsLoadingPaths }
    },
  })

  // 橙色版本行删除：目标版本（task_file_id + 展示名）与进行中标记。
  const queryClient = useQueryClient()
  const [deleteTarget, setDeleteTarget] = useState<{ id: string, name: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const handleConfirmDeleteVersion = useCallback(async () => {
    if (!deleteTarget || deleting)
      return
    setDeleting(true)
    try {
      const res = await deleteDocMaskingTaskFile(datasetId, deleteTarget.id)
      // artifact_deleted=false 表示数据库行已删除、但产物文件清理失败，
      // 需要明确提示，避免用户以为磁盘/对象存储也干净了。
      if (res.artifact_deleted)
        toast.success(t('docMasking.deleteVersionSuccess', { ns: 'datasetDocuments' }))
      else
        toast.warning(t('docMasking.deleteVersionArtifactFailed', { ns: 'datasetDocuments' }))
      setDeleteTarget(null)
      // 版本角标与橙色子行来自 mappings，源文件的「已脱敏 / 脱敏时间」来自
      // 文件列表，两个查询都必须失效，否则删掉的版本还留在界面上。
      queryClient.invalidateQueries({ queryKey: ['doc-masking-mappings', datasetId] })
      queryClient.invalidateQueries({ queryKey: ['docMaskingFiles', datasetId] })
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('docMasking.deleteVersionFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setDeleting(false)
    }
  }, [datasetId, deleteTarget, deleting, queryClient, t])

  const getVersions = useCallback((path: string): MaskingMappingOutput[] => {
    return versionsByPath.get(path) ?? []
  }, [versionsByPath])

  // 角标数量：优先用已加载的版本明细（删除版本后立即准确），未展开时
  // 直接用列表接口返回的 masked_version_count。
  const getVersionCount = useCallback((file: LocalFileInfo): number => {
    if (!file.masked)
      return 0
    const loaded = versionsByPath.get(file.absolute_path)
    if (loaded)
      return loaded.length
    return file.masked_version_count ?? 0
  }, [versionsByPath])

  // Orange flat rows whose green parent is in the list are always folded
  // under that parent (visible only when expanded) and must not render
  // again at their list position.
  const foldedOutputPaths = useMemo(() => {
    const folded = new Set<string>()
    for (const versions of versionsByPath.values()) {
      for (const version of versions)
        folded.add(version.output_path.toLowerCase())
    }
    return folded
  }, [versionsByPath])

  // Sequence numbers renumber continuously over actually rendered rows,
  // skipping ones folded under their green parent.
  const displayNumbers = useMemo(() => {
    const numbers = new Map<string, number>()
    let seq = 0
    for (const f of visibleFiles) {
      if (f.masked_copy && foldedOutputPaths.has(f.absolute_path.toLowerCase()))
        continue
      seq += 1
      numbers.set(f.absolute_path, seq)
    }
    return numbers
  }, [visibleFiles, foldedOutputPaths])

  // Detection-mode labels shared with the detection task pages, prefixed with
  // the provider name so the badge shows e.g. "Ollama · MemPrivacy-4B-RL".
  // RaNER 版本额外带上该行记录的槽位 key，按"当时实际用的模型"显示。
  const modeLabel = useCallback((mode: string, ranerModelKey?: string | null) => {
    const openAIModel = openAICompatibleModeModel(mode)
    if (openAIModel)
      return formatModeLabel(mode, openAIModel, ranerModelKey)
    const ollamaModel = ollamaModeModel(mode)
    if (ollamaModel)
      return formatModeLabel(mode, ollamaModel, ranerModelKey)
    const key = mode === '2'
      ? 'detectionTasks.mode.memprivacy4b'
      : mode === '3'
        ? 'detectionTasks.mode.memprivacy17b'
        : 'detectionTasks.mode.raner'
    return formatModeLabel(mode, tDataset(key), ranerModelKey)
  }, [tDataset, formatModeLabel])

  const handleSelectAll = useCallback((checked: boolean) => {
    if (checked) {
      const merged = Array.from(new Set([...selectedPaths, ...allPaths]))
      onSelectedPathsChange(merged)
    }
    else {
      onSelectedPathsChange(selectedPaths.filter(id => !allPaths.includes(id)))
    }
  }, [selectedPaths, allPaths, onSelectedPathsChange])

  const handleSelectOne = useCallback((path: string, checked: boolean) => {
    if (checked)
      onSelectedPathsChange([...selectedPaths, path])
    else
      onSelectedPathsChange(selectedPaths.filter(id => id !== path))
  }, [selectedPaths, onSelectedPathsChange])

  const allSelected = allPaths.length > 0 && allPaths.every(p => selectedPaths.includes(p))

  // Files supported by the before/after compare view (docx-preview, the
  // Univer-based xlsx compare page, or the react-pdf-highlighter view).
  // Legacy .doc is converted to .docx, .xls to .xlsx and .pptx to .pdf on
  // the fly by the backend download endpoint.  CSV renders in the Univer
  // compare view too (univer-file-import supports csv natively).  Audio
  // containers render in the audio compare view (player + transcript
  // segments) and video containers in the same view with a <video>
  // player (方案A).
  const isPreviewable = (file: LocalFileInfo) => {
    const ext = file.extension?.toLowerCase()
    return ext === 'docx' || ext === 'doc' || ext === 'xlsx' || ext === 'xls' || ext === 'csv' || ext === 'pdf' || ext === 'pptx' || ext === 'txt'
      || ext === 'html' || ext === 'htm'
      || ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'bmp' || ext === 'webp' || ext === 'tif' || ext === 'tiff'
      || ext === 'wav' || ext === 'mp3' || ext === 'flac' || ext === 'm4a' || ext === 'aac' || ext === 'ogg' || ext === 'opus' || ext === 'amr'
      || ext === 'mp4' || ext === 'mov' || ext === 'm4v' || ext === 'mkv' || ext === 'avi' || ext === 'webm'
      || ext === 'flv' || ext === 'wmv' || ext === 'mpg' || ext === 'mpeg' || ext === 'ts'
  }

  const renderStatus = (file: LocalFileInfo) => {
    if (file.masked) {
      return (
        <span
          className="inline-flex items-center"
          title={t('docMasking.statusMasked', { ns: 'datasetDocuments' })}
        >
          <StatusDot status="success" className="mr-2" />
          <span className="text-xs">
            {t('docMasking.statusMasked', { ns: 'datasetDocuments' })}
          </span>
        </span>
      )
    }
    if (file.masked_copy) {
      return (
        <span
          className="inline-flex items-center"
          title={t('docMasking.statusMaskedCopy', { ns: 'datasetDocuments' })}
        >
          <StatusDot
            status="normal"
            className="mr-2 border-util-colors-orange-orange-500 bg-util-colors-orange-orange-500 shadow-none"
          />
          <span className="text-xs">
            {t('docMasking.statusMaskedCopy', { ns: 'datasetDocuments' })}
          </span>
        </span>
      )
    }
    return (
      <span
        className="inline-flex items-center"
        title={t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' })}
      >
        <StatusDot status="disabled" className="mr-2" />
        <span className="text-xs text-text-tertiary">
          {t('sensitiveDetection.localFile.statusPending', { ns: 'datasetDocuments' })}
        </span>
      </span>
    )
  }

  // 列头排序：点击同一列切换升降序，箭头指示当前排序字段与方向；
  // 排序值直接传给后端（后台排序），列表顺序由服务端返回。
  const renderSortableHeader = (field: string, label: string, className?: string) => (
    <td className={className}>
      <button
        type="button"
        className="flex items-center bg-transparent p-0 text-left hover:text-text-secondary"
        onClick={() => onSortChange(field)}
      >
        {label}
        <span
          className={cn(
            'ml-0.5 i-ri-arrow-down-line size-3 transition-all',
            sortBy === field ? 'text-text-tertiary' : 'text-text-disabled',
            sortBy === field && sortDir !== 'desc' ? 'rotate-180' : '',
          )}
        />
      </button>
    </td>
  )

  return (
    <div className="relative mt-3 flex size-full flex-col">
      <CheckboxGroup
        value={selectedPaths}
        onValueChange={nextSelectedPaths => onSelectedPathsChange(nextSelectedPaths)}
        allValues={allPaths}
        className={cn('dt-scroll relative h-0 grow overflow-x-auto')}
        onMouseEnter={(e) => {
          e.currentTarget.classList.add('dt-scroll-hover')
        }}
        onMouseLeave={(e) => {
          e.currentTarget.classList.remove('dt-scroll-hover')
        }}
      >
        <table className="w-[1068px] min-w-[1068px] table-fixed border-collapse border-0 text-sm">
          <thead className="sticky top-0 z-10 h-8 border-b border-divider-subtle bg-components-panel-bg text-xs/8 font-medium text-text-tertiary uppercase">
            <tr>
              <td className="w-12">
                <div className="flex items-center" onClick={e => e.stopPropagation()}>
                  <Checkbox
                    className="mr-2 shrink-0"
                    checked={allSelected}
                    onCheckedChange={handleSelectAll}
                    aria-label={t('operation.selectAll', { ns: 'common' })}
                  />
                  #
                </div>
              </td>
              {renderSortableHeader(
                'original_name',
                t('list.table.header.fileName', { ns: 'datasetDocuments' }),
                'w-[460px]',
              )}
              {renderSortableHeader(
                'size_bytes',
                t('sensitiveDetection.localFile.fileSize', { ns: 'datasetDocuments' }),
                'w-24',
              )}
              <td className="w-32">
                {t('sensitiveDetection.localFile.columnAvailable', { ns: 'datasetDocuments' })}
              </td>
              {renderSortableHeader(
                'updated_at',
                t('sensitiveDetection.localFile.columnModTime', { ns: 'datasetDocuments' }),
                'w-32',
              )}
              <td className="w-32">
                {t('docMasking.columnMaskedTime', { ns: 'datasetDocuments' })}
              </td>
              <td className="w-20">
                {t('list.table.header.action', { ns: 'datasetDocuments' })}
              </td>
            </tr>
          </thead>
          <tbody className="text-text-secondary">
            {visibleFiles.map((file) => {
              const isSelected = selectedPaths.includes(file.absolute_path)
              const canPreview = isPreviewable(file)
              const isMaskedCopy = !!file.masked_copy
              // When its green parent is expanded this orange flat row is
              // rendered as a child of that parent instead.
              const isFolded = isMaskedCopy && foldedOutputPaths.has(file.absolute_path.toLowerCase())
              if (isFolded)
                return null
              const versions = file.masked ? getVersions(file.absolute_path) : []
              const versionCount = getVersionCount(file)
              const isExpanded = expandedPaths.has(file.absolute_path)
              // Colour the whole row's text by masking status: masked source →
              // green, masked copy → orange, everything else keeps defaults.
              const rowTextColor = file.masked_copy
                ? 'text-util-colors-orange-orange-600'
                : file.masked
                  ? 'text-util-colors-green-green-600'
                  : ''
              const cellTextColor = rowTextColor ? '' : 'text-text-tertiary'
              return (
                <Fragment key={file.absolute_path}>
                  <tr
                    className={cn(
                      'h-8 border-b border-divider-subtle hover:bg-background-default-hover',
                      rowTextColor,
                    )}
                  >
                    <td className={cn('text-left align-middle text-xs', cellTextColor)} onClick={e => e.stopPropagation()}>
                      <div className="flex items-center">
                        <Checkbox
                          checked={isSelected}
                          disabled={isMaskedCopy}
                          onCheckedChange={checked => handleSelectOne(file.absolute_path, !!checked)}
                          className={cn('mr-2 shrink-0', isMaskedCopy && 'opacity-40')}
                          aria-label={t('operation.select', { ns: 'common' })}
                        />
                        {displayNumbers.get(file.absolute_path)}
                      </div>
                    </td>
                    <td>
                      <div
                        className={`mr-6 flex w-full min-w-0 items-center ${isMaskedCopy ? 'ml-6' : ''} ${canPreview ? 'cursor-pointer' : ''}`}
                        onClick={() => canPreview && onPreviewFile(file)}
                        title={file.absolute_path}
                      >
                        <FileTypeIcon
                          type={EXT_TO_FILE_TYPE[file.extension] ?? FileAppearanceTypeEnum.document}
                          size="sm"
                        />
                        <span className={`min-w-0 grow truncate ${isMaskedCopy ? 'text-xs' : 'text-sm'} ${canPreview ? 'cursor-pointer hover:underline' : ''}`}>
                          {file.name}
                        </span>
                      </div>
                    </td>
                    <td className={cn('text-xs', cellTextColor)}>
                      {formatFileSize(file.size)}
                    </td>
                    <td className="text-left">
                      <div className="flex items-center">
                        {renderStatus(file)}
                        {versionCount > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleExpanded(file.absolute_path)
                            }}
                            aria-expanded={isExpanded}
                            title={t('docMasking.toggleVersions', { ns: 'datasetDocuments' })}
                            className="ml-2 inline-flex h-[18px] shrink-0 cursor-pointer items-center rounded-full bg-orange-50 px-1.5 text-[11px] font-medium text-orange-600 hover:bg-orange-100"
                          >
                            {t('docMasking.versionBadge', { ns: 'datasetDocuments', count: versionCount })}
                          </button>
                        )}
                      </div>
                    </td>
                    <td className={cn('text-xs', cellTextColor)}>
                      {file.mtime
                        ? formatTime({ date: file.mtime * 1000, dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }) })
                        : '-'}
                    </td>
                    <td className={cn('text-xs', cellTextColor)}>
                      {file.masked_at
                        ? formatTime({ date: file.masked_at * 1000, dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }) })
                        : '-'}
                    </td>
                    <td>
                      <div className="flex items-center" onClick={e => e.stopPropagation()}>
                        {canPreview && (
                          <button
                            type="button"
                            disabled={isDetecting}
                            aria-label={t('docMasking.previewCompare', { ns: 'datasetDocuments' })}
                            title={t('docMasking.previewCompare', { ns: 'datasetDocuments' })}
                            className="mr-1 h-6 w-6 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                            onClick={() => onPreviewFile(file)}
                          >
                            <span className="i-ri-find-replace-line inline-block size-4 align-middle text-components-button-secondary-text" />
                          </button>
                        )}
                        <span className="i-ri-more-fill inline-block size-4 align-middle text-components-button-secondary-text" />
                      </div>
                    </td>
                  </tr>
                  {isExpanded && (versionsLoadingPaths.has(file.absolute_path) || versions.length > 0) && (
                    <tr className="border-b border-divider-subtle bg-orange-50/50">
                      <td colSpan={7} className="p-0">
                        <div className="ml-3 border-l-2 border-orange-200">
                          {versions.length === 0 && versionsLoadingPaths.has(file.absolute_path) && (
                            <div className="flex min-h-8 items-center py-1 pl-4">
                              <span className="i-ri-loader-4-line size-4 animate-spin text-text-tertiary" aria-hidden="true" />
                            </div>
                          )}
                          {versions.map((version, vIndex) => {
                            const outExt = (version.output_file_name ?? '').split('.').pop()?.toLowerCase() ?? ''
                            // Library-mode masked copies are storage-only (no
                            // user_upload_files row), so they never appear in
                            // visibleFiles — fall back to the mapping payload.
                            const outputFile = visibleFiles.find(
                              f => f.absolute_path.toLowerCase() === version.output_path.toLowerCase(),
                            ) ?? (version.output_file_name
                              ? {
                                  name: version.output_file_name,
                                  absolute_path: version.output_path,
                                  extension: outExt,
                                  size: version.file_size ?? 0,
                                  mtime: 0,
                                }
                              : undefined)
                            const isLatest = vIndex === versions.length - 1
                            const viewParamsLabel = version.params_source === 'custom'
                              ? t('docMasking.viewCustomParams', { ns: 'datasetDocuments' })
                              : t('docMasking.viewBaseParams', { ns: 'datasetDocuments' })
                            const entityTotal = version.text_entities_count + version.image_entities_count
                            const textModelLabel = modeLabel(version.mode, version.raner_model_key)
                            const imageModelLabel = formatImageEngineLabel(version.image_engine)
                            const audioModelLabel = formatAudioModelLabel(version.audio_model)
                            const faceModelLabel = formatFaceModelLabel(version.face_model)
                            // 独立图片在 VL 类（非 OCR）图像引擎下只跑了视觉模型，文本检测
                            // 模型未参与，隐藏蓝色文本徽标只显示紫色图像模型徽标；OCR 引擎
                            // 两者都参与，均显示；历史版本无 image_engine 时回退原文本徽标。
                            const hideTextModelLabel = isStandaloneImageFile(version.output_file_name ?? file.name)
                              && !!imageModelLabel
                              && version.image_engine !== 'ocr'
                            return (
                              <div
                                key={version.task_file_id}
                                className="flex min-h-8 items-center gap-2 py-1 pr-3 pl-4"
                              >
                                <FileTypeIcon
                                  type={EXT_TO_FILE_TYPE[outExt] ?? FileAppearanceTypeEnum.document}
                                  size="sm"
                                  className="ml-6"
                                />
                                <span
                                  className="min-w-0 grow truncate text-xs text-util-colors-orange-orange-600"
                                  title={version.output_file_name ?? version.output_path}
                                >
                                  {version.output_file_name
                                    ?? version.output_path.split(/[\\/]/).pop()}
                                </span>
                                {/* Fixed-width slots keep the model badges' left edge
                                    aligned across rows regardless of label lengths,
                                    entity-count digits, or trailing elements. Text and
                                    image / audio model badges stack vertically (one model per
                                    line) so each label gets the slot's full width. */}
                                <span className="flex w-[300px] shrink-0 flex-col items-start gap-0.5 overflow-hidden">
                                  {!hideTextModelLabel && (
                                    <span
                                      className="inline-flex h-[18px] max-w-full min-w-0 items-center rounded bg-[#eff4ff] px-1.5 system-xs-medium text-[#1d4ed8]"
                                      title={textModelLabel}
                                    >
                                      <span className="truncate">{textModelLabel}</span>
                                      {typeof version.scope_enabled_count === 'number' && (
                                        <span className="ml-1 shrink-0">
                                          检测范围
                                          {version.scope_enabled_count}
                                          项
                                        </span>
                                      )}
                                    </span>
                                  )}
                                  {imageModelLabel && (
                                    <span
                                      className="inline-flex h-[18px] max-w-full min-w-0 items-center rounded bg-[#f5f3ff] px-1.5 system-xs-medium text-[#6d28d9]"
                                      title={imageModelLabel}
                                    >
                                      <span className="truncate">{imageModelLabel}</span>
                                    </span>
                                  )}
                                  {audioModelLabel && (
                                    <span
                                      className="inline-flex h-[18px] max-w-full min-w-0 items-center rounded bg-[#ecfeff] px-1.5 system-xs-medium text-[#0e7490]"
                                      title={audioModelLabel}
                                    >
                                      <span className="truncate">{audioModelLabel}</span>
                                    </span>
                                  )}
                                  {faceModelLabel && (
                                    <span
                                      className="inline-flex h-[18px] max-w-full min-w-0 items-center rounded bg-[#fdf2f8] px-1.5 system-xs-medium text-[#be185d]"
                                      title={faceModelLabel}
                                    >
                                      <span className="truncate">{faceModelLabel}</span>
                                    </span>
                                  )}
                                </span>
                                <span className="flex w-20 shrink-0 justify-end">
                                  <span className="inline-flex h-[18px] items-center rounded bg-black/5 px-1.5 system-xs-medium text-text-tertiary">
                                    {t('docMasking.entityCountBadge', {
                                      ns: 'datasetDocuments',
                                      count: entityTotal,
                                    })}
                                  </span>
                                </span>
                                {/* Always render so every version row keeps the same
                                    badge stack width; non-latest rows reserve the space
                                    invisibly, keeping the model badge vertically aligned. */}
                                <span
                                  className={cn(
                                    'inline-flex h-[18px] shrink-0 items-center rounded bg-green-50 px-1.5 system-xs-medium text-green-700',
                                    !isLatest && 'invisible',
                                  )}
                                >
                                  {t('docMasking.latestVersion', { ns: 'datasetDocuments' })}
                                </span>
                                <span className="w-20 shrink-0 text-right text-xs text-text-tertiary">
                                  {outputFile ? formatFileSize(outputFile.size) : '-'}
                                </span>
                                <span className="w-32 shrink-0 text-xs text-text-tertiary">
                                  {version.masked_at
                                    ? formatTime({
                                        date: new Date(version.masked_at).getTime(),
                                        dateFormat: t('segment.dateTimeFormat', { ns: 'datasetDocuments' }),
                                      })
                                    : '-'}
                                </span>
                                {/* Always reserve the button slot (invisible when the
                                    output file is missing or not previewable) so the
                                    badge stack never shifts between rows. */}
                                <button
                                  type="button"
                                  disabled={isDetecting}
                                  aria-label={t('docMasking.previewCompare', { ns: 'datasetDocuments' })}
                                  title={t('docMasking.previewCompare', { ns: 'datasetDocuments' })}
                                  className={cn(
                                    'h-6 w-6 shrink-0 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-50',
                                    !(outputFile && isPreviewable(outputFile) && isPreviewable(file)) && 'invisible',
                                  )}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    // 预览对比页以「源文件标识」为入口：左栏加载
                                    // 源文件，右栏由 by-file 解析脱敏版本。
                                    // 橘色子行的 absolute_path 是 storage key，
                                    // 不能作为源文件标识传入，必须用父行路径；
                                    // masking_task_file_id 指定预览该历史版本
                                    // （点哪行看哪行），缺省为最新版本。
                                    if (outputFile && isPreviewable(outputFile) && isPreviewable(file))
                                      onPreviewFile({ ...file, masking_task_file_id: version.task_file_id })
                                  }}
                                >
                                  <span className="i-ri-find-replace-line inline-block size-4 align-middle text-components-button-secondary-text" />
                                </button>
                                {/* 每个脱敏版本的任务参数快照都已冻结（自定义或基础
                                    参数执行时生成），统一显示只读查看入口。 */}
                                <button
                                  type="button"
                                  disabled={isDetecting}
                                  aria-label={viewParamsLabel}
                                  title={viewParamsLabel}
                                  className="h-6 w-6 shrink-0 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-50"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    onViewCustomParams(version.task_id)
                                  }}
                                >
                                  <span className="i-ri-equalizer-2-line inline-block size-4 align-middle text-components-button-secondary-text" />
                                </button>
                                {/* 删除该版本：行、实体明细、用量与产物本体一起删；
                                    每行都渲染（宽度固定），保持徽标栈左右对齐。 */}
                                <button
                                  type="button"
                                  disabled={deleting}
                                  aria-label={t('docMasking.deleteVersion', { ns: 'datasetDocuments' })}
                                  title={t('docMasking.deleteVersion', { ns: 'datasetDocuments' })}
                                  className="h-6 w-6 shrink-0 cursor-pointer rounded-md border-none p-1 hover:bg-state-base-hover hover:text-text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setDeleteTarget({
                                      id: version.task_file_id,
                                      name: version.output_file_name
                                        ?? version.output_path.split(/[\\/]/).pop()
                                        ?? file.name,
                                    })
                                  }}
                                >
                                  <span className="i-ri-delete-bin-line inline-block size-4 align-middle" />
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </CheckboxGroup>

      {!!pagination.total && (
        <Pagination
          className="shrink-0"
          page={pagination.current + 1}
          totalPages={totalPages}
          onPageChange={page => pagination.onChange(page - 1)}
          labels={{
            previous: t('pagination.previous', { ns: 'common' }),
            next: t('pagination.next', { ns: 'common' }),
            editPageNumber: (page, totalPages) => t('pagination.editPageNumber', { ns: 'common', page, totalPages }),
            pageNumberInput: t('pagination.pageNumber', { ns: 'common' }),
          }}
          pageSize={pagination.onLimitChange
            ? {
                value: pageSize,
                options: [10, 25, 50],
                onValueChange: pagination.onLimitChange,
                label: t('pagination.perPage', { ns: 'common' }),
                ariaLabel: t('pagination.perPage', { ns: 'common' }),
              }
            : undefined}
        />
      )}

      {/* 删除脱敏副本二次确认：产物、实体明细、用量记录一并删除且不可恢复。 */}
      <AlertDialog open={!!deleteTarget} onOpenChange={open => !open && !deleting && setDeleteTarget(null)}>
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('docMasking.deleteVersion', { ns: 'datasetDocuments' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="w-full system-md-regular wrap-break-word whitespace-pre-wrap text-text-tertiary">
              {t('docMasking.deleteVersionConfirmDesc', {
                ns: 'datasetDocuments',
                name: deleteTarget?.name ?? '',
              })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>{t('operation.cancel', { ns: 'common' })}</AlertDialogCancelButton>
            <AlertDialogConfirmButton loading={deleting} disabled={deleting} onClick={handleConfirmDeleteVersion}>
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default MaskingLocalFileList
