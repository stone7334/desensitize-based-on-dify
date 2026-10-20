'use client'

import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Slider } from '@langgenius/dify-ui/slider'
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
const AUDIO_MASK_SOUND_CODE_TYPE = 'audiomasksound'
const AUDIO_BEEP_AMPLITUDE_CODE_TYPE = 'audiomaskbeepamp'
const AUDIO_BEEP_FADE_CODE_TYPE = 'audiomaskfadems'
const AUDIO_MASK_PAD_CODE_TYPE = 'audiomaskpadms'

const DEFAULT_BEEP_AMPLITUDE = 0.5
const DEFAULT_BEEP_FADE_MS = 2
const BEEP_FADE_MIN = 0
const BEEP_FADE_MAX = 50
const DEFAULT_ENTITY_MASK_PAD_MS = 60
const ENTITY_MASK_PAD_MIN = 0
const ENTITY_MASK_PAD_MAX = 3000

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
  const [maskSound, setMaskSound] = useState<'silence' | 'beep'>('silence')
  const [beepAmplitude, setBeepAmplitude] = useState<number>(DEFAULT_BEEP_AMPLITUDE)
  const [entityMaskPadMs, setEntityMaskPadMs] = useState<number>(DEFAULT_ENTITY_MASK_PAD_MS)
  const [beepFadeMs, setBeepFadeMs] = useState<number>(DEFAULT_BEEP_FADE_MS)
  const savedRef = useRef<{ enabled: boolean, opts: AsrOpts, maskMode: 'entity' | 'segment', maskSound: 'silence' | 'beep', beepAmplitude: number, entityMaskPadMs: number, beepFadeMs: number } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    Promise.all([
      fetchCodeDictionary(AUDIO_DETECT_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_ASR_OPTS_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_MASK_MODE_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_MASK_SOUND_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_BEEP_AMPLITUDE_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_BEEP_FADE_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(AUDIO_MASK_PAD_CODE_TYPE).catch(() => null),
    ]).then(([detectEntry, optsEntry, maskEntry, maskSoundEntry, beepAmpEntry, beepFadeEntry, padEntry]) => {
      const enabled = detectEntry && detectEntry.entries.length > 0
        ? detectEntry.entries[0]?.code_name === 'true'
        : false
      const nextOpts = parseAsrOpts(optsEntry?.entries[0]?.code_name)
      const nextMaskMode = maskEntry && maskEntry.entries.length > 0
        && maskEntry.entries[0]?.code_name === 'segment'
        ? 'segment'
        : 'entity'
      const nextMaskSound = maskSoundEntry && maskSoundEntry.entries.length > 0
        && maskSoundEntry.entries[0]?.code_name === 'beep'
        ? 'beep'
        : 'silence'
      const rawAmp = Number(beepAmpEntry?.entries[0]?.code_name)
      const nextBeepAmplitude = Number.isFinite(rawAmp)
        ? Math.max(0.05, Math.min(1, rawAmp))
        : DEFAULT_BEEP_AMPLITUDE
      const rawPad = Number(padEntry?.entries[0]?.code_name)
      const nextEntityMaskPadMs = Number.isFinite(rawPad)
        ? Math.max(ENTITY_MASK_PAD_MIN, Math.min(ENTITY_MASK_PAD_MAX, Math.round(rawPad)))
        : DEFAULT_ENTITY_MASK_PAD_MS
      const rawFade = Number(beepFadeEntry?.entries[0]?.code_name)
      const nextBeepFadeMs = Number.isFinite(rawFade)
        ? Math.max(BEEP_FADE_MIN, Math.min(BEEP_FADE_MAX, Math.round(rawFade)))
        : DEFAULT_BEEP_FADE_MS
      setAudioEnabled(enabled)
      setOpts(nextOpts)
      setMaskMode(nextMaskMode)
      setMaskSound(nextMaskSound)
      setBeepAmplitude(nextBeepAmplitude)
      setEntityMaskPadMs(nextEntityMaskPadMs)
      setBeepFadeMs(nextBeepFadeMs)
      savedRef.current = { enabled, opts: nextOpts, maskMode: nextMaskMode, maskSound: nextMaskSound, beepAmplitude: nextBeepAmplitude, entityMaskPadMs: nextEntityMaskPadMs, beepFadeMs: nextBeepFadeMs }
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

    if (maskSound !== saved.maskSound) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_MASK_SOUND_CODE_TYPE,
          code_name: maskSound,
        }).then(() => {
          saved.maskSound = maskSound
        }),
      )
    }

    if (beepAmplitude !== saved.beepAmplitude) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_BEEP_AMPLITUDE_CODE_TYPE,
          code_name: String(beepAmplitude),
        }).then(() => {
          saved.beepAmplitude = beepAmplitude
        }),
      )
    }

    if (entityMaskPadMs !== saved.entityMaskPadMs) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_MASK_PAD_CODE_TYPE,
          code_name: String(entityMaskPadMs),
        }).then(() => {
          saved.entityMaskPadMs = entityMaskPadMs
        }),
      )
    }

    if (beepFadeMs !== saved.beepFadeMs) {
      tasks.push(
        savePiIDetectionMode({
          code_type: AUDIO_BEEP_FADE_CODE_TYPE,
          code_name: String(beepFadeMs),
        }).then(() => {
          saved.beepFadeMs = beepFadeMs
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
  }, [saving, audioEnabled, opts, maskMode, maskSound, beepAmplitude, entityMaskPadMs, beepFadeMs, t])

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

        {/* Entity-span boundary padding (entity mode only) */}
        {maskMode === 'entity' && (
          <div className={`${rowClass} mt-4`}>
            <div className="flex w-[180px] shrink-0 flex-col">
              <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
                {t('form.audioDetection.padMsLabel', { ns: 'datasetSettings' })}
              </div>
            </div>
            <div className="flex grow items-center gap-2">
              <Input
                type="number"
                step="10"
                min={ENTITY_MASK_PAD_MIN}
                max={ENTITY_MASK_PAD_MAX}
                value={entityMaskPadMs}
                disabled={!audioEnabled}
                onChange={e => setEntityMaskPadMs(Math.max(ENTITY_MASK_PAD_MIN, Math.min(ENTITY_MASK_PAD_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.audioDetection.padMsDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        )}

        {/* Replacement sound for masked spans */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.audioDetection.maskSoundLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup
              value={maskSound}
              onValueChange={v => setMaskSound(v as 'silence' | 'beep')}
              className="flex w-full flex-col gap-y-3"
            >
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="silence" disabled={!audioEnabled} />
                  <span className="text-sm">{t('form.audioDetection.maskSoundSilence', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.audioDetection.maskSoundSilenceDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex w-full cursor-pointer flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Radio value="beep" disabled={!audioEnabled} />
                  <span className="text-sm">{t('form.audioDetection.maskSoundBeep', { ns: 'datasetSettings' })}</span>
                </div>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.audioDetection.maskSoundBeepDesc', { ns: 'datasetSettings' })}
                </span>
              </label>
            </RadioGroup>
          </div>
        </div>

        {/* Beep volume slider (only when beep is selected) */}
        {maskSound === 'beep' && (
          <div className={`${rowClass} mt-4`}>
            <div className="flex w-[180px] shrink-0 flex-col">
              <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
                {t('form.audioDetection.beepAmpLabel', { ns: 'datasetSettings' })}
              </div>
            </div>
            <div className="flex grow items-center gap-3">
              <Slider
                className="w-48"
                min={0.05}
                max={1}
                step={0.05}
                value={beepAmplitude}
                disabled={!audioEnabled}
                onValueChange={v => setBeepAmplitude(Math.max(0.05, Math.min(1, v)))}
                aria-label={t('form.audioDetection.beepAmpLabel', { ns: 'datasetSettings' })}
              />
              <span className="min-w-[48px] text-xs text-text-tertiary">
                {Math.round(beepAmplitude * 100)}
                %
              </span>
              <span className="text-xs text-text-tertiary">
                {t('form.audioDetection.beepAmpDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        )}

        {maskSound === 'beep' && (
          <div className={`${rowClass} mt-4`}>
            <div className="flex w-[180px] shrink-0 flex-col">
              <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
                {t('form.audioDetection.fadeMsLabel', { ns: 'datasetSettings' })}
              </div>
            </div>
            <div className="flex grow items-center gap-2">
              <Input
                type="number"
                step="1"
                min={BEEP_FADE_MIN}
                max={BEEP_FADE_MAX}
                value={beepFadeMs}
                disabled={!audioEnabled}
                onChange={e => setBeepFadeMs(Math.max(BEEP_FADE_MIN, Math.min(BEEP_FADE_MAX, Math.round(Number(e.target.value) || 0))))}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">
                {t('form.audioDetection.fadeMsDesc', { ns: 'datasetSettings' })}
              </span>
            </div>
          </div>
        )}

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
