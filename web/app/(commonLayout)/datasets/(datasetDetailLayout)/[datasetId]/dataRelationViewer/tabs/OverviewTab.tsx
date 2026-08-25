'use client'
import type { FC } from 'react'
import type { OverviewData, SelectionNode, TableNameKey } from '../shared/types'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

type OverviewTabProps = {
  overview: OverviewData | null
  onSelectTable: (sel: SelectionNode) => void
  onOpenChain: () => void
  onOpenSegments: () => void
}

const TABLE_ICON: Record<TableNameKey, string> = {
  dataset: 'i-ri-database-2-line',
  detectionTask: 'i-ri-task-line',
  detectionTaskFile: 'i-ri-file-4-line',
  document: 'i-ri-article-line',
  documentSegment: 'i-ri-layout-grid-line',
  uploadFile: 'i-ri-upload-2-line',
  childChunk: 'i-ri-nested-masks-line',
}

const TABLE_LABEL: Record<TableNameKey, string> = {
  dataset: 'dataRelationViewer.table.dataset',
  detectionTask: 'dataRelationViewer.table.detectionTask',
  detectionTaskFile: 'dataRelationViewer.table.detectionTaskFile',
  document: 'dataRelationViewer.table.document',
  documentSegment: 'dataRelationViewer.table.documentSegment',
  uploadFile: 'dataRelationViewer.table.uploadFile',
  childChunk: 'dataRelationViewer.table.childChunk',
}

const TABLE_COLOR: Record<TableNameKey, string> = {
  dataset: 'border-l-util-colors-blue-blue-500',
  detectionTask: 'border-l-util-colors-purple-purple-500',
  detectionTaskFile: 'border-l-util-colors-cyan-cyan-500',
  document: 'border-l-util-colors-green-green-500',
  documentSegment: 'border-l-util-colors-orange-orange-500',
  uploadFile: 'border-l-util-colors-yellow-yellow-500',
  childChunk: 'border-l-util-colors-pink-pink-500',
}

const SELECTION_TYPE: Record<TableNameKey, SelectionNode['type']> = {
  dataset: 'dataset',
  detectionTask: 'task',
  detectionTaskFile: 'file',
  document: 'document',
  documentSegment: 'segment',
  uploadFile: 'upload',
  childChunk: 'child_chunk',
}

const OverviewTab: FC<OverviewTabProps> = ({ overview, onSelectTable, onOpenChain, onOpenSegments }) => {
  const { t } = useTranslation()

  const tableList = useMemo<Array<{
    key: TableNameKey
    count: number
    pk: string
    fkList: string[]
    relationText: string
    defaultId: string
  }>>(() => {
    const c = overview?.counts
    return [
      { key: 'dataset', count: c?.detection_tasks ? 1 : 0, pk: 'id', fkList: ['tenant_id'], relationText: '1→N tasks, 1→N documents', defaultId: overview?.dataset?.id ?? '' },
      { key: 'detectionTask', count: c?.detection_tasks ?? 0, pk: 'id', fkList: ['dataset_id'], relationText: 'N:1 dataset, 1:N task_files', defaultId: overview?.tasks?.[0]?.id ?? '' },
      { key: 'detectionTaskFile', count: c?.detection_task_files ?? 0, pk: 'id', fkList: ['task_id', 'document_id'], relationText: 'N:1 task, 1:1 document?', defaultId: '' },
      { key: 'document', count: c?.documents ?? 0, pk: 'id', fkList: ['dataset_id', 'file_id'], relationText: 'N:1 dataset, 1:N segments', defaultId: '' },
      { key: 'documentSegment', count: c?.document_segments ?? 0, pk: 'id', fkList: ['document_id', 'dataset_id'], relationText: 'N:1 document, 1:N child_chunks', defaultId: '' },
      { key: 'uploadFile', count: c?.upload_files ?? 0, pk: 'id', fkList: ['tenant_id'], relationText: '1:1 语义 data_source_info.upload_file_id', defaultId: '' },
      { key: 'childChunk', count: c?.child_chunks ?? 0, pk: 'id', fkList: ['segment_id', 'document_id'], relationText: 'N:1 segment', defaultId: '' },
    ]
  }, [overview])

  if (!overview) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        {t('sensitiveDetection.selectTaskHint', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  const sevenCards = tableList

  return (
    <div className="flex h-full flex-col gap-4 p-4 text-sm">
      <div className="rounded-xl border border-components-panel-border bg-components-panel-bg p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-text-primary">
            <span className="mr-1.5 i-ri-git-branch-line inline-block size-4 align-middle text-text-accent" />
            {t('dataRelationViewer.er.title', { ns: 'datasetDocuments' })}
          </h3>
          <span className="text-xs text-text-tertiary">
            {t('dataRelationViewer.er.vdbNote', { ns: 'datasetDocuments' })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {sevenCards.map((c, i) => {
            const isLast = i === sevenCards.length - 1
            const zhEn = t(TABLE_LABEL[c.key], { ns: 'datasetDocuments' })
            const fks = Array.isArray(c.fkList) ? c.fkList : []
            return (
              <div key={c.key} className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onSelectTable({
                    type: SELECTION_TYPE[c.key],
                    id: c.defaultId || overview.dataset.id,
                    tableName: c.key,
                    data: c.key === 'dataset' ? overview.dataset : overview.tasks?.[0],
                  })}
                  className={`group flex min-w-[160px] flex-col rounded-lg border border-l-4 border-components-panel-border bg-components-panel-bg ${TABLE_COLOR[c.key]} p-3 text-left hover:bg-state-base-hover`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`inline-block size-4 text-text-accent ${TABLE_ICON[c.key]}`} />
                    <span className="text-xs font-medium text-text-primary">
                      {typeof zhEn === 'string' ? zhEn.split(' / ')[0] : zhEn}
                    </span>
                    <span className="bg-bg-subtle ml-auto rounded-full px-1.5 py-0.5 text-[10px] text-text-tertiary">
                      {c.count}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-text-tertiary">
                    {(typeof zhEn === 'string' ? zhEn.split(' / ')[1] : '') ?? ''}
                  </div>
                  <div className="mt-2 space-y-0.5 text-[10px] text-text-tertiary">
                    <div>
                      <span className="text-util-colors-blue-blue-500">PK:</span>
                      {' '}
                      {c.pk}
                    </div>
                    {fks.slice(0, 2).map(fk => (
                      <div key={fk}>
                        <span className="text-util-colors-orange-orange-500">FK:</span>
                        {' '}
                        {fk}
                      </div>
                    ))}
                  </div>
                </button>
                {!isLast && (
                  <div className="flex flex-col items-center gap-0.5 px-1">
                    <span className="i-ri-arrow-right-line inline-block size-5 text-text-tertiary" />
                    <span className="bg-bg-subtle rounded px-1 text-[9px] text-text-tertiary uppercase">
                      {t('dataRelationViewer.er.relation1n', { ns: 'datasetDocuments' })}
                    </span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg">
        <div className="shrink-0 border-b border-divider-subtle px-4 py-3">
          <h3 className="text-sm font-semibold text-text-primary">
            {t('dataRelationViewer.tableHeader.name', { ns: 'datasetDocuments' }).replace('表名', '7 表清单')}
          </h3>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse border-0 text-sm">
            <thead className="sticky top-0 h-8 border-b border-divider-subtle bg-components-panel-bg text-xs/8 font-medium text-text-tertiary uppercase">
              <tr>
                <td className="w-10">#</td>
                <td>{t('dataRelationViewer.tableHeader.name', { ns: 'datasetDocuments' })}</td>
                <td className="w-24">{t('dataRelationViewer.tableHeader.rows', { ns: 'datasetDocuments' })}</td>
                <td className="w-28">{t('dataRelationViewer.tableHeader.pk', { ns: 'datasetDocuments' })}</td>
                <td className="w-56">{t('dataRelationViewer.tableHeader.fk', { ns: 'datasetDocuments' })}</td>
                <td className="w-56">{t('dataRelationViewer.tableHeader.relations', { ns: 'datasetDocuments' })}</td>
                <td className="w-56">{t('dataRelationViewer.tableHeader.actions', { ns: 'datasetDocuments' })}</td>
              </tr>
            </thead>
            <tbody className="text-text-secondary">
              {tableList.map((row, idx) => {
                const zhEn = t(TABLE_LABEL[row.key], { ns: 'datasetDocuments' })
                const zh = typeof zhEn === 'string' ? zhEn.split(' / ')[0] : zhEn
                const en = (typeof zhEn === 'string' ? zhEn.split(' / ')[1] : '') ?? ''
                const fks = Array.isArray(row.fkList) ? row.fkList : []
                return (
                  <tr key={row.key} className="border-b border-divider-subtle hover:bg-background-default-hover">
                    <td className="w-10 px-3 py-2 text-xs text-text-tertiary">{idx + 1}</td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-2">
                        <span className={`inline-block size-4 text-text-tertiary ${TABLE_ICON[row.key]}`} />
                        <span className="text-text-primary">{zh}</span>
                        <span className="font-mono text-[11px] text-text-tertiary">{en}</span>
                      </div>
                    </td>
                    <td className="w-24 px-3 py-2 text-xs text-text-tertiary">{row.count}</td>
                    <td className="w-28 px-3 py-2">
                      <span className="rounded-full bg-util-colors-blue-blue-500/15 px-1.5 py-0.5 text-[10px] text-util-colors-blue-blue-500">
                        {row.pk}
                      </span>
                    </td>
                    <td className="w-56 px-3 py-2 text-xs">
                      {fks.map(fk => (
                        <span key={fk} className="mr-1 inline-block rounded-full bg-util-colors-orange-orange-500/15 px-1.5 py-0.5 text-[10px] text-util-colors-orange-orange-600">
                          {fk}
                        </span>
                      ))}
                    </td>
                    <td className="w-56 px-3 py-2 text-xs text-text-tertiary">{row.relationText}</td>
                    <td className="w-56 px-3 py-2">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onSelectTable({
                            type: SELECTION_TYPE[row.key],
                            id: row.defaultId || overview.dataset.id,
                            tableName: row.key,
                            data: row.key === 'dataset' ? overview.dataset : overview.tasks?.[0],
                          })}
                          className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                        >
                          {t('dataRelationViewer.tableHeader.viewFields', { ns: 'datasetDocuments' })}
                        </button>
                        <button
                          type="button"
                          onClick={onOpenChain}
                          className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                        >
                          {t('dataRelationViewer.tableHeader.openChain', { ns: 'datasetDocuments' })}
                        </button>
                        <button
                          type="button"
                          onClick={onOpenSegments}
                          className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                        >
                          {t('dataRelationViewer.tableHeader.openSegments', { ns: 'datasetDocuments' })}
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

export default OverviewTab
