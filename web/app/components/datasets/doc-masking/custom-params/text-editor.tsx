'use client'
import type { FC } from 'react'
import type {
  DocMaskingRegexRuleSetting,
  DocMaskingTextSettings,
} from '@/service/knowledge/doc-masking-tasks'
import type { OllamaDetectionModel, OpenAICompatibleDetectionModel } from '@/service/knowledge/ner'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancelButton,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useEffect, useMemo, useState } from 'react'
import { ACCOUNT_SETTING_TAB } from '@/app/components/header/account-setting/constants'
import { useModalContext } from '@/context/modal-context'
import {
  buildOllamaMode,
  buildOpenAICompatibleMode,
  fetchOllamaDetectionModels,
  fetchOllamaTimeout,
  fetchOpenAICompatibleDetectionModels,
  formatCodePointLabel,
} from '@/service/knowledge/ner'
import {
  DirectoryField,
  EditorCard,
  NumberInput,
} from './fields'

type TextEditorProps = {
  value: DocMaskingTextSettings
  onChange: (next: DocMaskingTextSettings) => void
  disabled?: boolean
}

type EditableRule = DocMaskingRegexRuleSetting & { isNew?: boolean }

const RANER_MODE_PREFIX = 'raner:'
const rowClass = 'flex gap-x-1'
const labelClass = 'flex w-[200px] shrink-0 flex-col justify-start pt-1 system-sm-regular text-text-secondary'

const isSingleChar = (ch: string): boolean => Array.from(ch).length === 1

const newRule = (): EditableRule => ({
  id: `new-${Date.now()}`,
  name: '',
  entity_type: '',
  pattern: '',
  priority: 0,
  enabled: true,
  description: null,
  isNew: true,
})

const TextEditor: FC<TextEditorProps> = ({ value, onChange, disabled }) => {
  const { setShowAccountSettingModal } = useModalContext()
  const [ollamaModels, setOllamaModels] = useState<OllamaDetectionModel[]>([])
  const [openAICompatibleModels, setOpenAICompatibleModels] = useState<OpenAICompatibleDetectionModel[]>([])
  const [openAIModelsLoading, setOpenAIModelsLoading] = useState(true)
  const [timeoutMin, setTimeoutMin] = useState(30)
  const [timeoutMax, setTimeoutMax] = useState(3600)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<EditableRule | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetchOllamaDetectionModels()
      .then((models) => {
        if (!cancelled)
          setOllamaModels(models)
      })
      .catch(() => {})
    fetchOpenAICompatibleDetectionModels()
      .then((models) => {
        if (!cancelled)
          setOpenAICompatibleModels(models)
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled)
          setOpenAIModelsLoading(false)
      })
    fetchOllamaTimeout()
      .then((res) => {
        if (cancelled)
          return
        setTimeoutMin(res.min)
        setTimeoutMax(res.max)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  // Legacy saved values ("2"/"3") map onto the equivalent Ollama model, same as settings page
  const ollamaProvider = ollamaModels[0]?.provider
  const legacyOllamaModelByMode: Record<string, string> = {
    2: 'MemPrivacy-4B-RL',
    3: 'MemPrivacy-1.7B-RL',
  }
  const legacyOllamaModel = legacyOllamaModelByMode[value.pii_mode]
  const selectedRadioValue = value.pii_mode === '1'
    ? `${RANER_MODE_PREFIX}${value.raner_selected}`
    : legacyOllamaModel && ollamaProvider
      ? buildOllamaMode(ollamaProvider, legacyOllamaModel)
      : value.pii_mode

  const handleModeChange = (nextValue: string) => {
    if (nextValue.startsWith(RANER_MODE_PREFIX)) {
      onChange({ ...value, pii_mode: '1', raner_selected: nextValue.slice(RANER_MODE_PREFIX.length) })
      return
    }
    onChange({ ...value, pii_mode: nextValue })
  }

  const patchModelPath = (index: number, path: string) => {
    onChange({
      ...value,
      raner_models: value.raner_models.map((item, i) => (i === index ? { ...item, path } : item)),
    })
  }

  const mergeSingleChar = (key: 'full_char' | 'half_char', raw: string) => {
    const chars = Array.from(raw)
    onChange({ ...value, [key]: chars[chars.length - 1] ?? '' })
  }

  // ---- Sensitive regex rules (same interaction as settings: view table -> edit inline -> save/cancel, delete confirm) ----
  const startEdit = (rule: DocMaskingRegexRuleSetting) => {
    setEditingId(rule.id)
    setEditDraft({ ...rule })
  }

  const startAdd = () => {
    const draft = newRule()
    setEditingId(draft.id)
    setEditDraft(draft)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditDraft(null)
  }

  const saveEdit = () => {
    if (!editDraft)
      return
    if (!editDraft.name || !editDraft.entity_type || !editDraft.pattern) {
      toast.error('名称、实体类型和正则表达式为必填项')
      return
    }
    if (editDraft.isNew) {
      const created: DocMaskingRegexRuleSetting = {
        id: '',
        name: editDraft.name,
        entity_type: editDraft.entity_type,
        pattern: editDraft.pattern,
        priority: editDraft.priority,
        enabled: editDraft.enabled,
        description: editDraft.description || null,
      }
      onChange({ ...value, regex_rules: [...value.regex_rules, created] })
    }
    else {
      onChange({
        ...value,
        regex_rules: value.regex_rules.map(rule => rule.id === editDraft.id
          ? {
              ...rule,
              name: editDraft.name,
              entity_type: editDraft.entity_type,
              pattern: editDraft.pattern,
              priority: editDraft.priority,
              enabled: editDraft.enabled,
              description: editDraft.description,
            }
          : rule),
      })
    }
    cancelEdit()
  }

  const deleteRule = (id: string) => {
    onChange({ ...value, regex_rules: value.regex_rules.filter(rule => rule.id !== id) })
    setDeleteConfirmId(null)
  }

  const updateDraft = <K extends keyof EditableRule>(field: K, fieldValue: EditableRule[K]) => {
    setEditDraft(prev => (prev ? { ...prev, [field]: fieldValue } : prev))
  }

  const displayRules: EditableRule[] = useMemo(() => {
    if (editDraft?.isNew)
      return [...value.regex_rules, editDraft]
    return value.regex_rules
  }, [value.regex_rules, editDraft])

  const deleteTargetRule = value.regex_rules.find(rule => rule.id === deleteConfirmId)
  const timeoutInvalidText = `请输入 ${timeoutMin}~${timeoutMax} 之间的整数秒数`

  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-shield-check-line" title="文本类敏感信息检测模型选择：">
        <div className={rowClass}>
          <div className={labelClass}>检测模式</div>
          <div className="min-w-0 grow">
            <RadioGroup
              value={selectedRadioValue}
              onValueChange={handleModeChange}
              disabled={disabled}
              className="flex w-full flex-col items-start gap-y-3"
            >
              {value.raner_models.map((item, index) => (
                <div key={item.key} className="flex w-full flex-col gap-1">
                  <label className="flex w-full cursor-pointer items-center gap-1.5">
                    <Radio value={`${RANER_MODE_PREFIX}${item.key}`} disabled={disabled} />
                    <span className="text-sm">
                      正则+RANER模型（
                      {item.label}
                      ）
                    </span>
                  </label>
                  <div className="pl-[22px]">
                    <DirectoryField
                      value={item.path}
                      onChange={path => patchModelPath(index, path)}
                      disabled={disabled}
                      pickerTitle="选择模型目录"
                    />
                  </div>
                </div>
              ))}
              {value.raner_models.length > 0 && (
                <span className="pl-[22px] text-xs text-text-tertiary">
                  BERT 架构的位置编码固定为 512
                </span>
              )}

              {ollamaModels.length > 0 && (
                <div className="flex w-full flex-col gap-y-3 border-t border-dashed border-text-quaternary pt-3">
                  <span className="text-xs text-text-tertiary">Ollama 已配置模型</span>
                  {ollamaModels.map((item) => {
                    const modeValue = buildOllamaMode(item.provider, item.model)
                    const isLlm = item.modelType === 'llm'
                    const itemDisabled = disabled || !isLlm
                    return (
                      <label
                        key={modeValue}
                        className={`flex w-full flex-col gap-0.5 ${itemDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Radio value={modeValue} disabled={itemDisabled} />
                          <span className="text-sm">{item.model}</span>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-[22px] text-xs text-text-tertiary">
                          <span className="break-all">
                            API 地址：
                            {item.apiBaseUrl || '-'}
                          </span>
                          {item.contextSize !== null && (
                            <span>
                              模型上下文长度：
                              {item.contextSize}
                            </span>
                          )}
                          {item.maxTokens !== null && (
                            <span>
                              最大 token 上限：
                              {item.maxTokens}
                            </span>
                          )}
                        </div>
                        {!isLlm && (
                          <span className="pl-[22px] text-xs text-text-tertiary">
                            该模型不支持文本检测
                          </span>
                        )}
                      </label>
                    )
                  })}
                </div>
              )}

              {openAICompatibleModels.length > 0 && (
                <div className="mt-1 flex w-full flex-col gap-y-3 border-t border-dashed border-text-quaternary pt-3">
                  <span className="text-xs text-text-tertiary">OpenAI-API-compatible 已配置模型</span>
                  {openAICompatibleModels.map((item) => {
                    const modeValue = buildOpenAICompatibleMode(item.provider, item.model)
                    const itemDisabled = disabled
                    return (
                      <label
                        key={modeValue}
                        className={`flex w-full flex-col gap-0.5 ${itemDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
                      >
                        <div className="flex items-center gap-1.5">
                          <Radio value={modeValue} disabled={itemDisabled} />
                          <span className="text-sm">{item.model}</span>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 pl-[22px] text-xs text-text-tertiary">
                          <span className="break-all">
                            API 地址：
                            {item.apiBaseUrl || '-'}
                          </span>
                          {item.contextSize !== null && (
                            <span>
                              模型上下文长度：
                              {item.contextSize}
                            </span>
                          )}
                          {item.maxTokens !== null && (
                            <span>
                              最大 token 上限：
                              {item.maxTokens}
                            </span>
                          )}
                        </div>
                      </label>
                    )
                  })}
                </div>
              )}

              {!openAIModelsLoading && openAICompatibleModels.length === 0 && (
                <div className="mt-1 flex w-full flex-col gap-y-1 border-t border-divider-subtle pt-3">
                  <span className="text-xs text-text-tertiary">
                    尚未配置 OpenAI-API-compatible 模型，请先在模型供应商中添加 LLM 模型。
                  </span>
                  <button
                    type="button"
                    className="cursor-pointer self-start border-none bg-transparent p-0 text-left text-xs text-text-accent focus-visible:ring-1 focus-visible:ring-components-input-border-active focus-visible:outline-hidden"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      setShowAccountSettingModal({ payload: ACCOUNT_SETTING_TAB.PROVIDER })
                    }}
                  >
                    模型供应商设置页面
                  </button>
                </div>
              )}
            </RadioGroup>
          </div>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-file-text-line" title="文本类脱敏后样式">
        {(['full_char', 'half_char'] as const).map(key => (
          <div key={key} className={`${rowClass} ${key === 'full_char' ? '' : 'mt-4'}`}>
            <div className={labelClass}>
              {key === 'full_char' ? '全角替换符' : '半角替换符'}
            </div>
            <div className="grow">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="text"
                  value={value[key]}
                  disabled={disabled}
                  onChange={e => mergeSingleChar(key, e.target.value)}
                  className="h-7 w-16 text-center font-mono text-xs"
                />
                {isSingleChar(value[key]) && (
                  <span className="font-mono text-[11px] text-text-tertiary">
                    {formatCodePointLabel(value[key])}
                  </span>
                )}
                {isSingleChar(value[key]) && /\s/u.test(value[key]) && (
                  <span className="text-[11px] text-text-tertiary">
                    空格字符，占位时不可见
                  </span>
                )}
                <span className="text-[11px] text-text-tertiary">
                  {key === 'full_char'
                    ? '用于替换中文等全角字符的单个字符，默认全角空格（U+3000），一般替换中文字符。'
                    : '用于替换英文、数字等半角字符的单个字符，默认半角空格（U+0020），一般替换英文字符、数字字符。'}
                </span>
              </div>
              {!isSingleChar(value[key]) && (
                <p className="mt-1 text-[11px] text-text-destructive">请输入单个字符</p>
              )}
            </div>
          </div>
        ))}
        <div className="mt-4 flex gap-x-1">
          <div className={`${labelClass} whitespace-nowrap`}>PDF敏感信息遮盖规则</div>
          <div className="grow">
            <label className="flex cursor-pointer items-start gap-x-2">
              <Checkbox
                checked={value.pdf_blackbox}
                onCheckedChange={checked => onChange({ ...value, pdf_blackbox: !!checked })}
                disabled={disabled}
                aria-label="PDF文件使用黑框填充"
                className="mt-px"
              />
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className="system-sm-regular whitespace-nowrap text-text-secondary">
                  PDF文件使用黑框填充
                </span>
                <span className="text-[11px] leading-5 text-text-tertiary">
                  先按 bbox 标记区域，执行后删除区域内的文本对象再填黑框，规避PDF无字体问题
                </span>
              </span>
            </label>
          </div>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-time-line" title="Ollama 请求超时（秒）">
        <div className={rowClass}>
          <div className="flex w-[200px] shrink-0 flex-col">
            <div className="pt-1 body-xs-regular text-text-tertiary">
              调用 Ollama 模型时的单次请求读超时时间，可设置
              {' '}
              {timeoutMin}
              ~
              {timeoutMax}
              {' '}
              秒。
            </div>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-x-2">
              <NumberInput
                value={value.ollama_timeout}
                onChange={v => onChange({ ...value, ollama_timeout: v })}
                min={timeoutMin}
                max={timeoutMax}
                step={1}
                suffix="秒"
                disabled={disabled}
                className="w-[120px]"
                errorText={timeoutInvalidText}
              />
            </div>
            <div className="mt-1 text-xs leading-5 text-text-tertiary">
              任务内仅保存到自定义参数快照，不会修改已安装的 Ollama 插件配置，也不会改变当前执行任务的请求超时；如需实际生效，请到知识库设置页修改并重启插件服务（plugin_daemon）。
            </div>
          </div>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-file-list-3-line" title="敏感信息正则表达式">
        <div className={rowClass}>
          <div className="flex w-[200px] shrink-0 flex-col">
            <div className="pt-1 body-xs-regular text-text-tertiary">
              系统会使用这些正则规则检测文本中的敏感信息，如身份证号、手机号码等。
            </div>
            <div className="mt-2">
              <button
                type="button"
                onClick={startAdd}
                disabled={disabled || editingId !== null}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                + 添加规则
              </button>
            </div>
          </div>
          <div className="min-w-0 flex-1">
            {displayRules.length === 0
              ? (
                  <div className="py-2 text-xs text-text-tertiary">暂无正则规则</div>
                )
              : (
                  <div className="overflow-x-auto rounded-lg border border-components-panel-border">
                    <table className="w-full table-auto text-left text-sm">
                      <thead className="bg-components-input-bg-normal">
                        <tr>
                          <th className="w-10 px-3 py-1 text-xs font-semibold text-text-primary">优先</th>
                          <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">名称</th>
                          <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">实体类型</th>
                          <th className="px-3 py-1 text-xs font-semibold text-text-primary">正则表达式</th>
                          <th className="w-10 px-3 py-1 text-xs font-semibold text-text-primary">状态</th>
                          <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {displayRules.map((rule) => {
                          const isEditing = editingId === rule.id && !!editDraft
                          const current = isEditing ? editDraft : rule
                          return (
                            <tr
                              key={rule.id || `${rule.name}-${rule.entity_type}`}
                              className="border-t border-divider-subtle hover:bg-components-panel-bg-blur"
                            >
                              <td className="px-3 py-1 text-xs text-text-secondary">
                                {isEditing
                                  ? (
                                      <Input
                                        type="number"
                                        value={current.priority}
                                        onChange={e => updateDraft('priority', Number(e.target.value))}
                                        disabled={disabled}
                                        className="w-16"
                                      />
                                    )
                                  : rule.priority}
                              </td>
                              <td className="px-3 py-1 text-xs text-text-primary">
                                {isEditing
                                  ? (
                                      <Input
                                        value={current.name}
                                        onChange={e => updateDraft('name', e.target.value)}
                                        disabled={disabled}
                                        placeholder="输入规则名称"
                                      />
                                    )
                                  : rule.name}
                              </td>
                              <td className="px-3 py-1 text-xs text-text-primary">
                                {isEditing
                                  ? (
                                      <Input
                                        value={current.entity_type}
                                        onChange={e => updateDraft('entity_type', e.target.value)}
                                        disabled={disabled}
                                        placeholder="输入实体类型"
                                      />
                                    )
                                  : rule.entity_type}
                              </td>
                              <td className="px-3 py-1 font-mono text-xs break-all text-text-tertiary">
                                {isEditing
                                  ? (
                                      <Input
                                        value={current.pattern}
                                        onChange={e => updateDraft('pattern', e.target.value)}
                                        disabled={disabled}
                                        placeholder="输入正则表达式"
                                        className="font-mono"
                                      />
                                    )
                                  : rule.pattern}
                              </td>
                              <td className="px-3 py-1 text-xs">
                                {isEditing
                                  ? (
                                      <Switch
                                        checked={current.enabled}
                                        onCheckedChange={checked => updateDraft('enabled', checked)}
                                        disabled={disabled}
                                      />
                                    )
                                  : rule.enabled
                                    ? <span className="inline-flex items-center text-emerald-600"><i className="i-ri-check-line size-4" /></span>
                                    : <span className="inline-flex items-center text-gray-400"><i className="i-ri-close-line size-4" /></span>}
                              </td>
                              <td className="px-3 py-1 text-xs">
                                {isEditing
                                  ? (
                                      <div className="flex gap-1">
                                        <button
                                          type="button"
                                          onClick={saveEdit}
                                          disabled={disabled}
                                          className="rounded bg-primary-600 px-2 py-1 text-white hover:bg-primary-700 disabled:opacity-50"
                                        >
                                          保存
                                        </button>
                                        <button
                                          type="button"
                                          onClick={cancelEdit}
                                          disabled={disabled}
                                          className="rounded bg-gray-200 px-2 py-1 text-gray-700 hover:bg-gray-300 disabled:opacity-50"
                                        >
                                          取消
                                        </button>
                                      </div>
                                    )
                                  : (
                                      <div className="flex gap-1">
                                        <button
                                          type="button"
                                          onClick={() => startEdit(rule)}
                                          disabled={disabled || editingId !== null}
                                          title="编辑"
                                          className="rounded bg-transparent p-1 text-text-primary hover:bg-gray-100 disabled:opacity-50"
                                        >
                                          <i className="i-ri-edit-line size-4" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setDeleteConfirmId(rule.id)}
                                          disabled={disabled || editingId !== null}
                                          title="删除"
                                          className="rounded bg-transparent p-1 text-text-primary hover:bg-gray-100 disabled:opacity-50"
                                        >
                                          <i className="i-ri-delete-bin-line size-4" />
                                        </button>
                                      </div>
                                    )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
          </div>
        </div>
      </EditorCard>

      <AlertDialog
        open={deleteConfirmId !== null}
        onOpenChange={open => !open && setDeleteConfirmId(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              删除规则
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              确定要删除规则「
              {deleteTargetRule?.name ?? ''}
              」吗？此操作不可恢复。
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>取消</AlertDialogCancelButton>
            <AlertDialogConfirmButton
              onClick={() => {
                if (deleteConfirmId)
                  deleteRule(deleteConfirmId)
              }}
            >
              确定
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default TextEditor
