'use client'
import type { XlsxSegmentSettings } from '@/service/knowledge/ner'
import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SkeletonRectangle } from '@/app/components/base/skeleton'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import {
  fetchXlsxSegmentSettings,
  normalizeXlsxRowRenderLimit,
  saveXlsxSegmentSettings,
  XLSX_ROW_RENDER_LIMIT_DEFAULT,
  XLSX_ROW_RENDER_LIMIT_MAX,
  XLSX_ROW_RENDER_LIMIT_MIN,
  XLSX_SEGMENT_DEFAULTS,

} from '@/service/knowledge/ner'

const ROW_CLASS = 'flex gap-x-1'
const LABEL_CLASS = 'flex w-[200px] shrink-0 flex-col justify-start system-sm-regular text-text-secondary'
const CARD_CLASS = 'mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'

const XlsxSegmentSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()
  const [loaded, setLoaded] = useState(false)
  const [savingRowLimit, setSavingRowLimit] = useState(false)
  const [savingRowLevel, setSavingRowLevel] = useState(false)
  const [savingCellFallback, setSavingCellFallback] = useState(false)
  const [savingOutput, setSavingOutput] = useState(false)
  const [values, setValues] = useState<XlsxSegmentSettings>(XLSX_SEGMENT_DEFAULTS)
  const [rowLimitText, setRowLimitText] = useState(String(XLSX_ROW_RENDER_LIMIT_DEFAULT))
  const originalRef = useRef<XlsxSegmentSettings>(XLSX_SEGMENT_DEFAULTS)

  useEffect(() => {
    fetchXlsxSegmentSettings()
      .then((s) => {
        setValues(s)
        originalRef.current = s
        setRowLimitText(String(s.rowRenderLimit))
      })
      .catch(() => {
        setValues(XLSX_SEGMENT_DEFAULTS)
        setRowLimitText(String(XLSX_ROW_RENDER_LIMIT_DEFAULT))
      })
      .finally(() => {
        setLoaded(true)
      })
  }, [])

  const merge = <K extends keyof XlsxSegmentSettings>(key: K, v: XlsxSegmentSettings[K]) => {
    setValues(prev => ({ ...prev, [key]: v }))
  }

  const saveCard = useCallback(async (
    payload: Partial<XlsxSegmentSettings>,
    setSaving: (value: boolean) => void,
    successMessage?: string,
  ) => {
    if (!loaded)
      return
    setSaving(true)
    try {
      const count = await saveXlsxSegmentSettings(payload, originalRef.current)
      originalRef.current = { ...originalRef.current, ...payload }
      toast.success(
        count === 0
          ? t('form.xlsxSegment.saveNoChange', { ns: 'datasetSettings' })
          : successMessage ?? t('form.xlsxSegment.saveSuccess', { ns: 'datasetSettings' }),
      )
    }
    catch {
      toast.error(t('form.xlsxSegment.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSaving(false)
    }
  }, [loaded, t])

  const handleSaveRowLimit = useCallback(() => {
    if (!loaded)
      return
    const rowLimitParsed = Number.parseInt(rowLimitText, 10)
    if (!Number.isFinite(rowLimitParsed)
      || rowLimitParsed < XLSX_ROW_RENDER_LIMIT_MIN
      || rowLimitParsed > XLSX_ROW_RENDER_LIMIT_MAX) {
      toast.error(
        t('form.xlsxSegment.rowLimit.invalidRange', {
          ns: 'datasetSettings',
          min: XLSX_ROW_RENDER_LIMIT_MIN,
          max: XLSX_ROW_RENDER_LIMIT_MAX,
        }),
      )
      return
    }
    const rowLimitNormalized = normalizeXlsxRowRenderLimit(rowLimitParsed)
    setRowLimitText(String(rowLimitNormalized))
    void saveCard(
      { rowRenderLimit: rowLimitNormalized },
      setSavingRowLimit,
      t('form.xlsxSegment.rowLimit.saveSuccess', { ns: 'datasetSettings' }),
    )
  }, [loaded, rowLimitText, saveCard, t])

  const handleSaveRowLevel = useCallback(() => {
    void saveCard({
      headerRows: values.headerRows,
      multilevelHeader: values.multilevelHeader,
      colNamePlaceholder: values.colNamePlaceholder,
      mergedCell: values.mergedCell,
      delimiter: values.delimiter,
    }, setSavingRowLevel)
  }, [saveCard, values])

  const handleSaveCellFallback = useCallback(() => {
    void saveCard({
      cellFallbackEnable: values.cellFallbackEnable,
      textOnly: values.textOnly,
      skipBlank: values.skipBlank,
      skipFormulaNumber: values.skipFormulaNumber,
    }, setSavingCellFallback)
  }, [saveCard, values])

  const handleSaveOutput = useCallback(() => {
    void saveCard({
      maskRuleSource: values.maskRuleSource,
      formulaCell: values.formulaCell,
      batchSplit: values.batchSplit,
      batchMaxChars: values.batchMaxChars,
    }, setSavingOutput)
  }, [saveCard, values])

  const rowLimitValid = Number.isFinite(Number.parseInt(rowLimitText, 10))
    && Number.parseInt(rowLimitText, 10) >= XLSX_ROW_RENDER_LIMIT_MIN
    && Number.parseInt(rowLimitText, 10) <= XLSX_ROW_RENDER_LIMIT_MAX

  return (
    <div className="space-y-4">
      {/* 0. Row render limit — per-Univer compare page, not masking behaviour */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-dashboard-line size-4 shrink-0 text-text-secondary" />
        {t('form.xlsxSegment.rowLimit.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        <div className={ROW_CLASS}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.rowLimit.title', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              {loaded
                ? (
                    <Input
                      type="number"
                      step="100"
                      min={XLSX_ROW_RENDER_LIMIT_MIN}
                      max={XLSX_ROW_RENDER_LIMIT_MAX}
                      value={rowLimitText}
                      onChange={e => setRowLimitText(e.target.value)}
                      className="h-7 w-32 text-xs"
                    />
                  )
                : <SkeletonRectangle className="h-7 w-32 rounded-md opacity-20" />}
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.rowLimit.rangeHint', {
                  ns: 'datasetSettings',
                  min: XLSX_ROW_RENDER_LIMIT_MIN,
                  max: XLSX_ROW_RENDER_LIMIT_MAX,
                  defaultValue: XLSX_ROW_RENDER_LIMIT_DEFAULT,
                })}
              </span>
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.rowLimit.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
            {!rowLimitValid && (
              <p className="mt-1 text-[11px] text-text-destructive">
                {t('form.xlsxSegment.rowLimit.invalidRange', {
                  ns: 'datasetSettings',
                  min: XLSX_ROW_RENDER_LIMIT_MIN,
                  max: XLSX_ROW_RENDER_LIMIT_MAX,
                })}
              </p>
            )}
          </div>
        </div>
        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('xlsx.save_row_limit', e))
                handleSaveRowLimit()
            }}
            loading={savingRowLimit}
            disabled={!loaded}
          >
            {savingRowLimit
              ? t('form.xlsxSegment.save.saving', { ns: 'datasetSettings' })
              : t('form.xlsxSegment.save.btn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* 1. Row-level parameters */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-table-line size-4 shrink-0 text-text-secondary" />
        {t('form.xlsxSegment.rowLevel.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        <div className={ROW_CLASS}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.headerRows.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={0}
                max={20}
                value={values.headerRows}
                onChange={e => merge('headerRows', Number.parseInt(e.target.value || '0', 10) || 0)}
                className="h-7 w-20 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.headerRows.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.multilevelHeader.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <RadioGroup
              value={values.multilevelHeader}
              onValueChange={v => merge('multilevelHeader', v as XlsxSegmentSettings['multilevelHeader'])}
              className="flex flex-col items-start gap-y-2"
            >
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="join" />
                <span className="system-sm-regular">{t('form.xlsxSegment.multilevelHeader.options.join', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="last" />
                <span className="system-sm-regular">{t('form.xlsxSegment.multilevelHeader.options.last', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="first" />
                <span className="system-sm-regular">{t('form.xlsxSegment.multilevelHeader.options.first', { ns: 'datasetSettings' })}</span>
              </label>
            </RadioGroup>
            <p className="mt-2 text-xs leading-5 text-text-tertiary">
              {t('form.xlsxSegment.multilevelHeader.desc', { ns: 'datasetSettings' })}
            </p>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.colNamePlaceholder.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Switch checked={values.colNamePlaceholder} onCheckedChange={v => merge('colNamePlaceholder', v)} />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.colNamePlaceholder.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.mergedCell.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <RadioGroup
              value={values.mergedCell}
              onValueChange={v => merge('mergedCell', v as XlsxSegmentSettings['mergedCell'])}
              className="flex flex-col items-start gap-y-2"
            >
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="top_left" />
                <span className="system-sm-regular">{t('form.xlsxSegment.mergedCell.options.topLeft', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="all" />
                <span className="system-sm-regular">{t('form.xlsxSegment.mergedCell.options.all', { ns: 'datasetSettings' })}</span>
              </label>
            </RadioGroup>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.delimiter.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="text"
                value={values.delimiter}
                onChange={e => merge('delimiter', e.target.value)}
                className="h-7 w-40 font-mono text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.delimiter.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('xlsx.save_row_level', e))
                handleSaveRowLevel()
            }}
            loading={savingRowLevel}
            disabled={!loaded}
          >
            {savingRowLevel
              ? t('form.xlsxSegment.save.saving', { ns: 'datasetSettings' })
              : t('form.xlsxSegment.save.btn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* 2. Cell-fallback parameters */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-cell size-4 shrink-0 text-text-secondary" />
        {t('form.xlsxSegment.cellFallback.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        <div className={ROW_CLASS}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.cellFallback.enable.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <Switch
              checked={values.cellFallbackEnable}
              onCheckedChange={v => merge('cellFallbackEnable', v)}
            />
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.textOnly.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Switch checked={values.textOnly} onCheckedChange={v => merge('textOnly', v)} />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.textOnly.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.skipBlank.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <Switch checked={values.skipBlank} onCheckedChange={v => merge('skipBlank', v)} />
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.skipFormula.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Switch checked={values.skipFormulaNumber} onCheckedChange={v => merge('skipFormulaNumber', v)} />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.skipFormula.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('xlsx.save_cell_fallback', e))
                handleSaveCellFallback()
            }}
            loading={savingCellFallback}
            disabled={!loaded}
          >
            {savingCellFallback
              ? t('form.xlsxSegment.save.saving', { ns: 'datasetSettings' })
              : t('form.xlsxSegment.save.btn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* 3. Masking output */}
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-output-line size-4 shrink-0 text-text-secondary" />
        {t('form.xlsxSegment.output.title', { ns: 'datasetSettings' })}
      </div>
      <div className={CARD_CLASS}>
        <div className={ROW_CLASS}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.maskRuleSource.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <RadioGroup
              value={values.maskRuleSource}
              onValueChange={v => merge('maskRuleSource', v as XlsxSegmentSettings['maskRuleSource'])}
              className="flex flex-col items-start gap-y-2"
            >
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="reuse" />
                <span className="system-sm-regular">{t('form.xlsxSegment.maskRuleSource.options.reuse', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="full_stellar" />
                <span className="system-sm-regular">{t('form.xlsxSegment.maskRuleSource.options.fullStellar', { ns: 'datasetSettings' })}</span>
              </label>
            </RadioGroup>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.formulaCell.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <RadioGroup
              value={values.formulaCell}
              onValueChange={v => merge('formulaCell', v as XlsxSegmentSettings['formulaCell'])}
              className="flex flex-col items-start gap-y-2"
            >
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="to_stellar" />
                <span className="system-sm-regular">{t('form.xlsxSegment.formulaCell.options.toStellar', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="keep_formula" />
                <span className="system-sm-regular">{t('form.xlsxSegment.formulaCell.options.keepFormula', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="skip" />
                <span className="system-sm-regular">{t('form.xlsxSegment.formulaCell.options.skip', { ns: 'datasetSettings' })}</span>
              </label>
            </RadioGroup>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.batchSplit.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Switch checked={values.batchSplit} onCheckedChange={v => merge('batchSplit', v)} />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.batchSplit.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.batchMaxChars.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={100}
                max={200000}
                step={100}
                value={values.batchMaxChars}
                onChange={e => merge('batchMaxChars', Number.parseInt(e.target.value || '4000', 10) || 4000)}
                disabled={!values.batchSplit}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.xlsxSegment.batchMaxChars.desc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        </div>

        <div className={`${ROW_CLASS} mt-4`}>
          <div className={LABEL_CLASS}>{t('form.xlsxSegment.imageNote.label', { ns: 'datasetSettings' })}</div>
          <div className="grow">
            <p className="text-xs leading-5 text-text-tertiary">
              {t('form.xlsxSegment.imageNote.body', { ns: 'datasetSettings' })}
            </p>
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('xlsx.save_output', e))
                handleSaveOutput()
            }}
            loading={savingOutput}
            disabled={!loaded}
          >
            {savingOutput
              ? t('form.xlsxSegment.save.saving', { ns: 'datasetSettings' })
              : t('form.xlsxSegment.save.btn', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>
    </div>
  )
}

export default XlsxSegmentSection
