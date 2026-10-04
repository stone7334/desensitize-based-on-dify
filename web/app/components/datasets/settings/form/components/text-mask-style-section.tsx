'use client'
import type { TextMaskStyleSettings } from '@/service/knowledge/ner'
import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SkeletonRectangle } from '@/app/components/base/skeleton'
import {
  fetchTextMaskStyleSettings,
  formatCodePointLabel,
  saveTextMaskStyleSettings,
  TEXT_MASK_STYLE_DEFAULTS,
} from '@/service/knowledge/ner'

const ROW_CLASS = 'flex gap-x-1'
const LABEL_CLASS = 'flex w-[200px] shrink-0 flex-col justify-start system-sm-regular text-text-secondary'
const CARD_CLASS = 'mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'

type MaskKey = keyof TextMaskStyleSettings
type MaskLabelKey = 'form.textMaskStyle.fullChar.label' | 'form.textMaskStyle.halfChar.label'
type MaskDescKey = 'form.textMaskStyle.fullChar.desc' | 'form.textMaskStyle.halfChar.desc'

/** A valid replacement value holds exactly one Unicode code point. */
function isSingleChar(ch: string): boolean {
  return Array.from(ch).length === 1
}

const TextMaskStyleSection = () => {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [values, setValues] = useState<TextMaskStyleSettings>(TEXT_MASK_STYLE_DEFAULTS)
  const originalRef = useRef<TextMaskStyleSettings>(TEXT_MASK_STYLE_DEFAULTS)

  useEffect(() => {
    fetchTextMaskStyleSettings()
      .then((s) => {
        setValues(s)
        originalRef.current = s
      })
      .catch(() => {
        setValues(TEXT_MASK_STYLE_DEFAULTS)
        originalRef.current = TEXT_MASK_STYLE_DEFAULTS
      })
      .finally(() => setLoaded(true))
  }, [])

  // Keep exactly one Unicode code point: when typing or pasting into an
  // already-filled box, take the last entered code point so the natural
  // type-over / replace-all gesture replaces the old character instead of
  // being silently ignored.
  const mergeSingleChar = (key: MaskKey, raw: string) => {
    const chars = Array.from(raw)
    setValues(prev => ({ ...prev, [key]: chars[chars.length - 1] ?? '' }))
  }

  const save = useCallback(async () => {
    if (!loaded)
      return
    if (!isSingleChar(values.fullChar) || !isSingleChar(values.halfChar)) {
      toast.error(t('form.textMaskStyle.invalid', { ns: 'datasetSettings' }))
      return
    }
    setSaving(true)
    try {
      const count = await saveTextMaskStyleSettings(values, originalRef.current)
      originalRef.current = { ...values }
      toast.success(
        count === 0
          ? t('form.xlsxSegment.saveNoChange', { ns: 'datasetSettings' })
          : t('form.textMaskStyle.saveSuccess', { ns: 'datasetSettings' }),
      )
    }
    catch {
      toast.error(t('form.textMaskStyle.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSaving(false)
    }
  }, [loaded, t, values])

  const renderRow = (key: MaskKey, labelKey: MaskLabelKey, descKey: MaskDescKey) => {
    const value = values[key]
    const valid = isSingleChar(value)
    return (
      <div className={ROW_CLASS}>
        <div className={LABEL_CLASS}>{t(labelKey, { ns: 'datasetSettings' })}</div>
        <div className="grow">
          <div className="flex items-center gap-2">
            {loaded
              ? (
                  <Input
                    type="text"
                    value={value}
                    onChange={e => mergeSingleChar(key, e.target.value)}
                    className="h-7 w-16 text-center font-mono text-xs"
                  />
                )
              : <SkeletonRectangle className="h-7 w-16 rounded-md opacity-20" />}
            {valid && (
              <span className="font-mono text-[11px] text-text-tertiary">
                {formatCodePointLabel(value)}
              </span>
            )}
            {valid && /\s/u.test(value) && (
              <span className="text-[11px] text-text-tertiary">
                {t('form.textMaskStyle.whitespaceHint', { ns: 'datasetSettings' })}
              </span>
            )}
            <span className="text-[11px] text-text-tertiary">
              {t(descKey, { ns: 'datasetSettings' })}
            </span>
          </div>
          {!valid && (
            <p className="mt-1 text-[11px] text-text-destructive">
              {t('form.textMaskStyle.invalid', { ns: 'datasetSettings' })}
            </p>
          )}
        </div>
      </div>
    )
  }

  return (
    <>
      {/* Text mask replacement characters */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-file-text-line size-4 shrink-0 text-text-secondary" />
        {t('form.textMaskStyle.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        {renderRow('fullChar', 'form.textMaskStyle.fullChar.label', 'form.textMaskStyle.fullChar.desc')}
        <div className="mt-4">
          {renderRow('halfChar', 'form.textMaskStyle.halfChar.label', 'form.textMaskStyle.halfChar.desc')}
        </div>

        {/* Card bottom: Save (aligned with the image-detection card footer) */}
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button variant="primary" size="small" onClick={save} loading={saving} disabled={!loaded}>
            {saving
              ? t('form.textMaskStyle.save.saving', { ns: 'datasetSettings' })
              : t('form.textMaskStyle.save.btn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>
    </>
  )
}

export default TextMaskStyleSection
