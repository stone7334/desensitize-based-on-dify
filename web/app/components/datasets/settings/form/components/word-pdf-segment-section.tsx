'use client'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchXlsxSegmentSettings, XLSX_ROW_RENDER_LIMIT_DEFAULT, XLSX_ROW_RENDER_LIMIT_MAX, XLSX_ROW_RENDER_LIMIT_MIN } from '@/service/knowledge/ner'

const CARD_CLASS = 'mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs'
const LABEL_CLASS = 'flex w-[200px] shrink-0 flex-col justify-center pt-1 system-sm-regular text-text-secondary'
const ROW_CLASS = 'flex gap-x-1'

const WordPdfSegmentSection = () => {
  const { t } = useTranslation()
  const [rowLimit, setRowLimit] = useState(XLSX_ROW_RENDER_LIMIT_DEFAULT)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    fetchXlsxSegmentSettings()
      .then(s => setRowLimit(s.rowRenderLimit))
      .catch(() => setRowLimit(XLSX_ROW_RENDER_LIMIT_DEFAULT))
      .finally(() => setLoaded(true))
  }, [])

  return (
    <div className="space-y-4">
      {/* Row render limit — shared across file types, read-only here */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-dashboard-line size-4 shrink-0 text-text-secondary" />
        {t('form.xlsxSegment.rowLimit.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        <div className={ROW_CLASS}>
          <div className={LABEL_CLASS} />
          <div className="grow">
            <div className="flex items-center gap-2">
              {/* Read-only value display */}
              <div
                className="border-divider bg-components-input-bg inline-flex h-7 w-32 items-center rounded-md border px-2 text-xs text-text-secondary"
              >
                {loaded ? rowLimit : '—'}
              </div>
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.rowLimit.rangeHint', {
                  ns: 'datasetSettings',
                  min: XLSX_ROW_RENDER_LIMIT_MIN,
                  max: XLSX_ROW_RENDER_LIMIT_MAX,
                  defaultValue: XLSX_ROW_RENDER_LIMIT_DEFAULT,
                })}
              </span>
            </div>
            <p className="mt-2 text-xs leading-5 text-text-tertiary">
              {t('form.wordPdfSegment.rowLimit.desc', { ns: 'datasetSettings' })}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

export default WordPdfSegmentSection
