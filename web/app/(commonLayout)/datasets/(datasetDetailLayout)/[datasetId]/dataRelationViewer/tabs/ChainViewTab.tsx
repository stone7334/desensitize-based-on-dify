'use client'
import type { FC } from 'react'
import type { SelectionNode, TaskDetailData } from '../shared/types'
import type { FileChainEntry } from '@/service/knowledge/detection-tasks'
import { useTranslation } from 'react-i18next'

type ChainViewTabProps = {
  taskDetail: TaskDetailData | null
  onSelect: (sel: SelectionNode) => void
  onGotoSegments: () => void
}

const statusDot = (status?: string) => {
  switch (status) {
    case 'detected':
    case 'completed':
    case 'available':
      return <span className="size-1.5 rounded-full bg-util-colors-green-green-500" />
    case 'failed':
      return <span className="size-1.5 rounded-full bg-util-colors-red-red-500" />
    case 'detecting':
    case 'running':
    case 'uploading':
    case 'indexing':
      return <span className="size-1.5 animate-pulse rounded-full bg-text-accent" />
    default:
      return <span className="size-1.5 rounded-full bg-text-tertiary" />
  }
}

const safeSlice = (s: string | null | undefined, a: number, b?: number): string => {
  if (typeof s !== 'string')
    return ''
  return b != null ? s.slice(a, b) : s.slice(a)
}

const ChainViewTab: FC<ChainViewTabProps> = ({ taskDetail, onSelect, onGotoSegments }) => {
  const { t } = useTranslation()

  const chains: FileChainEntry[] = taskDetail?.files_chain ?? []

  const renderCard = (fc: FileChainEntry, idx: number) => {
    const f = fc.task_file
    const doc = fc.document
    const upload = fc.upload_file
    const segs = fc.segments_preview ?? []
    const segCount = fc.segments_count ?? 0
    const ccCount = fc.child_chunks_count ?? 0

    return (
      <div key={f.id} className="rounded-xl border border-divider-regular bg-background-default-hover p-4">
        <div className="mb-3 flex items-center justify-between">
          <div className="text-xs text-text-tertiary">
            Chain #
            {idx + 1}
          </div>
          <div className="flex items-center gap-2">
            <span className="bg-bg-subtle rounded-full px-2 py-0.5 text-[11px] text-text-tertiary">
              {t('dataRelationViewer.chain.totalSegments', { ns: 'datasetDocuments', n: segCount })}
            </span>
            {ccCount > 0 && (
              <span className="bg-bg-subtle rounded-full px-2 py-0.5 text-[11px] text-text-tertiary">
                child_chunks:
                {' '}
                {ccCount}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-stretch gap-3">
          <button
            type="button"
            onClick={() => onSelect({
              type: 'file',
              id: f.id,
              tableName: 'detectionTaskFile',
              data: f,
            })}
            className="group flex max-w-[260px] min-w-[220px] flex-col rounded-lg border border-l-4 border-components-panel-border border-l-util-colors-cyan-cyan-500 bg-components-panel-bg p-3 text-left hover:bg-state-base-hover"
          >
            <div className="flex items-center gap-2">
              <span className="i-ri-file-4-line inline-block size-4 text-text-accent" />
              <span className="text-xs font-semibold text-text-primary">
                {t('dataRelationViewer.chain.card1Title', { ns: 'datasetDocuments' })}
              </span>
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              {statusDot(f.status)}
              <span className="truncate text-sm" title={f.file_name}>{f.file_name}</span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-text-tertiary">
              id:
              {' '}
              {safeSlice(f.id, 0, 12)}
            </div>
            <div className="mt-2 grid grid-cols-2 gap-1 text-[11px] text-text-tertiary">
              <span>
                size:
                {f.file_size != null ? `${(f.file_size / 1024).toFixed(1)}KB` : '-'}
              </span>
              <span>
                chars:
                {f.char_count ?? '-'}
              </span>
            </div>
          </button>

          <div className="flex flex-col items-center justify-center gap-1 px-1">
            <span className="i-ri-arrow-right-line inline-block size-5 text-text-tertiary" />
            <span className="bg-bg-subtle rounded px-1 text-[9px] text-text-tertiary uppercase">1:1</span>
          </div>

          <button
            type="button"
            disabled={!doc}
            onClick={() => doc && onSelect({
              type: 'document',
              id: doc.id,
              tableName: 'document',
              data: doc,
            })}
            className="group flex max-w-[320px] min-w-[260px] flex-col rounded-lg border border-l-4 border-components-panel-border border-l-util-colors-green-green-500 bg-components-panel-bg p-3 text-left hover:bg-state-base-hover disabled:opacity-60"
          >
            <div className="flex items-center gap-2">
              <span className="i-ri-article-line inline-block size-4 text-text-accent" />
              <span className="text-xs font-semibold text-text-primary">
                {t('dataRelationViewer.chain.card2Title', { ns: 'datasetDocuments' })}
              </span>
            </div>
            {doc
              ? (
                  <>
                    <div className="mt-2 truncate text-sm" title={doc.name}>
                      {statusDot(doc.indexing_status ?? undefined)}
                      <span className="ml-1.5">{doc.name}</span>
                    </div>
                    <div className="mt-1 font-mono text-[10px] text-text-tertiary">
                      id:
                      {' '}
                      {safeSlice(doc.id, 0, 12)}
                      {' · batch: '}
                      {safeSlice(doc.batch, 0, 10) || '-'}
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-1 text-[11px] text-text-tertiary">
                      <span>
                        words:
                        {doc.word_count ?? '-'}
                      </span>
                      <span>
                        tokens:
                        {doc.tokens ?? '-'}
                      </span>
                      <span className="col-span-2">
                        {t('dataRelationViewer.chain.semanticFkNote', { ns: 'datasetDocuments' })}
                      </span>
                    </div>
                  </>
                )
              : (
                  <div className="mt-3 text-[11px] text-text-tertiary">
                    —
                  </div>
                )}
          </button>

          <div className="flex flex-col gap-4 self-center">
            <div className="flex items-center gap-2">
              <div className="flex flex-col items-center justify-center gap-1 px-1">
                <span className="i-ri-arrow-right-line inline-block size-5 text-text-tertiary" />
                <span className="bg-bg-subtle rounded px-1 text-[9px] text-text-tertiary uppercase">语义</span>
              </div>
              <button
                type="button"
                disabled={!upload}
                onClick={() => upload && onSelect({
                  type: 'upload',
                  id: upload.id,
                  tableName: 'uploadFile',
                  data: upload,
                })}
                className="group flex max-w-[260px] min-w-[220px] flex-col rounded-lg border border-l-4 border-components-panel-border border-l-util-colors-yellow-yellow-500 bg-components-panel-bg p-3 text-left hover:bg-state-base-hover disabled:opacity-60"
              >
                <div className="flex items-center gap-2">
                  <span className="i-ri-upload-2-line inline-block size-4 text-text-accent" />
                  <span className="text-xs font-semibold text-text-primary">
                    {t('dataRelationViewer.chain.card3UploadTitle', { ns: 'datasetDocuments' })}
                  </span>
                </div>
                {upload
                  ? (
                      <>
                        <div className="mt-2 truncate text-sm" title={upload.name}>
                          {upload.name}
                        </div>
                        <div className="mt-1 font-mono text-[10px] text-text-tertiary">
                          id:
                          {' '}
                          {safeSlice(upload.id, 0, 12)}
                        </div>
                        <div className="mt-2 text-[11px] text-text-tertiary">
                          {upload.size != null ? `${(upload.size / 1024).toFixed(1)}` : '-'}
                          KB · ext:
                          {' '}
                          {upload.extension ?? '-'}
                        </div>
                      </>
                    )
                  : (
                      <div className="mt-3 text-[11px] text-text-tertiary">—</div>
                    )}
              </button>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex flex-col items-center justify-center gap-1 px-1">
                <span className="i-ri-arrow-right-line inline-block size-5 text-text-tertiary" />
                <span className="bg-bg-subtle rounded px-1 text-[9px] text-text-tertiary uppercase">1:N</span>
              </div>
              <button
                type="button"
                onClick={() => doc && onSelect({
                  type: 'document',
                  id: doc.id,
                  tableName: 'document',
                  data: doc,
                })}
                className="group flex max-w-[340px] min-w-[260px] flex-col rounded-lg border border-l-4 border-components-panel-border border-l-util-colors-orange-orange-500 bg-components-panel-bg p-3 text-left hover:bg-state-base-hover"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="i-ri-layout-grid-line inline-block size-4 text-text-accent" />
                    <span className="text-xs font-semibold text-text-primary">
                      {t('dataRelationViewer.chain.card3SegmentsTitle', { ns: 'datasetDocuments', n: 3 })}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onGotoSegments()
                    }}
                    className="rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-1.5 py-0.5 text-[10px] text-components-button-secondary-text hover:bg-state-base-hover"
                  >
                    {t('dataRelationViewer.chain.viewAll', { ns: 'datasetDocuments' })}
                  </button>
                </div>
                <div className="mt-2 space-y-1">
                  {segs.length === 0 && (
                    <div className="text-[11px] text-text-tertiary">—</div>
                  )}
                  {segs.map(s => (
                    <div
                      key={s.id}
                      onClick={(e) => {
                        e.stopPropagation()
                        onSelect({
                          type: 'segment',
                          id: s.id,
                          tableName: 'documentSegment',
                          data: s,
                        })
                      }}
                      className="cursor-pointer rounded-md border border-divider-subtle bg-background-default-hover/30 p-1.5 hover:bg-state-base-hover"
                    >
                      <div className="flex items-center gap-2 text-[10px] text-text-tertiary">
                        <span className="font-semibold text-text-secondary">
                          #
                          {s.position}
                        </span>
                        <span>
                          wc:
                          {s.word_count}
                        </span>
                        {s.sensitive_entities_count > 0 && (
                          <span className="rounded-full bg-components-badge-bg-red-soft px-1.5 text-util-colors-red-red-500">
                            🔒
                            {' '}
                            {s.sensitive_entities_count}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate text-[11px] text-text-secondary">
                        {(s.content ?? '').slice(0, 80) || '-'}
                      </div>
                    </div>
                  ))}
                </div>
              </button>
            </div>
          </div>

          {ccCount > 0 && (
            <>
              <div className="flex flex-col items-center justify-center gap-1 self-center px-1">
                <span className="i-ri-arrow-right-line inline-block size-5 text-text-tertiary" />
                <span className="bg-bg-subtle rounded px-1 text-[9px] text-text-tertiary uppercase">1:N</span>
              </div>
              <button
                type="button"
                onClick={() => doc && onSelect({
                  type: 'child_chunk',
                  id: doc.id,
                  tableName: 'childChunk',
                  data: { document_id: doc.id },
                })}
                className="group flex max-w-[260px] min-w-[220px] flex-col self-center rounded-lg border border-l-4 border-components-panel-border border-l-util-colors-pink-pink-500 bg-components-panel-bg p-3 text-left hover:bg-state-base-hover"
              >
                <div className="flex items-center gap-2">
                  <span className="i-ri-nested-masks-line inline-block size-4 text-text-accent" />
                  <span className="text-xs font-semibold text-text-primary">
                    {t('dataRelationViewer.chain.card4Title', { ns: 'datasetDocuments' })}
                  </span>
                </div>
                <div className="mt-3 text-2xl font-bold text-text-primary">
                  {ccCount}
                </div>
                <div className="mt-1 text-[11px] text-text-tertiary">
                  child_chunks 记录数
                </div>
              </button>
            </>
          )}
        </div>
      </div>
    )
  }

  if (!taskDetail) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-sm text-text-tertiary">
        {t('dataRelationViewer.selectNodeHint', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  return (
    <div className="h-full overflow-auto p-4">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-text-primary">
            <span className="mr-1.5 i-ri-git-branch-line inline-block size-4 align-middle text-text-accent" />
            {taskDetail.task.name}
          </h3>
          <p className="mt-1 text-xs text-text-tertiary">
            {t('dataRelationViewer.chain.totalSegments', { ns: 'datasetDocuments', n: taskDetail.files_chain.length })}
            {' · mode: '}
            {taskDetail.task.mode}
          </p>
        </div>
      </div>

      {chains.length === 0
        ? (
            <div className="rounded-xl border border-components-panel-border bg-components-panel-bg p-6 text-center text-xs text-text-tertiary">
              {t('sensitiveDetection.noFiles', { ns: 'datasetDocuments' })}
            </div>
          )
        : (
            <div className="flex flex-col gap-4">
              {chains.map((fc, i) => renderCard(fc, i))}
            </div>
          )}
    </div>
  )
}

export default ChainViewTab
