'use client'

import type { FC } from 'react'
import type { ModelScore } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { Popover, PopoverContent, PopoverTrigger } from '@langgenius/dify-ui/popover'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatTime } from '@/utils/time'
import { modelBadgeLabel, modelBadgeTone } from './comparison'

type Props = {
  scores: ModelScore[]
  baselineRunKey: string | null
  onSelectBaseline: (runKey: string) => void
}

// 记分卡展示形态：cards=方框卡片（默认），rows=通栏灰色行；记忆用户选择
type ScoreView = 'cards' | 'rows'
const SCORE_VIEW_STORAGE_KEY = 'model-comparison-score-view'

function formatPercent(value: number | null): string {
  if (value === null)
    return '—'
  return `${Math.round(value * 100)}%`
}

function agreementTone(value: number | null): string {
  if (value === null)
    return 'text-text-tertiary'
  if (value >= 0.9)
    return 'text-util-colors-green-green-700'
  if (value >= 0.6)
    return 'text-util-colors-blue-light-blue-light-700'
  return 'text-util-colors-orange-orange-700'
}

// 行视图里的单个「标签 + 数值」指标，数值颜色与卡片视图保持一致
const RowMetric: FC<{ label: string, value: string, tone?: string }> = ({ label, value, tone }) => (
  <div className="flex items-center gap-1.5">
    <span className="system-xs-regular text-text-tertiary">{label}</span>
    <span className={cn('system-xs-medium tabular-nums', tone)}>{value}</span>
  </div>
)

/**
 * 「覆盖率」标签 + 黄色问号。
 *
 * 问号本身只负责打开定义说明，按项目约定用 Popover（悬停或点击都能开），
 * 而不是 Tooltip，触屏和键盘用户也能读到解释。
 */
const CoverageLabel: FC<{ text: string, tip: string }> = ({ text, tip }) => (
  <span className="flex items-center gap-1">
    <span className="system-xs-regular text-text-tertiary">{text}</span>
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={300}
        closeDelay={200}
        aria-label={tip}
        className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:ring-1 focus-visible:ring-components-input-border-hover focus-visible:outline-hidden"
      >
        <span aria-hidden className="i-ri-question-line size-3.5 text-util-colors-warning-warning-600 hover:text-util-colors-warning-warning-700" />
      </PopoverTrigger>
      <PopoverContent
        placement="top"
        popupClassName="max-w-[280px] rounded-md px-3 py-2 system-xs-regular text-text-tertiary"
      >
        {tip}
      </PopoverContent>
    </Popover>
  </span>
)

/**
 * 模型记分卡：一次检测一张卡，不做同模型合并。
 *
 * 同一模型跑多次时结果可能不同，所以每张卡对应一次独立检测（task_file_id），
 * 只展示那一次检测的指标；同模型多次检测时名称带「第 N 次」后缀，卡片底部标时间。
 *
 * 覆盖率（命中实体/全部实体）与「与基准一致」分开显示：前者是绝对覆盖，
 * 后者才是相对某个参照模型的查全率，二者含义不同，不能混成一个数。
 *
 * 展示形态可切换：方框卡片（格子）或通栏灰色行（横线），
 * 切换按钮样式与「检测任务-任务文件」区块一致，选择会记忆。
 */
function ModelComparisonScoreCards({ scores, baselineRunKey, onSelectBaseline }: Props) {
  const { t } = useTranslation('dataset')
  const { t: tDocuments } = useTranslation('datasetDocuments')

  const [view, setView] = useState<ScoreView>(() => {
    try {
      return localStorage.getItem(SCORE_VIEW_STORAGE_KEY) === 'rows' ? 'rows' : 'cards'
    }
    catch {
      return 'cards'
    }
  })
  const handleViewChange = useCallback((next: ScoreView) => {
    setView(next)
    try {
      localStorage.setItem(SCORE_VIEW_STORAGE_KEY, next)
    }
    catch {}
  }, [])

  return (
    <div className="flex flex-col gap-2">
      {/* 展示形态切换：与「检测任务-任务文件」区块同一套按钮样式（横线=行展示，格子=块展示） */}
      <div className="flex justify-end">
        <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-components-input-bg-normal p-0.5">
          <button
            type="button"
            aria-label={t('detectionTasks.view.rows')}
            aria-pressed={view === 'rows'}
            title={t('detectionTasks.view.rows')}
            className={cn(
              'flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-text-tertiary transition-colors hover:text-text-secondary',
              view === 'rows' && 'bg-components-panel-bg text-text-accent shadow-xs',
            )}
            onClick={() => handleViewChange('rows')}
          >
            <span className="i-ri-list-unordered size-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={t('detectionTasks.view.cards')}
            aria-pressed={view === 'cards'}
            title={t('detectionTasks.view.cards')}
            className={cn(
              'flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-text-tertiary transition-colors hover:text-text-secondary',
              view === 'cards' && 'bg-components-panel-bg text-text-accent shadow-xs',
            )}
            onClick={() => handleViewChange('cards')}
          >
            <span className="i-ri-layout-grid-line size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {view === 'cards'
        ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {scores.map((score, index) => {
                const isBaseline = score.runKey === baselineRunKey
                return (
                  <div
                    key={score.runKey}
                    className={cn(
                      'flex flex-col gap-2 rounded-xl border border-divider-intense p-4 shadow-xs',
                      // 基准卡只换底色，边框保持与其它卡一致，避免框体跳动。
                      isBaseline ? 'bg-components-input-bg-normal' : 'bg-components-panel-bg',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-1.5 system-sm-semibold text-text-primary">
                        <span className={cn(
                          'flex size-5 shrink-0 items-center justify-center rounded-full system-2xs-medium',
                          modelBadgeTone(index),
                        )}
                        >
                          {modelBadgeLabel(index)}
                        </span>
                        {/* 名称完整显示，不在卡片标题里省略。 */}
                        <span className="break-all">{score.runLabel}</span>
                      </div>
                      {isBaseline
                        ? (
                            <span className="shrink-0 rounded-md bg-util-colors-green-green-100 px-1.5 py-0.5 system-2xs-medium text-util-colors-green-green-700">
                              {t('modelComparison.baseline')}
                            </span>
                          )
                        : (
                            <button
                              type="button"
                              className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 system-2xs-medium text-text-tertiary hover:bg-state-base-hover hover:text-text-secondary"
                              onClick={() => onSelectBaseline(score.runKey)}
                            >
                              {t('modelComparison.setBaseline')}
                            </button>
                          )}
                    </div>

                    <div className="flex items-end justify-between gap-2">
                      <div className="flex flex-col gap-0.5">
                        <CoverageLabel
                          text={t('modelComparison.metric.coverage')}
                          tip={t('modelComparison.metric.coverageTip')}
                        />
                        <span className="system-xl-semibold text-text-primary tabular-nums">
                          {formatPercent(score.coverage)}
                        </span>
                      </div>
                      <div className="flex flex-col items-end gap-0.5">
                        <span className="system-xs-regular text-text-tertiary">
                          {t('modelComparison.metric.againstBaseline')}
                        </span>
                        <span className={cn('system-xl-semibold tabular-nums', agreementTone(score.agreement))}>
                          {formatPercent(score.agreement)}
                        </span>
                      </div>
                    </div>

                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-components-progress-bar-bg">
                      <div
                        className="h-full rounded-full bg-util-colors-blue-light-blue-light-400"
                        style={{ width: `${Math.round(score.coverage * 100)}%` }}
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1">
                      <div className="flex items-center justify-between">
                        <span className="system-xs-regular text-text-tertiary">{t('modelComparison.metric.consistent')}</span>
                        <span className="system-xs-medium text-util-colors-green-green-700 tabular-nums">{score.consistentCount}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="system-xs-regular text-text-tertiary">{t('modelComparison.metric.missing')}</span>
                        <span className="system-xs-medium text-util-colors-red-red-700 tabular-nums">{score.missingCount}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="system-xs-regular text-text-tertiary">{t('modelComparison.metric.unique')}</span>
                        <span className="system-xs-medium text-util-colors-violet-violet-700 tabular-nums">{score.uniqueCount}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="system-xs-regular text-text-tertiary">{t('modelComparison.metric.conflict')}</span>
                        <span className="system-xs-medium text-util-colors-orange-orange-700 tabular-nums">{score.conflictCount}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="system-xs-regular text-text-tertiary">{t('modelComparison.metric.boundary')}</span>
                        <span className="system-xs-medium text-util-colors-orange-orange-700 tabular-nums">{score.boundaryCount}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="system-xs-regular text-text-tertiary">{t('modelComparison.metric.entityCount')}</span>
                        <span className="system-xs-medium text-text-secondary tabular-nums">{score.entityCount}</span>
                      </div>
                    </div>

                    {score.maskedAt && (
                      <div className="flex flex-wrap items-center gap-2 border-t border-divider-subtle pt-2 system-2xs-regular text-text-quaternary">
                        <span>
                          {formatTime({
                            date: score.maskedAt,
                            dateFormat: tDocuments('segment.dateTimeFormat'),
                          })}
                        </span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )
        : (
            <div className="flex flex-col gap-2">
              {scores.map((score, index) => {
                const isBaseline = score.runKey === baselineRunKey
                return (
                  <div
                    key={score.runKey}
                    className={cn(
                      'flex flex-col gap-1.5 rounded-xl border bg-components-input-bg-normal px-3 py-2.5 shadow-xs',
                      isBaseline ? 'border-components-main-nav-nav-button-border' : 'border-transparent',
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="flex min-w-0 items-start gap-1.5 system-sm-semibold text-text-primary">
                        <span className={cn(
                          'flex size-5 shrink-0 items-center justify-center rounded-full system-2xs-medium',
                          modelBadgeTone(index),
                        )}
                        >
                          {modelBadgeLabel(index)}
                        </span>
                        <span className="break-all">{score.runLabel}</span>
                      </div>
                      {isBaseline
                        ? (
                            <span className="shrink-0 rounded-md bg-util-colors-green-green-100 px-1.5 py-0.5 system-2xs-medium text-util-colors-green-green-700">
                              {t('modelComparison.baseline')}
                            </span>
                          )
                        : (
                            <button
                              type="button"
                              className="shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 system-2xs-medium text-text-tertiary hover:bg-state-base-hover hover:text-text-secondary"
                              onClick={() => onSelectBaseline(score.runKey)}
                            >
                              {t('modelComparison.setBaseline')}
                            </button>
                          )}
                      {/* 检测时间放行尾，内容与卡片视图底部元信息一致 */}
                      {score.maskedAt && (
                        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2 system-2xs-regular text-text-quaternary">
                          <span>
                            {formatTime({
                              date: score.maskedAt,
                              dateFormat: tDocuments('segment.dateTimeFormat'),
                            })}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                      <div className="flex items-center gap-1.5">
                        <CoverageLabel
                          text={t('modelComparison.metric.coverage')}
                          tip={t('modelComparison.metric.coverageTip')}
                        />
                        <span className="h-1.5 w-16 overflow-hidden rounded-full bg-components-progress-bar-bg">
                          <span
                            className="block h-full rounded-full bg-util-colors-blue-light-blue-light-400"
                            style={{ width: `${Math.round(score.coverage * 100)}%` }}
                          />
                        </span>
                        <span className="system-xs-medium text-text-primary tabular-nums">
                          {formatPercent(score.coverage)}
                        </span>
                      </div>
                      <RowMetric
                        label={t('modelComparison.metric.againstBaseline')}
                        value={formatPercent(score.agreement)}
                        tone={agreementTone(score.agreement)}
                      />
                      <RowMetric
                        label={t('modelComparison.metric.consistent')}
                        value={String(score.consistentCount)}
                        tone="text-util-colors-green-green-700"
                      />
                      <RowMetric
                        label={t('modelComparison.metric.missing')}
                        value={String(score.missingCount)}
                        tone="text-util-colors-red-red-700"
                      />
                      <RowMetric
                        label={t('modelComparison.metric.unique')}
                        value={String(score.uniqueCount)}
                        tone="text-util-colors-violet-violet-700"
                      />
                      <RowMetric
                        label={t('modelComparison.metric.conflict')}
                        value={String(score.conflictCount)}
                        tone="text-util-colors-orange-orange-700"
                      />
                      <RowMetric
                        label={t('modelComparison.metric.boundary')}
                        value={String(score.boundaryCount)}
                        tone="text-util-colors-orange-orange-700"
                      />
                      <RowMetric
                        label={t('modelComparison.metric.entityCount')}
                        value={String(score.entityCount)}
                        tone="text-text-secondary"
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
    </div>
  )
}

export default ModelComparisonScoreCards
