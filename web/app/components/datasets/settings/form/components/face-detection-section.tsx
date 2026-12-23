'use client'

import type { DirectoryEntry } from '@/service/knowledge/ner'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import {
  browseDirectories,
  fetchCodeDictionary,
  fetchFaceModelConfig,
  savePiIDetectionMode,
} from '@/service/knowledge/ner'

const rowClass = 'flex gap-x-1'
const cardBase = 'rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'

const FACE_MASK_CODE_TYPE = 'imgfacemask'
const FACE_CONFIDENCE_CODE_TYPE = 'imgfaceconf'
const FACE_TILED_CONFIDENCE_CODE_TYPE = 'imgfacetiledconf'
const FACE_MODEL_DIR_CODE_TYPE = 'imgfacemodeldir'
const DEFAULT_MIN_CONFIDENCE = 0.3
const DEFAULT_TILED_MIN_SCORE = 0.6

type DirectoryPickerState = {
  current: string
  parent: string | null
  directories: DirectoryEntry[]
  loading: boolean
  error: string
}

const FaceDetectionSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()

  const [faceMaskEnabled, setFaceMaskEnabled] = useState(false)
  const [minConfidence, setMinConfidence] = useState(DEFAULT_MIN_CONFIDENCE)
  const [tiledMinScore, setTiledMinScore] = useState(DEFAULT_TILED_MIN_SCORE)
  const [modelDir, setModelDir] = useState('')
  const [modelDirExists, setModelDirExists] = useState(true)
  const [dirPicker, setDirPicker] = useState<DirectoryPickerState | null>(null)
  const [savingModel, setSavingModel] = useState(false)
  const savedRef = useRef<{ enabled: boolean, confidence: number, tiledScore: number, modelDir: string } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    Promise.all([
      fetchCodeDictionary(FACE_MASK_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(FACE_CONFIDENCE_CODE_TYPE).catch(() => null),
      fetchCodeDictionary(FACE_TILED_CONFIDENCE_CODE_TYPE).catch(() => null),
      fetchFaceModelConfig().catch(() => null),
    ]).then(([maskEntry, confEntry, tiledEntry, faceModelConfig]) => {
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
      const nextModelDir = (faceModelConfig?.model_dir || '').trim()
      setModelDir(nextModelDir)
      setModelDirExists(faceModelConfig?.exists ?? true)
      savedRef.current = { enabled, confidence, tiledScore, modelDir: nextModelDir }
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

  // ---- Save face model directory ----
  const handleSaveModel = useCallback(async () => {
    if (savingModel || savedRef.current === null)
      return

    const saved = savedRef.current
    if (!modelDir || modelDir === saved.modelDir) {
      toast.success(t('form.faceDetection.saveSuccess', { ns: 'datasetSettings' }))
      return
    }

    setSavingModel(true)
    try {
      await savePiIDetectionMode({
        code_type: FACE_MODEL_DIR_CODE_TYPE,
        code_name: modelDir,
      })
      saved.modelDir = modelDir
      toast.success(t('form.faceDetection.saveSuccess', { ns: 'datasetSettings' }))
    }
    catch {
      toast.error(t('form.faceDetection.saveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingModel(false)
    }
  }, [savingModel, modelDir, t])

  // ---- Face model directory picker ----
  const loadDir = useCallback((path: string) => {
    setDirPicker(prev => prev
      ? { ...prev, loading: true, error: '' }
      : { current: path, parent: null, directories: [], loading: true, error: '' })
    browseDirectories(path)
      .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
      .catch((e) => {
        setDirPicker(prev => prev
          ? { ...prev, loading: false, error: (e as Error).message || t('form.faceDetection.modelRoot.pickerError', { ns: 'datasetSettings' }) }
          : prev)
      })
  }, [t])

  const openDirPicker = useCallback(() => {
    setDirPicker({ current: modelDir, parent: null, directories: [], loading: true, error: '' })
    browseDirectories(modelDir)
      .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
      .catch(() => {
        // Configured directory may not exist yet — fall back to the drive list.
        browseDirectories('')
          .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
          .catch((e) => {
            setDirPicker(prev => prev
              ? { ...prev, loading: false, error: (e as Error).message || t('form.faceDetection.modelRoot.pickerError', { ns: 'datasetSettings' }) }
              : prev)
          })
      })
  }, [modelDir, t])

  const handleChooseDir = useCallback(() => {
    if (!dirPicker || !dirPicker.current)
      return
    setModelDir(dirPicker.current)
    setModelDirExists(true)
    setDirPicker(null)
  }, [dirPicker])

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
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('face.save_settings', e))
                handleSave()
            }}
            loading={saving}
          >
            {saving ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>

      {/* ====== 人像检测模型选择 ====== */}
      <div className="mt-4 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-user-smile-line size-4 shrink-0 text-text-secondary" />
        {t('form.faceDetection.modelCard.title', { ns: 'datasetSettings' })}
      </div>
      <div className={`mt-2 ${cardBase}`}>
        <div className={rowClass}>
          <div className="flex w-[180px] shrink-0 flex-col">
            <div className="flex min-h-7 items-center py-1 system-sm-regular text-text-secondary">
              {t('form.faceDetection.modelSelect.label', { ns: 'datasetSettings' })}
            </div>
          </div>
          <div className="grow">
            <RadioGroup value="local" onValueChange={() => {}} className="flex w-full flex-col gap-y-3">
              <div className="flex w-full flex-col gap-1.5">
                <label className={`flex w-full items-center gap-1.5 ${faceMaskEnabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
                  <Radio value="local" disabled={!faceMaskEnabled} />
                  <span className="text-sm">{t('form.faceDetection.modelSelect.optionTitle', { ns: 'datasetSettings' })}</span>
                </label>
                <span className="pl-[22px] text-xs text-text-tertiary">
                  {t('form.faceDetection.modelSelect.optionDesc', { ns: 'datasetSettings' })}
                </span>
                <div className="flex flex-col gap-1 pl-[22px]">
                  <div className="flex items-center gap-2">
                    <Input
                      value={modelDir}
                      title={modelDir}
                      onChange={(e) => {
                        setModelDir(e.target.value)
                        setModelDirExists(true)
                      }}
                      className="grow font-mono text-xs"
                    />
                    {!modelDirExists && (
                      <span className="shrink-0 text-xs text-text-warning">
                        {t('form.faceDetection.modelRoot.dirMissing', { ns: 'datasetSettings' })}
                      </span>
                    )}
                    <button
                      type="button"
                      title={t('form.faceDetection.modelRoot.selectDirectory', { ns: 'datasetSettings' })}
                      onClick={openDirPicker}
                      className="h-8 w-8 shrink-0 rounded-md border-[0.5px] border-divider-deep bg-components-panel-bg text-sm text-text-secondary hover:bg-state-base-hover"
                    >
                      …
                    </button>
                  </div>
                  <div className="text-xs text-text-tertiary">
                    {t('form.faceDetection.modelRoot.restartHint', { ns: 'datasetSettings' })}
                  </div>
                </div>
              </div>
            </RadioGroup>
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('face.save_model', e))
                handleSaveModel()
            }}
            loading={savingModel}
          >
            {savingModel ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>

      <Dialog
        open={!!dirPicker}
        onOpenChange={(open) => {
          if (!open)
            setDirPicker(null)
        }}
      >
        <DialogContent
          showCloseIcon
          onClose={() => setDirPicker(null)}
          className="w-[640px] rounded-xl border border-components-panel-border bg-components-panel-bg"
        >
          <DialogTitle className="border-b border-components-panel-border px-5 py-3 text-base font-semibold text-text-primary">
            {t('form.faceDetection.modelRoot.pickerTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          <div className="px-5 py-4">
            <div className="flex items-center gap-x-2">
              <button
                type="button"
                disabled={!dirPicker?.parent}
                onClick={() => dirPicker && dirPicker.parent && loadDir(dirPicker.parent)}
                className="shrink-0 rounded-md border-[0.5px] border-divider-deep px-2 py-1 text-xs text-text-secondary hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('form.faceDetection.modelRoot.pickerUp', { ns: 'datasetSettings' })}
              </button>
              <span
                className="truncate font-mono text-xs text-text-tertiary"
                title={dirPicker?.current || ''}
              >
                {dirPicker?.current || t('form.faceDetection.modelRoot.pickerDrives', { ns: 'datasetSettings' })}
              </span>
            </div>
            <div className="mt-2 h-[320px] overflow-y-auto rounded-lg border border-divider-deep">
              {dirPicker?.loading && (
                <div className="p-4 text-xs text-text-tertiary">
                  {t('form.faceDetection.modelRoot.pickerLoading', { ns: 'datasetSettings' })}
                </div>
              )}
              {!dirPicker?.loading && dirPicker?.error && (
                <div className="p-4 text-xs text-text-warning">{dirPicker.error}</div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.length === 0 && (
                <div className="p-4 text-xs text-text-tertiary">
                  {t('form.faceDetection.modelRoot.pickerEmpty', { ns: 'datasetSettings' })}
                </div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.map(entry => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => loadDir(entry.path)}
                  className="flex w-full items-center gap-x-2 border-b border-divider-subtle px-3 py-2 text-left text-xs text-text-secondary last:border-b-0 hover:bg-state-base-hover"
                >
                  <i className="i-ri-folder-line size-4 shrink-0 text-text-tertiary" />
                  <span className="truncate">{entry.name}</span>
                </button>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-x-2">
              <button
                type="button"
                onClick={() => setDirPicker(null)}
                className="rounded-md border-[0.5px] border-divider-deep px-3 py-1 text-xs text-text-secondary hover:bg-state-base-hover"
              >
                {t('form.faceDetection.modelRoot.pickerCancel', { ns: 'datasetSettings' })}
              </button>
              <button
                type="button"
                disabled={!dirPicker?.current || dirPicker?.loading}
                onClick={handleChooseDir}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                {t('form.faceDetection.modelRoot.pickerChoose', { ns: 'datasetSettings' })}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

export default FaceDetectionSection
