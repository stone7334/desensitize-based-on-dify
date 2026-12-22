'use client'

import type { UseQueryResult } from '@tanstack/react-query'
import type { CandidateFile, ComparisonRun } from './types'
import type { MaskedTaskFileEntitiesResponse, MaskingMappingOutput } from '@/service/knowledge/doc-masking-tasks'
import type { UserUploadFile } from '@/service/knowledge/file-manager'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { isStandaloneImageFile, useAudioModelLabel, useDetectionModeLabel, useFaceModelLabel, useImageEngineLabel } from '@/app/components/datasets/hooks/use-detection-mode-label'
import { getMaskedTaskFileEntities, getMaskingMappings } from '@/service/knowledge/doc-masking-tasks'
import { fetchFiles, fetchFolderTree, filterFolderTree, RESTRICTED_SYSTEM_FOLDER_KINDS } from '@/service/knowledge/file-manager'
import { ollamaModeModel, openAICompatibleModeModel } from '@/service/knowledge/ner'

/** 文档库文件的稳定标识：后端 ``filemanager://<file_id>/<name>``。 */
const LIBRARY_FILE_PREFIX = 'filemanager://'

/** 单次 mappings 查询上限（POST JSON body，后端上限 1000 条）。 */
const MAX_PATHS_PER_QUERY = 200

function libraryFilePath(file: UserUploadFile): string {
  return `${LIBRARY_FILE_PREFIX}${file.id}/${file.original_name}`
}

/**
 * 模型归一 key：RaNER 的 ``mode`` 无法区分 base/large/简历 三个槽位，
 * 必须把 ``raner_model_key`` 一起纳入，否则三个模型会被当成同一个。
 * 图像检测引擎（``image_engine``）同样决定实际模型：独立图片在 VL 类引擎
 * 下只跑了视觉模型，同一文件用不同图像引擎脱敏的版本也应分列比对；历史
 * 行两者为空，等价于原 key。
 */
function modelKeyOf(version: MaskingMappingOutput): string {
  return `${version.mode}::${version.raner_model_key ?? ''}::${version.image_engine ?? ''}::${version.audio_model ?? ''}::${version.face_model ?? ''}`
}

/**
 * 检测模式展示名，与「文档脱敏」文件列表的版本徽标保持一致
 * （``Ollama · MemPrivacy-4B-RL``、``正则+RAner模型（中文通用领域base）``）。
 */
function useMaskingModeLabel() {
  const formatModeLabel = useDetectionModeLabel()
  const { t } = useTranslation('dataset')

  return useCallback((mode: string, ranerModelKey?: string | null) => {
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
    return formatModeLabel(mode, t(key), ranerModelKey)
  }, [formatModeLabel, t])
}

/** 左栏目录树：隐藏 02/03 系统库，只保留用户库。 */
export function useFileManagerTree(datasetId: string) {
  const query = useQuery({
    queryKey: ['fileManagerTree', datasetId],
    queryFn: () => fetchFolderTree(datasetId),
    staleTime: 30_000,
  })

  const tree = useMemo(
    () => filterFolderTree(query.data?.tree ?? [], RESTRICTED_SYSTEM_FOLDER_KINDS),
    [query.data],
  )

  return { tree, isLoading: query.isLoading, refetch: query.refetch }
}

/**
 * 当前文件夹下可参与比对的源文件。
 *
 * 只有「已检测（脱敏）且检测次数 ≥ 2」的文件才有比对价值：单次检测
 * 没有对照物，列出来只会让用户白点一次。
 */
export function useMaskedFileCandidates(datasetId: string, folderId: string | null) {
  const filesQuery = useQuery({
    queryKey: ['fileManagerFiles', datasetId, folderId],
    queryFn: () => fetchFiles(datasetId, folderId),
    enabled: !!datasetId && !!folderId,
    staleTime: 30_000,
  })

  const files = useMemo(() => filesQuery.data?.files ?? [], [filesQuery.data])
  const maskedFiles = useMemo(() => files.filter(file => file.masked), [files])
  const paths = useMemo(
    () => maskedFiles.slice(0, MAX_PATHS_PER_QUERY).map(libraryFilePath),
    [maskedFiles],
  )

  const mappingsQuery = useQuery({
    queryKey: ['doc-masking-mappings', datasetId, paths.join('|')],
    queryFn: () => getMaskingMappings(datasetId, paths),
    enabled: !!datasetId && paths.length > 0,
    staleTime: 30_000,
  })

  const candidates = useMemo<CandidateFile[]>(() => {
    const mappings = mappingsQuery.data?.mappings ?? {}
    const list: CandidateFile[] = []
    for (const file of maskedFiles) {
      const path = libraryFilePath(file)
      const versions = mappings[path] ?? mappings[path.toLowerCase()] ?? []
      if (versions.length < 2)
        continue
      const latest = versions.at(-1)
      list.push({
        path,
        name: file.original_name,
        versionCount: versions.length,
        modelCount: new Set(versions.map(modelKeyOf)).size,
        latestMaskedAt: latest?.masked_at ?? null,
      })
    }
    return list.sort((a, b) => (b.latestMaskedAt ?? '').localeCompare(a.latestMaskedAt ?? ''))
  }, [maskedFiles, mappingsQuery.data])

  return {
    candidates,
    maskedFileCount: maskedFiles.length,
    fileCount: files.length,
    isLoading: filesQuery.isLoading || (paths.length > 0 && mappingsQuery.isLoading),
    isFetching: filesQuery.isFetching || mappingsQuery.isFetching,
    refetch: () => {
      void filesQuery.refetch()
      void mappingsQuery.refetch()
    },
  }
}

type EntityLoadState = {
  entities: Array<MaskedTaskFileEntitiesResponse | null>
  loading: boolean
  failed: number
}

function combineEntityResults(
  results: UseQueryResult<MaskedTaskFileEntitiesResponse>[],
): EntityLoadState {
  return {
    entities: results.map(result => result.data ?? null),
    loading: results.some(result => result.isLoading),
    failed: results.filter(result => result.isError).length,
  }
}

/**
 * 选中文件的全部检测运行（每个脱敏版本一条）。
 *
 * 实体明细必须按版本逐个拉取（后端按 ``task_file_id`` 提供），因此这里
 * 用 useQueries 并发；单个版本失败只降级该模型，不影响其它模型的比对。
 */
export function useComparisonRuns(datasetId: string, filePath: string | null) {
  const formatModeLabel = useMaskingModeLabel()
  const formatImageEngineLabel = useImageEngineLabel()
  const formatAudioModelLabel = useAudioModelLabel()
  const formatFaceModelLabel = useFaceModelLabel()
  const { t } = useTranslation('dataset')

  const versionsQuery = useQuery({
    queryKey: ['doc-masking-mappings', datasetId, filePath ?? ''],
    queryFn: () => getMaskingMappings(datasetId, filePath ? [filePath] : []),
    enabled: !!datasetId && !!filePath,
    staleTime: 30_000,
  })

  const versions = useMemo<MaskingMappingOutput[]>(() => {
    if (!filePath)
      return []
    const mappings = versionsQuery.data?.mappings ?? {}
    return mappings[filePath] ?? mappings[filePath.toLowerCase()] ?? []
  }, [versionsQuery.data, filePath])

  const entityState = useQueries({
    queries: versions.map(version => ({
      queryKey: ['doc-masking-task-file-entities', datasetId, version.task_file_id],
      queryFn: () => getMaskedTaskFileEntities(datasetId, version.task_file_id),
      staleTime: 60_000,
    })),
    combine: combineEntityResults,
  })

  const runs = useMemo<ComparisonRun[]>(() => {
    const list: ComparisonRun[] = []
    // 同模型多次检测时在标签后补「第 N 次」：图例、卡片、列头会同时出现同名的两列。
    const totalByModel = new Map<string, number>()
    for (const version of versions) {
      const key = modelKeyOf(version)
      totalByModel.set(key, (totalByModel.get(key) ?? 0) + 1)
    }
    const seenByModel = new Map<string, number>()

    versions.forEach((version, index) => {
      const modelKey = modelKeyOf(version)
      const ordinal = (seenByModel.get(modelKey) ?? 0) + 1
      seenByModel.set(modelKey, ordinal)

      const entities = entityState.entities[index]
      if (!entities)
        return
      const textLabel = formatModeLabel(version.mode, version.raner_model_key)
      const imageLabel = formatImageEngineLabel(version.image_engine)
      const audioLabel = formatAudioModelLabel(version.audio_model)
      const faceLabel = formatFaceModelLabel(version.face_model)
      // 与橙色版本行一致：独立图片在 VL 类（非 OCR）引擎下文本模型未参与，
      // 标签只显示图像模型；其余用到图像/音频/人像模型的版本按实际参与模型叠加。
      const labelParts: string[] = [textLabel]
      if (imageLabel) {
        if (isStandaloneImageFile(filePath ?? '') && version.image_engine !== 'ocr')
          labelParts.splice(0, labelParts.length, imageLabel)
        else
          labelParts.push(imageLabel)
      }
      if (audioLabel)
        labelParts.push(audioLabel)
      if (faceLabel)
        labelParts.push(faceLabel)
      const baseLabel = labelParts.join(' + ')
      list.push({
        taskFileId: version.task_file_id,
        taskName: version.task_name,
        modelKey,
        modelLabel: (totalByModel.get(modelKey) ?? 1) > 1
          ? t('modelComparison.runLabel', { label: baseLabel, index: ordinal })
          : baseLabel,
        maskedAt: version.masked_at,
        textEntities: entities.text_entities ?? [],
        imageEntityCount: entities.image_entities_count ?? 0,
      })
    })
    return list
  }, [versions, entityState, formatModeLabel, formatImageEngineLabel, formatAudioModelLabel, formatFaceModelLabel, filePath, t])

  return {
    runs,
    versionCount: versions.length,
    isLoading: versionsQuery.isLoading || entityState.loading,
    failedCount: entityState.failed,
    refetch: () => {
      void versionsQuery.refetch()
    },
  }
}
