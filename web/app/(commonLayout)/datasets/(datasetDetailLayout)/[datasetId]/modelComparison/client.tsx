'use client'

import { cn } from '@langgenius/dify-ui/cn'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { buildComparison, modelBadgeLabel, modelBadgeTone } from './comparison'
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
  // 右侧内容按信息层级分三个 tab：汇总对比 / 类型矩阵 / 实体明细。
  const [activeTab, setActiveTab] = useState<'overview' | 'matrix' | 'entities'>('overview')

  const { runs, versionCount, isLoading, failedCount } = useComparisonRuns(datasetId, selectedPath)

  // 默认以最新一次检测为基准：它通常就是用户刚跑完、最关心的那次。
  const defaultBaseline = runs.at(-1)?.taskFileId ?? null
  const baseline = baselineRunKey ?? defaultBaseline
  const result = useMemo(() => buildComparison(runs, baseline), [runs, baseline])

  const handleSelectFile = (path: string | null) => {
    setSelectedPath(path)
    setBaselineRunKey(null)
  }

  const hasMultipleRuns = result.runKeys.length > 1
  const imageOnly = result.total === 0 && runs.some(run => run.imageEntityCount > 0)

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

            <div className="dt-scroll min-h-0 flex-1 overflow-auto px-4 py-3">
              <div className="mx-auto flex w-full max-w-[1280px] flex-col gap-3">
                {!selectedPath && (
                  <div className="flex h-60 items-center justify-center system-sm-regular text-text-tertiary">
                    {t('modelComparison.emptyHint')}
                  </div>
                )}

                {selectedPath && activeTab === 'overview' && (
                  <div className="flex flex-col gap-1.5">
                    {/* 文件名 / 统计 / 模型图例三段统一 6px 行距；图例换行后
                        也保持同样的行距，避免看起来一行松一行紧。 */}
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <div className="truncate system-sm-semibold text-text-primary" title={selectedPath}>
                        {fileNameOf(selectedPath)}
                      </div>
                      <div className="flex items-center gap-2 system-xs-regular text-text-tertiary">
                        <span>{t('modelComparison.runCount', { count: versionCount })}</span>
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
                    {result.runKeys.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 system-xs-regular text-text-tertiary">
                        {result.runKeys.map((runKey, index) => (
                          // 名称完整显示（不截断），过长时在这一项内部换行。
                          <span key={runKey} className="flex items-center gap-1">
                            <span className={cn(
                              'flex size-5 shrink-0 items-center justify-center rounded-full system-2xs-medium',
                              modelBadgeTone(index),
                            )}
                            >
                              {modelBadgeLabel(index)}
                            </span>
                            <span className="break-all">{result.runLabels[runKey]}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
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
                      <div className="rounded-lg border border-divider-intense bg-components-panel-bg px-4 py-2 system-xs-regular text-util-colors-orange-orange-700">
                        {t('modelComparison.singleModelHint')}
                      </div>
                    )}

                    {activeTab === 'overview' && (
                      <>
                        <ModelComparisonConsensus
                          consensus={result.consensus}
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
