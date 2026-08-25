'use client'
import type { FC } from 'react'
import type { OverviewData, SelectionNode, TableNameKey, TaskDetailData } from './types'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

type RelatedTablesPanelProps = {
  selection: SelectionNode | null
  overview: OverviewData | null
  taskDetail: TaskDetailData | null
  onJump: (sel: SelectionNode) => void
}

const TABLE_I18N: Record<TableNameKey, string> = {
  dataset: 'dataRelationViewer.table.dataset',
  detectionTask: 'dataRelationViewer.table.detectionTask',
  detectionTaskFile: 'dataRelationViewer.table.detectionTaskFile',
  document: 'dataRelationViewer.table.document',
  documentSegment: 'dataRelationViewer.table.documentSegment',
  uploadFile: 'dataRelationViewer.table.uploadFile',
  childChunk: 'dataRelationViewer.table.childChunk',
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

const TYPE_TO_TABLE: Partial<Record<SelectionNode['type'], TableNameKey>> = {
  dataset: 'dataset',
  task: 'detectionTask',
  file: 'detectionTaskFile',
  document: 'document',
  segment: 'documentSegment',
  upload: 'uploadFile',
  child_chunk: 'childChunk',
}

type RefItem = {
  key: TableNameKey
  title: string
  icon: string
  idLabel: string
  refId: string
  count: number
  selType: SelectionNode['type']
}

const safeSlice = (s: string | null | undefined, a: number, b?: number): string => {
  if (typeof s !== 'string')
    return ''
  return b != null ? s.slice(a, b) : s.slice(a)
}

const RelatedTablesPanel: FC<RelatedTablesPanelProps> = ({ selection, overview, taskDetail, onJump }) => {
  const { t } = useTranslation()

  const tableKey = useMemo<TableNameKey | null>(() => {
    if (!selection?.tableName) {
      const map = selection?.type ? TYPE_TO_TABLE[selection.type] : null
      return map ?? null
    }
    return selection.tableName as TableNameKey
  }, [selection])

  const title = useMemo(() => {
    const current = tableKey
      ? t(TABLE_I18N[tableKey], { ns: 'datasetDocuments' })
      : '—'
    return t('dataRelationViewer.related.title', { ns: 'datasetDocuments', title: current })
  }, [tableKey, t])

  const { sourceN1, target1N, target11 } = useMemo<{
    sourceN1: RefItem[]
    target1N: RefItem[]
    target11: RefItem[]
  }>(() => {
    const n1: RefItem[] = []
    const t1n: RefItem[] = []
    const t11: RefItem[] = []
    if (!selection || !overview) {
      return { sourceN1: n1, target1N: t1n, target11: t11 }
    }

    const datasetId = overview.dataset.id

    switch (selection.type) {
      case 'task': {
        const task = overview.tasks.find(tk => tk.id === selection.id)
        n1.push({
          key: 'dataset',
          title: t(TABLE_I18N.dataset, { ns: 'datasetDocuments' }),
          icon: TABLE_ICON.dataset,
          idLabel: 'dataset_id',
          refId: datasetId,
          count: 1,
          selType: 'dataset',
        })
        const fileCount = task?.file_counts.total ?? 0
        t1n.push({
          key: 'detectionTaskFile',
          title: t(TABLE_I18N.detectionTaskFile, { ns: 'datasetDocuments' }),
          icon: TABLE_ICON.detectionTaskFile,
          idLabel: 'task_id',
          refId: selection.id,
          count: fileCount,
          selType: 'file',
        })
        break
      }
      case 'file': {
        const fc = taskDetail?.files_chain.find(x => x.task_file.id === selection.id)
        const tf = fc?.task_file
        if (tf) {
          n1.push({
            key: 'detectionTask',
            title: t(TABLE_I18N.detectionTask, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.detectionTask,
            idLabel: 'task_id',
            refId: tf.task_id,
            count: 1,
            selType: 'task',
          })
          if (tf.document_id) {
            t11.push({
              key: 'document',
              title: t(TABLE_I18N.document, { ns: 'datasetDocuments' }),
              icon: TABLE_ICON.document,
              idLabel: 'document_id',
              refId: tf.document_id,
              count: 1,
              selType: 'document',
            })
          }
        }
        break
      }
      case 'document': {
        n1.push({
          key: 'dataset',
          title: t(TABLE_I18N.dataset, { ns: 'datasetDocuments' }),
          icon: TABLE_ICON.dataset,
          idLabel: 'dataset_id',
          refId: datasetId,
          count: 1,
          selType: 'dataset',
        })
        const fc = taskDetail?.files_chain.find(x => x.document?.id === selection.id)
        if (fc?.upload_file) {
          t11.push({
            key: 'uploadFile',
            title: t(TABLE_I18N.uploadFile, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.uploadFile,
            idLabel: 'data_source_info.upload_file_id',
            refId: fc.upload_file.id,
            count: 1,
            selType: 'upload',
          })
        }
        const segCount = fc?.segments_count ?? 0
        if (segCount > 0) {
          t1n.push({
            key: 'documentSegment',
            title: t(TABLE_I18N.documentSegment, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.documentSegment,
            idLabel: 'document_id',
            refId: selection.id,
            count: segCount,
            selType: 'segment',
          })
        }
        const ccCount = fc?.child_chunks_count ?? 0
        if (ccCount > 0) {
          t1n.push({
            key: 'childChunk',
            title: t(TABLE_I18N.childChunk, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.childChunk,
            idLabel: 'document_id',
            refId: selection.id,
            count: ccCount,
            selType: 'child_chunk',
          })
        }
        break
      }
      case 'segment': {
        const fc = taskDetail?.files_chain.find(x => x.segments_preview.some(s => s.id === selection.id))
        const doc = fc?.document
        if (doc) {
          n1.push({
            key: 'document',
            title: t(TABLE_I18N.document, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.document,
            idLabel: 'document_id',
            refId: doc.id,
            count: 1,
            selType: 'document',
          })
          n1.push({
            key: 'dataset',
            title: t(TABLE_I18N.dataset, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.dataset,
            idLabel: 'dataset_id',
            refId: datasetId,
            count: 1,
            selType: 'dataset',
          })
        }
        break
      }
      case 'upload': {
        const fc = taskDetail?.files_chain.find(x => x.upload_file?.id === selection.id)
        if (fc?.document) {
          t11.push({
            key: 'document',
            title: t(TABLE_I18N.document, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.document,
            idLabel: 'file_id',
            refId: fc.document.id,
            count: 1,
            selType: 'document',
          })
        }
        break
      }
      case 'dataset':
      default: {
        if (overview.counts.detection_tasks > 0) {
          t1n.push({
            key: 'detectionTask',
            title: t(TABLE_I18N.detectionTask, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.detectionTask,
            idLabel: 'dataset_id',
            refId: datasetId,
            count: overview.counts.detection_tasks,
            selType: 'task',
          })
        }
        if (overview.counts.documents > 0) {
          t1n.push({
            key: 'document',
            title: t(TABLE_I18N.document, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.document,
            idLabel: 'dataset_id',
            refId: datasetId,
            count: overview.counts.documents,
            selType: 'document',
          })
        }
        if (overview.counts.upload_files > 0) {
          t1n.push({
            key: 'uploadFile',
            title: t(TABLE_I18N.uploadFile, { ns: 'datasetDocuments' }),
            icon: TABLE_ICON.uploadFile,
            idLabel: 'dataset_id (语义)',
            refId: datasetId,
            count: overview.counts.upload_files,
            selType: 'upload',
          })
        }
        break
      }
    }

    return { sourceN1: n1, target1N: t1n, target11: t11 }
  }, [selection, overview, taskDetail, t])

  const renderGroup = (label: string, items: RefItem[]) => {
    if (items.length === 0) {
      return (
        <div className="min-w-0 flex-1">
          <div className="mb-1 text-xs font-medium text-text-tertiary uppercase">
            {label}
          </div>
          <div className="rounded-md border border-dashed border-divider-subtle px-3 py-2 text-xs text-text-tertiary">
            —
          </div>
        </div>
      )
    }
    return (
      <div className="min-w-0 flex-1">
        <div className="mb-1 text-xs font-medium text-text-tertiary uppercase">
          {label}
        </div>
        <div className="flex flex-wrap gap-2">
          {items.map(item => (
            <button
              key={item.key}
              type="button"
              onClick={() => onJump({
                type: item.selType,
                id: item.refId,
                tableName: item.key,
              })}
              className="group flex items-center gap-1.5 rounded-md border border-components-panel-border bg-components-panel-bg px-2 py-1.5 text-left text-xs hover:bg-state-base-hover"
            >
              <span className={`inline-block size-4 shrink-0 text-text-tertiary group-hover:text-text-accent ${item.icon}`} />
              <div className="min-w-0">
                <div className="truncate text-text-primary">{item.title}</div>
                <div className="truncate font-mono text-[10px] text-text-tertiary">
                  {item.idLabel}
                  {' = '}
                  <span className="text-text-accent">{safeSlice(item.refId, 0, 10) || '-'}</span>
                </div>
              </div>
              <span className="bg-bg-subtle shrink-0 rounded-full px-1.5 py-0.5 text-[10px] text-text-tertiary">
                {t('dataRelationViewer.related.hitRows', { ns: 'datasetDocuments', n: item.count })}
              </span>
            </button>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col rounded-xl border border-components-panel-border bg-components-panel-bg text-sm">
      <div className="border-b border-divider-subtle px-4 py-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-text-primary">
            <span className="mr-1.5 i-ri-git-branch-line inline-block size-4 align-middle text-text-accent" />
            {title}
          </h3>
          {selection && (
            <span className="bg-bg-subtle rounded-full px-2 py-0.5 text-[11px] text-text-tertiary">
              {selection.type}
              {' / '}
              {safeSlice(selection.id, 0, 10) || '-'}
            </span>
          )}
        </div>
      </div>
      <div className="flex flex-1 flex-wrap gap-4 overflow-auto p-3">
        {renderGroup(t('dataRelationViewer.related.sourceN1', { ns: 'datasetDocuments' }), sourceN1)}
        {renderGroup(t('dataRelationViewer.related.target11', { ns: 'datasetDocuments' }), target11)}
        {renderGroup(t('dataRelationViewer.related.target1N', { ns: 'datasetDocuments' }), target1N)}
      </div>
    </div>
  )
}

export default RelatedTablesPanel
