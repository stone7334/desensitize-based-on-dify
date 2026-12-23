'use client'
import type { WordPdfSegmentSettings } from '@/service/knowledge/ner'
import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SkeletonRectangle } from '@/app/components/base/skeleton'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import {
  fetchWordPdfSegmentSettings,
  saveWordPdfSegmentSettings,
  WORDPDF_BATCH_MAX_CHARS_DEFAULT,
  WORDPDF_BATCH_MAX_CHARS_MAX,
  WORDPDF_BATCH_MAX_CHARS_MIN,
  WORDPDF_SEGMENT_DEFAULTS,

} from '@/service/knowledge/ner'

const CARD_CLASS = 'mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'
const ROW_CLASS = 'flex gap-x-1'
const LABEL_CLASS = 'flex w-[200px] shrink-0 flex-col justify-start system-sm-regular text-text-secondary'

const WordPdfSegmentSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [values, setValues] = useState<WordPdfSegmentSettings>(WORDPDF_SEGMENT_DEFAULTS)
  const originalRef = useRef<WordPdfSegmentSettings>(WORDPDF_SEGMENT_DEFAULTS)

  useEffect(() => {
    fetchWordPdfSegmentSettings()
      .then((wpRes) => {
        setValues(wpRes)
        originalRef.current = wpRes
      })
      .catch(() => setValues(WORDPDF_SEGMENT_DEFAULTS))
      .finally(() => setLoaded(true))
  }, [])

  const merge = <K extends keyof WordPdfSegmentSettings>(key: K, v: WordPdfSegmentSettings[K]) => {
    setValues(prev => ({ ...prev, [key]: v }))
  }

  const save = useCallback(async () => {
    if (!loaded)
      return
    if (values.batchMaxChars < WORDPDF_BATCH_MAX_CHARS_MIN || values.batchMaxChars > WORDPDF_BATCH_MAX_CHARS_MAX) {
      toast.error(
        t('form.wordPdfSegment.batchMaxChars.invalidRange', {
          ns: 'datasetSettings',
          min: WORDPDF_BATCH_MAX_CHARS_MIN,
          max: WORDPDF_BATCH_MAX_CHARS_MAX,
        }),
      )
      return
    }
    setSaving(true)
    try {
      const count = await saveWordPdfSegmentSettings(values, originalRef.current)
      originalRef.current = { ...values }
      toast.success(
        count === 0
          ? t('form.xlsxSegment.saveNoChange', { ns: 'datasetSettings' })
          : t('form.wordPdfSegment.saveSuccess', { ns: 'datasetSettings' }),
      )
    }
    catch {
      toast.error(t('form.wordPdfSegment.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSaving(false)
    }
  }, [loaded, t, values])

  return (
    <div className="space-y-4">
      {/* Batch merge & max chars */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-stack-line size-4 shrink-0 text-text-secondary" />
        {t('form.wordPdfSegment.batchParams.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        <div className={ROW_CLASS}>
          <div className={LABEL_CLASS}>{t('form.wordPdfSegment.batchSplit.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              {loaded
                ? <Switch checked={values.batchSplit} onCheckedChange={v => merge('batchSplit', v)} />
                : <SkeletonRectangle className="h-5 w-9 rounded-full opacity-20" />}
              <span className="text-[11px] text-text-tertiary">
                {t('form.wordPdfSegment.batchSplit.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.wordPdfSegment.batchMaxChars.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              {loaded
                ? (
                    <Input
                      type="number"
                      min={WORDPDF_BATCH_MAX_CHARS_MIN}
                      max={WORDPDF_BATCH_MAX_CHARS_MAX}
                      step={100}
                      value={values.batchMaxChars}
                      onChange={e => merge('batchMaxChars', Number.parseInt(e.target.value || String(WORDPDF_BATCH_MAX_CHARS_DEFAULT), 10) || WORDPDF_BATCH_MAX_CHARS_DEFAULT)}
                      disabled={!values.batchSplit && !values.paraSplit}
                      className="h-7 w-28 text-xs"
                    />
                  )
                : <SkeletonRectangle className="h-7 w-28 rounded-md opacity-20" />}
              <span className="text-[11px] text-text-tertiary">
                {t('form.wordPdfSegment.batchMaxChars.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
            {(values.batchMaxChars < WORDPDF_BATCH_MAX_CHARS_MIN || values.batchMaxChars > WORDPDF_BATCH_MAX_CHARS_MAX) && (
              <p className="mt-1 text-[11px] text-text-destructive">
                {t('form.wordPdfSegment.batchMaxChars.invalidRange', {
                  ns: 'datasetSettings',
                  min: WORDPDF_BATCH_MAX_CHARS_MIN,
                  max: WORDPDF_BATCH_MAX_CHARS_MAX,
                })}
              </p>
            )}
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.wordPdfSegment.paraSplit.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              {loaded
                ? <Switch checked={values.paraSplit} onCheckedChange={v => merge('paraSplit', v)} />
                : <SkeletonRectangle className="h-5 w-9 rounded-full opacity-20" />}
              <span className="text-[11px] text-text-tertiary">
                {t('form.wordPdfSegment.paraSplit.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        {/* Save */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('wordpdf.save', e))
                save()
            }}
            loading={saving}
            disabled={!loaded}
          >
            {saving ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export default WordPdfSegmentSection
