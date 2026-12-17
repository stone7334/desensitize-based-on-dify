'use client'

import type { ComparisonRun } from './types'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { cn } from '@langgenius/dify-ui/cn'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { buildComparison } from './comparison'
import ModelComparisonConsensus from './consensus-bar'
import ModelComparisonEntityList from './entity-list'
import ModelComparisonFilePicker from './file-picker'
import ModelComparisonScoreCards from './model-score-cards'
import ModelComparisonTypeMatrix from './type-matrix'
import { useComparisonRuns } from './use-comparison-data'

type Props = {
  datasetId: string
}

function fileNameOf(path: string): string {
  const segments = path.split('/')
  return segments.slice(3).join('/') || path
}

/**
 * 勾选记忆：按「数据集 + 源文件路径」分别记住上次点「确定」后的参与模型。
 *
 * 同一个数据集里不同源文件的检测集合不同，所以不能共用一份记录；
 * 换文件时各自还原，互不影响。
 */
const RUN_FILTER_STORAGE_PREFIX = 'modelComparison.runFilter'

type PersistedRunFilterStore = Record<string, string[]>

function readRunFilterStore(datasetId: string): PersistedRunFilterStore {
  if (typeof window === 'undefined')
    return {}
  try {
    const raw = window.localStorage.getItem(`${RUN_FILTER_STORAGE_PREFIX}.${datasetId}`)
    if (!raw)
      return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object')
      return {}
    const store: PersistedRunFilterStore = {}
    for (const [path, keys] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(keys))
        store[path] = keys.filter((key): key is string => typeof key === 'string')
    }
    return store
  }
  catch {
    return {}
  }
}

function writeRunFilterStore(datasetId: string, store: PersistedRunFilterStore) {
  if (typeof window === 'undefined')
    return
  try {
    window.localStorage.setItem(`${RUN_FILTER_STORAGE_PREFIX}.${datasetId}`, JSON.stringify(store))
  }
  catch {
    // 隐私模式或存储写满时忽略，记忆失败不影响正常使用。
  }
}

function readPersistedRunFilter(datasetId: string, path: string): string[] | null {
  const keys = readRunFilterStore(datasetId)[path]
  return keys && keys.length > 0 ? keys : null
}

/** 写回记忆；全选等价于「未过滤」，直接删掉该文件的记录。 */
function writePersistedRunFilter(datasetId: string, path: string, runKeys: string[] | null) {
  const store = readRunFilterStore(datasetId)
  if (runKeys && runKeys.length > 0)
    store[path] = runKeys
  else
    delete store[path]
  writeRunFilterStore(datasetId, store)
}

type ModelFilterPanelProps = {
  runs: ComparisonRun[]
  selectedRunKeys: string[] | null
  onConfirm: (runKeys: string[] | null) => void
}

/**
 * 参与计算的模型选择框：默认全选。
 *
 * 勾选状态先在本地草稿里改，点「确定」后才交回页面重新比对，
 * 避免每勾一下就把整页指标重算一遍。全部勾选等价于「未过滤」，
 * 传回 null 让上层不用区分「全选」和「没设置过」。
 */
function ModelFilterPanel({ runs, selectedRunKeys, onConfirm }: ModelFilterPanelProps) {
  const { t } = useTranslation('dataset')
  const allKeys = useMemo(() => runs.map(run => run.taskFileId), [runs])
  const [draft, setDraft] = useState<string[]>(() => selectedRunKeys ?? allKeys)

  const toggle = (runKey: string) => {
    setDraft(prev => (prev.includes(runKey) ? prev.filter(key => key !== runKey) : [...prev, runKey]))
  }

  const handleConfirm = () => {
    const picked = allKeys.filter(key => draft.includes(key))
    onConfirm(picked.length === allKeys.length ? null : picked)
  }

  return (
    <div className="shrink-0 rounded-xl border border-divider-intense bg-components-panel-bg px-4 py-3 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <span className="system-sm-semibold text-text-primary">{t('modelComparison.filter.title')}</span>
          <span className="system-xs-regular text-text-tertiary">
            {t('modelComparison.filter.selected', { selected: draft.length, total: allKeys.length })}
          </span>
          <span className="system-xs-regular text-text-quaternary">{t('modelComparison.filter.hint')}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" size="small" variant="ghost" onClick={() => setDraft(allKeys)}>
            {t('modelComparison.filter.selectAll')}
          </Button>
          <Button type="button" size="small" variant="ghost" onClick={() => setDraft([])}>
            {t('modelComparison.filter.clear')}
          </Button>
          <Button
            type="button"
            size="small"
            variant="primary"
            disabled={draft.length === 0}
            className="ml-1"
            onClick={handleConfirm}
          >
            {t('modelComparison.filter.confirm')}
          </Button>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1.5">
        {runs.map((run) => {
          const checked = draft.includes(run.taskFileId)
          return (
            <label key={run.taskFileId} className="flex cursor-pointer items-center gap-1.5">
              <Checkbox
                checked={checked}
                onCheckedChange={() => toggle(run.taskFileId)}
                aria-label={run.modelLabel}
              />
              <span className="system-xs-regular text-text-secondary">{run.modelLabel}</span>
            </label>
          )
        })}
      </div>
    </div>
  )
}

/**
 * 模型比对分析：对同一份源文件的多次检测结果做横评。
 *
 * 数据全部来自真实的脱敏产物（``doc-masking-tasks``）：每个脱敏版本
 * 就是一次检测，实体明细按版本拉取后在 ``buildComparison`` 里对齐。
 * 不做「同模型合并」——同一模型跑两次也各占一列，方便看出运行差异。
 * 主指标是「每个实体被 k 次检测检出」，基准只用于算「与基准一致」。
 */
function ModelComparisonPageClient({ datasetId }: Props) {
  const { t } = useTranslation('dataset')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [baselineRunKey, setBaselineRunKey] = useState<string | null>(null)
  // 参与计算的检测（task_file_id）；null 表示全部参与。
  const [selectedRunKeys, setSelectedRunKeys] = useState<string[] | null>(null)
  // 右侧内容按信息层级分三个 tab：汇总对比 / 类型矩阵 / 实体明细。
  const [activeTab, setActiveTab] = useState<'overview' | 'matrix' | 'entities'>('overview')

  const { runs, isLoading, failedCount } = useComparisonRuns(datasetId, selectedPath)

  // 只把已选模型的检测交给比对算法，共识分布、记分卡、类型矩阵、实体明细都随之重算。
  // 记忆里的检测可能已被重新检测或删除，这里只保留本次仍存在的，全部失效则回落全选。
  const activeSelectedKeys = useMemo(() => {
    if (!selectedRunKeys)
      return null
    const allowed = new Set(selectedRunKeys)
    const valid = runs.filter(run => allowed.has(run.taskFileId)).map(run => run.taskFileId)
    return valid.length > 0 ? valid : null
  }, [runs, selectedRunKeys])

  const activeRuns = useMemo(() => {
    if (!activeSelectedKeys)
      return runs
    const allowed = new Set(activeSelectedKeys)
    return runs.filter(run => allowed.has(run.taskFileId))
  }, [runs, activeSelectedKeys])

  // 默认以最新一次检测为基准：它通常就是用户刚跑完、最关心的那次。
  const defaultBaseline = activeRuns.at(-1)?.taskFileId ?? null
  const baseline = baselineRunKey && activeRuns.some(run => run.taskFileId === baselineRunKey)
    ? baselineRunKey
    : defaultBaseline
  const result = useMemo(() => buildComparison(activeRuns, baseline), [activeRuns, baseline])

  const handleSelectFile = (path: string | null) => {
    setSelectedPath(path)
    setBaselineRunKey(null)
    // 换文件时还原该文件上次点「确定」的勾选；没有记录就回到全选。
    setSelectedRunKeys(path ? readPersistedRunFilter(datasetId, path) : null)
  }

  const handleConfirmRunFilter = (runKeys: string[] | null) => {
    setSelectedRunKeys(runKeys)
    // 只有点「确定」才写入记忆，勾选过程中的临时状态不落盘。
    if (selectedPath)
      writePersistedRunFilter(datasetId, selectedPath, runKeys)
    // 基准可能被排除，交回默认（已选中的最新一次）。
    setBaselineRunKey(null)
  }

  const hasMultipleRuns = result.runKeys.length > 1
  const imageOnly = result.total === 0 && activeRuns.some(run => run.imageEntityCount > 0)

  const tabs: { key: typeof activeTab, label: string }[] = [
    { key: 'overview', label: t('modelComparison.tabs.overview') },
    { key: 'matrix', label: t('modelComparison.tabs.matrix') },
    { key: 'entities', label: t('modelComparison.tabs.entities') },
  ]

  return (
    <div className="flex h-full w-full bg-background-default">
      <ModelComparisonFilePicker
        key={datasetId}
        datasetId={datasetId}
        selectedPath={selectedPath}
        onSelect={handleSelectFile}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Tab 容器：样式与「数据集设置」页一致（选中页签为顶部圆角白块）。 */}
        <div className="flex min-h-0 flex-1 flex-col px-4 pt-3 pb-3">
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-divider-deep bg-components-panel-bg pt-1 shadow-xs">
            <div className="flex shrink-0 gap-0 border-b border-divider-subtle px-2">
              {tabs.map((tab) => {
                const isActive = activeTab === tab.key
                return (
                  <div
                    key={tab.key}
                    onClick={() => setActiveTab(tab.key)}
                    className={cn(
                      'flex h-9 cursor-pointer items-center rounded-t-lg border-[0.5px] px-4 text-[13px] leading-[18px] font-medium',
                      isActive
                        ? 'border-components-main-nav-nav-button-border bg-[rgb(200_206_218_/_0.55)] font-semibold text-text-primary shadow-xs'
                        : 'border-transparent bg-[rgb(248_249_251)] text-text-tertiary hover:bg-state-base-hover',
                    )}
                  >
                    {tab.label}
                  </div>
                )
              })}
            </div>

            {/* 实体明细页签由表格卡片内部滚动（滚动条在框体内、列头固定），其余页签整页滚动。 */}
            <div className={cn(
              'min-h-0 flex-1 px-4 py-3',
              activeTab === 'entities' ? 'flex flex-col overflow-hidden' : 'dt-scroll overflow-auto',
            )}
            >
              <div className={cn(
                'mx-auto flex w-full max-w-[1280px] flex-col gap-3',
                activeTab === 'entities' && 'min-h-0 flex-1',
              )}
              >
                {!selectedPath && (
                  <div className="flex h-60 items-center justify-center system-sm-regular text-text-tertiary">
                    {t('modelComparison.emptyHint')}
                  </div>
                )}

                {selectedPath && activeTab === 'overview' && (
                  <div className="flex flex-col gap-1.5">
                    {/* 文件名与统计统一 6px 行距。 */}
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <div className="truncate system-sm-semibold text-text-primary" title={selectedPath}>
                        {fileNameOf(selectedPath)}
                      </div>
                      <div className="flex items-center gap-2 system-xs-regular text-text-tertiary">
                        <span>{t('modelComparison.runCount', { count: activeRuns.length })}</span>
                        <span>·</span>
                        <span>{t('modelComparison.totalEntities', { count: result.total })}</span>
                        {failedCount > 0 && (
                          <>
                            <span>·</span>
                            <span className="text-util-colors-red-red-700">
                              {t('modelComparison.loadFailed', { count: failedCount })}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* 模型勾选只在「总览」页签编辑，其余页签沿用同一份选择、不再重复展示。 */}
                {selectedPath && !isLoading && activeTab === 'overview' && runs.length > 1 && (
                  <ModelFilterPanel
                    key={selectedPath}
                    runs={runs}
                    selectedRunKeys={activeSelectedKeys}
                    onConfirm={handleConfirmRunFilter}
                  />
                )}

                {selectedPath && isLoading && (
                  <div className="flex h-60 items-center justify-center system-sm-regular text-text-tertiary">
                    {t('modelComparison.loading')}
                  </div>
                )}

                {selectedPath && !isLoading && runs.length === 0 && (
                  <div className="flex h-60 items-center justify-center system-sm-regular text-text-tertiary">
                    {t('modelComparison.noRunResult')}
                  </div>
                )}

                {selectedPath && !isLoading && runs.length > 0 && result.total === 0 && (
                  <div className="flex h-60 items-center justify-center px-10 text-center system-sm-regular text-text-tertiary">
                    {imageOnly ? t('modelComparison.imageOnlyHint') : t('modelComparison.noRunResult')}
                  </div>
                )}

                {selectedPath && !isLoading && result.total > 0 && (
                  <>
                    {!hasMultipleRuns && (
                      <div className="shrink-0 rounded-lg border border-divider-intense bg-components-panel-bg px-4 py-2 system-xs-regular text-util-colors-orange-orange-700">
                        {t('modelComparison.singleModelHint')}
                      </div>
                    )}

                    {activeTab === 'overview' && (
                      <>
                        <ModelComparisonConsensus
                          consensus={result.consensus}
                          clusters={result.clusters}
                          runCount={result.runKeys.length}
                          total={result.total}
                        />

                        <ModelComparisonScoreCards
                          scores={result.scores}
                          baselineRunKey={baseline}
                          onSelectBaseline={setBaselineRunKey}
                        />
                      </>
                    )}

                    {activeTab === 'matrix' && (
                      <ModelComparisonTypeMatrix
                        rows={result.typeMatrix}
                        runKeys={result.runKeys}
                        runLabels={result.runLabels}
                      />
                    )}

                    {activeTab === 'entities' && (
                      <ModelComparisonEntityList
                        clusters={result.clusters}
                        runKeys={result.runKeys}
                        runLabels={result.runLabels}
                        baselineRunKey={baseline}
                      />
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default ModelComparisonPageClient
