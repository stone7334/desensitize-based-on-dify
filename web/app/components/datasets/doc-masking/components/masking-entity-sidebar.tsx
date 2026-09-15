'use client'
import type { FC } from 'react'
import type { MaskedImageEntity, MaskedTextEntity } from '@/service/knowledge/doc-masking-tasks'
import { cn } from '@langgenius/dify-ui/cn'
import { useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSensitiveEntityLabel } from '@/app/components/datasets/documents/detail/hooks/use-sensitive-entity-label'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { getMaskedTaskFileEntities } from '@/service/knowledge/doc-masking-tasks'

// MemPrivacy privacy_level (PL1-PL4) badge colors — kept identical to the
// detection sidebar so masking results look consistent.
const PRIVACY_LEVEL_STYLES: Record<string, string> = {
  PL1: 'bg-blue-50 text-blue-700',
  PL2: 'bg-yellow-50 text-yellow-700',
  PL3: 'bg-orange-50 text-orange-700',
  PL4: 'bg-red-50 text-red-700',
}

type UnifiedEntity = {
  key: string
  entity_text: string
  entity_type: string
  code?: string | null
  prob?: number | null
  source?: string | null
  privacy_level?: string | null
  kind: 'text' | 'image'
  location?: MaskedTextEntity['location']
  image_index?: number
}

type MaskingEntitySidebarProps = {
  datasetId: string
  fileId: string | null
  className?: string
}

const TWO_DIGIT = (n: number) => String(n).padStart(2, '0')

// Same type ordering as the detection sidebar: well-known types first,
// everything else sorted alphabetically.
const TYPE_PRIORITY = [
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

const MaskingEntitySidebar: FC<MaskingEntitySidebarProps> = ({ datasetId, fileId, className }) => {
  const { t: tDataset } = useTranslation('dataset')
  const { t: tDocNs } = useTranslation('datasetDocuments')
  const entityLabel = useSensitiveEntityLabel()
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())

  const { data, isLoading: loading } = useQuery({
    queryKey: ['doc-masking-file-entities', datasetId, fileId],
    queryFn: () => getMaskedTaskFileEntities(datasetId, fileId as string),
    enabled: !!fileId,
  })

  const entities = useMemo<UnifiedEntity[]>(() => {
    if (!data)
      return []
    const text: UnifiedEntity[] = (data.text_entities || []).map((e: MaskedTextEntity, i) => ({
      key: `t-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      prob: e.prob,
      source: e.source,
      privacy_level: e.privacy_level,
      kind: 'text' as const,
      location: e.location,
    }))
    const image: UnifiedEntity[] = (data.image_entities || []).map((e: MaskedImageEntity, i) => ({
      key: `i-${i}`,
      entity_text: e.entity_text,
      entity_type: e.entity_type,
      code: e.code,
      prob: e.prob,
      source: e.source,
      kind: 'image' as const,
      image_index: e.image_index,
    }))
    return [...text, ...image]
  }, [data])

  // Group by stable taxonomy code when present, falling back to the Chinese
  // type name — same bucketing rule as the detection sidebar.
  const groupedEntities = useMemo(() => {
    const groups: Record<string, UnifiedEntity[]> = {}
    for (const ent of entities) {
      const bucket = groups[ent.code || ent.entity_type] ??= []
      bucket.push(ent)
    }
    return Object.entries(groups).sort(([a], [b]) => {
      const ia = TYPE_PRIORITY.indexOf(a)
      const ib = TYPE_PRIORITY.indexOf(b)
      if (ia === -1 && ib === -1)
        return a.localeCompare(b)
      if (ia === -1)
        return 1
      if (ib === -1)
        return -1
      return ia - ib
    })
  }, [entities])

  const totalCount = entities.length

  const allTypes = groupedEntities.map(([type]) => type)
  const allCollapsed = allTypes.length > 0 && allTypes.every(type => collapsedGroups.has(type))
  const toggleAll = () => {
    setCollapsedGroups(() => allCollapsed ? new Set() : new Set(allTypes))
  }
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

  const renderLocation = (ent: UnifiedEntity) => {
    if (ent.kind === 'image') {
      return (
        <span
          className="inline-flex items-center gap-x-0.5 rounded bg-[#eff4ff] px-1.5 py-0.5 system-xs-medium text-[#1d4ed8]"
          title={tDocNs('ner.source.image')}
        >
          <span className="i-ri-image-line inline-block size-3" />
          {tDocNs('docMasking.entityImage', { index: TWO_DIGIT((ent.image_index ?? 0) + 1) })}
        </span>
      )
    }
    const loc = ent.location
    if (loc?.in_table && loc.table_index !== undefined && loc.row_index !== undefined && loc.col_index !== undefined) {
      return (
        <span
          className="inline-flex items-center gap-x-0.5 rounded bg-black/5 px-1.5 py-0.5 system-xs-medium text-text-tertiary"
          title={tDocNs('docMasking.entityInTable')}
        >
          <span className="i-ri-table-line inline-block size-3" />
          {tDocNs('docMasking.entityTableCell', {
            table: TWO_DIGIT(loc.table_index + 1),
            row: TWO_DIGIT(loc.row_index + 1),
            col: TWO_DIGIT(loc.col_index + 1),
          })}
        </span>
      )
    }
    return (
      <span className="system-xs-medium text-text-quaternary">
        {tDocNs('docMasking.entityParagraph', { index: TWO_DIGIT((loc?.paragraph_index ?? 0) + 1) })}
      </span>
    )
  }

  const header = (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-x-1.5">
        <div className="text-xs/5 font-semibold text-text-secondary">
          {tDocNs('docMasking.entityListTitle')}
        </div>
        {totalCount > 0 && (
          <button
            type="button"
            className="flex h-5 w-5 items-center justify-center rounded text-text-tertiary transition-colors hover:bg-state-base-hover hover:text-text-secondary"
            onClick={toggleAll}
            aria-label={allCollapsed ? tDocNs('docMasking.expandAll') : tDocNs('docMasking.collapseAll')}
            title={allCollapsed ? tDocNs('docMasking.expandAll') : tDocNs('docMasking.collapseAll')}
          >
            <span
              className={cn(
                'inline-block size-4',
                allCollapsed ? 'i-ri-arrow-down-s-line' : 'i-ri-arrow-up-s-line',
              )}
              aria-hidden="true"
            />
          </button>
        )}
      </div>
      <span className="system-xs-regular text-text-tertiary">
        {tDataset('metadata.sensitiveDetection.resultCount', { count: totalCount })}
      </span>
    </div>
  )

  return (
    <div className={cn('flex h-full min-h-0 w-[320px] shrink-0 flex-col', className)}>
      <div className="flex min-h-0 flex-1 flex-col rounded-xl bg-linear-to-r from-workflow-workflow-progress-bg-1 to-workflow-workflow-progress-bg-2 p-4 pt-3">
        {header}
        {loading && (
          <div className="mt-3 flex flex-col items-center justify-center py-5">
            <span className="i-ri-loader-2-line size-6 animate-spin text-text-accent" aria-hidden="true" />
          </div>
        )}
        {!loading && totalCount === 0 && (
          <div className="mt-3 flex flex-col items-center justify-center py-5">
            <span className="i-ri-shield-user-line size-7 text-text-quaternary" aria-hidden="true" />
            <div className="mt-2 system-xs-regular text-text-tertiary">
              {tDocNs('docMasking.entityEmpty')}
            </div>
          </div>
        )}
        {!loading && totalCount > 0 && (
          <div className="mt-3 flex min-h-0 flex-1 flex-col gap-y-3 overflow-y-auto pr-1">
            {groupedEntities.map(([type, list]) => {
              const config = resolveEntityConfig(list[0]?.code, type)
              const displayName = entityLabel(list[0]?.code, type)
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
                    <span className={cn('inline-block size-2 shrink-0 rounded-full', config.dotColor)} />
                    <span className="grow system-xs-semibold text-text-primary">
                      {displayName}
                    </span>
                    <span className="system-xs-regular text-text-tertiary">
                      {list.length}
                      {tDocNs('docMasking.entityCountUnit')}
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
                      {list.map(ent => (
                        <div
                          key={ent.key}
                          className="group flex items-center gap-x-2 px-2.5 py-2 last:rounded-b-lg hover:bg-state-base-hover"
                        >
                          <span
                            className={cn(
                              'w-[55%] min-w-0 shrink-0 truncate rounded px-2 py-0.5 text-[12px]/5 font-medium',
                              config.numeric && 'tracking-[0.2px] tabular-nums',
                            )}
                            style={config.style}
                            title={ent.entity_text}
                          >
                            {ent.entity_text}
                          </span>
                          <span className="flex w-[45%] shrink-0 items-center justify-end gap-x-1.5 text-[11px]/4 text-text-tertiary">
                            {renderLocation(ent)}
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
                            {ent.kind !== 'image' && ent.source !== 'regex' && ent.source !== 'memprivacy' && ent.prob != null && (
                              <span className="system-xs-regular">
                                {tDocNs('ner.confidence')}
                                {' '}
                                {Math.round(ent.prob * 100)}
                                %
                              </span>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export default MaskingEntitySidebar
