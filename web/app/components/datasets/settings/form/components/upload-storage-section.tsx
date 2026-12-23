'use client'

import type { AllowedExtensionGates, UploadLimits } from '@/service/knowledge/file-manager'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { Input } from '@langgenius/dify-ui/input'
import { toast } from '@langgenius/dify-ui/toast'
// eslint-disable-next-line no-restricted-imports -- 沿用现有 next/navigation 导入路径
import { useParams } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import { fetchAllowedExtensions, fetchLimits, updateAllowedExtensions, updateLimits } from '@/service/knowledge/file-manager'

const rowClass = 'flex gap-x-1'
const cardBase = 'rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-1.5 shadow-xs'

// Group keys match PROCESSABLE_EXTENSION_GROUPS on the backend.
const GROUP_LABELS: Record<string, string> = {
  document: '文档',
  image: '图片',
  audio: '音频',
  video: '视频',
}

// 这些后缀暂不支持脱敏 / 检测，checkbox 固定为禁用且不可勾选。
const DISABLED_EXTS = new Set([
  'ts',
  'flv',
  'webm',
  'm4v',
  'flac',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'amr',
  'webp',
])

// The five code_dictionary.uploadcfg rows managed by this tab.  Default
// values match the migration seed — used only when the backend hasn't
// been migrated yet or the GET fails.
const DEFAULT_LIMITS: UploadLimits = {
  DOC_SIZE: 10,
  VIDEO_SIZE: 100,
  AUDIO_SIZE: 50,
  USER_QUOTA: 5120,
  CHUNK_THRESHOLD: 16,
}

type LimitField = {
  key: keyof UploadLimits
  label: string
  desc: string
  unit: string
  min: number
  max: number
}

const FIELDS: LimitField[] = [
  {
    key: 'DOC_SIZE',
    label: '文档大小上限',
    desc: '单个文档（pdf/docx/txt 等）的最大尺寸，超过将被拒绝上传',
    unit: 'MB',
    min: 1,
    max: 1024,
  },
  {
    key: 'VIDEO_SIZE',
    label: '视频大小上限',
    desc: '单个视频文件的最大尺寸',
    unit: 'MB',
    min: 1,
    max: 10240,
  },
  {
    key: 'AUDIO_SIZE',
    label: '音频大小上限',
    desc: '单个音频文件的最大尺寸',
    unit: 'MB',
    min: 1,
    max: 5120,
  },
  {
    key: 'USER_QUOTA',
    label: '单用户总配额',
    desc: '同一用户在当前数据集下所有已上传文件的总大小上限，达到后拒绝新上传',
    unit: 'MB',
    min: 1,
    max: 1024 * 1024,
  },
  {
    key: 'CHUNK_THRESHOLD',
    label: '分片阈值',
    desc: '超过此大小的文件走分片上传（支持断点续传），否则一次性直传',
    unit: 'MB',
    min: 1,
    max: 1024,
  },
]

/**
 * 存储管理参数 tab — edits the five code_dictionary.uploadcfg rows via
 * the dedicated /file-manager/limits endpoint.  The values gate every
 * upload path (direct + chunked) on the backend; this tab is the only
 * runtime-tunable surface for them.
 */
const UploadStorageSection = () => {
  // eslint-disable-next-line unused-imports/no-unused-vars -- 保留翻译函数以备后续文案国际化
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()
  const params = useParams()
  const datasetId = String(params?.datasetId ?? '')

  const [limits, setLimits] = useState<UploadLimits>({ ...DEFAULT_LIMITS })
  const savedRef = useRef<UploadLimits | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  // 可处理文件类型 — grouped checkbox state.  `groups` is the master option
  // list from the backend; `checkedExts` is the stored intent being edited;
  // `gates` mirrors runtime capability so missing-dependency hints can show.
  const [groups, setGroups] = useState<Record<string, string[]>>({})
  const [checkedExts, setCheckedExts] = useState<Set<string>>(new Set())
  const savedExtsRef = useRef<Set<string> | null>(null)
  const [gates, setGates] = useState<AllowedExtensionGates>({ ffmpeg: true, libreoffice: true, audio_model: true })

  useEffect(() => {
    if (!datasetId)
      return
    // eslint-disable-next-line react/set-state-in-effect -- datasetId 变化时需要重置加载态
    setLoading(true)
    Promise.all([
      fetchLimits(datasetId),
      fetchAllowedExtensions(datasetId).catch(() => null),
    ])
      .then(([values, extRes]) => {
        const next: UploadLimits = { ...DEFAULT_LIMITS, ...values }
        setLimits(next)
        savedRef.current = { ...next }
        if (extRes) {
          setGroups(extRes.groups)
          const enabled = new Set(extRes.allowed.filter(ext => !DISABLED_EXTS.has(ext)))
          setCheckedExts(enabled)
          savedExtsRef.current = new Set(enabled)
          if (extRes.gates)
            setGates(extRes.gates)
        }
      })
      .catch(() => {
        toast.error('加载存储管理参数失败，已使用默认值')
        savedRef.current = { ...DEFAULT_LIMITS }
      })
      .finally(() => setLoading(false))
  }, [datasetId])

  const toggleExt = useCallback((ext: string, checked: boolean) => {
    if (DISABLED_EXTS.has(ext))
      return
    setCheckedExts((prev) => {
      const next = new Set(prev)
      if (checked)
        next.add(ext)
      else
        next.delete(ext)
      return next
    })
  }, [])

  const toggleGroup = useCallback((exts: string[], checked: boolean) => {
    setCheckedExts((prev) => {
      const next = new Set(prev)
      for (const ext of exts) {
        if (DISABLED_EXTS.has(ext))
          continue
        if (checked)
          next.add(ext)
        else
          next.delete(ext)
      }
      return next
    })
  }, [])

  const handleSave = useCallback(async () => {
    if (saving || !datasetId || savedRef.current === null)
      return
    const saved = savedRef.current
    const updates: Partial<UploadLimits> = {}
    for (const f of FIELDS) {
      if (limits[f.key] !== saved[f.key])
        updates[f.key] = limits[f.key]
    }
    const savedExts = savedExtsRef.current
    const extsChanged = savedExts !== null
      && (checkedExts.size !== savedExts.size || [...checkedExts].some(e => !savedExts.has(e)))
    if (Object.keys(updates).length === 0 && !extsChanged) {
      toast.success('存储管理参数已保存')
      return
    }
    setSaving(true)
    try {
      if (Object.keys(updates).length > 0) {
        const next = await updateLimits(datasetId, updates)
        setLimits({ ...DEFAULT_LIMITS, ...next })
        savedRef.current = { ...DEFAULT_LIMITS, ...next }
      }
      if (extsChanged) {
        const fresh = await updateAllowedExtensions(datasetId, [...checkedExts])
        const enabled = new Set(fresh.allowed.filter(ext => !DISABLED_EXTS.has(ext)))
        setCheckedExts(enabled)
        savedExtsRef.current = new Set(enabled)
        if (fresh.gates)
          setGates(fresh.gates)
      }
      toast.success('存储管理参数已保存')
    }
    catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败')
    }
    finally {
      setSaving(false)
    }
  }, [saving, datasetId, limits, checkedExts])

  return (
    <>
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-database-2-line size-4 shrink-0 text-text-secondary" />
        存储管理参数
      </div>
      <div className={`mt-2 ${cardBase}`}>
        {FIELDS.map((field, idx) => (
          <div key={field.key} className={`${rowClass} ${idx === 0 ? '' : 'mt-4'}`}>
            <div className="flex w-[180px] shrink-0 flex-col">
              <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
                {field.label}
              </div>
            </div>
            <div className="flex grow items-center gap-2">
              <Input
                type="number"
                step="1"
                min={field.min}
                max={field.max}
                disabled={loading}
                value={limits[field.key]}
                onChange={(e) => {
                  const raw = Number(e.target.value)
                  const clamped = Number.isFinite(raw)
                    ? Math.max(field.min, Math.min(field.max, Math.round(raw)))
                    : DEFAULT_LIMITS[field.key]
                  setLimits(l => ({ ...l, [field.key]: clamped }))
                }}
                className="h-7 w-28 text-xs"
              />
              <span className="text-[11px] text-text-tertiary">{field.unit}</span>
              <span className="text-[11px] text-text-tertiary">{field.desc}</span>
            </div>
          </div>
        ))}

        {/* 可处理文件类型 — 勾选的后缀才允许上传（直传 + 分片都校验） */}
        {Object.keys(groups).length > 0 && (
          <div className={`${rowClass} mt-4`}>
            <div className="flex w-[180px] shrink-0 flex-col">
              <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">
                可处理文件类型
              </div>
            </div>
            <div className="grow pb-1">
              <div className="text-[11px] text-text-tertiary">
                勾选的后缀才允许上传；未勾选类型在直传和分片上传时都会被拒绝
              </div>
              <div className="space-y-2">
                {Object.entries(groups).map(([groupKey, exts]) => {
                  const selectableExts = exts.filter(ext => !DISABLED_EXTS.has(ext))
                  const allChecked = selectableExts.every(e => checkedExts.has(e))
                  const someChecked = selectableExts.some(e => checkedExts.has(e))
                  return (
                    <div key={groupKey} className="flex items-start gap-x-3">
                      <label className="flex h-6 w-14 shrink-0 cursor-pointer items-center gap-x-1.5">
                        <Checkbox
                          className="shrink-0"
                          checked={allChecked}
                          onCheckedChange={checked => toggleGroup(selectableExts, checked as boolean)}
                          disabled={loading}
                          aria-label={GROUP_LABELS[groupKey] ?? groupKey}
                        />
                        <span className={`text-xs ${someChecked ? 'text-text-secondary' : 'text-text-tertiary'}`}>
                          {GROUP_LABELS[groupKey] ?? groupKey}
                        </span>
                      </label>
                      <div className="flex flex-wrap gap-x-3 gap-y-1">
                        {exts.map(ext => (
                          <label key={ext} className={`flex h-6 items-center gap-x-1 ${DISABLED_EXTS.has(ext) ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
                            <Checkbox
                              className="shrink-0"
                              checked={!DISABLED_EXTS.has(ext) && checkedExts.has(ext)}
                              onCheckedChange={checked => toggleExt(ext, checked as boolean)}
                              disabled={loading || DISABLED_EXTS.has(ext)}
                              aria-label={ext}
                            />
                            <span className={`font-mono text-[11px] text-text-tertiary ${DISABLED_EXTS.has(ext) ? 'opacity-40' : ''}`}>
                              .
                              {ext}
                            </span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )
                })}
                {(!gates.audio_model || !gates.ffmpeg || !gates.libreoffice) && (
                  <div className="space-y-1 pt-1 text-[11px] text-text-warning-secondary">
                    {!gates.audio_model && <div>音频 / 视频检测依赖未就绪：请先在「音频检测模型」中开启开关、部署 SenseVoiceSmall 模型并安装 ffmpeg，勾选后上传仍会被拒绝。</div>}
                    {!gates.ffmpeg && <div>未检测到 ffmpeg：音频 / 视频文件勾选后上传仍会被拒绝。</div>}
                    {!gates.libreoffice && <div>未检测到 LibreOffice：.doc / .xls 勾选后上传仍会被拒绝（可配置 DOC_CONVERT_SOFFICE_PATH 指向 soffice）。</div>}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-1.5">
          <Button
            variant="primary"
            size="small"
            onClick={(e) => {
              if (guardButton('storage.save', e))
                handleSave()
            }}
            loading={saving}
            disabled={loading}
          >
            {saving ? '保存中...' : '保存'}
          </Button>
        </div>
      </div>
    </>
  )
}

export default UploadStorageSection
