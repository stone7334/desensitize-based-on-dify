'use client'
import type { FC } from 'react'
import type { FieldMeta, SelectionNode, TableNameKey } from './types'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

type FieldsPanelProps = {
  selection: SelectionNode | null
  onFkClick: (sel: SelectionNode) => void
}

const TABLE_NAME_I18N_KEY: Record<TableNameKey, string> = {
  dataset: 'dataRelationViewer.table.dataset',
  detectionTask: 'dataRelationViewer.table.detectionTask',
  detectionTaskFile: 'dataRelationViewer.table.detectionTaskFile',
  document: 'dataRelationViewer.table.document',
  documentSegment: 'dataRelationViewer.table.documentSegment',
  uploadFile: 'dataRelationViewer.table.uploadFile',
  childChunk: 'dataRelationViewer.table.childChunk',
}

const FK_MAPS: Partial<Record<TableNameKey, Array<{ field: RegExp | string, target: TableNameKey, targetType: SelectionNode['type'] }>>> = {
  detectionTask: [
    { field: 'dataset_id', target: 'dataset', targetType: 'dataset' },
  ],
  detectionTaskFile: [
    { field: 'task_id', target: 'detectionTask', targetType: 'task' },
    { field: 'document_id', target: 'document', targetType: 'document' },
  ],
  document: [
    { field: 'dataset_id', target: 'dataset', targetType: 'dataset' },
    { field: 'file_id', target: 'uploadFile', targetType: 'upload' },
    { field: 'dataset_process_rule_id', target: 'dataset', targetType: 'dataset' },
  ],
  documentSegment: [
    { field: 'dataset_id', target: 'dataset', targetType: 'dataset' },
    { field: 'document_id', target: 'document', targetType: 'document' },
  ],
  uploadFile: [
    { field: 'tenant_id', target: 'dataset', targetType: 'dataset' },
  ],
  childChunk: [
    { field: 'segment_id', target: 'documentSegment', targetType: 'segment' },
    { field: 'document_id', target: 'document', targetType: 'document' },
  ],
  dataset: [],
}

const PK_FIELDS = ['id']

const JSON_FIELD_HINTS: Array<RegExp> = [
  /_info$/,
  /_metadata$/,
  /_entities/,
  /keywords$/,
  /chunk_structure$/,
  /data_source_info$/,
  /doc_metadata$/,
]

const isPk = (name: string): boolean => PK_FIELDS.includes(name)

const getFk = (name: string, table: TableNameKey): { target: TableNameKey, targetType: SelectionNode['type'] } | null => {
  const rules = FK_MAPS[table] ?? []
  for (const r of rules) {
    if (typeof r.field === 'string') {
      if (r.field === name)
        return { target: r.target, targetType: r.targetType }
    }
    else if (r.field.test(name)) {
      return { target: r.target, targetType: r.targetType }
    }
  }
  return null
}

const isJsonField = (name: string, value: unknown): boolean => {
  if (typeof value === 'object' && value !== null)
    return true
  for (const re of JSON_FIELD_HINTS) {
    if (re.test(name))
      return true
  }
  return false
}

const formatValue = (v: unknown): string => {
  if (v == null)
    return 'NULL'
  if (typeof v === 'string')
    return v
  if (typeof v === 'number' || typeof v === 'boolean')
    return String(v)
  try {
    return JSON.stringify(v)
  }
  catch {
    return String(v)
  }
}

const FieldsPanel: FC<FieldsPanelProps> = ({ selection, onFkClick }) => {
  const { t } = useTranslation()

  const tableKey = useMemo<TableNameKey | null>(() => {
    if (!selection?.tableName)
      return null
    return selection.tableName as TableNameKey
  }, [selection])

  const title = useMemo(() => {
    if (!tableKey)
      return t('dataRelationViewer.fields.title', { ns: 'datasetDocuments', table: '—' })
    const tableZhEn = t(TABLE_NAME_I18N_KEY[tableKey], { ns: 'datasetDocuments' })
    return t('dataRelationViewer.fields.title', { ns: 'datasetDocuments', table: tableZhEn })
  }, [tableKey, t])

  const fields = useMemo<FieldMeta[]>(() => {
    const out: FieldMeta[] = []
    const raw = selection?.data
    if (!raw || typeof raw !== 'object')
      return out
    const entries = Object.entries(raw as Record<string, unknown>)
    for (const [name, value] of entries) {
      let kind: FieldMeta['kind'] = 'normal'
      let fkTarget: SelectionNode['type'] | undefined
      let fkTableName: TableNameKey | undefined
      if (tableKey && isPk(name)) {
        kind = 'pk'
      }
      else if (tableKey) {
        const fk = getFk(name, tableKey)
        if (fk) {
          kind = 'fk'
          fkTarget = fk.targetType
          fkTableName = fk.target
        }
        else if (isJsonField(name, value)) {
          kind = 'json'
        }
      }
      else if (isJsonField(name, value)) {
        kind = 'json'
      }
      out.push({ name, value, kind, fkTarget, fkTableName })
    }
    return out
  }, [selection, tableKey])

  const pkGroup = fields.filter(f => f.kind === 'pk')
  const fkGroup = fields.filter(f => f.kind === 'fk')
  const jsonGroup = fields.filter(f => f.kind === 'json')
  const normalGroup = fields.filter(f => f.kind === 'normal')

  const orderedGroups: Array<{ title: string | null, list: FieldMeta[], badge?: 'pk' | 'fk' | 'json' }> = [
    { title: null, list: pkGroup, badge: 'pk' },
    { title: null, list: fkGroup, badge: 'fk' },
    { title: null, list: jsonGroup, badge: 'json' },
    { title: null, list: normalGroup },
  ]

  const handleCopyJson = useCallback(() => {
    if (!selection?.data)
      return
    try {
      const text = JSON.stringify(selection.data, null, 2)
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        navigator.clipboard.writeText(text)
        toast(t('common.operation.copySuccess', { ns: 'common' }))
      }
    }
    catch {}
  }, [selection, t])

  const handleFkClick = useCallback((f: FieldMeta) => {
    if (f.kind !== 'fk' || !f.fkTarget || !f.fkTableName || f.value == null || f.value === '')
      return
    onFkClick({
      type: f.fkTarget,
      id: String(f.value),
      tableName: f.fkTableName,
    })
  }, [onFkClick])

  if (!selection) {
    return (
      <div className="flex h-full items-center justify-center rounded-xl border border-components-panel-border bg-components-panel-bg p-4 text-sm text-text-tertiary">
        {t('dataRelationViewer.selectNodeHint', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  const renderBadge = (kind: FieldMeta['kind']) => {
    if (kind === 'pk') {
      return (
        <span className="rounded-full bg-util-colors-blue-blue-500/15 px-1.5 py-0.5 text-[10px] text-util-colors-blue-blue-500">
          {t('dataRelationViewer.fields.pkBadge', { ns: 'datasetDocuments' })}
        </span>
      )
    }
    if (kind === 'fk') {
      return (
        <span className="rounded-full bg-util-colors-orange-orange-500/15 px-1.5 py-0.5 text-[10px] text-util-colors-orange-orange-600">
          {t('dataRelationViewer.fields.fkBadge', { ns: 'datasetDocuments' })}
        </span>
      )
    }
    if (kind === 'json') {
      return (
        <span className="rounded-full bg-util-colors-green-green-500/15 px-1.5 py-0.5 text-[10px] text-util-colors-green-green-600">
          {t('dataRelationViewer.fields.jsonBadge', { ns: 'datasetDocuments' })}
        </span>
      )
    }
    return null
  }

  const renderValue = (f: FieldMeta) => {
    if (f.kind === 'fk' && f.fkTarget && f.value != null && f.value !== '') {
      const targetTableZhEn = f.fkTableName
        ? t(TABLE_NAME_I18N_KEY[f.fkTableName], { ns: 'datasetDocuments' })
        : String(f.fkTarget)
      return (
        <button
          type="button"
          className="cursor-pointer rounded border-none bg-transparent p-0 text-left text-text-accent underline underline-offset-2 hover:text-text-accent-secondary"
          onClick={() => handleFkClick(f)}
          title={t('dataRelationViewer.fields.fkJumpTo', { ns: 'datasetDocuments', table: targetTableZhEn })}
        >
          {formatValue(f.value)}
        </button>
      )
    }
    if (f.kind === 'json' && typeof f.value === 'object' && f.value !== null) {
      return (
        <pre className="bg-bg-subtle max-h-32 max-w-full overflow-auto rounded p-2 text-[11px] break-all whitespace-pre-wrap text-text-secondary">
          {JSON.stringify(f.value, null, 2)}
        </pre>
      )
    }
    return (
      <span className="break-all text-text-secondary">
        {formatValue(f.value)}
      </span>
    )
  }

  return (
    <div className="flex h-full flex-col rounded-xl border border-components-panel-border bg-components-panel-bg text-sm">
      <div className="flex items-start justify-between border-b border-divider-subtle px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
          <p className="mt-0.5 text-xs text-text-tertiary">
            type:
            {' '}
            {selection.type}
            {' · id: '}
            <code className="bg-bg-subtle rounded px-1 text-[11px]">{selection.id}</code>
          </p>
        </div>
        <button
          type="button"
          onClick={handleCopyJson}
          className="flex items-center gap-1 rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
        >
          <span className="i-ri-file-copy-line inline-block size-3.5" />
          {t('dataRelationViewer.fields.copyJson', { ns: 'datasetDocuments' })}
        </button>
      </div>
      <div className="flex-1 overflow-auto p-3">
        <table className="w-full border-collapse border-0 text-sm">
          <thead className="h-8 border-b border-divider-subtle text-xs/8 font-medium text-text-tertiary uppercase">
            <tr>
              <td className="w-2/5 pr-2">Field</td>
              <td>Value</td>
            </tr>
          </thead>
          <tbody className="text-text-secondary">
            {orderedGroups.map(g => g.list.map((f) => {
              const groupTitle = g.badge ? null : null
              const _ = groupTitle
              return (
                <tr key={f.name} className="border-b border-divider-subtle align-top hover:bg-background-default-hover">
                  <td className="py-2 pr-2">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="font-mono text-xs text-text-primary">{f.name}</span>
                      {renderBadge(f.kind)}
                    </div>
                  </td>
                  <td className="py-2 pr-2">
                    {renderValue(f)}
                  </td>
                </tr>
              )
            }))}
            {fields.length === 0 && (
              <tr>
                <td colSpan={2} className="py-4 text-center text-xs text-text-tertiary">
                  —
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export default FieldsPanel
