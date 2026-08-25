'use client'
import type { FC } from 'react'
import type { SegmentsData, SelectionNode, SensitiveEntityRow } from '../shared/types'
import { Fragment, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

type SegmentsTabProps = {
  segmentsData: SegmentsData | null
  isLoading: boolean
  onSelectSegment: (sel: SelectionNode) => void
  onRefresh: () => void
  onSearch: (keyword: string, onlySensitive: boolean, posFrom?: number, posTo?: number) => void
}

const SegmentsTab: FC<SegmentsTabProps> = ({
  segmentsData,
  isLoading,
  onSelectSegment,
  onRefresh,
  onSearch,
}) => {
  const { t } = useTranslation()
  const [keyword, setKeyword] = useState('')
  const [onlySensitive, setOnlySensitive] = useState(false)
  const [posFrom, setPosFrom] = useState<string>('')
  const [posTo, setPosTo] = useState<string>('')
  const [expandedSegId, setExpandedSegId] = useState<string | null>(null)

  const segments = segmentsData?.segments ?? []
  const doc = segmentsData?.document

  const totalSensitive = useMemo(() => {
    return segments.reduce((sum, s) => sum + (s.sensitive_entities_count ?? 0), 0)
  }, [segments])

  const totalMode2 = useMemo(() => {
    return segments.reduce((sum, s) => sum + (s.sensitive_entities_memprivacy_count ?? 0), 0)
  }, [segments])

  const totalMode3 = useMemo(() => {
    return segments.reduce((sum, s) => sum + (s.sensitive_entities_memprivacy_17b_count ?? 0), 0)
  }, [segments])

  const extractEntities = (raw: unknown): SensitiveEntityRow[] => {
    if (!raw || typeof raw !== 'object')
      return []
    const arr = Array.isArray(raw) ? raw : (raw as { entities?: unknown[] }).entities ?? []
    if (!Array.isArray(arr))
      return []
    const out: SensitiveEntityRow[] = []
    for (const item of arr) {
      if (!item || typeof item !== 'object')
        continue
      const obj = item as Record<string, unknown>
      out.push({
        type: String(obj.type ?? obj.label ?? obj.entity_type ?? 'unknown'),
        text: String(obj.text ?? obj.value ?? obj.original ?? ''),
        start: typeof obj.start === 'number' ? obj.start : Number(obj.start ?? 0),
        end: typeof obj.end === 'number' ? obj.end : Number(obj.end ?? 0),
        source: String(obj.source ?? 'regex'),
        score: typeof obj.score === 'number' ? obj.score : undefined,
      })
    }
    return out
  }

  const applyFilter = () => {
    onSearch(
      keyword,
      onlySensitive,
      posFrom ? Number(posFrom) : undefined,
      posTo ? Number(posTo) : undefined,
    )
  }

  return (
    <div className="flex h-full flex-col p-4 text-sm">
      <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl border border-components-panel-border bg-components-panel-bg p-3">
        <div className="flex items-center gap-2">
          <span className="i-ri-search-line inline-block size-4 text-text-tertiary" />
          <input
            type="text"
            value={keyword}
            onChange={e => setKeyword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter')
                applyFilter()
            }}
            placeholder={t('dataRelationViewer.filter.search', { ns: 'datasetDocuments' })}
            className="border-components-input-border bg-components-input-bg w-64 rounded-md border px-2 py-1 text-sm text-text-primary placeholder:text-text-tertiary focus:border-text-accent focus:outline-none"
          />
        </div>

        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary">
          <input
            type="checkbox"
            checked={onlySensitive}
            onChange={e => setOnlySensitive(e.target.checked)}
            className="size-3.5"
          />
          {t('dataRelationViewer.segments.filterOnlySensitive', { ns: 'datasetDocuments' })}
        </label>

        <div className="flex items-center gap-1 text-xs text-text-tertiary">
          <span>
            {t('dataRelationViewer.segments.filterPosition', { ns: 'datasetDocuments' })}
            :
          </span>
          <input
            type="number"
            value={posFrom}
            onChange={e => setPosFrom(e.target.value)}
            className="border-components-input-border bg-components-input-bg w-16 rounded-md border px-2 py-1 text-xs"
          />
          <span>~</span>
          <input
            type="number"
            value={posTo}
            onChange={e => setPosTo(e.target.value)}
            className="border-components-input-border bg-components-input-bg w-16 rounded-md border px-2 py-1 text-xs"
          />
        </div>

        <button
          type="button"
          onClick={applyFilter}
          className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
        >
          {t('dataRelationViewer.filter.search', { ns: 'datasetDocuments' })}
        </button>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          className="flex items-center gap-1 rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover disabled:opacity-50"
        >
          <span className="i-ri-refresh-line inline-block size-3.5" />
          {t('dataRelationViewer.filter.refresh', { ns: 'datasetDocuments' })}
        </button>

        <div className="ml-auto flex items-center gap-3 text-xs text-text-tertiary">
          {doc && (
            <span>
              📄
              {' '}
              <span className="text-text-primary">{doc.name}</span>
            </span>
          )}
          <span>
            total:
            {' '}
            <span className="font-semibold text-text-primary">{segmentsData?.total ?? segments.length}</span>
          </span>
          <span className="text-util-colors-red-red-500">
            🔒 Mode1:
            {' '}
            {totalSensitive}
          </span>
          <span className="text-util-colors-orange-orange-500">
            🔒 Mode2:
            {' '}
            {totalMode2}
          </span>
          <span className="text-util-colors-purple-purple-500">
            🔒 Mode3:
            {' '}
            {totalMode3}
          </span>
        </div>
      </div>

      <div className="flex-1 overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg">
        <div className="h-full overflow-auto">
          <table className="w-full border-collapse border-0 text-sm">
            <thead className="sticky top-0 z-10 h-8 border-b border-divider-subtle bg-components-panel-bg text-xs/8 font-medium text-text-tertiary uppercase">
              <tr>
                <td className="w-12">{t('dataRelationViewer.segments.headerPosition', { ns: 'datasetDocuments' })}</td>
                <td>{t('dataRelationViewer.segments.headerContent', { ns: 'datasetDocuments' })}</td>
                <td className="w-24">{t('dataRelationViewer.segments.headerWt', { ns: 'datasetDocuments' })}</td>
                <td className="w-20">{t('dataRelationViewer.segments.headerStatus', { ns: 'datasetDocuments' })}</td>
                <td className="w-20">
                  <span className="text-util-colors-red-red-500">
                    {t('dataRelationViewer.segments.headerMode1', { ns: 'datasetDocuments' })}
                  </span>
                </td>
                <td className="w-20">
                  <span className="text-util-colors-orange-orange-500">
                    {t('dataRelationViewer.segments.headerMode2', { ns: 'datasetDocuments' })}
                  </span>
                </td>
                <td className="w-20">
                  <span className="text-util-colors-purple-purple-500">
                    {t('dataRelationViewer.segments.headerMode3', { ns: 'datasetDocuments' })}
                  </span>
                </td>
                <td className="w-10"></td>
              </tr>
            </thead>
            <tbody className="text-text-secondary">
              {segments.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-xs text-text-tertiary">
                    {isLoading ? '...' : t('segment.empty', { ns: 'datasetDocuments' })}
                  </td>
                </tr>
              )}
              {segments.map((seg) => {
                const isOpen = expandedSegId === seg.id
                const entitiesMode1 = extractEntities(seg.sensitive_entities)
                const entitiesMode2 = extractEntities(seg.sensitive_entities_memprivacy)
                const entitiesMode3 = extractEntities(seg.sensitive_entities_memprivacy_17b)
                return (
                  <Fragment key={seg.id}>
                    <tr
                      onClick={() => onSelectSegment({
                        type: 'segment',
                        id: seg.id,
                        tableName: 'documentSegment',
                        data: seg,
                      })}
                      className={`cursor-pointer border-b border-divider-subtle align-top ${
                        isOpen ? 'bg-state-base-hover' : 'hover:bg-background-default-hover'
                      }`}
                    >
                      <td className="w-12 px-3 py-2 text-xs text-text-tertiary">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setExpandedSegId(isOpen ? null : seg.id)
                            }}
                            className="size-4 shrink-0 cursor-pointer border-none bg-transparent p-0 text-text-tertiary"
                          >
                            <span className={`inline-block size-4 ${isOpen ? 'i-ri-arrow-down-s-line' : 'i-ri-arrow-right-s-line'}`} />
                          </button>
                          <span>
                            #
                            {seg.position}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <div className="max-w-[520px] text-sm">
                          <div className="line-clamp-2 break-words whitespace-pre-wrap text-text-secondary">
                            {(seg.content ?? '').slice(0, 160) || '-'}
                            {(seg.content?.length ?? 0) > 160 && '...'}
                          </div>
                          <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-text-tertiary">
                            {seg.index_node_hash && (
                              <span className="bg-bg-subtle rounded px-1.5 py-0.5 font-mono">
                                hash:
                                {seg.index_node_hash.slice(0, 8)}
                              </span>
                            )}
                            {seg.hit_count > 0 && (
                              <span className="bg-bg-subtle rounded px-1.5 py-0.5">
                                hit:
                                {seg.hit_count}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="w-24 px-3 py-2 text-xs text-text-tertiary">
                        {seg.word_count}
                        {' / '}
                        {seg.tokens}
                      </td>
                      <td className="w-20 px-3 py-2 text-xs">
                        <div className="flex items-center gap-1.5">
                          {seg.status === 'completed'
                            ? <span className="size-1.5 rounded-full bg-util-colors-green-green-500" />
                            : seg.status === 'failed'
                              ? <span className="size-1.5 rounded-full bg-util-colors-red-red-500" />
                              : <span className="size-1.5 animate-pulse rounded-full bg-text-accent" />}
                          <span>{seg.status ?? '-'}</span>
                        </div>
                      </td>
                      <td className="w-20 px-3 py-2">
                        {seg.sensitive_entities_count > 0
                          ? (
                              <span className="rounded-full bg-components-badge-bg-red-soft px-2 py-0.5 text-[11px] text-util-colors-red-red-500">
                                {t('dataRelationViewer.segments.entityCountBadge', { ns: 'datasetDocuments', n: seg.sensitive_entities_count })}
                              </span>
                            )
                          : <span className="text-xs text-text-tertiary">—</span>}
                      </td>
                      <td className="w-20 px-3 py-2">
                        {seg.sensitive_entities_memprivacy_count > 0
                          ? (
                              <span className="rounded-full bg-util-colors-orange-orange-500/15 px-2 py-0.5 text-[11px] text-util-colors-orange-orange-600">
                                {t('dataRelationViewer.segments.entityCountBadge', { ns: 'datasetDocuments', n: seg.sensitive_entities_memprivacy_count })}
                              </span>
                            )
                          : <span className="text-xs text-text-tertiary">—</span>}
                      </td>
                      <td className="w-20 px-3 py-2">
                        {seg.sensitive_entities_memprivacy_17b_count > 0
                          ? (
                              <span className="rounded-full bg-util-colors-purple-purple-500/15 px-2 py-0.5 text-[11px] text-util-colors-purple-purple-600">
                                {t('dataRelationViewer.segments.entityCountBadge', { ns: 'datasetDocuments', n: seg.sensitive_entities_memprivacy_17b_count })}
                              </span>
                            )
                          : <span className="text-xs text-text-tertiary">—</span>}
                      </td>
                      <td className="w-10 px-3 py-2">
                        <span className="i-ri-more-fill inline-block size-4 text-components-button-secondary-text" />
                      </td>
                    </tr>
                    {isOpen && (entitiesMode1.length > 0 || entitiesMode2.length > 0 || entitiesMode3.length > 0) && (
                      <tr key={`${seg.id}-exp`} className="border-b border-divider-subtle bg-background-default-hover/30">
                        <td colSpan={8} className="px-6 py-3">
                          {(['mode1', 'mode2', 'mode3'] as const).map((m) => {
                            const list = m === 'mode1' ? entitiesMode1 : m === 'mode2' ? entitiesMode2 : entitiesMode3
                            if (list.length === 0)
                              return null
                            const title = m === 'mode1'
                              ? t('dataRelationViewer.segments.headerMode1', { ns: 'datasetDocuments' })
                              : m === 'mode2'
                                ? t('dataRelationViewer.segments.headerMode2', { ns: 'datasetDocuments' })
                                : t('dataRelationViewer.segments.headerMode3', { ns: 'datasetDocuments' })
                            const color = m === 'mode1'
                              ? 'text-util-colors-red-red-500'
                              : m === 'mode2'
                                ? 'text-util-colors-orange-orange-500'
                                : 'text-util-colors-purple-purple-500'
                            return (
                              <div key={m} className="mb-3 last:mb-0">
                                <div className={`mb-1.5 text-xs font-medium ${color}`}>
                                  {title}
                                  {' · '}
                                  {list.length}
                                  {' '}
                                  items
                                </div>
                                <table className="w-full border-collapse border-0 text-xs">
                                  <thead className="h-7 border-b border-divider-subtle text-[10px]/6 font-medium text-text-tertiary uppercase">
                                    <tr>
                                      <td className="w-40">{t('dataRelationViewer.entityTable.type', { ns: 'datasetDocuments' })}</td>
                                      <td>{t('dataRelationViewer.entityTable.text', { ns: 'datasetDocuments' })}</td>
                                      <td className="w-20">{t('dataRelationViewer.entityTable.start', { ns: 'datasetDocuments' })}</td>
                                      <td className="w-20">{t('dataRelationViewer.entityTable.end', { ns: 'datasetDocuments' })}</td>
                                      <td className="w-24">{t('dataRelationViewer.entityTable.source', { ns: 'datasetDocuments' })}</td>
                                      <td className="w-20">{t('dataRelationViewer.entityTable.score', { ns: 'datasetDocuments' })}</td>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {list.map((e, i) => (
                                      <tr key={i} className="border-b border-divider-subtle hover:bg-state-base-hover">
                                        <td className="w-40 py-1.5 font-mono text-[11px] text-text-primary">{e.type}</td>
                                        <td className="py-1.5 break-all text-text-secondary">{e.text}</td>
                                        <td className="w-20 py-1.5 text-text-tertiary">{e.start}</td>
                                        <td className="w-20 py-1.5 text-text-tertiary">{e.end}</td>
                                        <td className="w-24 py-1.5 text-text-tertiary">{e.source}</td>
                                        <td className="w-20 py-1.5 text-text-tertiary">{e.score != null ? e.score.toFixed(2) : '-'}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )
                          })}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

export default SegmentsTab
