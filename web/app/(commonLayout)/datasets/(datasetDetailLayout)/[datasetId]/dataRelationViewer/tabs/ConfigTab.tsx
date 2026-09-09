'use client'
import type { FC } from 'react'
import type { OverviewData, SelectionNode, TaskDetailData } from '../shared/types'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

type ConfigTabProps = {
  overview: OverviewData | null
  taskDetail: TaskDetailData | null
  onSelect: (sel: SelectionNode) => void
}

function formatTime(ts: string | null | undefined, t: (k: string, o?: unknown) => string): string {
  if (!ts)
    return '—'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime()))
    return String(ts)
  const fmt = t('metadata.dateTimeFormat', { ns: 'datasetDocuments' })
  if (fmt === 'YYYY-MM-DD HH:mm') {
    const pad = (n: number) => n.toString().padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  return d.toLocaleString()
}

const safeSlice = (s: string | null | undefined, a: number, b?: number): string => {
  if (typeof s !== 'string')
    return ''
  return b != null ? s.slice(a, b) : s.slice(a)
}

const ConfigTab: FC<ConfigTabProps> = ({ overview, taskDetail, onSelect }) => {
  const { t } = useTranslation()

  const dataset = overview?.dataset
  const metadataCount = overview?.counts.dataset_metadata_bindings ?? 0
  const uploadFiles = useMemo(() => {
    if (!taskDetail)
      return []
    return taskDetail.files_chain
      .map(fc => fc.upload_file)
      .filter((u): u is NonNullable<typeof u> => !!u)
  }, [taskDetail])

  const documents = useMemo(() => {
    if (!taskDetail)
      return []
    return taskDetail.files_chain
      .map(fc => fc.document)
      .filter((d): d is NonNullable<typeof d> => !!d)
  }, [taskDetail])

  const renderSection = (title: string, icon: string, children: JSX.Element) => (
    <div className="rounded-xl border border-components-panel-border bg-components-panel-bg">
      <div className="flex items-center gap-2 border-b border-divider-subtle px-4 py-3">
        <span className={`inline-block size-4 text-text-accent ${icon}`} />
        <h3 className="text-sm font-semibold text-text-primary">{title}</h3>
      </div>
      <div className="p-4">
        {children}
      </div>
    </div>
  )

  const renderKv = (label: string, value: React.ReactNode, mono = false) => (
    <div className="flex border-b border-divider-subtle py-1.5 last:border-b-0">
      <div className="w-56 shrink-0 text-xs text-text-tertiary">{label}</div>
      <div className={`min-w-0 flex-1 text-xs ${mono ? 'font-mono' : ''} break-all text-text-secondary`}>
        {value}
      </div>
    </div>
  )

  const renderTimeline = (doc: NonNullable<typeof documents>[number]) => {
    const phases = [
      { key: '1', label: t('dataRelationViewer.config.timelinePhase1', { ns: 'datasetDocuments' }), ts: doc.processing_started_at },
      { key: '2', label: t('dataRelationViewer.config.timelinePhase2', { ns: 'datasetDocuments' }), ts: doc.parsing_completed_at },
      { key: '3', label: t('dataRelationViewer.config.timelinePhase3', { ns: 'datasetDocuments' }), ts: doc.cleaning_completed_at },
      { key: '4', label: t('dataRelationViewer.config.timelinePhase4', { ns: 'datasetDocuments' }), ts: doc.splitting_completed_at },
      { key: '5', label: t('dataRelationViewer.config.timelinePhase5', { ns: 'datasetDocuments' }), ts: doc.completed_at ? undefined : doc.indexing_status ? doc.created_at : undefined },
      { key: '6', label: t('dataRelationViewer.config.timelinePhase6', { ns: 'datasetDocuments' }), ts: doc.completed_at },
    ]
    const doneIdx = phases.reduceRight((acc, p, i) => {
      if (acc >= 0)
        return acc
      return p.ts ? i : -1
    }, -1)
    return (
      <div className="bg-bg-subtle/50 mt-3 flex flex-wrap items-center gap-1 rounded-md p-2">
        {phases.map((p, i) => {
          const isDone = doneIdx >= 0 && i <= doneIdx
          const isActive = i === doneIdx + 1
          const dotCls = isDone
            ? 'bg-util-colors-green-green-500'
            : isActive
              ? 'bg-text-accent animate-pulse'
              : 'bg-text-tertiary'
          return (
            <div key={p.key} className="flex items-center gap-1">
              <span className={`size-1.5 rounded-full ${dotCls}`} />
              <span className={`text-[10px] ${isDone ? 'text-text-primary' : isActive ? 'text-text-accent' : 'text-text-tertiary'}`}>
                {p.label}
              </span>
              <span className="text-[10px] text-text-tertiary">
                {p.ts ? formatTime(p.ts, t) : isActive ? '...' : '—'}
              </span>
              {i < phases.length - 1 && <span className="i-ri-arrow-right-s-line inline-block size-3 text-text-tertiary" />}
            </div>
          )
        })}
      </div>
    )
  }

  const embeddingModelText = (
    <span>
      {dataset?.embedding_model_provider || '-'}
      {' / '}
      {dataset?.embedding_model || '-'}
    </span>
  )
  const docFormLangText = (
    <span>
      {dataset?.doc_form ?? '-'}
      {' / '}
      {dataset?.doc_language ?? '-'}
    </span>
  )
  const chunkStructureEl = (
    <pre className="bg-bg-subtle max-h-24 overflow-auto rounded p-2 text-[11px] whitespace-pre-wrap">
      {JSON.stringify(dataset?.chunk_structure ?? {}, null, 2)}
    </pre>
  )

  if (!overview) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-sm text-text-tertiary">
        {t('dataRelationViewer.selectNodeHint', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto p-4">
      <div className="flex flex-col gap-4 text-sm">
        {renderSection(
          t('dataRelationViewer.config.sectionDataset', { ns: 'datasetDocuments' }),
          'i-ri-database-2-line',
          (
            <div>
              {renderKv('id', dataset?.id ?? '-', true)}
              {renderKv('name', dataset?.name ?? '-')}
              {renderKv('tenant_id', dataset?.tenant_id ?? '-', true)}
              {renderKv('indexing_technique', dataset?.indexing_technique ?? '-')}
              {renderKv('embedding_model', embeddingModelText)}
              {renderKv('collection_binding_id', dataset?.collection_binding_id ?? '-', true)}
              {renderKv('doc_form / doc_language', docFormLangText)}
              {renderKv('chunk_structure (JSON)', chunkStructureEl)}
              {renderKv('metadata_bindings 数量', `${metadataCount}`)}
              {renderKv('created_at', formatTime(dataset?.created_at, t))}
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => onSelect({ type: 'dataset', id: dataset?.id ?? '', tableName: 'dataset', data: dataset })}
                  className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                >
                  {t('dataRelationViewer.tableHeader.viewFields', { ns: 'datasetDocuments' })}
                </button>
              </div>
            </div>
          ),
        )}

        {renderSection(
          t('dataRelationViewer.config.sectionMetadata', { ns: 'datasetDocuments' }),
          'i-ri-price-tag-3-line',
          (
            <div>
              <div className="mb-2 text-xs text-text-tertiary">
                dataset_metadata_bindings · 绑定到 Dataset 的元数据字段模板
              </div>
              <table className="w-full border-collapse border-0 text-xs">
                <thead className="h-8 border-b border-divider-subtle text-[10px]/6 font-medium text-text-tertiary uppercase">
                  <tr>
                    <td>#</td>
                    <td>name</td>
                    <td>type</td>
                    <td>status</td>
                    <td>created_at</td>
                  </tr>
                </thead>
                <tbody>
                  {metadataCount === 0
                    ? (
                        <tr>
                          <td colSpan={5} className="py-4 text-center text-[11px] text-text-tertiary">—</td>
                        </tr>
                      )
                    : Array.from({ length: Math.min(metadataCount, 3) }).map((_, i) => (
                        <tr key={i} className="border-b border-divider-subtle hover:bg-background-default-hover">
                          <td className="w-8 text-text-tertiary">{i + 1}</td>
                          <td className="text-text-primary">
                            binding_#
                            {i + 1}
                          </td>
                          <td className="text-text-secondary">string</td>
                          <td>
                            <span className="inline-block size-1.5 rounded-full bg-util-colors-green-green-500 align-middle" />
                            {' '}
                            enabled
                          </td>
                          <td className="text-text-tertiary">{formatTime(dataset?.created_at, t)}</td>
                        </tr>
                      ))}
                </tbody>
              </table>
              {metadataCount > 3 && (
                <div className="mt-2 text-[11px] text-text-tertiary">
                  其余
                  {' '}
                  {metadataCount - 3}
                  {' '}
                  条已省略
                </div>
              )}
            </div>
          ),
        )}

        {renderSection(
          t('dataRelationViewer.config.sectionUpload', { ns: 'datasetDocuments' }),
          'i-ri-upload-2-line',
          (
            <div>
              {uploadFiles.length === 0
                ? (
                    <div className="py-4 text-center text-xs text-text-tertiary">
                      {t('sensitiveDetection.noFiles', { ns: 'datasetDocuments' })}
                    </div>
                  )
                : (
                    <div className="flex flex-col gap-3">
                      {uploadFiles.map(u => (
                        <div key={u.id} className="rounded-md border border-divider-subtle bg-background-default-hover/30 p-3">
                          <div className="flex items-start justify-between">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="i-ri-file-4-line inline-block size-4 text-text-tertiary" />
                                <span className="text-sm font-medium text-text-primary">{u.name}</span>
                                <span className={`size-1.5 rounded-full ${u.used ? 'bg-util-colors-green-green-500' : 'bg-text-tertiary'}`} />
                                <span className="text-[11px] text-text-tertiary">{u.used ? 'used' : 'unused'}</span>
                              </div>
                              <div className="mt-1 font-mono text-[11px] text-text-tertiary">
                                id:
                                {u.id}
                              </div>
                            </div>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() => onSelect({ type: 'upload', id: u.id, tableName: 'uploadFile', data: u })}
                                className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                              >
                                {t('dataRelationViewer.tableHeader.viewFields', { ns: 'datasetDocuments' })}
                              </button>
                              <a
                                href="#"
                                onClick={e => e.preventDefault()}
                                className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                              >
                                {t('dataRelationViewer.config.downloadFile', { ns: 'datasetDocuments' })}
                              </a>
                            </div>
                          </div>
                          <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-text-tertiary md:grid-cols-4">
                            <div>
                              storage_type:
                              {u.storage_type ?? '-'}
                            </div>
                            <div>
                              size:
                              {u.size != null ? `${(u.size / 1024).toFixed(2)} KB` : '-'}
                            </div>
                            <div>
                              extension:
                              {u.extension ?? '-'}
                            </div>
                            <div>
                              mime:
                              {u.mime_type ?? '-'}
                            </div>
                            <div>
                              created_by:
                              {u.created_by ?? '-'}
                            </div>
                            <div>
                              source_url:
                              <span className="truncate">{safeSlice(u.source_url, 0, 40) || '-'}</span>
                            </div>
                            <div>
                              hash:
                              {safeSlice(u.hash, 0, 12) || '-'}
                            </div>
                            <div>
                              created_at:
                              {formatTime(u.created_at, t)}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
            </div>
          ),
        )}

        {renderSection(
          t('dataRelationViewer.config.sectionDocDeep', { ns: 'datasetDocuments' }),
          'i-ri-article-line',
          (
            <div>
              {documents.length === 0
                ? (
                    <div className="py-4 text-center text-xs text-text-tertiary">
                      —
                    </div>
                  )
                : (
                    <div className="flex flex-col gap-4">
                      {documents.map(doc => (
                        <div key={doc.id} className="rounded-md border border-divider-subtle bg-background-default-hover/30 p-3">
                          <div className="mb-2 flex items-center justify-between">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="i-ri-article-line inline-block size-4 text-text-tertiary" />
                                <span className="text-sm font-medium text-text-primary">{doc.name}</span>
                                {doc.archived && <span className="rounded bg-components-badge-bg-red-soft px-1.5 text-[10px] text-util-colors-red-red-500">archived</span>}
                                {!doc.enabled && !doc.archived && <span className="bg-bg-subtle rounded px-1.5 text-[10px] text-text-tertiary">disabled</span>}
                              </div>
                              <div className="mt-1 font-mono text-[11px] text-text-tertiary">
                                id:
                                {' '}
                                {doc.id}
                                {' · batch: '}
                                {doc.batch}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => onSelect({ type: 'document', id: doc.id, tableName: 'document', data: doc })}
                              className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                            >
                              {t('dataRelationViewer.tableHeader.viewFields', { ns: 'datasetDocuments' })}
                            </button>
                          </div>
                          {renderTimeline(doc)}
                          <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-text-tertiary md:grid-cols-4">
                            <div>
                              position:
                              {doc.position ?? '-'}
                            </div>
                            <div>
                              data_source:
                              {doc.data_source_type ?? '-'}
                            </div>
                            <div>
                              created_from:
                              {doc.created_from ?? '-'}
                            </div>
                            <div>
                              created_by:
                              {doc.created_by}
                            </div>
                            <div>
                              word_count:
                              {doc.word_count ?? '-'}
                            </div>
                            <div>
                              tokens:
                              {doc.tokens ?? '-'}
                            </div>
                            <div>
                              indexing_latency:
                              {doc.indexing_latency != null ? `${doc.indexing_latency.toFixed(2)}s` : '-'}
                            </div>
                            <div>
                              hit_count:
                              {doc.error ? <span className="text-util-colors-red-red-500">error</span> : doc.indexing_status ?? '-'}
                            </div>
                            <div>
                              doc_type:
                              {doc.doc_type ?? '-'}
                            </div>
                            <div>
                              doc_form/language:
                              {doc.doc_form ?? '-'}
                              /
                              {doc.doc_language ?? '-'}
                            </div>
                            <div>
                              need_summary:
                              {String(doc.need_summary)}
                            </div>
                            <div>
                              file_id:
                              {safeSlice(doc.file_id, 0, 12) || '-'}
                            </div>
                          </div>
                          {!!(doc.data_source_info || doc.doc_metadata) && (
                            <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                              {doc.data_source_info && (
                                <div>
                                  <div className="mb-1 text-[11px] font-medium text-text-secondary">data_source_info (JSON)</div>
                                  <pre className="bg-bg-subtle max-h-32 overflow-auto rounded p-2 text-[11px] whitespace-pre-wrap">
                                    {JSON.stringify(doc.data_source_info, null, 2)}
                                  </pre>
                                </div>
                              )}
                              {!!doc.doc_metadata && (
                                <div>
                                  <div className="mb-1 text-[11px] font-medium text-text-secondary">doc_metadata (JSON)</div>
                                  <pre className="bg-bg-subtle max-h-32 overflow-auto rounded p-2 text-[11px] whitespace-pre-wrap">
                                    {JSON.stringify(doc.doc_metadata, null, 2)}
                                  </pre>
                                </div>
                              )}
                            </div>
                          )}
                          {doc.error && (
                            <div className="border-components-badge-border-red-strong mt-3 rounded-md border bg-components-badge-bg-red-soft px-3 py-2 text-[11px] text-util-colors-red-red-500">
                              error:
                              {' '}
                              {doc.error}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
            </div>
          ),
        )}
      </div>
    </div>
  )
}

export default ConfigTab
