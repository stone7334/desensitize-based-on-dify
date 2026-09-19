'use client'

import type { EntityComparison, FilterTab, SampleItem, StatCard } from './types'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import * as React from 'react'
import { useMemo, useState } from 'react'
import Divider from '@/app/components/base/divider'
import { useRouter } from '@/next/navigation'

type ModelComparisonClientProps = {
  datasetId: string
  documentId: string
  /**
   * When 'in-panel', hide the top bar (back button, search, export) and
   * make the component a self-contained content panel driven by mock data
   * instead of navigating on its own.
   */
  mode?: 'document' | 'in-panel'
  /**
   * Mock data variant index (0..3); used by the in-panel layout to
   * show different comparison results per document. Defaults to 0.
   */
  mockDataIndex?: number
}

const samples: SampleItem[] = [
  {
    id: 1,
    status: 'consistent',
    statusLabel: '完全一致',
    modelACount: 3,
    modelBCount: 3,
    text: '张伟，手机13912345678，住上海市浦东新区张江路588号。',
    entities: [
      { text: '张伟', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
      { text: '13912345678', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
      { text: '上海市浦东新区张江路588号', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
    ],
  },
  {
    id: 2,
    status: 'consistent',
    statusLabel: '完全一致',
    modelACount: 2,
    modelBCount: 2,
    text: '邮件发送至 chen@mail.com，抄送 hr@mail.com。',
    entities: [
      { text: 'chen@mail.com', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
      { text: 'hr@mail.com', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
    ],
  },
  {
    id: 3,
    status: 'only_a',
    statusLabel: '仅A识别',
    modelACount: 3,
    modelBCount: 2,
    text: '李强的联系方式是1812134021，收货地址虹口取12号A。',
    entities: [
      { text: '李强', modelA: true, modelB: false, isHighlighted: true, highlightColor: 'blue' },
      { text: '1812134021', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
      { text: '虹口取12号A', modelA: false, modelB: true, isHighlighted: true, highlightColor: 'purple' },
    ],
  },
  {
    id: 4,
    status: 'only_b',
    statusLabel: '仅B识别',
    modelACount: 0,
    modelBCount: 1,
    text: '官网售后：用户账号 28221，有问题请联系人工信息。',
    entities: [
      { text: '28221', modelA: false, modelB: true, isHighlighted: true, highlightColor: 'purple' },
    ],
  },
  {
    id: 5,
    status: 'field_conflict',
    statusLabel: '字段冲突',
    modelACount: 2,
    modelBCount: 2,
    text: '姓名：王芳，手机号：13567890123，身份证：310101199001011234。',
    entities: [
      { text: '王芳', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
      { text: '13567890123', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
      { text: '310101199001011234', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'orange' },
    ],
  },
  {
    id: 6,
    status: 'boundary_diff',
    statusLabel: '边界差异',
    modelACount: 2,
    modelBCount: 2,
    text: '公司地址：北京市朝阳区建国门外大街1号国贸大厦。',
    entities: [
      { text: '北京市朝阳区', modelA: true, modelB: false, isHighlighted: true, highlightColor: 'blue' },
      { text: '建国门外大街1号', modelA: false, modelB: true, isHighlighted: true, highlightColor: 'purple' },
      { text: '国贸大厦', modelA: true, modelB: true, isHighlighted: true, highlightColor: 'green' },
    ],
  },
]

// Use dify-ui semantic tokens instead of raw Tailwind colors
// Value accent color only for the large number text (no colored borders/bars)
const statColorMap: Record<string, { accentStrong: string }> = {
  green: {
    accentStrong: 'text-util-colors-green-green-700',
  },
  blue: {
    accentStrong: 'text-util-colors-blue-light-blue-light-700',
  },
  purple: {
    accentStrong: 'text-util-colors-violet-violet-700',
  },
  orange: {
    accentStrong: 'text-util-colors-orange-orange-700',
  },
  red: {
    accentStrong: 'text-util-colors-red-red-700',
  },
}

const sampleStatusColorMap: Record<string, string> = {
  consistent: 'bg-util-colors-green-green-100 text-util-colors-green-green-700',
  only_a: 'bg-util-colors-blue-light-blue-light-100 text-util-colors-blue-light-blue-light-700',
  only_b: 'bg-util-colors-violet-violet-100 text-util-colors-violet-violet-700',
  field_conflict: 'bg-util-colors-orange-orange-100 text-util-colors-orange-orange-700',
  boundary_diff: 'bg-util-colors-red-red-100 text-util-colors-red-red-700',
}

const highlightBgMap: Record<string, string> = {
  green: 'bg-util-colors-green-green-100 border-util-colors-green-green-400',
  blue: 'bg-util-colors-blue-light-blue-light-100 border-util-colors-blue-light-blue-light-400',
  purple: 'bg-util-colors-violet-violet-100 border-util-colors-violet-violet-400',
  orange: 'bg-util-colors-orange-orange-100 border-util-colors-orange-orange-400',
}

function ModelComparisonClient({
  datasetId,
  documentId: _documentId,
  mode = 'document',
  mockDataIndex = 0,
}: ModelComparisonClientProps) {
  const router = useRouter()
  const isInPanel = mode === 'in-panel'
  const [activeFilter, setActiveFilter] = useState('all')
  const [searchText, setSearchText] = useState('')
  const [onlyDiff, setOnlyDiff] = useState(false)
  const [expandedSamples, setExpandedSamples] = useState<Set<number>>(() => new Set())

  // Produce mock data variation driven by mockDataIndex so different
  // documents show visibly different comparison results.
  const { dynamicStatCards, dynamicSamples, dynamicEntityComparisons } = React.useMemo(() => {
    const seed = mockDataIndex % 4
    const multiplier = 1 + (seed === 0 ? 0 : seed === 1 ? 1 : seed === 2 ? 2 : 0)

    const cards: StatCard[] = [
      { key: 'consistent', label: '完全一致', value: `${2 + multiplier} / ${6}`, subText: `一致率 ${Math.round((2 + multiplier) / 6 * 100)}%`, color: 'green' },
      { key: 'only_a', label: '仅 A 识别', value: `${3 - (seed === 3 ? 1 : 0)}`, subText: 'A 查全更强', color: 'blue' },
      { key: 'only_b', label: '仅 B 识别', value: `${1 + (seed === 2 ? 1 : 0)}`, subText: 'B 查全更强', color: 'purple' },
      { key: 'field_conflict', label: '字段冲突', value: `${1 + (seed === 1 ? 1 : 0)}`, subText: '含 PL 定级差异', color: 'orange' },
      { key: 'boundary_diff', label: '边界差异', value: `${1 + (seed === 0 ? 0 : 0)}`, subText: '实体切分不同', color: 'red' },
    ]

    const entities: EntityComparison[] = [
      { type: '姓名', modelACount: 3 + (seed % 2), modelBCount: 3, totalA: 3 + (seed % 2), totalB: 3 },
      { type: '手机号码', modelACount: 2, modelBCount: 2 + (seed % 2), totalA: 2, totalB: 2 + (seed % 2) },
      { type: '详细地址', modelACount: 3, modelBCount: 2 + (seed % 2), totalA: 3, totalB: 2 + (seed % 2) },
      { type: '邮箱', modelACount: 2 + (seed % 2), modelBCount: 2, totalA: 2 + (seed % 2), totalB: 2 },
      { type: '账号ID', modelACount: 0, modelBCount: 1 + (seed % 2), totalA: 0, totalB: 1 + (seed % 2) },
      { type: '身份证号', modelACount: 1 + (seed % 2), modelBCount: 1, totalA: 1 + (seed % 2), totalB: 1 },
    ]

    const sampleList = samples.map((s, i) => {
      if (seed === 0)
        return s
      // Vary modelACount/modelBCount per sample based on seed
      const delta = seed
      return {
        ...s,
        modelACount: Math.max(0, s.modelACount + (i % 2 === 0 ? delta : 0)),
        modelBCount: Math.max(0, s.modelBCount + (i % 2 === 1 ? delta : 0)),
      }
    })

    return {
      dynamicStatCards: cards,
      dynamicSamples: sampleList,
      dynamicEntityComparisons: entities,
    }
  }, [mockDataIndex])

  const backToList = () => {
    router.push(`/datasets/${datasetId}/documents`)
  }

  const toggleExpand = (id: number) => {
    setExpandedSamples((prev) => {
      const next = new Set(prev)
      if (next.has(id))
        next.delete(id)
      else
        next.add(id)
      return next
    })
  }

  const filteredSamples = dynamicSamples.filter((sample) => {
    if (activeFilter !== 'all' && sample.status !== activeFilter)
      return false
    if (onlyDiff && sample.status === 'consistent')
      return false
    if (searchText) {
      const textLower = sample.text.toLowerCase()
      if (!textLower.includes(searchText.toLowerCase()))
        return false
    }
    return true
  })

  const maxCount = Math.max(...dynamicEntityComparisons.map(e => Math.max(e.modelACount, e.modelBCount)), 1)

  // Build filter tabs with dynamic counts
  const dynamicFilterTabs = useMemo<FilterTab[]>(() => {
    const all = dynamicSamples.length
    const consistent = dynamicSamples.filter(s => s.status === 'consistent').length
    const onlyA = dynamicSamples.filter(s => s.status === 'only_a').length
    const onlyB = dynamicSamples.filter(s => s.status === 'only_b').length
    const fieldConflict = dynamicSamples.filter(s => s.status === 'field_conflict').length
    const boundaryDiff = dynamicSamples.filter(s => s.status === 'boundary_diff').length
    return [
      { key: 'all', label: '全部', count: all },
      { key: 'consistent', label: '完全一致', count: consistent },
      { key: 'only_a', label: '仅A', count: onlyA },
      { key: 'only_b', label: '仅B', count: onlyB },
      { key: 'field_conflict', label: '字段冲突', count: fieldConflict },
      { key: 'boundary_diff', label: '边界差异', count: boundaryDiff },
    ]
  }, [dynamicSamples])

  const renderTextWithHighlights = (sample: SampleItem) => {
    if (sample.entities.length === 0)
      return <span>{sample.text}</span>

    const parts: React.ReactNode[] = []
    let remainingText = sample.text
    let keyIndex = 0

    const sortedEntities = [...sample.entities].sort((a, b) => {
      const aIndex = sample.text.indexOf(a.text)
      const bIndex = sample.text.indexOf(b.text)
      return aIndex - bIndex
    })

    for (const entity of sortedEntities) {
      const entityIndex = remainingText.indexOf(entity.text)
      if (entityIndex === -1)
        continue

      if (entityIndex > 0) {
        parts.push(
          <span key={keyIndex++}>{remainingText.slice(0, entityIndex)}</span>,
        )
      }

      const highlightColor = entity.highlightColor || 'green'
      parts.push(
        <Tooltip key={keyIndex++}>
          <TooltipTrigger
            render={(
              <span
                className={cn(
                  'inline-block cursor-pointer rounded-md border px-1 py-0.5',
                  highlightBgMap[highlightColor],
                )}
              >
                {entity.text}
                {entity.modelA && <span className="ml-0.5 system-2xs-medium text-util-colors-blue-light-blue-light-600">A</span>}
                {entity.modelB && <span className="ml-0.5 system-2xs-medium text-util-colors-violet-violet-600">B</span>}
                <span className="ml-1 system-2xs-medium text-util-colors-green-green-600">✓</span>
              </span>
            )}
          />
          <TooltipContent className="system-xs-medium text-text-secondary">
            <div>
              模型 A:
              {entity.modelA ? '✓ 识别' : '✗ 未识别'}
            </div>
            <div>
              模型 B:
              {entity.modelB ? '✓ 识别' : '✗ 未识别'}
            </div>
          </TooltipContent>
        </Tooltip>,
      )

      remainingText = remainingText.slice(entityIndex + entity.text.length)
    }

    if (remainingText)
      parts.push(<span key={keyIndex++}>{remainingText}</span>)

    return parts
  }

  return (
    <div className="flex h-full flex-col bg-background-default">
      {/* Top bar - hidden when rendered in a side panel */}
      {!isInPanel && (
        <div className="flex min-h-16 flex-wrap items-center justify-between border-b border-b-divider-subtle py-2.5 pr-4 pl-3">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              aria-label="返回"
              title="返回"
              onClick={backToList}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border-none bg-transparent p-0 hover:bg-components-button-tertiary-bg focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
            >
              <span
                aria-hidden="true"
                className="i-ri-arrow-left-line size-4 text-components-button-ghost-text hover:text-text-tertiary"
              />
            </button>
            <div className="flex min-w-0 flex-col">
              <div className="truncate system-sm-semibold text-text-primary">
                解析结果比对 · 模型 A vs 模型 B
              </div>
              <div className="system-xs-regular text-text-tertiary">
                数据集：脱敏回归集 v2.3 · 6 条样本 · 2026-08-16 23:21
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative w-[240px]">
              <span className="absolute top-1/2 left-2 i-ri-search-line size-4 -translate-y-1/2 text-components-input-text-placeholder" />
              <Input
                className="w-full border border-transparent bg-components-input-bg-normal py-[7px] pr-[26px] pl-[26px] text-components-input-text-filled caret-primary-600 outline-hidden placeholder:text-components-input-text-placeholder hover:border-components-input-border-hover hover:bg-components-input-bg-hover focus:border-components-input-border-active focus:bg-components-input-bg-active focus:shadow-xs"
                value={searchText}
                onValueChange={value => setSearchText(value)}
                placeholder="搜索原文 / 实体文本..."
              />
              {searchText && (
                <button
                  type="button"
                  className="group absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer border-none bg-transparent p-px"
                  onClick={() => setSearchText('')}
                >
                  <span className="i-ri-close-circle-fill size-3.5 cursor-pointer text-text-quaternary group-hover:text-text-tertiary" aria-hidden="true" />
                </button>
              )}
            </div>
            <Button
              variant={onlyDiff ? 'primary' : 'secondary'}
              size="medium"
              onClick={() => setOnlyDiff(!onlyDiff)}
            >
              <div>仅看有异</div>
            </Button>
            <Button variant="secondary" size="medium">
              <span aria-hidden className="mr-1 i-ri-download-2-line size-4" />
              <div>导出评测报告</div>
            </Button>
          </div>
        </div>
      )}

      {/* Main content area */}
      <div
        className={cn(
          'flex-1 overflow-auto',
          isInPanel ? 'px-4 py-3' : 'px-12 pt-4 pb-6',
        )}
      >
        {/* Inner max-width container so wider screens still stay readable */}
        <div className="mx-auto w-full max-w-[1280px]">
          {/* Stat Cards */}
          <div className="mb-3 grid grid-cols-5 gap-3">
            {dynamicStatCards.map((card) => {
              const c = statColorMap[card.color]
              return (
                <div
                  key={card.key}
                  className={cn(
                    'flex flex-col gap-1 rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3',
                  )}
                >
                  <div className="system-xs-medium text-text-tertiary">
                    {card.label}
                  </div>
                  <div className={cn('system-xl-semibold', c.accentStrong)}>
                    {card.value}
                  </div>
                  <div className="system-2xs-medium text-text-quaternary">
                    {card.subText}
                  </div>
                </div>
              )
            })}
          </div>

          {/* Entity Comparison Chart - shorter bar height */}
          <div className="mb-3 rounded-xl border border-divider-intense bg-components-panel-bg p-4 shadow-xs">
            <div className="mb-4 flex items-end justify-between">
              <div>
                <div className="system-sm-semibold text-text-primary">
                  按实体类型的识别量对比
                </div>
                <div className="mt-1 system-xs-regular text-text-tertiary">
                  （A 左 · 蓝 / B 右 · 紫）
                </div>
              </div>
            </div>
            <div className="space-y-3">
              {dynamicEntityComparisons.map((entity) => {
                const aPercent = maxCount > 0 ? (entity.modelACount / maxCount) * 100 : 0
                const bPercent = maxCount > 0 ? (entity.modelBCount / maxCount) * 100 : 0
                return (
                  <div key={entity.type} className="flex items-center gap-3">
                    <div className="w-20 shrink-0 system-sm-regular text-text-secondary">
                      {entity.type}
                    </div>
                    <div className="flex flex-1 items-center gap-2">
                      {/* Model A bar - shorter height */}
                      <div className="flex flex-1 items-center">
                        <div className="relative flex h-3 w-full items-center overflow-hidden rounded-md bg-components-progress-bar-bg">
                          <div
                            className="absolute top-0 left-0 h-full rounded-md bg-util-colors-blue-light-blue-light-400"
                            style={{ width: `${aPercent}%` }}
                          />
                          <span className="relative z-10 ml-2 system-2xs-medium text-white">
                            {entity.modelACount}
                          </span>
                        </div>
                      </div>
                      <span className="system-xs-regular text-text-quaternary tabular-nums">
                        vs
                      </span>
                      {/* Model B bar - shorter height */}
                      <div className="flex flex-1 items-center">
                        <div className="relative flex h-3 w-full items-center overflow-hidden rounded-md bg-components-progress-bar-bg">
                          <div
                            className="absolute top-0 left-0 h-full rounded-md bg-util-colors-violet-violet-400"
                            style={{ width: `${bPercent}%` }}
                          />
                          <span className="relative z-10 ml-2 system-2xs-medium text-white">
                            {entity.modelBCount}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* Filter Tabs + Sample rows — header attached to the content panel */}
          <div className="overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg shadow-xs">
            {/* Tab header (attached to content below) */}
            <div className="flex flex-wrap items-center gap-0 border-b border-divider-subtle px-2 py-2">
              {dynamicFilterTabs.map((tab) => {
                const isActive = activeFilter === tab.key
                return (
                  <div
                    key={tab.key}
                    onClick={() => setActiveFilter(tab.key)}
                    className={cn(
                      'flex h-8 cursor-pointer items-center gap-1.5 rounded-t-lg border-[0.5px] px-3 py-[7px] text-[13px] leading-[18px] font-medium',
                      isActive
                        ? 'border-components-main-nav-nav-button-border bg-[rgb(200_206_218_/_0.55)] font-semibold text-text-primary shadow-xs'
                        : 'border-transparent bg-components-input-bg-normal text-text-tertiary hover:bg-state-base-hover',
                    )}
                  >
                    <span>{tab.label}</span>
                    <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-util-colors-blue-light-blue-light-400 px-1 text-[11px] leading-none font-medium text-text-primary">
                      {tab.count}
                    </span>
                  </div>
                )
              })}
            </div>

            {/* Sample rows */}
            {filteredSamples.map((sample) => {
              const isExpanded = expandedSamples.has(sample.id)
              return (
                <div
                  key={sample.id}
                  className="border-b border-divider-subtle last:border-b-0"
                >
                  {/* Header */}
                  <div
                    className="flex cursor-pointer items-center justify-between px-4 py-3"
                    onClick={() => toggleExpand(sample.id)}
                  >
                    <div className="flex items-center gap-2">
                      <span className="system-sm-semibold text-text-primary">
                        #
                        {sample.id}
                      </span>
                      <span
                        className={cn(
                          'inline-flex items-center rounded-md px-2 py-0.5 system-2xs-medium',
                          sampleStatusColorMap[sample.status],
                        )}
                      >
                        {sample.statusLabel}
                      </span>
                      <span className="system-xs-regular text-text-tertiary tabular-nums">
                        A
                        {' '}
                        {sample.modelACount}
                        {' '}
                        · B
                        {' '}
                        {sample.modelBCount}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="flex items-center gap-0.5 system-xs-medium text-text-tertiary hover:text-text-secondary"
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleExpand(sample.id)
                      }}
                    >
                      {isExpanded ? '收起' : '展开'}
                      <span
                        className={cn(
                          'i-ri-arrow-down-s-line size-4 transition-transform',
                          isExpanded && 'rotate-180',
                        )}
                      />
                    </button>
                  </div>

                  {/* Collapsible content */}
                  {isExpanded && (
                    <>
                      <Divider type="horizontal" className="my-0!" />
                      <div className="px-4 py-3">
                        <div className="system-sm-regular leading-relaxed text-text-primary">
                          {renderTextWithHighlights(sample)}
                        </div>
                      </div>
                    </>
                  )}

                  {/* Preview (always visible) */}
                  {!isExpanded && (
                    <div className="px-4 pb-3">
                      <div className="line-clamp-2 system-sm-regular text-text-secondary">
                        {renderTextWithHighlights(sample)}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
            {filteredSamples.length === 0 && (
              <div className="px-4 py-8 text-center system-sm-regular text-text-tertiary">
                无匹配样本
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default ModelComparisonClient
