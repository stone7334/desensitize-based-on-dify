'use client'
import type { FC } from 'react'
import type { DocMaskingSettings } from '@/service/knowledge/doc-masking-tasks'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useMemo, useState } from 'react'
import { getDocMaskingGlobalParams } from '@/service/knowledge/doc-masking-tasks'
import { NoticeBanner } from './fields'
import ImageEditor from './image-editor'
import ScopeEditor from './scope-editor'
import { AudioEditor, FaceEditor, VideoEditor, WordPdfEditor, XlsxEditor } from './simple-editors'
import TextEditor from './text-editor'

type CustomParamsDrawerProps = {
  open: boolean
  datasetId: string
  mode: 'create' | 'edit'
  taskId?: string
  initialSettings: DocMaskingSettings | null
  editable: boolean
  loading?: boolean
  saving?: boolean
  frozenAt?: string | null
  source?: 'global' | 'custom'
  onClose: () => void
  onSave: (settings: DocMaskingSettings) => void | Promise<void>
}

const TABS = [
  { key: 'text', label: '文本检测模型设置' },
  { key: 'image', label: '图像检测模型设置' },
  { key: 'scope', label: '模型敏感信息范围' },
  { key: 'xlsx', label: 'Excel 分段' },
  { key: 'word_pdf', label: 'Word/PDF 分段' },
  { key: 'face', label: '人脸检测' },
  { key: 'audio', label: '音频检测模型' },
  { key: 'video', label: '视频模型参数' },
] as const

type TabKey = typeof TABS[number]['key']

const cloneSettings = (settings: DocMaskingSettings): DocMaskingSettings =>
  JSON.parse(JSON.stringify(settings)) as DocMaskingSettings

const CustomParamsDrawerContent: FC<Omit<CustomParamsDrawerProps, 'open'>> = ({
  datasetId,
  mode,
  taskId,
  initialSettings,
  editable,
  loading = false,
  saving = false,
  frozenAt,
  source,
  onClose,
  onSave,
}) => {
  const [settings, setSettings] = useState<DocMaskingSettings | null>(() =>
    initialSettings ? cloneSettings(initialSettings) : null,
  )
  const [activeTab, setActiveTab] = useState<TabKey>('text')
  const [resetting, setResetting] = useState(false)

  const handleResetToGlobal = useCallback(async () => {
    setResetting(true)
    try {
      const res = await getDocMaskingGlobalParams(datasetId)
      setSettings(cloneSettings(res.settings))
      toast.success('已填充为系统当前设置（保存后写入当前任务快照）')
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || '读取系统当前设置失败')
    }
    finally {
      setResetting(false)
    }
  }, [datasetId])

  const isBaseParams = source === 'global'
  const footerTitle = useMemo(() => {
    if (mode === 'create')
      return '自定义任务参数'
    return isBaseParams ? '任务基础参数' : '任务自定义参数'
  }, [mode, isBaseParams])

  const readOnly = !editable
  const isFrozen = !!frozenAt
  const busy = loading || saving || resetting

  return (
    <div className="fixed inset-0 z-[1000] flex justify-end" role="dialog" aria-modal="true" aria-label={footerTitle}>
      {/* 遮罩仅用于聚焦抽屉，不响应点击关闭：只允许右上角 X 或底部“取消”按钮关闭 */}
      <div className="absolute inset-0 bg-black/30" />
      <div className="relative flex h-full w-full max-w-[1360px] flex-col bg-components-panel-bg shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center gap-3 border-b border-divider-subtle px-6 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate title-2xl-semi-bold text-text-primary">{footerTitle}</h2>
              {source === 'custom' && (
                <span className="rounded-md bg-state-base-hover px-1.5 py-0.5 text-xs font-medium text-text-accent">
                  自定义参数
                </span>
              )}
              {source === 'global' && (
                <span className="rounded-md bg-components-input-bg-normal px-1.5 py-0.5 text-xs font-medium text-text-tertiary">
                  基础参数
                </span>
              )}
              {isFrozen && (
                <span className="rounded-md bg-util-colors-orange-orange-500/10 px-1.5 py-0.5 text-xs font-medium text-util-colors-orange-orange-700">
                  已冻结（只读）
                </span>
              )}
            </div>
            <div className="mt-1 text-xs text-text-tertiary">
              {isBaseParams
                ? '覆盖设置页 Tab 2–9 的全部参数；基础参数任务在首次开始执行时读取系统当前设置生成快照并冻结，重跑沿用该快照，不影响其他任务与系统全局设置。'
                : '覆盖设置页 Tab 2–9 的全部参数；每个任务仅保存一份快照，首次开始执行时冻结，重跑沿用该快照，不影响其他任务与系统全局设置。'}
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭"
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-text-tertiary hover:bg-state-base-hover hover:text-text-secondary"
            onClick={() => {
              if (!saving)
                onClose()
            }}
          >
            <span className="i-ri-close-line size-4" aria-hidden="true" />
          </button>
        </div>

        {/* Notices */}
        <div className="shrink-0 space-y-2 px-6 pt-3">
          {readOnly && (
            <NoticeBanner tone="warning">
              {isFrozen
                ? (isBaseParams
                    ? '任务已开始执行，基础参数已在首次执行时按系统设置生成快照并冻结，当前为只读查看；重跑将继续沿用该快照。'
                    : '任务已开始执行，自定义参数已冻结，当前为只读查看；重跑将继续沿用该快照。')
                : '当前任务尚未开始执行，尚未生成任务级参数快照；以下为系统当前设置，首次开始执行时将自动保存快照并冻结。'}
              {!!taskId && (
                <span className="ml-1">
                  任务 ID：
                  {taskId}
                </span>
              )}
            </NoticeBanner>
          )}
          <NoticeBanner>
            模型目录/路径修改已写入任务快照；若 Worker 已加载同一模型缓存，路径切换可能延迟生效（重启 Worker 可立即生效）。模型供应商凭证使用系统全局配置，不随任务快照保存。
          </NoticeBanner>
        </div>

        {/* Tabs：沿用设置页的 Tab 栏样式 */}
        <div className="flex shrink-0 gap-0 overflow-x-auto border-b border-divider-subtle px-6 pt-1">
          {TABS.map(tab => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className={cn(
                'flex h-9 shrink-0 cursor-pointer items-center rounded-t-lg border-[0.5px] px-4 text-[13px] leading-[18px] font-medium whitespace-nowrap',
                activeTab === tab.key
                  ? 'border-components-main-nav-nav-button-border bg-[rgb(200_206_218_/_0.55)] font-semibold text-text-primary shadow-xs'
                  : 'border-transparent bg-[rgb(248_249_251)] text-text-tertiary hover:bg-state-base-hover',
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-components-panel-bg px-16 pt-4 pb-8">
          {busy && !settings
            ? (
                <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                  正在加载参数...
                </div>
              )
            : !settings
                ? (
                    <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                      暂无参数数据
                    </div>
                  )
                : (
                    <fieldset disabled={readOnly || saving || resetting} className="m-0 min-w-0 border-0 p-0">
                      {activeTab === 'text' && (
                        <TextEditor
                          value={settings.text}
                          onChange={text => setSettings({ ...settings, text })}
                          disabled={readOnly}
                        />
                      )}
                      {activeTab === 'image' && (
                        <ImageEditor
                          value={settings.image}
                          onChange={image => setSettings({ ...settings, image })}
                          disabled={readOnly}
                        />
                      )}
                      {activeTab === 'scope' && (
                        <ScopeEditor
                          value={settings.scope}
                          onChange={scope => setSettings({ ...settings, scope })}
                          disabled={readOnly}
                          datasetId={datasetId}
                          taskId={taskId}
                        />
                      )}
                      {activeTab === 'xlsx' && (
                        <XlsxEditor
                          value={settings.xlsx}
                          onChange={xlsx => setSettings({ ...settings, xlsx })}
                          disabled={readOnly}
                        />
                      )}
                      {activeTab === 'word_pdf' && (
                        <WordPdfEditor
                          value={settings.word_pdf}
                          onChange={word_pdf => setSettings({ ...settings, word_pdf })}
                          disabled={readOnly}
                        />
                      )}
                      {activeTab === 'face' && (
                        <FaceEditor
                          value={settings.face}
                          onChange={face => setSettings({ ...settings, face })}
                          disabled={readOnly}
                        />
                      )}
                      {activeTab === 'audio' && (
                        <AudioEditor
                          value={settings.audio}
                          onChange={audio => setSettings({ ...settings, audio })}
                          disabled={readOnly}
                        />
                      )}
                      {activeTab === 'video' && (
                        <VideoEditor
                          value={settings.video}
                          onChange={video => setSettings({ ...settings, video })}
                          disabled={readOnly}
                        />
                      )}
                    </fieldset>
                  )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-divider-subtle px-6 py-3">
          <div>
            {!readOnly && (
              <Button
                variant="secondary"
                size="small"
                onClick={handleResetToGlobal}
                loading={resetting}
                disabled={saving || loading}
              >
                恢复为系统当前设置
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              取消
            </Button>
            {!readOnly && (
              <Button
                variant="primary"
                loading={saving}
                disabled={!settings || loading || resetting}
                onClick={() => {
                  if (settings)
                    void onSave(settings)
                }}
              >
                {mode === 'create' ? '保存并创建任务' : '保存参数'}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

const CustomParamsDrawer: FC<CustomParamsDrawerProps> = (props) => {
  if (!props.open)
    return null
  return (
    <CustomParamsDrawerContent
      key={props.initialSettings ? 'ready' : 'loading'}
      {...props}
    />
  )
}

export default CustomParamsDrawer
