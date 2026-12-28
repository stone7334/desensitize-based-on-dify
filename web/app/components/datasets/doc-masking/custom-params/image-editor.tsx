'use client'
import type { FC } from 'react'
import type { DocMaskingImageSettings } from '@/service/knowledge/doc-masking-tasks'
import type { OllamaDetectionModel, OpenAICompatibleDetectionModel } from '@/service/knowledge/ner'
import { Button } from '@langgenius/dify-ui/button'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { useEffect, useState } from 'react'
import { ACCOUNT_SETTING_TAB } from '@/app/components/header/account-setting/constants'
import { useModalContext } from '@/context/modal-context'
import {
  buildOllamaMode,
  buildOpenAICompatibleMode,
  fetchOllamaDetectionModels,
  fetchOpenAICompatibleDetectionModels,
  fetchVlPrompt,
} from '@/service/knowledge/ner'
import {
  DirectoryField,
  EditorCard,
  FieldRow,
  NumberInput,
  RadioRow,
  SwitchInput,
} from './fields'

type ImageEditorProps = {
  value: DocMaskingImageSettings
  onChange: (next: DocMaskingImageSettings) => void
  disabled?: boolean
}

const DEFAULT_VL_OPTS = {
  temperature: 0,
  top_p: 0.1,
  seed: 42,
  num_ctx: 8192,
}

const OCR_BATCH_MAX_CHARS_MIN = 100
const OCR_BATCH_MAX_CHARS_MAX = 200000

const rowClass = 'flex gap-x-1'
const labelClass = 'flex w-[200px] shrink-0 flex-col justify-start pt-1 system-sm-regular text-text-secondary'

const ImageEditor: FC<ImageEditorProps> = ({ value, onChange, disabled }) => {
  const { setShowAccountSettingModal } = useModalContext()
  const [ollamaModels, setOllamaModels] = useState<OllamaDetectionModel[]>([])
  const [openAICompatibleModels, setOpenAICompatibleModels] = useState<OpenAICompatibleDetectionModel[]>([])
  const [openAIModelsLoading, setOpenAIModelsLoading] = useState(true)
  const [defaultVlPrompt, setDefaultVlPrompt] = useState('')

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
    fetchVlPrompt()
      .then((res) => {
        if (!cancelled && res.default_content)
          setDefaultVlPrompt(res.default_content)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const patch = (patchValue: Partial<DocMaskingImageSettings>) => {
    onChange({ ...value, ...patchValue })
  }

  const patchVlOpts = (patchValue: Partial<DocMaskingImageSettings['vl_opts']>) => {
    onChange({ ...value, vl_opts: { ...value.vl_opts, ...patchValue } })
  }

  // Legacy engine value "vl" maps onto the matching configured Ollama model, same as settings page
  const legacyVlModel = value.vl_model || 'qwen2-vl-2b-f16'
  const matchedLegacyModel = ollamaModels.find(item => item.model === legacyVlModel
    || item.model.startsWith(`${legacyVlModel}:`)
    || item.model.toLowerCase().includes('qwen2-vl'))
  const selectedEngineValue = value.engine === 'vl' && matchedLegacyModel
    ? buildOllamaMode(matchedLegacyModel.provider, matchedLegacyModel.model)
    : value.engine

  const vlPromptCustomized = !!defaultVlPrompt && value.vl_prompt !== defaultVlPrompt

  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-image-2-line" title="图片检测模型设置">
        <FieldRow
          label="图片敏感信息检测"
          className=""
        >
          <SwitchInput
            checked={value.enabled}
            onChange={checked => patch({ enabled: checked })}
            disabled={disabled}
            label="对文档分段中的图片检测敏感信息（如身份证、手机号、地址等），检测结果会覆盖在图片上并以列表形式展示；检测所用模型由下方「图像检测模型选择」决定"
          />
        </FieldRow>
        <FieldRow label="图片敏感信息遮盖方式">
          <RadioRow
            value={value.mask_mode}
            onChange={maskMode => patch({ mask_mode: maskMode })}
            disabled={disabled || !value.enabled}
            options={[
              {
                value: 'highlight',
                label: '文本框高亮标识',
                description: '保存后，将彩色半透明描边框烧录进独立的新副本文件，与原图、黑框副本互相独立、互不覆盖',
              },
              {
                value: 'blackout',
                label: '黑色方块遮盖',
                description: '保存后，渲染bbox时用实心黑块填充',
              },
            ]}
          />
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-image-line" title="图像检测模型选择">
        <div className={rowClass}>
          <div className={labelClass}>图片检测模型选择</div>
          <div className="min-w-0 grow">
            <RadioGroup
              value={selectedEngineValue}
              onValueChange={engine => patch({ engine })}
              className="flex w-full flex-col items-start gap-y-3"
            >
              {/* OCR model directory (PP-OCRv6-medium, fixed CPU) */}
              <div className="flex w-full flex-col gap-1.5">
                <label className="flex w-full cursor-pointer items-center gap-1.5">
                  <Radio value="ocr" disabled={disabled || !value.enabled} />
                  <span className="text-sm">OCR 模型目录（PP-OCRv6-medium）</span>
                </label>
                <span className="pl-[22px] text-xs leading-5 text-text-tertiary">
                  先用 PP-OCRv6 行级 OCR 读出文字，再走当前文本检测管线（mode 1/2/3）判定敏感信息；bbox 精确到行级字符。PP-OCRv6-medium 模型暂固定使用 CPU 运行。
                </span>
                <DirectoryField
                  className="pl-[22px]"
                  value={value.ocr_model_dir}
                  onChange={ocrModelDir => patch({ ocr_model_dir: ocrModelDir })}
                  disabled={disabled}
                  pickerTitle="选择 OCR 模型目录"
                  restartHint="作用于所有 OCR 场景（图片、扫描版 PDF、视频画面）；修改后需重启 API 服务与 Celery worker 生效"
                />
              </div>

              {ollamaModels.length > 0 && (
                <div className="flex w-full flex-col gap-y-3 border-t border-dashed border-text-quaternary pt-3">
                  <span className="text-xs text-text-tertiary">Ollama 已配置模型</span>
                  {ollamaModels.map((item) => {
                    const modeValue = buildOllamaMode(item.provider, item.model)
                    const isLlm = item.modelType === 'llm'
                    const itemDisabled = disabled || !isLlm || !value.enabled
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
                    const itemDisabled = disabled || !value.enabled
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

      <EditorCard icon="i-ri-settings-3-line" title="VL模型参数设置">
        <div className={rowClass}>
          <div className={labelClass}>VL 模型参数</div>
          <div className="flex grow flex-col gap-3">
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">temperature</label>
              <NumberInput
                value={value.vl_opts.temperature}
                onChange={v => patchVlOpts({ temperature: v })}
                min={0}
                max={2}
                step={0.01}
                disabled={disabled}
                className="w-24"
              />
              <span className="text-[11px] leading-5 text-text-tertiary">0~2，值越低检测结果越稳定，同一张图每次识别一致；值越高输出越随机，可能出现漏检或误判（检测场景推荐 0）</span>
            </div>
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">top_p</label>
              <NumberInput
                value={value.vl_opts.top_p}
                onChange={v => patchVlOpts({ top_p: v })}
                min={0}
                max={1}
                step={0.01}
                disabled={disabled}
                className="w-24"
              />
              <span className="text-[11px] leading-5 text-text-tertiary">0~1，值越低模型越保守，只输出最确定的结果；值越高输出越发散，可能引入非敏感信息（检测场景推荐 0.1）</span>
            </div>
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">seed</label>
              <NumberInput
                value={value.vl_opts.seed}
                onChange={v => patchVlOpts({ seed: v })}
                step={1}
                disabled={disabled}
                className="w-24"
              />
              <span className="text-[11px] leading-5 text-text-tertiary">固定随机种子后，同一张图片每次检测结果完全一致，方便排查和验证</span>
            </div>
            <div className="flex items-center gap-2">
              <label className="w-20 shrink-0 text-xs text-text-secondary">num_ctx</label>
              <NumberInput
                value={value.vl_opts.num_ctx}
                onChange={v => patchVlOpts({ num_ctx: v })}
                min={512}
                step={1}
                disabled={disabled}
                className="w-24"
              />
              <span className="text-[11px] leading-5 text-text-tertiary">可处理的最大上下文 tokens，越大能识别的图片细节越多（如身份证小字），但占显存也更多</span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className="flex w-[200px] shrink-0 flex-col">
            <div className="flex h-7 items-center pt-1 system-sm-regular text-text-secondary">检测提示词</div>
            <div className="mt-1 text-xs leading-4 text-text-tertiary">
              发送给 Qwen2-VL 的检测指令，修改保存后立即生效，无需重启
              <div className="mt-1">
                {vlPromptCustomized ? '已自定义' : '当前使用默认提示词'}
              </div>
            </div>
          </div>
          <div className="grow">
            <Textarea
              aria-label="检测提示词"
              className="h-40 resize-y bg-components-input-bg-hover font-mono text-xs"
              value={value.vl_prompt}
              onValueChange={vlPrompt => patch({ vl_prompt: vlPrompt })}
              disabled={disabled}
            />
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2 border-t border-divider-subtle pt-2">
          <Button
            variant="secondary"
            size="small"
            onClick={() => {
              onChange({
                ...value,
                vl_opts: { ...DEFAULT_VL_OPTS },
                vl_prompt: defaultVlPrompt || value.vl_prompt,
              })
            }}
            disabled={disabled || !defaultVlPrompt}
          >
            恢复默认
          </Button>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-stack-line" title="多个段落合并送检">
        <FieldRow label="多个段落合并送检">
          <SwitchInput
            checked={value.ocr_batch_split}
            onChange={checked => patch({ ocr_batch_split: checked })}
            disabled={disabled || !value.enabled}
            label="开启后将多个 OCR 识别行按单批最大字符数自动合并送检，超出上限时在行边界切批，可显著减少模型调用次数；关闭后每一行单独送检。仅作用于图片 OCR 文字。"
          />
        </FieldRow>
        <FieldRow
          label="单批最大字符数"
          hint="合并送检或段内切分开启时每批送检 OCR 文字的字符上限（100~200000）。建议参考当前模型的上下文长度限制减去敏感信息处理提示词（prompt）实际占用长度后的剩余可用长度进行设置。Python 对字符串取 `len()` 数的是 Unicode 码位（code point）。仅作用于图片 OCR 文字。"
        >
          <NumberInput
            value={value.ocr_batch_max_chars}
            onChange={v => patch({ ocr_batch_max_chars: v })}
            min={OCR_BATCH_MAX_CHARS_MIN}
            max={OCR_BATCH_MAX_CHARS_MAX}
            step={100}
            disabled={disabled || !value.enabled || (!value.ocr_batch_split && !value.ocr_para_split)}
            className="w-24"
          />
        </FieldRow>
        <FieldRow label="段内切分送检">
          <SwitchInput
            checked={value.ocr_para_split}
            onChange={checked => patch({ ocr_para_split: checked })}
            disabled={disabled || !value.enabled}
            label="开启后单行 OCR 文字超过单批最大字符数时，按句号、换行等边界切分为多段分别送检，避免超长文本超出模型上下文导致漏检；落在切分边界上的实体仅记录审计、不打码。仅作用于图片 OCR 文字。"
          />
        </FieldRow>
      </EditorCard>
    </div>
  )
}

export default ImageEditor
