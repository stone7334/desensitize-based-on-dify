'use client'
import type { FC } from 'react'
import type { QuotaUsage } from '@/service/knowledge/file-manager'
import { cn } from '@langgenius/dify-ui/cn'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

function formatBytes(bytes: number): string {
  if (bytes <= 0)
    return '0 B'
  const KB = 1024
  const MB = KB * 1024
  const GB = MB * 1024
  if (bytes < MB)
    return `${(bytes / KB).toFixed(1)} KB`
  if (bytes < GB)
    return `${(bytes / MB).toFixed(1)} MB`
  return `${(bytes / GB).toFixed(2)} GB`
}

type QuotaBarProps = {
  quota: QuotaUsage | null
  loading: boolean
}

const QuotaBar: FC<QuotaBarProps> = memo(({ quota, loading }) => {
  const { t } = useTranslation()

  if (loading || !quota) {
    return (
      <div className="border-t border-divider-subtle px-3 py-2">
        <div className="h-1.5 w-full animate-pulse rounded-full bg-divider-subtle" />
        <div className="mt-1 h-3 w-24 animate-pulse rounded bg-divider-subtle" />
      </div>
    )
  }

  const usedPct = quota.total_bytes > 0
    ? Math.min(100, (quota.used_bytes / quota.total_bytes) * 100)
    : 0
  const isOver = quota.used_bytes >= quota.total_bytes

  return (
    <div className="border-t border-divider-subtle px-3 py-2">
      <div className="flex items-center justify-between">
        <span className="text-xs text-text-tertiary">
          {t('fileManager.quota', { ns: 'datasetDocuments' })}
        </span>
        <span className={cn('text-xs', isOver ? 'text-text-destructive' : 'text-text-secondary')}>
          {formatBytes(quota.used_bytes)}
          {' '}
          /
          {' '}
          {formatBytes(quota.total_bytes)}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-divider-subtle">
        <div
          className={cn(
            'h-full rounded-full transition-all',
            isOver ? 'bg-text-destructive' : 'bg-text-accent',
          )}
          style={{ width: `${usedPct}%` }}
        />
      </div>
    </div>
  )
})

QuotaBar.displayName = 'QuotaBar'

export default QuotaBar
