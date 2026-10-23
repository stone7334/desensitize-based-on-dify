'use client'

import type { DetectionEntityRecord, FileHistoryRecord } from '@/service/knowledge/detection-tasks'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { StatusDot } from '@langgenius/dify-ui/status-dot'
import { useCallback, useEffect, useState } from 'react'

import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { getFileDetectionHistory } from '@/service/knowledge/detection-tasks'
import { formatFileSize } from '@/utils/format'
import { formatTime } from '@/utils/time'

type Props = {
  datasetId: string
  /** Absolute file path to load history for.  When empty the modal stays closed. */
  path: string | null
  onClose: () => void
}

const STATUS_BADGE: Record<string, { labelKey: string, dot: 'success' | 'failed' | 'processing' | 'pending' }> = {
  detected: { labelKey: 'fileHistory.statusDetected', dot: 'success' },
  failed: { labelKey: 'fileHistory.statusFailed', dot: 'failed' },
  interrupted: { labelKey: 'fileHistory.statusInterrupted', dot: 'failed' },
  running: { labelKey: 'fileHistory.statusRunning', dot: 'processing' },
  pending: { labelKey: 'fileHistory.statusPending', dot: 'pending' },
}

function fmtIso(iso: string | null | undefined, dateFormat: string): string {
  if (!iso)
    return '-'
  const ms = new Date(iso).getTime()
  if (Number.isNaN(ms))
    return '-'
  return formatTime({ date: ms, dateFormat })
}

function duration(a: string | null | undefined, b: string | null | undefined): string {
  if (!a || !b)
    return '-'
  const diff = new Date(b).getTime() - new Date(a).getTime()
  if (diff < 0 || Number.isNaN(diff))
    return '-'
  const total = Math.round(diff / 1000)
  if (total < 60)
    return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}m${s}s`
}

/** Collapsible entity list grouped by type (e.g. "姓名" / "身份证"). */
function EntityGroups({ entities }: { entities: DetectionEntityRecord[] }) {
  const groups = new Map<string, DetectionEntityRecord[]>()
  for (const ent of entities) {
    const type = ent.type || ent.entity_type || 'unknown'
    if (!groups.has(type))
      groups.set(type, [])
    groups.get(type)!.push(ent)
  }
  return (
    <div className="space-y-1.5">
      {Array.from(groups.entries()).map(([type, list]) => (
        <div key={type} className="rounded-md bg-components-panel-bg px-3 py-1.5">
          <div className="mb-1 flex items-center gap-2 text-xs text-text-secondary">
            <span className="inline-block rounded bg-text-quaternary/60 px-1.5 py-0.5 text-[11px] text-components-button-secondary-text">
              {type}
            </span>
            <span className="text-text-tertiary">
              ×
              {list.length}
            </span>
          </div>
          <ul className="space-y-0.5 text-xs text-text-primary">
            {list.map((ent) => {
              const text = ent.entity_text ?? ent.original ?? '?'
              const loc = ent.location != null ? `（${typeof ent.location === 'number' ? `位置 ${ent.location}` : String(ent.location)}）` : ''
              return (
                <li key={`${text}-${ent.location ?? ''}`} className="truncate font-mono text-[11px] text-text-secondary">
                  {text}
                  <span className="text-[10px] text-text-quaternary">{loc}</span>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

export default function FileHistoryModal({ datasetId, path, onClose }: Props) {
  const { t } = useTranslation('datasetDocuments')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [records, setRecords] = useState<FileHistoryRecord[]>([])

  const load = useCallback(async () => {
    if (!path)
      return
    setLoading(true)
    setError(null)
    try {
      const res = await getFileDetectionHistory(datasetId, path)
      setRecords(res.items || [])
    }
    catch (e) {
      setError((e as Error).message || 'Failed to load history')
      setRecords([])
    }
    finally {
      setLoading(false)
    }
  }, [datasetId, path])

  useEffect(() => {
    if (path)
      load()
  }, [load, path])

  const dateFmt = t('segment.dateTimeFormat')
  const total = records.length
  const latest = records[0]

  return (
    <Dialog
      open={!!path}
      onOpenChange={(open) => {
        if (!open)
          onClose()
      }}
    >
      <DialogContent
        showCloseIcon
        onClose={onClose}
        className="max-h-[80vh] w-[760px] overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg"
      >
        <DialogTitle className="flex flex-col gap-1 border-b border-components-panel-border px-5 py-3">
          <div className="flex items-center gap-2">
            <span className="truncate text-base font-semibold text-text-primary" title={path ?? ''}>
              {path ? path.split(/[/\\]/).pop() ?? path : ''}
            </span>
            <span className="shrink-0 rounded-full bg-util-colors-blue-blue-50 px-2 py-0.5 text-[11px] text-util-colors-blue-blue-600">
              {t('fileHistory.totalLabel', { count: total })}
            </span>
          </div>
          {latest && (
            <div className="text-xs text-text-tertiary">
              {t('fileHistory.latestLabel')}
              :
              {fmtIso(latest.completed_at, dateFmt)}
            </div>
          )}
        </DialogTitle>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {loading && (
            <div className="flex items-center justify-center py-10">
              <Loading type="area" />
            </div>
          )}

          {error && !loading && (
            <div className="rounded-md border border-util-colors-red-red-200 bg-util-colors-red-red-50 px-3 py-2 text-xs text-util-colors-red-red-600">
              {error}
            </div>
          )}

          {!loading && !error && records.length === 0 && (
            <div className="py-10 text-center text-xs text-text-tertiary">
              {t('fileHistory.empty')}
            </div>
          )}

          {!loading && records.length > 0 && (
            <ol className="space-y-3">
              {records.map((rec, idx) => {
                const fileStatus = STATUS_BADGE[rec.file_status] || STATUS_BADGE.pending
                const taskStatus = STATUS_BADGE[rec.task_status] || STATUS_BADGE.pending
                const textEnts = rec.text_entities || []
                const imageEnts = rec.image_entities || []
                return (
                  <li key={rec.task_id} className="rounded-lg border border-components-panel-border bg-components-panel-bg px-4 py-3 shadow-sm">
                    {/* 头：序号 + 任务名 + 任务状态 */}
                    <div className="mb-2 flex items-center gap-2">
                      <span className="inline-flex size-6 items-center justify-center rounded-full bg-text-quaternary/30 text-[11px] text-components-button-secondary-text">
                        #
                        {total - idx}
                      </span>
                      <span className="truncate text-sm font-medium text-text-primary" title={rec.task_name}>
                        {rec.task_name}
                      </span>
                      <span className="inline-flex items-center" title={t(`fileHistory.${taskStatus.labelKey}`)}>
                        <StatusDot status={taskStatus.dot} className="mr-1" />
                        <span className="text-xs text-text-tertiary">
                          {t(`fileHistory.${taskStatus.labelKey}`)}
                        </span>
                      </span>
                    </div>

                    {/* 指标行 */}
                    <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-tertiary">
                      <span className="inline-flex items-center">
                        <StatusDot status={fileStatus.dot} className="mr-1" />
                        {t(`fileHistory.${fileStatus.labelKey}`)}
                      </span>
                      <span>
                        {t('fileHistory.duration')}
                        :
                        {' '}
                        {duration(rec.started_at, rec.completed_at)}
                      </span>
                      {rec.total_tokens > 0 && (
                        <span>
                          {t('fileHistory.tokens')}
                          :
                          {' '}
                          {rec.total_tokens.toLocaleString()}
                        </span>
                      )}
                      {rec.llm_latency != null && rec.llm_latency > 0 && (
                        <span>
                          {t('fileHistory.latency')}
                          :
                          {' '}
                          {rec.llm_latency.toFixed(1)}
                          s
                        </span>
                      )}
                      {rec.file_size != null && (
                        <span>{formatFileSize(rec.file_size)}</span>
                      )}
                    </div>

                    {/* 时间行 */}
                    <div className="mb-2 text-[11px] text-text-quaternary">
                      {t('fileHistory.startedAt')}
                      :
                      {fmtIso(rec.started_at, dateFmt)}
                      <span className="mx-1.5">·</span>
                      {t('fileHistory.completedAt')}
                      :
                      {fmtIso(rec.completed_at, dateFmt)}
                    </div>

                    {/* 错误信息（失败/中断时） */}
                    {rec.error_message && (
                      <div className="mb-2 rounded-md bg-util-colors-red-red-50 px-2 py-1 text-[11px] text-util-colors-red-red-600">
                        {rec.error_message}
                      </div>
                    )}

                    {/* 实体明细（仅已检测） */}
                    {(rec.file_status === 'detected') && (textEnts.length > 0 || imageEnts.length > 0) && (
                      <div className="mt-2 space-y-2 border-t border-components-panel-border pt-2">
                        <div className="text-xs text-text-secondary">
                          {t('fileHistory.entitiesSummary', {
                            ns: 'datasetDocuments',
                            textCount: textEnts.length,
                            imageCount: imageEnts.length,
                          })}
                        </div>
                        {textEnts.length > 0 && (
                          <div>
                            <div className="mb-1 text-[11px] text-text-quaternary">{t('fileHistory.textEntities')}</div>
                            <EntityGroups entities={textEnts} />
                          </div>
                        )}
                        {imageEnts.length > 0 && (
                          <div>
                            <div className="mb-1 text-[11px] text-text-quaternary">{t('fileHistory.imageEntities')}</div>
                            <EntityGroups entities={imageEnts} />
                          </div>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
