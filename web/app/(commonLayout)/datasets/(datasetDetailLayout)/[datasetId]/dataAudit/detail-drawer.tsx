'use client'
import type { FC, ReactNode } from 'react'
import type { DeleteAuditLog } from '@/service/knowledge/file-manager'
import { cn } from '@langgenius/dify-ui/cn'
import {
  Drawer,
  DrawerBackdrop,
  DrawerContent,
  DrawerPopup,
  DrawerPortal,
  DrawerViewport,
} from '@langgenius/dify-ui/drawer'
import { useTranslation } from 'react-i18next'
import ActionButton from '@/app/components/base/action-button'
import { formatTime } from '@/utils/time'

type DetailDrawerProps = {
  log: DeleteAuditLog
  onClose: () => void
}

function formatFileSize(bytes: number | null): string {
  if (!bytes || bytes <= 0)
    return '-'
  const KB = 1024
  if (bytes < KB)
    return `${bytes} B`
  const MB = KB * KB
  if (bytes < MB)
    return `${(bytes / KB).toFixed(1)} KB`
  const GB = MB * KB
  if (bytes < GB)
    return `${(bytes / MB).toFixed(1)} MB`
  return `${(bytes / GB).toFixed(2)} GB`
}

const KVRow: FC<{ label: string, children: ReactNode }> = ({ label, children }) => (
  <div className="flex items-start gap-3 py-1">
    <div className="w-24 shrink-0 system-xs-regular text-text-tertiary">{label}</div>
    <div className="min-w-0 flex-1 system-sm-regular break-all text-text-secondary">{children ?? '-'}</div>
  </div>
)

const SectionTitle: FC<{ children: ReactNode }> = ({ children }) => (
  <div className="mt-4 mb-1 system-sm-semibold-uppercase text-text-secondary">{children}</div>
)

const DataAuditDetailDrawer: FC<DetailDrawerProps> = ({ log, onClose }) => {
  const { t } = useTranslation()

  const leftoverEntries = Object.entries(log.related_leftover ?? {}).filter(([, count]) => count > 0)

  return (
    <Drawer
      open
      modal
      swipeDirection="right"
      onOpenChange={(open) => {
        if (!open)
          onClose()
      }}
    >
      <DrawerPortal>
        <DrawerBackdrop className="bg-transparent" />
        <DrawerViewport>
          <DrawerPopup
            className={cn('justify-start bg-components-panel-bg! p-0! shadow-xl data-[swipe-direction=right]:top-16 data-[swipe-direction=right]:right-2 data-[swipe-direction=right]:bottom-2 data-[swipe-direction=right]:h-auto data-[swipe-direction=right]:w-[480px] data-[swipe-direction=right]:max-w-[480px] data-[swipe-direction=right]:rounded-2xl data-[swipe-direction=right]:border-[0.5px] data-[swipe-direction=right]:border-components-panel-border')}
          >
            <DrawerContent className="flex min-h-0 flex-1 flex-col p-0 pb-0">
              <div className="relative border-b border-divider-subtle p-4 pb-3">
                <div className="absolute top-3 right-3">
                  <ActionButton onClick={onClose}>
                    <span className="i-ri-close-line size-4" />
                  </ActionButton>
                </div>
                <div className="system-md-semibold text-text-primary">
                  {t('dataAudit.detail.title', { ns: 'datasetDocuments' })}
                </div>
                <div className="mt-1 truncate system-xs-regular text-text-tertiary" title={log.file_name}>
                  {log.file_name}
                </div>
              </div>

              <div className="flex h-full flex-col overflow-y-auto px-4 pt-1 pb-4">
                <SectionTitle>{t('dataAudit.detail.sectionFile', { ns: 'datasetDocuments' })}</SectionTitle>
                <KVRow label={t('dataAudit.detail.fileName', { ns: 'datasetDocuments' })}>{log.file_name}</KVRow>
                <KVRow label={t('dataAudit.detail.fileId', { ns: 'datasetDocuments' })}>{log.file_id}</KVRow>
                <KVRow label={t('dataAudit.detail.fileSize', { ns: 'datasetDocuments' })}>{formatFileSize(log.file_size_bytes)}</KVRow>
                <KVRow label={t('dataAudit.detail.fileHash', { ns: 'datasetDocuments' })}>{log.file_hash}</KVRow>
                <KVRow label={t('dataAudit.detail.folderPath', { ns: 'datasetDocuments' })}>{log.folder_path}</KVRow>
                <KVRow label={t('dataAudit.detail.storageKey', { ns: 'datasetDocuments' })}>{log.storage_key}</KVRow>

                <SectionTitle>{t('dataAudit.detail.sectionOperation', { ns: 'datasetDocuments' })}</SectionTitle>
                <KVRow label={t('dataAudit.detail.operator', { ns: 'datasetDocuments' })}>{log.operator_name}</KVRow>
                <KVRow label={t('dataAudit.detail.operatorIp', { ns: 'datasetDocuments' })}>{log.operator_ip}</KVRow>
                <KVRow label={t('dataAudit.detail.deletedAt', { ns: 'datasetDocuments' })}>
                  {log.deleted_at ? formatTime({ date: log.deleted_at, dateFormat: 'YYYY/MM/DD HH:mm:ss' }) : '-'}
                </KVRow>
                <KVRow label={t('dataAudit.detail.menu', { ns: 'datasetDocuments' })}>
                  {log.menu_name}
                  <span className="ml-1 text-text-quaternary">{log.menu_code}</span>
                </KVRow>
                <KVRow label={t('dataAudit.detail.method', { ns: 'datasetDocuments' })}>{log.system_method}</KVRow>
                <KVRow label={t('dataAudit.detail.operationType', { ns: 'datasetDocuments' })}>
                  {log.operation_type === 'batch'
                    ? t('dataAudit.typeBatch', { ns: 'datasetDocuments' })
                    : t('dataAudit.typeSingle', { ns: 'datasetDocuments' })}
                </KVRow>
                <KVRow label={t('dataAudit.detail.deleteMode', { ns: 'datasetDocuments' })}>{log.delete_mode}</KVRow>
                <KVRow label={t('dataAudit.detail.api', { ns: 'datasetDocuments' })}>
                  {log.api_method ? `${log.api_method} ${log.api_path ?? ''}` : log.api_path}
                </KVRow>
                <KVRow label={t('dataAudit.detail.requestId', { ns: 'datasetDocuments' })}>{log.request_id}</KVRow>
                <KVRow label={t('dataAudit.detail.userAgent', { ns: 'datasetDocuments' })}>{log.user_agent}</KVRow>
                <KVRow label={t('dataAudit.detail.batchId', { ns: 'datasetDocuments' })}>{log.batch_id}</KVRow>
                <KVRow label={t('dataAudit.detail.reason', { ns: 'datasetDocuments' })}>{log.reason}</KVRow>

                <SectionTitle>{t('dataAudit.detail.sectionResult', { ns: 'datasetDocuments' })}</SectionTitle>
                <KVRow label={t('dataAudit.detail.result', { ns: 'datasetDocuments' })}>{log.result}</KVRow>
                <KVRow label={t('dataAudit.detail.tableName', { ns: 'datasetDocuments' })}>{log.table_name}</KVRow>
                <KVRow label={t('dataAudit.detail.deletedRows', { ns: 'datasetDocuments' })}>{log.deleted_rows}</KVRow>
                <KVRow label={t('dataAudit.detail.storageDeleted', { ns: 'datasetDocuments' })}>{log.storage_deleted}</KVRow>
                {log.error_message && (
                  <KVRow label={t('dataAudit.detail.errorMessage', { ns: 'datasetDocuments' })}>{log.error_message}</KVRow>
                )}

                <SectionTitle>{t('dataAudit.detail.affectedTables', { ns: 'datasetDocuments' })}</SectionTitle>
                <div className="overflow-hidden rounded-lg border border-divider-subtle">
                  <table className="w-full border-collapse text-xs">
                    <thead className="h-7 border-b border-divider-subtle text-text-tertiary">
                      <tr>
                        <td className="px-3">Table</td>
                        <td className="w-20 px-3 text-right">Rows/Objects</td>
                      </tr>
                    </thead>
                    <tbody className="text-text-secondary">
                      {(log.affected_tables ?? []).map(item => (
                        <tr key={item.table} className="h-8 border-b border-divider-subtle last:border-b-0">
                          <td className="px-3">{item.table}</td>
                          <td className="px-3 text-right">{item.rows ?? item.objects ?? 0}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <SectionTitle>{t('dataAudit.detail.relatedLeftover', { ns: 'datasetDocuments' })}</SectionTitle>
                {leftoverEntries.length > 0
                  ? (
                      <div className="overflow-hidden rounded-lg border border-divider-subtle">
                        <table className="w-full border-collapse text-xs">
                          <thead className="h-7 border-b border-divider-subtle text-text-tertiary">
                            <tr>
                              <td className="px-3">Table</td>
                              <td className="w-20 px-3 text-right">Rows</td>
                            </tr>
                          </thead>
                          <tbody className="text-text-secondary">
                            {leftoverEntries.map(([table, count]) => (
                              <tr key={table} className="h-8 border-b border-divider-subtle last:border-b-0">
                                <td className="px-3">{table}</td>
                                <td className="px-3 text-right">{count}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )
                  : (
                      <div className="system-xs-regular text-text-quaternary">
                        {t('dataAudit.detail.noLeftover', { ns: 'datasetDocuments' })}
                      </div>
                    )}
              </div>
            </DrawerContent>
          </DrawerPopup>
        </DrawerViewport>
      </DrawerPortal>
    </Drawer>
  )
}

export default DataAuditDetailDrawer
