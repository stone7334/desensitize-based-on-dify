'use client'
import type { FlattenedSensitiveEntity } from '../hooks/sensitive-detection-context'
import { cn } from '@langgenius/dify-ui/cn'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSensitiveDetectionSelector } from '../hooks/sensitive-detection-context'
import { useSensitiveEntityLabel } from '../hooks/use-sensitive-entity-label'
import { resolveEntityConfig } from '../utils/sensitive-entity-configs'

// MemPrivacy privacy_level (PL1-PL4) badge colors.
// Only shown for source='memprivacy' entities; RaNER/regex entities have no level.
const PRIVACY_LEVEL_STYLES: Record<string, string> = {
  PL1: 'bg-blue-50 text-blue-700',
  PL2: 'bg-yellow-50 text-yellow-700',
  PL3: 'bg-orange-50 text-orange-700',
  PL4: 'bg-red-50 text-red-700',
}

type SensitiveEntityListProps = {
  className?: string
  datasetId: string
  documentId: string
}

export default function SensitiveEntityList({ className, datasetId, documentId }: SensitiveEntityListProps) {
  const { t: tDataset } = useTranslation('dataset')
  const { t: tDocNs } = useTranslation('datasetDocuments')
  const allEntitiesRaw = useSensitiveDetectionSelector(s => s.allEntities)
  const setTargetEntity = useSensitiveDetectionSelector(s => s.setTargetEntity)
  const fetchAllEntities = useSensitiveDetectionSelector(s => s.fetchAllEntities)
  const entityLabel = useSensitiveEntityLabel()
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())

  // Fetch all entities from the backend on mount / when document changes
  useEffect(() => {
    if (datasetId && documentId) {
      fetchAllEntities(datasetId, documentId)
    }
  }, [datasetId, documentId, fetchAllEntities])

  // Normalize API response (snake_case) to internal type (camelCase)
  const flattenedEntities = useMemo<FlattenedSensitiveEntity[]>(() => {
    // Per (segment, entity_text) occurrence counter for TEXT entities only,
    // matching the in-document order of entity spans rendered by
    // NerHighlightText — lets the annotated-text jump fallback distinguish
    // repeated identical entities inside one segment.
    const occurrenceMap = new Map<string, number>()
    return allEntitiesRaw.map((e) => {
      let occurrenceInSegment: number | undefined
      if (!e.image_url) {
        const key = `${e.segment_id}\u0000${e.entity_text}`
        occurrenceInSegment = occurrenceMap.get(key) ?? 0
        occurrenceMap.set(key, occurrenceInSegment + 1)
      }
      return {
        segmentId: e.segment_id,
        segmentPosition: e.segment_position,
        entityIndex: e.entity_index,
        entity_text: e.entity_text,
        entity_type: e.entity_type,
        code: e.code,
        start: e.start,
        end: e.end,
        prob: e.prob,
        source: e.source,
        privacy_level: e.privacy_level,
        image_url: e.image_url,
        image_bbox: e.image_bbox,
        image_char_bboxes: e.image_char_bboxes,
        occurrenceInSegment,
      }
    })
  }, [allEntitiesRaw])

  // Group by the stable taxonomy code when present (MemPrivacy entities) so
  // groups survive type renames in the detection-scope settings; RaNER/regex/
  // legacy entities fall back to the stored Chinese type name.
  const groupedEntities = useMemo(() => {
    const groups: Record<string, FlattenedSensitiveEntity[]> = {}
    for (const ent of flattenedEntities) {
      const bucket = groups[ent.code || ent.entity_type] ??= []
      bucket.push(ent)
    }
    const typePriority = [
      'P301',
      'P302',
      'P201',
      'P202',
      'P203',
      'P206',
      '身份证号',
      '银行卡号',
      '手机号码',
      '邮箱',
      'IP地址',
      '人名',
      '地名',
      '组织机构',
    ]
    return Object.entries(groups).sort(([a], [b]) => {
      const ia = typePriority.indexOf(a)
      const ib = typePriority.indexOf(b)
      if (ia === -1 && ib === -1)
        return a.localeCompare(b)
      if (ia === -1)
        return 1
      if (ib === -1)
        return -1
      return ia - ib
    }) as [string, FlattenedSensitiveEntity[]][]
  }, [flattenedEntities])

  const totalCount = flattenedEntities.length

  const toggleGroup = (type: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(type))
        next.delete(type)
      else
        next.add(type)
      return next
    })
  }

  const allTypes = groupedEntities.map(([type]) => type)
  const allCollapsed = allTypes.length > 0 && allTypes.every(t => collapsedGroups.has(t))
  const toggleAll = () => {
    setCollapsedGroups(() => allCollapsed ? new Set() : new Set(allTypes))
  }

  const handleEntityClick = (ent: FlattenedSensitiveEntity) => {
    setTargetEntity(ent)
  }

  if (totalCount === 0) {
    return (
      <div className={cn('pl-2', className)}>
        <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
          <div className="flex items-center justify-between">
            <div className="text-xs/5 font-semibold text-text-secondary">
              {tDataset('metadata.sensitiveDetection.resultList')}
            </div>
            <span className="system-xs-regular text-text-tertiary">
              {tDataset('metadata.sensitiveDetection.resultCount', { count: 0 })}
            </span>
          </div>
          <div className="mt-3 flex flex-col items-center justify-center py-5">
            <span className="i-ri-shield-user-line size-7 text-text-quaternary" aria-hidden="true" />
            <div className="mt-2 system-xs-regular text-text-tertiary">
              {tDataset('metadata.sensitiveDetection.noResultHint')}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={cn('pl-2', className)}>
      <div className="rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-x-1.5">
            <div className="text-xs/5 font-semibold text-text-secondary">
              {tDataset('metadata.sensitiveDetection.resultList')}
            </div>
            <button
              type="button"
              className="flex h-5 w-5 items-center justify-center rounded text-text-tertiary transition-colors hover:bg-state-base-hover hover:text-text-secondary"
              onClick={toggleAll}
              aria-label={allCollapsed ? 'expand all groups' : 'collapse all groups'}
              title={allCollapsed ? '全部展开' : '全部折叠'}
            >
              <span
                className={cn(
                  'inline-block',
                  allCollapsed ? 'i-ri-arrow-down-s-line' : 'i-ri-arrow-up-s-line',
                  'size-4',
                )}
                aria-hidden="true"
              />
            </button>
          </div>
          <span className="system-xs-regular text-text-tertiary">
            {tDataset('metadata.sensitiveDetection.resultCount', { count: totalCount })}
          </span>
        </div>

        <div className="mt-3 flex flex-col gap-y-3 pr-1">
          {groupedEntities.map(([type, list]) => {
            const config = resolveEntityConfig(type)
            const displayName = entityLabel(type)
            const isCollapsed = collapsedGroups.has(type)
            return (
              <div
                key={type}
                className="rounded-lg border-[0.5px] border-components-panel-border bg-components-panel-bg"
              >
                <button
                  type="button"
                  className="flex w-full items-center gap-x-2 rounded-lg px-2.5 py-2 text-left hover:bg-state-base-hover"
                  onClick={() => toggleGroup(type)}
                  aria-expanded={!isCollapsed}
                >
                  <span
                    className={cn(
                      'inline-block size-2 shrink-0 rounded-full',
                      config.dotColor,
                    )}
                  />
                  <span className="grow system-xs-semibold text-text-primary">
                    {displayName}
                  </span>
                  <span className="system-xs-regular text-text-tertiary">
                    {list.length}
                    条
                  </span>
                  <span
                    className={cn(
                      'i-ri-arrow-down-s-line size-3.5 text-text-tertiary transition-transform duration-200',
                      isCollapsed && '-rotate-90',
                    )}
                  />
                </button>
                {!isCollapsed && (
                  <div className="flex flex-col border-t border-divider-subtle">
                    {list.map((ent) => {
                      const uniqueKey = `${ent.segmentId}-${ent.entityIndex}`
                      return (
                        <button
                          type="button"
                          key={uniqueKey}
                          onClick={() => handleEntityClick(ent)}
                          className="group flex items-center gap-x-2 px-2.5 py-2 text-left last:rounded-b-lg hover:bg-state-base-hover"
                        >
                          <span
                            className={cn(
                              'w-[60%] min-w-0 shrink-0 truncate rounded px-2 py-0.5 text-[12px]/5 font-medium',
                              config.numeric && 'tracking-[0.2px] tabular-nums',
                            )}
                            style={config.style}
                            title={ent.entity_text}
                          >
                            {ent.entity_text}
                          </span>
                          <span className="flex w-[40%] shrink-0 items-center justify-end gap-x-2 text-[11px]/4 text-text-tertiary">
                            <span className="system-xs-medium text-text-quaternary">
                              #分段-
                              {String(ent.segmentPosition).padStart(2, '0')}
                            </span>
                            {ent.image_url && (
                              <span
                                className="inline-flex items-center gap-x-0.5 rounded bg-[#eff4ff] px-1.5 py-0.5 system-xs-medium text-[#1d4ed8]"
                                title={tDocNs('ner.source.image')}
                              >
                                <span className="i-ri-image-line inline-block size-3" />
                                {tDocNs('ner.source.image')}
                              </span>
                            )}
                            {ent.source === 'regex' && (
                              <span className="rounded bg-black/5 px-1.5 py-0.5 system-xs-medium text-text-tertiary">
                                {tDocNs('ner.source.regex')}
                              </span>
                            )}
                            {ent.source === 'memprivacy' && ent.privacy_level && (
                              <span
                                className={cn(
                                  'rounded px-1.5 py-0.5 system-xs-medium',
                                  PRIVACY_LEVEL_STYLES[ent.privacy_level] || 'bg-black/5 text-text-tertiary',
                                )}
                                title={tDocNs(`ner.privacyLevel.${ent.privacy_level}`)}
                              >
                                {ent.privacy_level}
                              </span>
                            )}
                            {ent.source !== 'regex' && ent.source !== 'memprivacy' && ent.prob != null && (
                              <span className="system-xs-regular">
                                {tDocNs('ner.confidence')}
                                {' '}
                                {Math.round(ent.prob * 100)}
                                %
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 text-text-accent opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                            <span className="i-ri-arrow-left-up-line inline-block size-3.5 align-middle" />
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
