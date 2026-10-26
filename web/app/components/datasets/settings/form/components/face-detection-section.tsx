'use client'

import { Button } from '@langgenius/dify-ui/button'
import { Input } from '@langgenius/dify-ui/input'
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

const FACE_MASK_CODE_TYPE = 'imgfacemask'
const FACE_CONFIDENCE_CODE_TYPE = 'imgfaceconf'
const FACE_TILED_CONFIDENCE_CODE_TYPE = 'imgfacetiledconf'
const DEFAULT_MIN_CONFIDENCE = 0.3
const DEFAULT_TILED_MIN_SCORE = 0.6

const FaceDetectionSection = () => {
  const { t } = useTranslation()

  const [faceMaskEnabled, setFaceMaskEnabled] = useState(false)
  const [minConfidence, setMinConfidence] = useState(DEFAULT_MIN_CONFIDENCE)
  const [tiledMinScore, setTiledMinScore] = useState(DEFAULT_TILED_MIN_SCORE)
  const savedRef = useRef<{ enabled: boolean, confidence: number, tiledScore: number } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    Promise.all([
      fetchCodeDictionary(FACE_MASK_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(FACE_CONFIDENCE_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(FACE_TILED_CONFIDENCE_CODE_TYPE).catch(() => null),
    ]).then(([maskEntry, confEntry, tiledEntry]) => {
      const enabled = maskEntry && maskEntry.entries.length > 0
        ? maskEntry.entries[0].code_name === 'true'
        : false
      let confidence = DEFAULT_MIN_CONFIDENCE
      if (confEntry && confEntry.entries.length > 0) {
        const parsed = Number(confEntry.entries[0].code_name)
        if (Number.isFinite(parsed) && parsed > 0 && parsed < 1)
          confidence = parsed
      }
      let tiledScore = DEFAULT_TILED_MIN_SCORE
      if (tiledEntry && tiledEntry.entries.length > 0) {
        const parsed = Number(tiledEntry.entries[0].code_name)
        if (Number.isFinite(parsed) && parsed > 0 && parsed < 1)
          tiledScore = parsed
      }
      setFaceMaskEnabled(enabled)
      setMinConfidence(confidence)
      setTiledMinScore(tiledScore)
      savedRef.current = { enabled, confidence, tiledScore }
    })
  }, [])

  const handleSave = useCallback(async () => {
    if (saving || savedRef.current === null)
      return

    const saved = savedRef.current
    const tasks: Promise<void>[] = []

    if (faceMaskEnabled !== saved.enabled) {
      tasks.push(
        savePiIDetectionMode({
          code_type: FACE_MASK_CODE_TYPE,
          code_name: faceMaskEnabled ? 'true' : 'false',
        }).then(() => {
          saved.enabled = faceMaskEnabled
        }),
      )
    }

    if (minConfidence !== saved.confidence) {
      tasks.push(
        savePiIDetectionMode({
          code_type: FACE_CONFIDENCE_CODE_TYPE,
          code_name: String(minConfidence),
        }).then(() => {
          saved.confidence = minConfidence
        }),
      )
    }

    if (tiledMinScore !== saved.tiledScore) {
      tasks.push(
        savePiIDetectionMode({
          code_type: FACE_TILED_CONFIDENCE_CODE_TYPE,
          code_name: String(tiledMinScore),
        }).then(() => {
          saved.tiledScore = tiledMinScore
        }),
      )
    }

    if (tasks.length === 0) {
      toast.success(t('form.faceDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSaving(true)
    try {
      await Promise.all(tasks)
      toast.success(t('form.faceDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.faceDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSaving(false)
    }
  }, [saving, faceMaskEnabled, minConfidence, tiledMinScore, t])

  return (
    <>
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-user-smile-line size-4 shrink-0 text-text-secondary" />
        {t('form.faceDetection.cardTitle', { ns: 'datasetSettings' })}
      </div>
      <div className={`mt-2 ${cardBase}`}>
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.faceDetection.title', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={faceMaskEnabled}
              onCheckedChange={setFaceMaskEnabled}
            />
            <span className="text-xs text-text-tertiary">
              {t('form.faceDetection.desc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* 检测置信度阈值 */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.faceDetection.confidenceLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-2">
            <Input
              type="number"
              step="0.05"
              min="0.05"
              max="0.95"
              value={minConfidence}
              onChange={e => setMinConfidence(Number(e.target.value))}
              className="h-7 w-24 text-xs"
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.faceDetection.confidenceDesc', { ns: 'datasetSettings' })}
            </span>
          </div>
        </div>

        {/* 分块检测置信度阈值（PDF 大图） */}
        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
              {t('form.faceDetection.tiledConfidenceLabel', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="flex grow items-center gap-2">
            <Input
              type="number"
              step="0.05"
              min="0.05"
              max="0.95"
              value={tiledMinScore}
              onChange={e => setTiledMinScore(Number(e.target.value))}
              className="h-7 w-24 text-xs"
            />
            <span className="text-[11px] text-text-tertiary">
              {t('form.faceDetection.tiledConfidenceDesc', { ns: 'datasetSettings' })}
            </span>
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

export default FaceDetectionSection
