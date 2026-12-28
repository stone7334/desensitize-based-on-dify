'use client'
import type { FC, ReactNode } from 'react'
import type {
  DocMaskingAudioSettings,
  DocMaskingFaceSettings,
  DocMaskingVideoSettings,
  DocMaskingWordPdfSettings,
  DocMaskingXlsxSettings,
} from '@/service/knowledge/doc-masking-tasks'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Slider } from '@langgenius/dify-ui/slider'
import { Switch } from '@langgenius/dify-ui/switch'
import {
  DirectoryField,
  EditorCard,
  FieldRow,
  NumberInput,
  RadioRow,
  TextInput,
} from './fields'

type EditorProps<T> = {
  value: T
  onChange: (next: T) => void
  disabled?: boolean
}

const rowClass = 'flex gap-x-1'
const labelClass = 'flex w-[200px] shrink-0 flex-col justify-start pt-1 system-sm-regular text-text-secondary'

const InlineDesc: FC<{ children: ReactNode }> = ({ children }) => (
  <span className="text-[11px] leading-5 text-text-tertiary">{children}</span>
)

const SwitchLabelRow: FC<{
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  desc?: string
}> = ({ checked, onChange, disabled, desc }) => (
  <div className="flex items-center gap-2">
    <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} />
    {!!desc && <InlineDesc>{desc}</InlineDesc>}
  </div>
)

export const XlsxEditor: FC<EditorProps<DocMaskingXlsxSettings>> = ({ value, onChange, disabled }) => {
  const patch = (patchValue: Partial<DocMaskingXlsxSettings>) => onChange({ ...value, ...patchValue })
  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-dashboard-line" title="行数渲染上限">
        <FieldRow
          label="行数渲染上限"
          hint={(
            <>
              取值范围 100~50000，默认 5000。对比预览页中每个工作表在浏览器内最多渲染的行数，用于控制大文件的渲染性能。该参数仅影响对比页的显示，不影响后端脱敏——后端始终处理全部行、全部单元格；超出上限的行仍会正常脱敏，只是不在对比页中展示。
            </>
          )}
        >
          <NumberInput
            value={value.row_render_limit}
            onChange={v => patch({ row_render_limit: v })}
            min={100}
            max={50000}
            step={100}
            disabled={disabled}
            className="w-32"
            errorText="请输入 100~50000 之间的整数"
          />
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-table-line" title="行级分段参数">
        <FieldRow label="表头行数" hint="跳过工作表开头 N 行不送入检测。多级表头填实际层数。">
          <NumberInput
            value={value.header_rows}
            onChange={v => patch({ header_rows: v })}
            min={0}
            max={20}
            disabled={disabled}
            className="w-28"
          />
        </FieldRow>
        <FieldRow
          label="多级表头处理"
          hint="表头行数大于 1 时如何把多行表头折叠成一个列名；数据单元格会以「列名 + 分隔符 + 值」的形式拼接送检，帮助检测器理解上下文。"
        >
          <RadioRow
            value={value.multilevel_header}
            onChange={v => patch({ multilevel_header: v })}
            disabled={disabled}
            options={[
              { value: 'join', label: '拼接成列名（如 基本信息-姓名）' },
              { value: 'last', label: '取最末表头行' },
              { value: 'first', label: '取首行表头' },
            ]}
          />
        </FieldRow>
        <FieldRow
          label="列名缺失补占位"
        >
          <SwitchLabelRow
            checked={value.col_name_placeholder}
            onChange={checked => patch({ col_name_placeholder: checked })}
            disabled={disabled}
            desc="某列在表头行没有文本时，用「列1」「列2」等占位符参与拼接；关闭后该列不加前缀。"
          />
        </FieldRow>
        <FieldRow label="合并单元格处理">
          <RadioRow
            value={value.merged_cell}
            onChange={v => patch({ merged_cell: v })}
            disabled={disabled}
            options={[
              { value: 'top_left', label: '仅左上角值（openpyxl 默认语义）' },
              { value: 'all', label: '整片合并区都参与' },
            ]}
          />
        </FieldRow>
        <FieldRow
          label="送检文本拼接分隔符"
          hint="同一行多个字符串单元格拼接到检测器时的分隔符。默认换行，可改为 tab 或其他字符。"
        >
          <TextInput
            value={value.delimiter}
            onChange={delimiter => patch({ delimiter })}
            disabled={disabled}
            className="h-7 w-40 font-mono text-xs"
          />
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-cell" title="格级兜底参数（暂不用）">
        <FieldRow label="启用格级兜底">
          <SwitchLabelRow
            checked={value.cell_fallback_enable}
            onChange={checked => patch({ cell_fallback_enable: checked })}
            disabled={disabled}
          />
        </FieldRow>
        <FieldRow label="仅处理文本型单元格">
          <SwitchLabelRow
            checked={value.text_only}
            onChange={checked => patch({ text_only: checked })}
            disabled={disabled}
            desc="跳过数字、日期、布尔等非字符串单元格；关闭后会用 str() 转非字符串值后送检。"
          />
        </FieldRow>
        <FieldRow label="跳过空白 / 空格单元格">
          <SwitchLabelRow
            checked={value.skip_blank}
            onChange={checked => patch({ skip_blank: checked })}
            disabled={disabled}
          />
        </FieldRow>
        <FieldRow label="跳过公式结果为数字的单元格">
          <SwitchLabelRow
            checked={value.skip_formula_number}
            onChange={checked => patch({ skip_formula_number: checked })}
            disabled={disabled}
            desc="公式单元格（如 =SUM(A1:A3)）的计算结果如果是数字则跳过送检；避免模型误把数字当 PII 处理。"
          />
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-output-line" title="脱敏回填与输出">
        <FieldRow label="遮盖字符规则来源">
          <RadioRow
            value={value.mask_rule_source}
            onChange={v => patch({ mask_rule_source: v })}
            disabled={disabled}
            options={[
              { value: 'reuse', label: '复用类型配置中的 mask_char_rule' },
              { value: 'full_stellar', label: '全遮盖（忽略类型配置规则）' },
            ]}
          />
        </FieldRow>
        <FieldRow label="公式单元格处理">
          <RadioRow
            value={value.formula_cell}
            onChange={v => patch({ formula_cell: v })}
            disabled={disabled}
            options={[
              { value: 'to_stellar', label: '改为星号文本（公式丢失）' },
              { value: 'keep_formula', label: '保留公式，仅遮盖参数文本' },
              { value: 'skip', label: '跳过公式单元格不脱敏' },
            ]}
          />
        </FieldRow>
        <FieldRow label="多行合并送检">
          <SwitchLabelRow
            checked={value.batch_split}
            onChange={checked => patch({ batch_split: checked })}
            disabled={disabled}
            desc="开启后将多行文本按单批最大字符数自动合并送检，超出上限时在单元格边界切批，可显著减少模型调用次数；关闭后每行一次送检。"
          />
        </FieldRow>
        <FieldRow
          label="单批最大字符数"
          hint="切批开启时每批送检文本的字符上限（100~200000）。建议参考当前模型的上下文长度限制减去敏感信息处理提示词（prompt）实际占用长度后的剩余可用长度值进行设置。"
        >
          <NumberInput
            value={value.batch_max_chars}
            onChange={v => patch({ batch_max_chars: v })}
            min={100}
            max={200000}
            disabled={disabled || !value.batch_split}
            className="w-28"
          />
        </FieldRow>
        <FieldRow label="图片处理">
          <div className="text-xs leading-5 text-text-tertiary">
            Excel 内嵌图片已支持脱敏：后端通过 OCR / VL 检测图片中的敏感文本并回烧掩码；前端已能在 Univer 预览中正常渲染。此参数组暂未开放调整。
          </div>
        </FieldRow>
      </EditorCard>
    </div>
  )
}

export const WordPdfEditor: FC<EditorProps<DocMaskingWordPdfSettings>> = ({ value, onChange, disabled }) => {
  const patch = (patchValue: Partial<DocMaskingWordPdfSettings>) => onChange({ ...value, ...patchValue })
  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-stack-line" title="多个段落合并送检">
        <FieldRow label="多个段落合并送检">
          <SwitchLabelRow
            checked={value.batch_split}
            onChange={checked => patch({ batch_split: checked })}
            disabled={disabled}
            desc="开启后将多个段落文本按单批最大字符数自动合并送检，超出上限时在段落边界切批，可显著减少模型调用次数；关闭后每个段落单独送检。含 html 文字和音频文字。"
          />
        </FieldRow>
        <FieldRow
          label="单批最大字符数"
          hint="合并送检或段内切分开启时每批送检文本的字符上限（100~200000）。建议参考当前模型的上下文长度限制减去敏感信息处理提示词（prompt）实际占用长度后的剩余可用长度进行设置。Python 对字符串取 `len()` 数的是 Unicode 码位（code point），即：1 个汉字 = 1，1 个英文字母 / 数字 = 1，1 个普通标点 = 1。含 html 文字和音频文字。"
        >
          <NumberInput
            value={value.batch_max_chars}
            onChange={v => patch({ batch_max_chars: v })}
            min={100}
            max={200000}
            step={100}
            disabled={disabled || (!value.batch_split && !value.para_split)}
            className="w-28"
            errorText="请输入 100~200000 之间的整数"
          />
        </FieldRow>
        <FieldRow label="段内切分送检">
          <SwitchLabelRow
            checked={value.para_split}
            onChange={checked => patch({ para_split: checked })}
            disabled={disabled}
            desc="开启后单个段落超过单批最大字符数时，按句号、换行等边界切分为多段分别送检，避免超长段落超出模型上下文导致漏检；落在切分边界上的实体仅记录审计、不打码。含 html 文字和音频文字。"
          />
        </FieldRow>
      </EditorCard>
    </div>
  )
}

export const FaceEditor: FC<EditorProps<DocMaskingFaceSettings>> = ({ value, onChange, disabled }) => {
  const patch = (patchValue: Partial<DocMaskingFaceSettings>) => onChange({ ...value, ...patchValue })
  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-user-smile-line" title="人像检测模型设置">
        <FieldRow label="图片人像马赛克">
          <SwitchLabelRow
            checked={value.enabled}
            onChange={checked => patch({ enabled: checked })}
            disabled={disabled}
            desc="开启后，批量文档脱敏在对 docx 内图片完成敏感信息涂抹黑块后，会继续调用 MediaPipe BlazeFace 模型检测图片中的人脸区域，并对人脸区域执行像素化马赛克；未检测到人脸的图片不做任何处理"
          />
        </FieldRow>
        <FieldRow label="检测置信度阈值">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.min_confidence}
              onChange={v => patch({ min_confidence: v })}
              min={0.05}
              max={0.95}
              step={0.05}
              disabled={disabled}
              className="w-24"
            />
            <InlineDesc>0.05~0.95，值越低越容易检出低清晰度、部分裁剪、侧脸人像（误检概率略升）；值越高误检越少（可能漏检）。适用于所有路径（docx/xlsx/pptx 整图单跑 + PDF 分块）。默认 0.3，保存后立即生效无需重启</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="分块检测置信度阈值">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.tiled_min_score}
              onChange={v => patch({ tiled_min_score: v })}
              min={0.05}
              max={0.95}
              step={0.05}
              disabled={disabled}
              className="w-24"
            />
            <InlineDesc>0.05~0.95，默认 0.6。仅 PDF 大图分块后再次检测使用：分块会放大虚警，内容相对放大约 1.9 倍，文字块可能会被当成人像发生错检，所以需根据本参数再检测一次，提高成功率（docx 等整图检测不受此值影响）。保存后立即生效无需重启</InlineDesc>
          </div>
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-user-smile-line" title="人像检测模型选择">
        <div className={rowClass}>
          <div className="flex min-h-7 w-[200px] shrink-0 flex-col justify-start pt-1 system-sm-regular text-text-secondary">
            人像检测模型选择（模型已打包在项目中）
          </div>
          <div className="grow">
            <RadioGroup value="local" onValueChange={() => {}} className="flex w-full flex-col items-start gap-y-3">
              <div className="flex w-full flex-col gap-1.5">
                <label className={`flex w-full items-center gap-1.5 ${value.enabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
                  <Radio value="local" disabled={disabled || !value.enabled} />
                  <span className="text-sm">人像检测模型目录（BlazeFace short-range）</span>
                </label>
                <span className="pl-[22px] text-xs leading-5 text-text-tertiary">
                  本地 MediaPipe BlazeFace 模型目录，其下需包含 blaze_face_short_range.tflite
                </span>
                <DirectoryField
                  className="pl-[22px]"
                  value={value.model_dir}
                  onChange={modelDir => patch({ model_dir: modelDir })}
                  disabled={disabled}
                  pickerTitle="选择人像检测模型目录"
                  restartHint="作用于所有路径（docx/xlsx/pptx 整图 + PDF 分块）；保存后立即生效，无需重启"
                />
              </div>
            </RadioGroup>
          </div>
        </div>
      </EditorCard>
    </div>
  )
}

const AUDIO_LANGUAGES: { value: string, label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英语' },
  { value: 'yue', label: '粤语' },
  { value: 'ja', label: '日语' },
  { value: 'ko', label: '韩语' },
]

export const AudioEditor: FC<EditorProps<DocMaskingAudioSettings>> = ({ value, onChange, disabled }) => {
  const patch = (patchValue: Partial<DocMaskingAudioSettings>) => onChange({ ...value, ...patchValue })
  const patchAsr = (patchValue: Partial<DocMaskingAudioSettings['asr_opts']>) =>
    onChange({ ...value, asr_opts: { ...value.asr_opts, ...patchValue } })
  const audioDisabled = disabled || !value.enabled

  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-mic-line" title="ASR 转录 + VAD">
        <div className={rowClass}>
          <div className={labelClass}>音频脱敏（FunASR SenseVoiceSmall）</div>
          <div className="grow">
            <div className="flex items-center gap-3">
              <Switch checked={value.enabled} onCheckedChange={checked => patch({ enabled: checked })} disabled={disabled} />
              <span className="text-xs leading-5 text-text-tertiary">
                开启后，批量文档脱敏对音频/视频文件先做 VAD 分句与语音转写（FunASR SenseVoiceSmall），转写文本送入敏感信息检测模型，检测命中后生成脱敏副本（敏感词时间段静音）。视频同时按 1 秒抽样关键帧做画面文字检测并输出报告（画面不打码、视频流不重编码）。依赖 ffmpeg 与本地模型目录
              </span>
            </div>
            <div className="mt-1.5 flex items-start gap-1 text-[11px] leading-4 text-text-tertiary">
              <i className="i-ri-information-line size-3.5 shrink-0 translate-y-[1px]" />
              <span>ffmpeg 为音视频编解码依赖：检测前把各类音频统一解码为 16kHz 单声道 WAV 供模型识别，脱敏后再编码回原格式生成脱敏副本，需安装并加入系统 PATH（Linux 发行版可直接用包管理器安装）</span>
            </div>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>识别语言</div>
          <div className="grow">
            <RadioGroup
              value={value.asr_opts.language}
              onValueChange={language => patchAsr({ language })}
              className="flex w-full flex-wrap gap-x-5 gap-y-2"
            >
              {AUDIO_LANGUAGES.map(lang => (
                <label key={lang.value} className={`flex items-center gap-1.5 ${audioDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                  <Radio value={lang.value} disabled={audioDisabled} />
                  <span className="text-sm">{lang.label}</span>
                </label>
              ))}
            </RadioGroup>
            <span className="mt-1.5 block text-xs text-text-tertiary">
              auto 为逐段自动判别语种；指定语种可提升该语种的转写准确率
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>数字文本规整</div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={value.asr_opts.use_itn}
              onCheckedChange={checked => patchAsr({ use_itn: checked })}
              disabled={audioDisabled}
            />
            <span className="text-xs leading-5 text-text-tertiary">
              开启后口语数字「一三九…」转写为「139」，敏感词正则才能命中手机号/银行卡号等；关闭则保留逐字转写
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>计算设备</div>
          <div className="grow">
            <RadioGroup
              value={value.asr_opts.device}
              onValueChange={device => patchAsr({ device })}
              className="flex w-full flex-wrap gap-x-5 gap-y-2"
            >
              <label className={`flex items-center gap-1.5 ${audioDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                <Radio value="auto" disabled={audioDisabled} />
                <span className="text-sm">自动</span>
              </label>
              <label className={`flex items-center gap-1.5 ${audioDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                <Radio value="cpu" disabled={audioDisabled} />
                <span className="text-sm">仅 CPU</span>
              </label>
            </RadioGroup>
            <span className="mt-1.5 block text-xs leading-5 text-text-tertiary">
              自动优先使用 CUDA GPU（未检测到 GPU 时回退 CPU）；仅 CPU 速度较慢但兼容性最好。修改设备后需重启 API/Worker 生效
            </span>
          </div>
        </div>

        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>VAD 单段最大时长（ms）</div>
          <div className="grow">
            <div className="flex items-center gap-2">
              <NumberInput
                value={value.asr_opts.vad_max_single_segment_time}
                onChange={v => patchAsr({ vad_max_single_segment_time: v })}
                min={5000}
                max={120000}
                step={5000}
                disabled={audioDisabled}
                className="w-28"
              />
              <InlineDesc>5000~120000 毫秒，默认 60000。调小则句子段更短、高亮与静音粒度更细，但转写调用次数更多、任务更慢</InlineDesc>
            </div>
          </div>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-mic-line" title="音频模型选择">
        <div className={rowClass}>
          <div className="flex min-h-7 w-[200px] shrink-0 flex-col justify-start pt-1 system-sm-regular text-text-secondary">
            音频模型选择
          </div>
          <div className="grow">
            <RadioGroup value="local" onValueChange={() => {}} className="flex w-full flex-col items-start gap-y-3">
              <div className="flex w-full flex-col gap-1.5">
                <label className={`flex w-full items-center gap-1.5 ${value.enabled ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
                  <Radio value="local" disabled={audioDisabled} />
                  <span className="text-sm">音频模型目录（SenseVoiceSmall + fsmn-vad）</span>
                </label>
                <span className="pl-[22px] text-xs leading-5 text-text-tertiary">
                  本地 FunASR 模型目录，其下需包含 SenseVoiceSmall（语音转写）与 speech_fsmn_vad_zh-cn-16k-common-pytorch（VAD 分句）两个模型目录
                </span>
                <DirectoryField
                  className="pl-[22px]"
                  value={value.model_root}
                  onChange={modelRoot => patch({ model_root: modelRoot })}
                  disabled={disabled}
                  pickerTitle="选择音频模型目录"
                  restartHint="作用于所有音频/视频处理场景；修改后需重启 API 服务与 Celery worker 生效"
                />
              </div>
            </RadioGroup>
          </div>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-shield-user-line" title="脱敏策略">
        <FieldRow label="脱敏静音策略">
          <RadioRow
            value={value.mask_mode}
            onChange={maskMode => patch({ mask_mode: maskMode })}
            disabled={audioDisabled}
            options={[
              { value: 'entity', label: '仅敏感词区间静音', description: '只静音检测命中的敏感词时间区间，保留其余语音' },
              { value: 'segment', label: '整句段静音', description: '静音包含敏感词的整个句子段，更稳妥但会静音段内无关内容' },
            ]}
          />
        </FieldRow>
        {value.mask_mode === 'entity' && (
          <FieldRow label="边界补偿">
            <div className="flex items-center gap-2">
              <NumberInput
                value={value.entity_mask_pad_ms}
                onChange={v => patch({ entity_mask_pad_ms: v })}
                min={0}
                max={3000}
                disabled={audioDisabled}
                className="w-28"
              />
              <InlineDesc>0~3000 毫秒，默认 60。敏感词脱敏区间前后各扩展该时长；数值越大遮盖范围越宽，可能连带遮住前后不相关的声音</InlineDesc>
            </div>
          </FieldRow>
        )}
      </EditorCard>

      <EditorCard icon="i-ri-volume-down-line" title="替换音">
        <FieldRow label="脱敏替换音">
          <RadioRow
            value={value.mask_sound}
            onChange={maskSound => patch({ mask_sound: maskSound })}
            disabled={audioDisabled}
            options={[
              { value: 'silence', label: '静音', description: '敏感区间直接静音（采样归零），为默认行为' },
              { value: 'beep', label: '蜂鸣音', description: '敏感区间用 800Hz 蜂鸣音替换，听众可明确感知被脱敏的位置' },
            ]}
          />
        </FieldRow>
        {value.mask_sound === 'beep' && (
          <>
            <FieldRow label="蜂鸣音音量">
              <div className="flex items-center gap-3">
                <Slider
                  className="w-48"
                  min={0.05}
                  max={1}
                  step={0.05}
                  value={value.beep_amplitude}
                  disabled={audioDisabled}
                  onValueChange={v => patch({ beep_amplitude: Math.max(0.05, Math.min(1, v)) })}
                  aria-label="蜂鸣音音量"
                />
                <span className="min-w-[48px] text-xs text-text-tertiary">
                  {Math.round(value.beep_amplitude * 100)}
                  %
                </span>
                <InlineDesc>0.05~1.0，默认 0.5（-6dBFS）</InlineDesc>
              </div>
            </FieldRow>
            <FieldRow label="蜂鸣音淡化">
              <div className="flex items-center gap-2">
                <NumberInput
                  value={value.beep_fade_ms}
                  onChange={v => patch({ beep_fade_ms: v })}
                  min={0}
                  max={50}
                  disabled={audioDisabled}
                  className="w-28"
                />
                <InlineDesc>0~50 毫秒，默认 2。蜂鸣音首尾的淡入淡出时长，用于消除爆音；0 表示不淡化</InlineDesc>
              </div>
            </FieldRow>
          </>
        )}
      </EditorCard>
    </div>
  )
}

export const VideoEditor: FC<EditorProps<DocMaskingVideoSettings>> = ({ value, onChange, disabled }) => {
  const patch = (patchValue: Partial<DocMaskingVideoSettings>) => onChange({ ...value, ...patchValue })
  const frameDisabled = disabled || !value.frame_detect_enabled
  return (
    <div className="space-y-6">
      <EditorCard icon="i-ri-cpu-line" title="视频模型选择">
        <div className={rowClass}>
          <div className={labelClass}>ffmpeg模型：</div>
          <div className="grow pt-1 text-xs leading-5 text-text-tertiary">抽帧并保存为图片，需单独安装。</div>
        </div>
        <div className={`${rowClass} mt-4`}>
          <div className={labelClass}>视频检测模型：</div>
          <div className="grow pt-1 text-xs leading-5 text-text-tertiary">复用图像检测模型设置</div>
        </div>
      </EditorCard>

      <EditorCard icon="i-ri-film-line" title="基础采样">
        <div className={rowClass}>
          <div className={labelClass}>画面文字检测（PP-OCR）</div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={value.frame_detect_enabled}
              onCheckedChange={checked => patch({ frame_detect_enabled: checked })}
              disabled={disabled}
            />
            <span className="text-xs leading-5 text-text-tertiary">
              开启后，视频脱敏按固定间隔抽样关键帧，对去重后的稳定画面做 OCR 文字检测并输出报告（画面不打码、视频流不重编码）；关闭后仅处理音轨。音轨参数请在「音频检测模型设置」tab 调整
            </span>
          </div>
        </div>
        <FieldRow label="画面采样间隔（秒）">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.frame_interval}
              onChange={v => patch({ frame_interval: v })}
              min={0.2}
              max={10}
              step={0.1}
              disabled={frameDisabled}
              className="w-24"
            />
            <InlineDesc>0.2~10.0 秒，默认 1.0。调小漏检更少但 OCR 次数线性增加（1 小时视频在 1 秒间隔下约 3600 帧）；调大更快但可能漏掉持续时间短于间隔的画面</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="关键帧数量上限">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.max_keyframes}
              onChange={v => patch({ max_keyframes: v })}
              min={100}
              max={72000}
              step={100}
              disabled={frameDisabled}
              className="w-24"
            />
            <InlineDesc>100~72000，默认 7200（1 秒间隔下约覆盖 2 小时）。超过上限时放弃画面报告、只交付音轨脱敏，避免超长视频耗时过长</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="抽帧最大宽度（像素）">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.frame_max_width}
              onChange={v => patch({ frame_max_width: v <= 0 ? 0 : Math.max(640, Math.min(4096, Math.round(v))) })}
              min={0}
              max={4096}
              step={1}
              disabled={frameDisabled}
              className="w-24"
            />
            <InlineDesc>0 表示按原始分辨率抽帧；640~4096 时仅缩小不放大，可降低 4K 素材的 OCR 耗时，不影响报告中检测框的定位</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="关键帧对齐（round=up）">
          <SwitchLabelRow
            checked={value.frame_roundup}
            onChange={checked => patch({ frame_roundup: checked })}
            disabled={frameDisabled}
            desc="开启后第 N 张关键帧取名义时刻当时或之后的画面，是切换边界细化的推定前提；关闭后回落 ffmpeg 默认取整，秒级黑框错位会复发"
          />
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-filter-line" title="去重规则">
        <FieldRow label="画面去重规则">
          <RadioRow
            value={value.dedup_mode}
            onChange={dedupMode => patch({ dedup_mode: dedupMode })}
            disabled={frameDisabled}
            options={[
              { value: 'byte_exact', label: '字节级精确去重', description: '相邻帧的导出文件内容完全一致才合并（历史行为）；录屏视频存在编码噪声，静止画面几乎无法折叠' },
              { value: 'phash', label: '感知哈希去重', description: '视觉相似即合并，可过滤编码噪声，显著减少 OCR 与实体检测次数' },
            ]}
          />
        </FieldRow>
        {value.dedup_mode === 'phash' && (
          <>
            <FieldRow label="相似度阈值">
              <div className="flex items-center gap-2">
                <NumberInput
                  value={value.dedup_threshold}
                  onChange={v => patch({ dedup_threshold: v })}
                  min={0}
                  max={10}
                  disabled={frameDisabled}
                  className="w-24"
                />
                <InlineDesc>0~10，默认 3。数值越小判定越严格（0 近似精确去重）</InlineDesc>
              </div>
            </FieldRow>
            <FieldRow label="像素差阈值（%）">
              <div className="flex items-center gap-2">
                <NumberInput
                  value={value.dedup_pixdiff}
                  onChange={v => patch({ dedup_pixdiff: v })}
                  min={0}
                  max={5}
                  step={0.1}
                  disabled={frameDisabled}
                  className="w-24"
                />
                <InlineDesc>0~5，默认 1。与相似度阈值同时满足才判定为同一画面，防止布局相同但局部文字变化的帧被误合并</InlineDesc>
              </div>
            </FieldRow>
          </>
        )}
      </EditorCard>

      <EditorCard icon="i-ri-scissors-cut-line" title="切换边界细化">
        <div className={rowClass}>
          <div className={labelClass}>切换边界细化</div>
          <div className="flex grow items-center gap-3">
            <Switch
              checked={value.refine_enabled}
              onCheckedChange={checked => patch({ refine_enabled: checked })}
              disabled={frameDisabled}
            />
            <span className="text-xs leading-5 text-text-tertiary">
              开启后额外做一次低分辨率高频采样，把稳定画面的时间边界对齐到真实画面切换时刻，修正秒内切换导致的黑框偏移；关闭则按整秒边界，省一次轻量解码
            </span>
          </div>
        </div>
        <FieldRow label="细采样帧率">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.refine_fps}
              onChange={v => patch({ refine_fps: v })}
              min={2}
              max={10}
              step={1}
              disabled={frameDisabled || !value.refine_enabled}
              className="w-24"
            />
            <InlineDesc>2~10，默认 5。定位切换时刻的采样密度，数值越大边界越准（误差约 1000/数值 毫秒）、耗时略增</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="细采样宽度（像素）">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.refine_width}
              onChange={v => patch({ refine_width: v })}
              min={80}
              max={640}
              step={1}
              disabled={frameDisabled || !value.refine_enabled}
              className="w-24"
            />
            <InlineDesc>80~640，默认 160（高度按 16:9 推导）。切换检测用的缩略图尺寸，仅影响边界定位的速度与精度，不影响 OCR</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="切换判定阈值">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.refine_diff}
              onChange={v => patch({ refine_diff: v })}
              min={1}
              max={30}
              step={0.5}
              disabled={frameDisabled || !value.refine_enabled}
              className="w-24"
            />
            <InlineDesc>1~30，默认 6。相邻采样帧平均灰度差达到该值判定为画面切换；调小更敏感（弱转场也计入），调大只识别明显切换</InlineDesc>
          </div>
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-paint-line" title="OCR + 涂抹">
        <FieldRow label="微小行过滤（%）">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.min_row_ratio}
              onChange={v => patch({ min_row_ratio: v })}
              min={0}
              max={10}
              step={0.5}
              disabled={frameDisabled}
              className="w-24"
            />
            <InlineDesc>0~10，默认 3。行高低于画面高度该百分比的 OCR 行不送敏感检测，用于过滤 Logo/横幅碎片的误识别；0 表示不过滤，过大会漏掉小字幕姓名</InlineDesc>
          </div>
        </FieldRow>
        <FieldRow label="画面涂抹">
          <SwitchLabelRow
            checked={value.frame_mask}
            onChange={checked => patch({ frame_mask: checked })}
            disabled={frameDisabled}
            desc="关闭时画面保持原画质（秒级混流）；开启且检出实体框时重编码视频流、在实体位置涂黑遮盖（CPU 重编码耗时约每分钟几十秒）"
          />
        </FieldRow>
        <FieldRow label="涂抹外扩（像素）">
          <div className="flex items-center gap-2">
            <NumberInput
              value={value.mask_pad}
              onChange={v => patch({ mask_pad: v })}
              min={0}
              max={20}
              disabled={frameDisabled}
              className="w-24"
            />
            <InlineDesc>0~20，默认 2。黑块在检测框四周向外扩展的像素数，防止边缘残留原文字；过大会压到相邻内容</InlineDesc>
          </div>
        </FieldRow>
      </EditorCard>

      <EditorCard icon="i-ri-stack-line" title="多个段落合并送检">
        <FieldRow label="多个段落合并送检">
          <SwitchLabelRow
            checked={value.ocr_batch_split}
            onChange={checked => patch({ ocr_batch_split: checked })}
            disabled={frameDisabled}
            desc="开启后将多个 OCR 识别行按单批最大字符数自动合并送检，超出上限时在行边界切批，可显著减少模型调用次数；关闭后每一行单独送检。仅作用于画面 OCR 文字。"
          />
        </FieldRow>
        <FieldRow
          label="单批最大字符数"
          hint="合并送检或段内切分开启时每批送检 OCR 文字的字符上限（100~200000）。建议参考当前模型的上下文长度限制减去敏感信息处理提示词（prompt）实际占用长度后的剩余可用长度进行设置。Python 对字符串取 `len()` 数的是 Unicode 码位（code point）。仅作用于画面 OCR 文字。"
        >
          <NumberInput
            value={value.ocr_batch_max_chars}
            onChange={v => patch({ ocr_batch_max_chars: v })}
            min={100}
            max={200000}
            disabled={frameDisabled || (!value.ocr_batch_split && !value.ocr_para_split)}
            className="w-24"
          />
        </FieldRow>
        <FieldRow label="段内切分送检">
          <SwitchLabelRow
            checked={value.ocr_para_split}
            onChange={checked => patch({ ocr_para_split: checked })}
            disabled={frameDisabled}
            desc="开启后单行 OCR 文字超过单批最大字符数时，按句号、换行等边界切分为多段分别送检，避免超长文本超出模型上下文导致漏检；落在切分边界上的实体仅记录审计、不打码。仅作用于画面 OCR 文字。"
          />
        </FieldRow>
      </EditorCard>
    </div>
  )
}
