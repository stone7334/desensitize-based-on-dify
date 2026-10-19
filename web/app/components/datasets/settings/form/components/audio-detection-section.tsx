'use client'

import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  fetchCodeDictionary,
  savePiIDetectionMode,
} from '@/service/knowledge/ner'

const rowClass = 'flex gap-x-1'
const cardBase = 'rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'

// code_dictionary keys consumed by internal/audio_mask/masker.py.
const AUDIO_DETECT_CODE_TYPE = 'audiodetect'
const AUDIO_ASR_OPTS_CODE_TYPE = 'audioasropts'
const AUDIO_MASK_MODE_CODE_TYPE = 'audiomaskmode'

const LANGUAGES = ['auto', 'zh', 'en', 'yue', 'ja', 'ko'] as const
type Language = (typeof LANGUAGES)[number]

type AsrOpts = {
  language: Language
  use_itn: boolean
  device: 'auto' | 'cpu'
  vad_max_single_segment_time: number
}

const DEFAULT_OPTS: AsrOpts = {
  language: 'auto',
  use_itn: true,
  device: 'auto',
  vad_max_single_segment_time: 60000,
}

const parseAsrOpts = (raw: string | null | undefined): AsrOpts => {
  if (!raw)
    return { ...DEFAULT_OPTS }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object')
      return { ...DEFAULT_OPTS }
    return {
      language: LANGUAGES.includes(parsed.language) ? parsed.language : 'auto',
      use_itn: typeof parsed.use_itn === 'boolean' ? parsed.use_itn : true,
      device: parsed.device === 'cpu' ? 'cpu' : 'auto',
      vad_max_single_segment_time: Number.isFinite(Number(parsed.vad_max_single_segment_time))
        ? Math.max(5000, Math.min(120000, Number(parsed.vad_max_single_segment_time)))
        : 60000,
    }
  }
  catch {
    return { ...DEFAULT_OPTS }
  }
}

/**
 * 音频检测模型设置 tab — mirrors face-detection-section: one card, the
 * FunASR SenseVoiceSmall master toggle plus the transcription / VAD /
 * silencing knobs the audio masker reads per call (code_dictionary
 * ``audiodetect`` / ``audioasropts`` JSON / ``audiomaskmode``).
 */
const AudioDetectionSection = () => {
  const { t } = useTranslation()

  const [audioEnabled, setAudioEnabled] = useState(false)
  const [opts, setOpts] = useState<AsrOpts>({ ...DEFAULT_OPTS })
  const [maskMode, setMaskMode] = useState<'entity' | 'segment'>('entity')
  const savedRef = useRef<{ enabled: boolean, opts: AsrOpts, maskMode: 'entity' | 'segment' } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    Promise.all([
      fetchCodeDictionary(AUDIO_DETECT_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_ASR_OPTS_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_MASK_MODE_CODE_TYPE).catch(() => null),
    ]).then(([detectEntry, optsEntry, maskEntry]) => {
      const enabled = detectEntry && detectEntry.entries.length > 0
        ? detectEntry.entries[0]?.code_name === 'true'
        : false
      const nextOpts = parseAsrOpts(optsEntry?.entries[0]?.code_name)
      const nextMaskMode = maskEntry && maskEntry.entries.length > 0
        && maskEntry.entries[0]?.code_name === 'segment'
        ? 'segment'
        : 'entity'
      setAudioEnabled(enabled)
      setOpts(nextOpts)
      setMaskMode(nextMaskMode)
      savedRef.current = { enabled, opts: nextOpts, maskMode: nextMaskMode }
    })
  }, [])

  const handleSave = useCallback(async () => {
    if (saving || savedRef.current === null)
      return

    const saved = savedRef.current
    const tasks: Promise<void>[] = []

    if (audioEnabled !== saved.enabled) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_DETECT_CODE_TYPE,
          code_name: audioEnabled ? 'true' : 'false',
        }).then(() => {
          saved.enabled = audioEnabled
        }),
      )
    }

    if (JSON.stringify(opts) !== JSON.stringify(saved.opts)) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_ASR_OPTS_CODE_TYPE,
          code_name: JSON.stringify(opts),
        }).then(() => {
          saved.opts = { ...opts }
        }),
      )
    }

    if (maskMode !== saved.maskMode) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_MASK_MODE_CODE_TYPE,
          code_name: maskMode,
        }).then(() => {
          saved.maskMode = maskMode
        }),
      )
    }

    if (tasks.length === 0) {
      toast.success(t('form.audioDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSaving(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.audioDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.audioDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSaving(false)
    }
  }, [saving, audioEnabled, opts, maskMode, t])

  return (
    <>
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-music-2-line size-4 shrink-0 text-text-secondary" />
        {t('form.audioDetection.cardTitle', { ns: 'datasetSettings' })}
      </div>
      <div className={`mt-2 ${cardBase}`}>
        {/* Master toggle */}
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={audioEnabled}
              onCheckedChange={setAudioEnabled}
            />
            <div className="flex min-w-0 flex-col gap-y-1">
              <span className="text-xs text-text-tertiary">
                {t('form.audioDetection.desc', { ns: 'datasetSettings' })}
              </span>
              <span className="flex items-start gap-x-1 text-xs text-text-tertiary">
                <i className="i-ri-information-line size-3.5 shrink-0 translate-y-[1px]" />
                <span>{t('form.audioDetection.ffmpegDesc', { ns: 'datasetSettings' })}</span>
              </span>
            </div>
          </div>
        </div>

        {/* Recognition language */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.languageLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={opts.language}
              onValueChange={v => setOpts(o => ({ ...o, language: v as Language }))}
              className="flex w-full flex-wrap gap-x-5 gap-y-2"
            >
              {LANGUAGES.map(lang => (
                <label key={lang} className="flex cursor-pointer items-center gap-1.5">
                  <Radio value={lang} disabled={!audioEnabled} />
                  <span className="text-sm">
                    {t(`form.audioDetection.lang.${lang}`, { ns: 'datasetSettings' })}
                  </span>
                </label>
              ))}
            </RadioGroup>
            <span className="mt-1.5 block text-xs text-text-tertiary">
              {t('form.audioDetection.languageDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Inverse text normalisation (spoken numbers → digits) */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.itnLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={opts.use_itn}
              onCheckedChange={v => setOpts(o => ({ ...o, use_itn: v }))}
              disabled={!audioEnabled}
            />
            <span className="text-xs text-text-tertiary">
              {t('form.audioDetection.itnDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Compute device */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.deviceLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={opts.device}
              onValueChange={v => setOpts(o => ({ ...o, device: v as 'auto' | 'cpu' }))}
              className="flex w-full flex-wrap gap-x-5 gap-y-2"
            >
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="auto" disabled={!audioEnabled} />
                <span className="text-sm">{t('form.audioDetection.deviceAuto', { ns: 'datasetSettings' })}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1.5">
                <Radio value="cpu" disabled={!audioEnabled} />
                <span className="text-sm">{t('form.audioDetection.deviceCpu', { ns: 'datasetSettings' })}</span>
              </label>
            </RadioGroup>
            <span className="mt-1.5 block text-xs text-text-tertiary">
              {t('form.audioDetection.deviceDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* VAD max single segment time */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.vadLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-2">
            <Input
              type="number"
              step="5000"
              min="5000"
              max="120000"
              value={opts.vad_max_single_segment_time}
              disabled={!audioEnabled}
              onChange={e => setOpts(o => ({
                ...o,
                vad_max_single_segment_time: Math.max(5000, Math.min(120000, Number(e.target.value) || 0)),
              }))}
              className="h-7 w-28 text-xs"
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.audioDetection.vadDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* Silence strategy */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.maskModeLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={maskMode}
              onValueChange={v => setMaskMode(v as 'entity' | 'segment')}
              className="flex w-full flex-col gap-y-3"
            >
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="entity" disabled={!audioEnabled} />
                  <span className="text-sm">{t('form.audioDetection.maskModeEntity', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.audioDetection.maskModeEntityDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="segment" disabled={!audioEnabled} />
                  <span className="text-sm">{t('form.audioDetection.maskModeSegment', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.audioDetection.maskModeSegmentDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
            </RadioGroup>
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button variant="primary" size="small" onClick={handleSave} loading={saving}>
            {saving ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>
    </>
  )
}

export default AudioDetectionSection
