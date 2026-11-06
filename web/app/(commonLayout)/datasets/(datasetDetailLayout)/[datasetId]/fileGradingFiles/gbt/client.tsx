'use client'
import type { FC } from 'react'
import { Button } from '@langgenius/dify-ui/button'
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useRouter, useSearchParams } from '@/next/navigation'
import { getFileGradingRecord } from '@/service/knowledge/file-grading'
import { buildGbtTraceUrl } from './trace-url'

/**
 * 详细定级过程报告（GB/T 42460—2023）。
 *
 * 承载 web/public/gbt/gbt-grading-trace.html 的静态复现页：把当前选中定级记录的文件名、
 * GB/T 等级、敏感项计数与报告编号通过 query 传给静态页，定量计算过程由静态页
 * 调用 gbt-trace API 实时获取（环境参数可在页内调整后重算）。
 */
const GbtGradingTrace: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const searchParams = useSearchParams()
  const recordId = searchParams.get('recordId') || ''

  const { data: record, isLoading, isError } = useQuery({
    queryKey: ['file-grading-record', datasetId, recordId],
    queryFn: () => getFileGradingRecord(datasetId, recordId),
    enabled: !!recordId,
  })

  const src = useMemo(() => (record ? buildGbtTraceUrl(record, datasetId, recordId) : ''), [record, datasetId, recordId])

  return (
    <div className="flex h-full flex-col bg-background-default-subtle">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-divider-subtle bg-components-panel-bg px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => router.back()}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-text-secondary hover:bg-state-base-hover"
            aria-label={t('report.back', { ns: 'fileGrading' })}
          >
            <span className="i-ri-arrow-left-line size-4" aria-hidden="true" />
          </button>
          <div className="min-w-0">
            <h1 className="truncate system-xl-semibold text-text-primary">
              {t('gbt.title', { ns: 'fileGrading' })}
            </h1>
            {record && (
              <p className="mt-0.5 truncate system-xs-regular text-text-tertiary" title={record.file_path}>
                {record.file_name}
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {src && (
            <a href={src} target="_blank" rel="noopener noreferrer">
              <Button variant="secondary" size="small">
                <span className="i-ri-external-link-line size-3.5" aria-hidden="true" />
                {t('gbt.openInNewTab', { ns: 'fileGrading' })}
              </Button>
            </a>
          )}
        </div>
      </div>

      <div className="relative min-h-0 grow">
        {isLoading
          ? (
              <div className="absolute inset-0 flex items-center justify-center">
                <Loading type="area" />
              </div>
            )
          : !recordId || isError || !record
              ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center">
                    <span className="i-ri-file-warning-line size-12 text-text-tertiary" aria-hidden="true" />
                    <p className="mt-3 system-sm-regular text-text-tertiary">
                      {!recordId
                        ? t('gbt.missingRecordId', { ns: 'fileGrading' })
                        : t('gbt.loadFailed', { ns: 'fileGrading' })}
                    </p>
                  </div>
                )
              : (
                  <iframe
                    src={src}
                    title={t('gbt.iframeTitle', { ns: 'fileGrading' })}
                    className="absolute inset-0 size-full border-0"
                  />
                )}
      </div>
    </div>
  )
}

export default GbtGradingTrace
