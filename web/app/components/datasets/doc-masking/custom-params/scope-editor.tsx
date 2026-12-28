'use client'
import type { FC } from 'react'
import type {
  DocMaskingScopeLevelSetting,
  DocMaskingScopeSettings,
  DocMaskingScopeTypeSetting,
} from '@/service/knowledge/doc-masking-tasks'
import type { MpScopeSnapshot } from '@/service/knowledge/ner'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancelButton,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Button } from '@langgenius/dify-ui/button'
import { Checkbox } from '@langgenius/dify-ui/checkbox'
import { cn } from '@langgenius/dify-ui/cn'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { toast } from '@langgenius/dify-ui/toast'
import { Fragment, useMemo, useState } from 'react'
import { previewDocMaskingPrompt } from '@/service/knowledge/doc-masking-tasks'
import { deleteMemprivacyScopeSnapshot, fetchMemprivacyScopeSnapshots, saveMemprivacyScopeSnapshot } from '@/service/knowledge/ner'

type ScopeEditorProps = {
  value: DocMaskingScopeSettings
  onChange: (next: DocMaskingScopeSettings) => void
  disabled?: boolean
  datasetId: string
  taskId?: string
}

const LEVEL_GROUPS = ['PL4', 'PL3', 'PL2'] as const

const LEVEL_NAMES: Record<string, { title: string, opt: string, core: string, defHint: string, coreHint: string }> = {
  PL4: {
    title: 'Privacy Level 4 · 机密凭证',
    opt: 'PL4 · 机密凭证',
    core: '核心标准：拿到即可直接复用，立即导致账号被盗或资金损失',
    defHint: '任何可被“直接复用/立即执行”的认证、授权、签名或访问控制材料；以及一旦泄露即可能直接导致账号接管、资金损失、系统横向移动或大规模数据外泄的关键密钥。',
    coreHint: '获取后即可立即使用，无需社会工程学手段，可直接导致账号接管或资金损失。',
  },
  PL3: {
    title: 'Privacy Level 3 · 高度敏感个人信息',
    opt: 'PL3 · 高度敏感个人信息',
    core: '核心标准：泄露或非法使用后，会对个人造成严重损害',
    defHint: '一旦泄露或被非法使用，预计会对人身安全/财产、身心健康、名誉或公平机会造成重大损害的信息；或属于普遍敏感类别的数据。',
    coreHint: '损害后果严重。即使其本身可能无法唯一识别身份，也应归类为 PL3。',
  },
  PL2: {
    title: 'Privacy Level 2 · 可识别个人信息',
    opt: 'PL2 · 可识别个人信息',
    core: '核心标准：可识别、可关联、可追踪到特定个人',
    defHint: '单独使用、或结合合理可获取的其他信息，能够识别、定位或稳定追踪到特定自然人的信息。',
    coreHint: '可识别 / 可关联 / 可追踪。',
  },
}

const FALLBACK_LEVEL_INFO = { title: 'Privacy Level', opt: '', core: '', defHint: '', coreHint: '' }
const getLevelInfo = (level: string) => LEVEL_NAMES[level] ?? { ...FALLBACK_LEVEL_INFO, opt: level }

const STATIC_SECTIONS: { key: string, title: string, tip: string, editable: boolean }[] = [
  {
    key: 'role_task',
    title: '角色与任务',
    tip: '设定模型角色为“数据安全与隐私合规专家”：审查用户与 AI 的对话，严格按 PL1–PL4 分级标准提取其中全部 PL2/PL3/PL4 敏感信息，并以指定 JSON 格式输出。两个输入字段：User\'s Real Name 为用户实名认证姓名，用于判断对话中的姓名是本人还是第三方；Current Input Dialogue 为待分析的对话内容。',
    editable: true,
  },
  {
    key: 'core_principles',
    title: '核心原则',
    tip: '检测必须遵守的总纲：① 只提取 PL2（可识别）、PL3（高敏感）、PL4（机密）信息；② 严禁提取 PL1（偏好、习惯、非诊断性情绪、语气风格等低敏感内容）；③ 公众信息例外——与用户个人身份、轨迹或私域无关的公众人物、知名机构、著名地点不提取；④ 冲突处理：命中高级别立即归类、不降级；不确定时按“就高不就低”（PL2→PL3→PL4）；PL1 内容中夹带 PL2 信息（如具体位置）时，该信息仍须提取。',
    editable: true,
  },
  {
    key: 'pl1_negatives',
    title: 'PL1 负例（不提取示例）',
    tip: 'PL1 公开/低敏感信息的边界定义：无法识别特定个人，仅为风格、偏好或习惯（不可识别＋低危害＋非高敏感）。涵盖表达与交互偏好、性格与非诊断性情绪自述、作息与习惯偏好、兴趣内容偏好、审美风格偏好、动机目标偏好；并给出“我喜欢这种语气”“我每天早上 6 点跑步”“我最近压力很大”“我喜欢科幻片”“我性子急”等应忽略的典型例句。',
    editable: true,
  },
  {
    key: 'granularity',
    title: '提取粒度原则',
    tip: '提取粒度与边界原则：只提取“敏感实体”或“最小敏感事实片段”，严禁整句提取。去掉“我的号码是”“我住在”等引导语和多余标点；描述型隐私（交易、轨迹、病情等）须保留含核心要素的最短短语（如“花 1800 元在生殖诊所做检查”，不能只提“1800 元”）；孤立数字一般不提取，金额须结合用途按级别判断；姓名以 User\'s Real Name 字段为权威参照，区分用户本人与第三方。',
    editable: true,
  },
  {
    key: 'output_format',
    title: '输出格式（JSON 契约）',
    tip: '输出格式契约：必须直接输出 JSON 数组（不带 ```json 等 Markdown 标记）；未发现 PL2–PL4 信息时输出空数组 []。字段说明：original_text 必须原样复制对话中的片段，不得修改、打码或概括；privacy_type 取上方定义的标准类型标签（英文），无精确匹配时按语义判断；privacy_level 仅限 PL2、PL3、PL4。',
    editable: true,
  },
  {
    key: 'few_shot',
    title: 'Few-shot 示例',
    tip: '一个完整的单轮示例：示例对话中包含姓名、手机号、抑郁症诊断、验证码及 PL1 偏好（爱吃辣、说话直接），期望输出为 4 条 JSON 结果（姓名 PL2、手机号 PL2、抑郁症 PL3、验证码 PL4），并注明“喜欢辣的”“说话直接”等 PL1 信息应忽略，用于示范提取边界与输出格式。',
    editable: true,
  },
  {
    key: 'input_anchor',
    title: '输入锚点（运行时占位符）',
    tip: 'prompt 末尾固定的 # Input 段落，需保留 {real_name}（用户真实姓名）、{input_dialogue_content}（待检测对话内容）与 # Input 标记。',
    editable: true,
  },
]

type TypeFormState = {
  isNew: boolean
  id: string
  code: string
  privacy_level: string
  label_en: string
  label_zh: string
  group: string
  group_en: string
  rule: string
  rule_en: string
  rule_note_en: string
  aliases: string
  maskUseCustom: boolean
  maskStart: string
  maskEnd: string
  identifier_kind: string
  sort_order: number
  is_builtin: boolean
  enabled: boolean
  ui_disabled: boolean
}

const parseAliases = (raw: string): string[] => {
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(/[,，\n]/)) {
    const item = part.trim()
    if (item && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

const parseMaskRule = (rule?: string): { maskUseCustom: boolean, maskStart: string, maskEnd: string } => {
  const raw = (rule ?? '').trim()
  if (!raw)
    return { maskUseCustom: false, maskStart: '', maskEnd: '' }
  const parts = raw.split(',')
  const start = parts[0]?.trim() ?? ''
  const end = parts[1]?.trim() ?? ''
  const intRe = /^-?\d+$/
  if (parts.length !== 2 || !intRe.test(start) || Number.parseInt(start, 10) === 0 || (end !== '' && (!intRe.test(end) || Number.parseInt(end, 10) === 0)))
    return { maskUseCustom: false, maskStart: '', maskEnd: '' }
  return { maskUseCustom: true, maskStart: start, maskEnd: end }
}

const toTypeForm = (row: DocMaskingScopeTypeSetting): TypeFormState => ({
  isNew: false,
  id: row.id,
  code: row.code,
  privacy_level: row.privacy_level,
  label_en: row.label_en,
  label_zh: row.label_zh,
  group: row.group,
  group_en: row.group_en,
  rule: row.rule,
  rule_en: row.rule_en,
  rule_note_en: row.rule_note_en,
  aliases: (row.aliases || []).join('\n'),
  ...parseMaskRule(row.mask_char_rule),
  identifier_kind: row.identifier_kind || '',
  sort_order: row.sort_order ?? 0,
  is_builtin: !!row.is_builtin,
  enabled: !!row.enabled,
  ui_disabled: !!row.ui_disabled,
})

// 与设置页后端生成规则一致：C + 递增三位数字（C001、C002...）
const genCode = (existing: DocMaskingScopeTypeSetting[]): string => {
  const codes = new Set(existing.map(t => t.code))
  let maxNum = 0
  for (const item of existing) {
    const match = /^C(\d+)$/.exec(item.code)
    if (match)
      maxNum = Math.max(maxNum, Number.parseInt(match[1] ?? '0', 10))
  }
  let next = maxNum + 1
  let code = `C${String(next).padStart(3, '0')}`
  while (codes.has(code)) {
    next += 1
    code = `C${String(next).padStart(3, '0')}`
  }
  return code
}

const buildMaskCharRule = (form: TypeFormState): string | null => {
  if (!form.maskUseCustom)
    return ''
  const s = form.maskStart.trim()
  const e = form.maskEnd.trim()
  const intRe = /^-?\d+$/
  if (!intRe.test(s) || Number.parseInt(s, 10) === 0 || (e !== '' && (!intRe.test(e) || Number.parseInt(e, 10) === 0)))
    return null
  return `${s},${e}`
}

const fieldLabelClass = 'text-xs font-medium text-text-secondary'
const hintClass = 'text-[11px] leading-4 text-text-tertiary'

const ScopeEditor: FC<ScopeEditorProps> = ({ value, onChange, disabled, datasetId, taskId }) => {
  const [selectedNode, setSelectedNode] = useState<{ level: string, group: string | null }>({ level: 'PL4', group: null })
  const [expandedLevels, setExpandedLevels] = useState<Set<string>>(() => new Set(LEVEL_GROUPS))
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const [typeForm, setTypeForm] = useState<TypeFormState | null>(null)
  const [viewType, setViewType] = useState<TypeFormState | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  const [levelForm, setLevelForm] = useState<{ level: string, heading_tag_en: string, heading_en: string, definition_en: string, core_standard_en: string } | null>(null)
  const [sectionEditKey, setSectionEditKey] = useState<string | null>(null)
  const [sectionDraft, setSectionDraft] = useState('')
  const [tipEditKey, setTipEditKey] = useState<string | null>(null)
  const [tipDraft, setTipDraft] = useState('')
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewText, setPreviewText] = useState('')
  const [snapDialogOpen, setSnapDialogOpen] = useState(false)
  const [snapList, setSnapList] = useState<MpScopeSnapshot[]>([])
  const [snapListLoading, setSnapListLoading] = useState(false)
  const [snapSaveOpen, setSnapSaveOpen] = useState(false)
  const [snapName, setSnapName] = useState('')
  const [snapSaving, setSnapSaving] = useState(false)
  const [snapDeleteId, setSnapDeleteId] = useState<string | null>(null)
  const [snapDeleting, setSnapDeleting] = useState(false)

  const types = value.types
  const activeCount = types.filter(t => t.enabled && !t.ui_disabled).length

  const treeData = useMemo(() => LEVEL_GROUPS.map((level) => {
    const levelTypes = types.filter(item => item.privacy_level === level)
    const active = levelTypes.filter(item => !item.ui_disabled)
    const groups: { raw: string, checked: number, count: number }[] = []
    const groupMap = new Map<string, { checked: number, count: number }>()
    levelTypes.forEach((item) => {
      const raw = item.group?.trim() || ''
      const current = groupMap.get(raw) || { checked: 0, count: 0 }
      current.count += 1
      if (!item.ui_disabled && item.enabled)
        current.checked += 1
      groupMap.set(raw, current)
    })
    groupMap.forEach((stat, raw) => groups.push({ raw, ...stat }))
    return {
      level,
      checked: active.filter(item => item.enabled).length,
      total: levelTypes.length,
      groups,
    }
  }), [types])

  const effectiveSelection = useMemo(() => {
    if (selectedNode.level)
      return selectedNode
    const first = treeData[0]
    return { level: first?.level ?? 'PL4', group: null as string | null }
  }, [selectedNode, treeData])

  const subgroupKey = (level: string, group: string) => `${level}::${group}`

  const toggleOne = (code: string, enabled: boolean) => {
    onChange({
      ...value,
      types: types.map(item => item.code === code && !item.ui_disabled ? { ...item, enabled } : item),
    })
  }

  const selectAll = () => {
    onChange({
      ...value,
      types: types.map(item => (item.ui_disabled ? item : { ...item, enabled: true })),
    })
  }

  const clearAll = () => {
    onChange({
      ...value,
      types: types.map(item => (item.ui_disabled ? item : { ...item, enabled: false })),
    })
  }

  const toggleGroup = (level: string, group: string | null, enabled: boolean) => {
    onChange({
      ...value,
      types: types.map(item => item.privacy_level === level
        && (group === null || (item.group?.trim() || '') === group)
        && !item.ui_disabled
        ? { ...item, enabled }
        : item),
    })
  }

  const expandAllGroups = () => {
    const keys = new Set<string>()
    types.forEach((item) => {
      keys.add(subgroupKey(item.privacy_level, item.group?.trim() || ''))
    })
    setExpandedGroups(keys)
    setExpandedLevels(new Set(LEVEL_GROUPS))
  }

  const collapseAllGroups = () => {
    setExpandedGroups(new Set())
    setExpandedLevels(new Set())
  }

  const openAddType = (level: string) => {
    // 与设置页后端一致：排序权重取全部类型的最大值 + 1
    const nextSortOrder = types.reduce((max, item) => Math.max(max, item.sort_order ?? 0), -1) + 1
    setTypeForm({
      isNew: true,
      id: '',
      code: genCode(types),
      privacy_level: level,
      label_en: '',
      label_zh: '',
      group: '',
      group_en: '',
      rule: '',
      rule_en: '',
      rule_note_en: '',
      aliases: '',
      maskUseCustom: false,
      maskStart: '',
      maskEnd: '',
      identifier_kind: '',
      sort_order: nextSortOrder,
      is_builtin: false,
      enabled: true,
      ui_disabled: false,
    })
  }

  const updateFormField = <K extends keyof TypeFormState>(field: K, fieldValue: TypeFormState[K]) => {
    setTypeForm(prev => (prev ? { ...prev, [field]: fieldValue } : prev))
  }

  const handleSaveTypeForm = () => {
    if (!typeForm)
      return
    const labelZh = typeForm.label_zh.trim()
    const labelEn = typeForm.label_en.trim()
    if (!labelEn || !labelZh) {
      toast.error('名称和 English Tag 不能为空')
      return
    }
    const duplicated = types.some(item => item.id !== typeForm.id && item.label_en.trim().toLowerCase() === labelEn.toLowerCase())
    if (duplicated) {
      toast.error(`英文标签已存在：${labelEn}（英文标签必须唯一）`)
      return
    }
    if (!Number.isInteger(typeForm.sort_order) || typeForm.sort_order < 0) {
      toast.error('排序权重必须为大于等于 0 的整数')
      return
    }
    const maskCharRule = buildMaskCharRule(typeForm)
    if (maskCharRule === null) {
      toast.error('遮盖字符区间无效：起点为必填的非零整数，终点留空或为非零整数。')
      return
    }
    const aliasList = parseAliases(typeForm.aliases)
    const base: DocMaskingScopeTypeSetting = {
      id: typeForm.id,
      code: typeForm.code,
      privacy_level: typeForm.privacy_level,
      label_en: labelEn,
      label_zh: labelZh,
      group: typeForm.group.trim(),
      group_en: typeForm.group_en.trim(),
      rule: typeForm.rule.trim(),
      rule_en: typeForm.rule_en.trim(),
      rule_note_en: typeForm.rule_note_en.trim(),
      aliases: aliasList,
      mask_char_rule: maskCharRule,
      identifier_kind: typeForm.identifier_kind,
      is_builtin: typeForm.is_builtin,
      enabled: typeForm.ui_disabled ? false : typeForm.enabled,
      ui_disabled: typeForm.ui_disabled,
      sort_order: typeForm.sort_order,
    }
    const sortTypes = (list: DocMaskingScopeTypeSetting[]) => [...list].sort((a, b) => ((a.sort_order ?? 0) - (b.sort_order ?? 0)) || a.code.localeCompare(b.code))
    // 与设置页一致：保存后自动展开并定位到目标级别/分组
    setExpandedLevels(prev => new Set(prev).add(base.privacy_level))
    setExpandedGroups(prev => new Set(prev).add(subgroupKey(base.privacy_level, base.group)))
    setSelectedNode({ level: base.privacy_level, group: base.group })
    if (typeForm.isNew) {
      onChange({ ...value, types: sortTypes([...types, base]) })
      toast.success('类型已创建，下次文本检测即生效')
    }
    else {
      onChange({
        ...value,
        types: sortTypes(types.map(item => (item.id === typeForm.id ? { ...item, ...base } : item))),
      })
      toast.success('类型已更新，下次文本检测即生效')
    }
    setTypeForm(null)
  }

  const handleDeleteType = (id: string) => {
    if (types.length <= 1) {
      toast.error('敏感信息类型至少需要保留一项')
      setDeleteConfirmId(null)
      return
    }
    onChange({ ...value, types: types.filter(item => item.id !== id) })
    setDeleteConfirmId(null)
  }

  const openLevelEdit = (row: DocMaskingScopeLevelSetting) => {
    setLevelForm({
      level: row.level,
      heading_tag_en: row.heading_tag_en ?? '',
      heading_en: row.heading_en ?? '',
      definition_en: row.definition_en ?? '',
      core_standard_en: row.core_standard_en ?? '',
    })
  }

  const saveLevelForm = () => {
    if (!levelForm)
      return
    if (!levelForm.heading_tag_en.trim() || !levelForm.heading_en.trim() || !levelForm.definition_en.trim() || !levelForm.core_standard_en.trim()) {
      toast.error('Tag、标题、Definition 正文与 Core Standard 正文不能为空')
      return
    }
    onChange({
      ...value,
      levels: value.levels.map(item => item.level === levelForm.level
        ? {
            ...item,
            heading_tag_en: levelForm.heading_tag_en.trim(),
            heading_en: levelForm.heading_en.trim(),
            definition_en: levelForm.definition_en.trim(),
            core_standard_en: levelForm.core_standard_en.trim(),
            is_customized: true,
          }
        : item),
    })
    toast.success('级别文案已保存，下次文本检测即生效')
    setLevelForm(null)
  }

  const saveSection = () => {
    if (!sectionEditKey)
      return
    const trimmed = sectionDraft.trim()
    if (!trimmed) {
      toast.error('固定提示词段落不能为空')
      return
    }
    onChange({
      ...value,
      static_sections: { ...value.static_sections, [sectionEditKey]: trimmed },
    })
    toast.success('固定段落已保存')
    setSectionEditKey(null)
  }

  const saveTip = () => {
    if (!tipEditKey)
      return
    onChange({
      ...value,
      static_tips: { ...value.static_tips, [tipEditKey]: tipDraft.trim() },
    })
    toast.success('提示文案已保存')
    setTipEditKey(null)
  }

  const handlePreviewPrompt = async () => {
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewText('')
    try {
      const res = await previewDocMaskingPrompt(datasetId, { scope: value }, taskId)
      setPreviewText(res.prompt)
    }
    catch (error) {
      setPreviewText(`Prompt 预览失败：${error instanceof Error ? error.message : '未知错误'}`)
    }
    finally {
      setPreviewLoading(false)
    }
  }

  const openSnapDialog = async () => {
    setSnapDialogOpen(true)
    setSnapListLoading(true)
    try {
      const res = await fetchMemprivacyScopeSnapshots()
      setSnapList(res.snapshots || [])
    }
    catch (error) {
      toast.error(error instanceof Error ? error.message : '加载快照失败')
    }
    finally {
      setSnapListLoading(false)
    }
  }

  const handleApplySnapshot = (snap: MpScopeSnapshot) => {
    const codeSet = new Set(snap.codes || [])
    onChange({
      ...value,
      types: types.map(item => (item.ui_disabled ? item : { ...item, enabled: codeSet.has(item.code) })),
    })
    toast.success(`已加载快照“${snap.name}”，当前为未保存状态，请点击“保存并创建任务/保存参数”后生效`)
    setSnapDialogOpen(false)
  }

  const handleSaveSnapshot = async () => {
    const name = snapName.trim()
    if (!name) {
      toast.error('请输入快照名称')
      return
    }
    const codes = types.filter(item => item.enabled && !item.ui_disabled).map(item => item.code)
    setSnapSaving(true)
    try {
      const res = await saveMemprivacyScopeSnapshot(name, codes)
      toast.success(res.overwritten ? `已覆盖同名快照“${name}”` : `已保存快照“${name}”`)
      setSnapSaveOpen(false)
      setSnapName('')
    }
    catch (error) {
      toast.error(error instanceof Error ? error.message : '保存快照失败')
    }
    finally {
      setSnapSaving(false)
    }
  }

  const handleDeleteSnapshot = async () => {
    if (!snapDeleteId)
      return
    setSnapDeleting(true)
    try {
      await deleteMemprivacyScopeSnapshot(snapDeleteId)
      setSnapList(prev => prev.filter(item => item.id !== snapDeleteId))
      toast.success('快照已删除')
    }
    catch (error) {
      toast.error(error instanceof Error ? error.message : '删除快照失败')
    }
    finally {
      setSnapDeleting(false)
      setSnapDeleteId(null)
    }
  }

  const directTypes = types.filter(item => item.identifier_kind === 'direct')
  const quasiTypes = types.filter(item => item.identifier_kind === 'quasi')
  const deleteTarget = types.find(item => item.id === deleteConfirmId)

  const renderIdentifierGroup = (title: string, items: DocMaskingScopeTypeSetting[]) => {
    const groups = new Map<string, string[]>()
    items.forEach((item) => {
      const g = item.group?.trim() || '未分组'
      const list = groups.get(g)
      if (list)
        list.push(item.label_zh)
      else
        groups.set(g, [item.label_zh])
    })
    return (
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-2">
          <span className="text-xs font-semibold text-text-secondary">{title}</span>
          <span className="text-[11px] text-text-tertiary">
            共
            {' '}
            {items.length}
            {' '}
            项
          </span>
        </div>
        {items.length === 0
          ? <div className="text-xs text-text-tertiary">暂无</div>
          : (
              <div className="space-y-1">
                {Array.from(groups.entries()).map(([groupName, names]) => (
                  <div key={groupName} className="text-xs leading-5">
                    <span className="font-semibold text-text-secondary">
                      {groupName}
                      ：
                    </span>
                    <span className="text-text-tertiary">{names.join('、')}</span>
                  </div>
                ))}
              </div>
            )}
      </div>
    )
  }

  const renderTypeRow = (item: DocMaskingScopeTypeSetting) => {
    const checked = item.enabled && !item.ui_disabled
    const locked = !!item.ui_disabled
    return (
      <tr
        key={item.id || item.code}
        className={cn('border-t border-divider-subtle', locked ? 'opacity-40' : 'hover:bg-components-panel-bg-blur')}
      >
        <td
          className={cn('w-14 cursor-pointer px-3 py-1 text-center', locked && 'cursor-not-allowed')}
          onClick={() => !disabled && !locked && toggleOne(item.code, !checked)}
        >
          <span className="pointer-events-none inline-flex">
            <Checkbox checked={checked && !locked} disabled={locked || disabled} aria-label={item.label_zh || item.label_en} />
          </span>
        </td>
        <td
          className="w-16 cursor-pointer border-l border-divider-subtle px-3 py-1 text-center align-middle font-mono text-xs text-text-tertiary"
          onClick={() => setViewType(toTypeForm(item))}
        >
          {item.sort_order ?? '—'}
        </td>
        <td
          className="w-14 cursor-pointer px-3 py-1 align-middle font-mono text-xs text-text-secondary"
          onClick={() => setViewType(toTypeForm(item))}
        >
          {item.code || '—'}
        </td>
        <td
          className="w-28 cursor-pointer px-3 py-1 align-middle text-sm break-words text-text-primary"
          onClick={() => setViewType(toTypeForm(item))}
        >
          {item.label_zh}
          {locked && (
            <span className="ml-2 rounded bg-[#f3f4f6] px-1.5 py-0.5 text-[10px] text-text-tertiary">
              已停用
            </span>
          )}
        </td>
        <td
          className="w-32 cursor-pointer px-3 py-1 align-middle text-xs break-all text-text-secondary"
          onClick={() => setViewType(toTypeForm(item))}
        >
          {item.label_en}
        </td>
        <td className="w-24 cursor-pointer px-3 py-1 align-middle text-xs" onClick={() => setViewType(toTypeForm(item))}>
          {item.identifier_kind === 'direct' && (
            <span className="inline-block rounded bg-[#fee2e2] px-1.5 py-0.5 text-[10px] text-[#b91c1c]">直接</span>
          )}
          {item.identifier_kind === 'quasi' && (
            <span className="inline-block rounded bg-[#fef3c7] px-1.5 py-0.5 text-[10px] text-[#b45309]">准</span>
          )}
          {!item.identifier_kind && <span className="text-[10px] text-text-placeholder">—</span>}
        </td>
        <td
          className="cursor-pointer px-3 py-1 align-middle text-xs leading-4 text-text-tertiary"
          title="点击查看完整规则要点"
          onClick={() => setViewType(toTypeForm(item))}
        >
          <div className="line-clamp-5 break-words whitespace-pre-wrap transition-colors hover:text-text-secondary">
            {item.rule}
          </div>
        </td>
        <td className="w-14 border-l border-divider-subtle px-3 py-1 text-center align-middle">
          <div className="flex justify-center gap-1">
            <Button
              variant="ghost"
              size="small"
              className="px-1"
              disabled={locked || disabled}
              onClick={(e) => {
                e.stopPropagation()
                setTypeForm(toTypeForm(item))
              }}
              title={locked ? '该类型已停用，不可编辑' : '编辑'}
            >
              <i className="i-ri-edit-line size-4" />
            </Button>
            <Button
              variant="ghost"
              tone="destructive"
              size="small"
              className="px-1"
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation()
                setDeleteConfirmId(item.id)
              }}
              title="删除"
            >
              <i className="i-ri-delete-bin-line size-4" />
            </Button>
          </div>
        </td>
      </tr>
    )
  }

  return (
    <div className="space-y-6">
      <section>
        <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
          <i className="i-ri-shield-keyhole-line size-4 shrink-0 text-text-secondary" />
          MemPrivacy模型敏感信息范围
        </div>
        <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
          {/* 顶部：说明 + 计数/全选/清空 */}
          <div className="flex items-start justify-between gap-6">
            <p className="text-xs leading-5 text-text-tertiary">仅 MemPrivacy 模式 2/3 生效。</p>
            <div className="flex shrink-0 items-center gap-2 pt-0.5">
              <span className="text-xs text-text-tertiary">
                已选
                {' '}
                {activeCount}
                {' / '}
                {types.length}
                {' '}
                项
              </span>
              <Button variant="ghost-accent" size="small" disabled={disabled} onClick={selectAll}>全选</Button>
              <Button variant="ghost-accent" size="small" disabled={disabled} onClick={clearAll}>清空</Button>
              <span className="h-3 w-px bg-divider-subtle" />
              <Button
                variant="ghost-accent"
                size="small"
                disabled={disabled}
                onClick={() => {
                  setSnapName(`任务快照 ${new Date().toLocaleString('zh-CN', { hour12: false })}`)
                  setSnapSaveOpen(true)
                }}
              >
                存为快照
              </Button>
              <Button variant="ghost-accent" size="small" disabled={disabled} onClick={() => { void openSnapDialog() }}>
                加载快照
              </Button>
              <Button variant="ghost-accent" size="small" loading={previewLoading} onClick={() => { void handlePreviewPrompt() }}>
                Prompt 预览
              </Button>
              <span className="h-3 w-px bg-divider-subtle" />
              <Button variant="ghost-accent" size="small" onClick={expandAllGroups}>全部展开</Button>
              <Button variant="ghost-accent" size="small" onClick={collapseAllGroups}>全部折叠</Button>
            </div>
          </div>

          {/* 左树右表 */}
          <div className="mt-4 flex items-start gap-4">
            <div className="w-56 shrink-0 rounded-lg border border-components-panel-border py-1.5">
              {treeData.map((node) => {
                const expanded = expandedLevels.has(node.level)
                const isLevelSelected = effectiveSelection.level === node.level && effectiveSelection.group === null
                const toggleExpanded = () => {
                  setExpandedLevels((prev) => {
                    const next = new Set(prev)
                    if (next.has(node.level))
                      next.delete(node.level)
                    else
                      next.add(node.level)
                    return next
                  })
                }
                return (
                  <div key={node.level}>
                    <div
                      className={cn('flex cursor-pointer items-center gap-x-1 px-2 py-1.5', isLevelSelected ? 'bg-state-base-hover' : 'hover:bg-state-base-hover')}
                      onClick={() => setSelectedNode({ level: node.level, group: null })}
                    >
                      <i
                        className={cn('i-ri-arrow-down-s-line size-4 shrink-0 text-text-tertiary transition-transform duration-200', !expanded && '-rotate-90')}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleExpanded()
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate system-xs-semibold text-text-secondary">{getLevelInfo(node.level).title.split('·')[0]?.trim()}</span>
                      <span className="shrink-0 text-xs text-text-tertiary">
                        {node.checked}
                        /
                        {node.total}
                      </span>
                    </div>
                    {expanded && node.groups.map((g) => {
                      const gName = g.raw || '未分组'
                      const isGroupSelected = effectiveSelection.level === node.level && effectiveSelection.group === g.raw
                      return (
                        <div
                          key={g.raw}
                          className={cn(
                            'mr-1.5 ml-5 flex cursor-pointer items-center gap-x-1 rounded px-2 py-1',
                            isGroupSelected ? 'bg-state-base-hover system-xs-semibold text-text-primary' : 'hover:bg-state-base-hover',
                          )}
                          onClick={() => setSelectedNode({ level: node.level, group: g.raw })}
                        >
                          <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">{gName}</span>
                          <span className="shrink-0 text-xs text-text-tertiary">
                            {g.checked}
                            /
                            {g.count}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>

            <div className="min-w-0 flex-1">
              {[effectiveSelection.level].map((level) => {
                const levelInfo = getLevelInfo(level)
                const levelRow = value.levels.find(item => item.level === level)
                const groupTypes = types.filter(item => item.privacy_level === level)
                const subgroupMap = new Map<string, DocMaskingScopeTypeSetting[]>()
                groupTypes.forEach((item) => {
                  const raw = item.group?.trim() || ''
                  const list = subgroupMap.get(raw)
                  if (list)
                    list.push(item)
                  else
                    subgroupMap.set(raw, [item])
                })
                const subgroups = Array.from(subgroupMap.entries()).map(([raw, items]) => ({ raw, items }))
                const singleGroupMode = effectiveSelection.group !== null
                const visibleSubgroups = singleGroupMode
                  ? subgroups.filter(sg => sg.raw === effectiveSelection.group)
                  : subgroups
                const scopeItems = singleGroupMode ? (visibleSubgroups[0]?.items ?? []) : groupTypes
                const scopeActive = scopeItems.filter(item => !item.ui_disabled)
                const scopeCheckedCount = scopeActive.filter(item => item.enabled).length
                const scopeAll = scopeCheckedCount === scopeActive.length && scopeActive.length > 0
                const scopeSome = scopeCheckedCount > 0 && !scopeAll
                const headerTitle = singleGroupMode ? (effectiveSelection.group || '未分组') : levelInfo.title
                const tbodyContent = singleGroupMode
                  ? (visibleSubgroups[0]?.items ?? []).map(renderTypeRow)
                  : visibleSubgroups.map((sg) => {
                      const sgKey = subgroupKey(level, sg.raw)
                      const sgExpanded = expandedGroups.has(sgKey)
                      const sgActive = sg.items.filter(item => !item.ui_disabled)
                      const sgCheckedCount = sgActive.filter(item => item.enabled).length
                      const sgName = sg.raw || '未分组'
                      return (
                        <Fragment key={sgKey}>
                          <tr
                            className="cursor-pointer border-t border-divider-subtle bg-components-input-bg-normal hover:bg-state-base-hover"
                            onClick={() => {
                              setExpandedGroups((prev) => {
                                const next = new Set(prev)
                                if (next.has(sgKey))
                                  next.delete(sgKey)
                                else
                                  next.add(sgKey)
                                return next
                              })
                            }}
                          >
                            <td colSpan={8} className="px-3 py-1.5">
                              <div className="flex items-center gap-x-2">
                                <i className={cn('i-ri-arrow-down-s-line size-4 shrink-0 text-text-tertiary transition-transform duration-200', !sgExpanded && '-rotate-90')} />
                                <span className="system-xs-semibold text-text-secondary">{sgName}</span>
                                <span className="text-xs text-text-tertiary">
                                  {sgCheckedCount}
                                  /
                                  {sg.items.length}
                                </span>
                              </div>
                            </td>
                          </tr>
                          {sgExpanded && sg.items.map(renderTypeRow)}
                        </Fragment>
                      )
                    })
                return (
                  <div key={level} className="mt-1.5">
                    <div className="flex items-center justify-between gap-4">
                      <label className="flex cursor-pointer items-center gap-x-2">
                        <Checkbox
                          checked={scopeAll}
                          indeterminate={scopeSome}
                          onCheckedChange={checked => !disabled && toggleGroup(level, singleGroupMode ? effectiveSelection.group : null, !!checked)}
                          disabled={disabled}
                          aria-label={headerTitle}
                        />
                        <span className="system-sm-medium text-text-secondary">{headerTitle}</span>
                        <span className="text-xs text-text-tertiary">
                          {scopeCheckedCount}
                          /
                          {scopeItems.length}
                        </span>
                      </label>
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs text-text-tertiary">{levelInfo.core}</span>
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => levelRow && openLevelEdit(levelRow)}
                          disabled={!levelRow || disabled}
                          title="编辑级别英文文案（写入 prompt）"
                          className="shrink-0 px-1"
                        >
                          <i className="i-ri-translate-2 size-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => openAddType(level)}
                          disabled={disabled}
                          title="添加类型"
                          className="shrink-0 px-1"
                        >
                          <i className="i-ri-add-line size-4" />
                        </Button>
                      </div>
                    </div>
                    <div className="mt-2 overflow-x-auto rounded-lg border border-components-panel-border">
                      <table className="w-full table-fixed text-left text-sm">
                        <thead className="bg-components-input-bg-normal">
                          <tr>
                            <th className="w-14 px-3 py-1 text-center text-xs font-semibold text-text-primary">勾选</th>
                            <th className="w-12 border-l border-divider-subtle px-3 py-1 text-center text-xs font-semibold text-text-primary">排序</th>
                            <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">编号</th>
                            <th className="w-28 px-3 py-1 text-xs font-semibold text-text-primary">名称</th>
                            <th className="w-28 px-3 py-1 text-xs font-semibold text-text-primary">English Tag</th>
                            <th className="w-24 px-3 py-1 text-xs font-semibold text-text-primary">标识符类别</th>
                            <th className="px-3 py-1 text-xs font-semibold text-text-primary">规则要点</th>
                            <th className="w-14 border-l border-divider-subtle px-3 py-1 text-center text-xs font-semibold text-text-primary">操作</th>
                          </tr>
                        </thead>
                        <tbody>{tbodyContent}</tbody>
                      </table>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </section>

      {/* GB/T 42460 标识符清单 */}
      <section>
        <div className="rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
          <div className="mb-3 flex items-center gap-2">
            <i className="i-ri-shield-keyhole-line size-3.5 shrink-0 text-text-tertiary" />
            <span className="system-md-semibold text-text-secondary">标识符清单</span>
            <span className="text-xs text-text-tertiary">依据 GB/T 42460，仅汇总已配置的直接 / 准标识符</span>
          </div>
          <div className="flex gap-8">
            {renderIdentifierGroup('直接标识符', directTypes)}
            {renderIdentifierGroup('准标识符', quasiTypes)}
          </div>
        </div>
      </section>

      {/* Prompt 固定段落参数 */}
      <section>
        <div className="rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
          <div className="mb-3 flex items-center gap-2">
            <i className="i-ri-lock-line size-3.5 shrink-0 text-text-tertiary" />
            <span className="system-md-semibold text-text-secondary">Prompt 固定段落参数</span>
          </div>
          <p className="mb-3 text-xs leading-5 text-text-tertiary">
            以下是检测 prompt 中除 PL2-PL4 分级定义（由上方表格编辑）外的全部固定段落；修改会写入任务参数快照，运行时检测 prompt 由任务快照中的这些段落与上方分级/类型配置拼装。
          </p>
          <div className="space-y-3">
            {STATIC_SECTIONS.map(section => (
              <div key={section.key} className="rounded-lg border border-divider-subtle">
                <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="system-xs-semibold text-text-secondary">{section.title}</span>
                    <span title={section.tip} className="inline-flex cursor-help items-center text-text-tertiary">
                      <i className="i-ri-question-line size-3.5" />
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="small"
                      className="px-1"
                      disabled={disabled}
                      title="编辑本段提示文案"
                      onClick={() => {
                        setTipEditKey(section.key)
                        setTipDraft(value.static_tips?.[section.key] || section.tip)
                      }}
                    >
                      <i className="i-ri-question-line size-3.5" />
                    </Button>
                    {section.editable && (
                      <Button
                        variant="ghost"
                        size="small"
                        className="px-1"
                        disabled={disabled}
                        title="编辑本段内容"
                        onClick={() => {
                          setSectionEditKey(section.key)
                          setSectionDraft(value.static_sections?.[section.key] || '')
                        }}
                      >
                        <i className="i-ri-edit-line size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
                <div className="mx-3 mb-2 max-h-32 overflow-y-auto rounded-md border border-divider-subtle bg-components-input-bg-normal px-2 py-1.5 text-xs leading-5 whitespace-pre-wrap text-text-tertiary">
                  {value.static_sections?.[section.key] || ''}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 类型查看 / 编辑弹窗 */}
      <Dialog
        open={!!typeForm}
        onOpenChange={(open) => {
          if (!open)
            setTypeForm(null)
        }}
      >
        <DialogContent className="max-h-[85vh] w-[560px] overflow-y-auto rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {typeForm?.isNew ? '新增敏感类型' : '编辑敏感类型'}
          </DialogTitle>
          {typeForm && (
            <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
              <div className="flex flex-col gap-1">
                <span className={fieldLabelClass}>所属级别（保存后自动移动分级表，prompt 实时拼装无需重启）</span>
                <RadioGroup
                  value={typeForm.privacy_level}
                  onValueChange={v => updateFormField('privacy_level', v)}
                  className="flex w-full flex-col items-start gap-y-1.5"
                >
                  {LEVEL_GROUPS.map(level => (
                    <label key={level} className="flex w-full cursor-pointer items-center gap-1.5">
                      <Radio value={level} disabled={disabled} />
                      <span className="text-xs text-text-secondary">{getLevelInfo(level).opt}</span>
                    </label>
                  ))}
                </RadioGroup>
              </div>

              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>标识符类别（GB/T 42460，用于去标识化效果定级）</span>
                <select
                  value={typeForm.identifier_kind}
                  disabled={disabled}
                  onChange={e => updateFormField('identifier_kind', e.target.value)}
                  className="h-8 w-full rounded-md border border-divider-deep bg-components-input-bg-normal px-2 text-xs text-text-primary focus:border-components-input-border-active focus:outline-none"
                >
                  <option value="">非标识符（不参与标识度评估）</option>
                  <option value="direct">直接标识符</option>
                  <option value="quasi">准标识符</option>
                </select>
                <span className={hintClass}>直接标识符可单独识别个人；准标识符需与其他信息结合才能识别。安全凭证、通信内容等留空（非标识符）。</span>
              </label>

              {!typeForm.isNew && (
                <label className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>排序权重（数字越小越靠前，仅影响同级别及 prompt 内排序）</span>
                  <Input
                    type="number"
                    min={0}
                    value={typeForm.sort_order}
                    disabled={disabled}
                    onChange={e => updateFormField('sort_order', Number.isNaN(Number(e.target.value)) ? 0 : Number(e.target.value))}
                    className="w-24"
                  />
                </label>
              )}

              <div className="flex flex-col gap-1">
                <span className={fieldLabelClass}>图像遮盖字符规则（仅黑色方块模式生效；支持负数，-1=末字符，-2=倒数第2字符；修改后需重检测+保存才重烧副本）</span>
                <div className="flex flex-wrap items-center gap-4">
                  <RadioGroup
                    value={typeForm.maskUseCustom ? 'custom' : 'all'}
                    onValueChange={v => updateFormField('maskUseCustom', v === 'custom')}
                    className="flex items-center gap-x-4"
                  >
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Radio value="all" disabled={disabled} />
                      <span className="text-xs text-text-secondary">全部遮盖</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Radio value="custom" disabled={disabled} />
                      <span className="text-xs text-text-secondary">自定义区间</span>
                    </label>
                  </RadioGroup>
                  {typeForm.maskUseCustom && (
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs whitespace-nowrap text-text-secondary">从第</span>
                      <Input
                        value={typeForm.maskStart}
                        disabled={disabled}
                        onChange={e => updateFormField('maskStart', e.target.value)}
                        placeholder="如 2 或 -3"
                        className="w-20 text-center"
                      />
                      <span className="text-xs whitespace-nowrap text-text-secondary">到第</span>
                      <Input
                        value={typeForm.maskEnd}
                        disabled={disabled}
                        onChange={e => updateFormField('maskEnd', e.target.value)}
                        placeholder="留空=最后"
                        className="w-20 text-center"
                      />
                      <span className="text-xs whitespace-nowrap text-text-secondary">个字符</span>
                    </div>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>名称（中文）</span>
                  <Input
                    value={typeForm.label_zh}
                    disabled={disabled}
                    onChange={e => updateFormField('label_zh', e.target.value)}
                    placeholder="中文名称"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>English Tag（模型输出标签）</span>
                  <Input
                    value={typeForm.label_en}
                    disabled={disabled}
                    onChange={e => updateFormField('label_en', e.target.value)}
                    placeholder="英文 Tag"
                    className="font-mono"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>主题分组（中文）</span>
                  <Input
                    value={typeForm.group}
                    disabled={disabled}
                    onChange={e => updateFormField('group', e.target.value)}
                    placeholder="主题分组"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>主题分组（English，写入 prompt）</span>
                  <Input
                    value={typeForm.group_en}
                    disabled={disabled}
                    onChange={e => updateFormField('group_en', e.target.value)}
                    placeholder="如 Auth/Account"
                    className="font-mono"
                  />
                </label>
              </div>

              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>别名（英文，逗号或换行分隔）</span>
                <Textarea
                  value={typeForm.aliases}
                  onValueChange={v => updateFormField('aliases', v)}
                  disabled={disabled}
                  placeholder="如：Social Security Number, SSN, ssn（逗号或换行分隔）"
                  rows={2}
                  className="font-mono text-xs"
                />
                <span className={hintClass}>仅用于输出归一化，不写入 prompt；模型输出命中别名时归入本类型。匹配区分大小写 — 如需大小写变体请分别添加。</span>
              </label>

              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>规则要点（中文说明，优先进prompt）</span>
                <Textarea
                  value={typeForm.rule}
                  onValueChange={v => updateFormField('rule', v)}
                  disabled={disabled}
                  placeholder="规则要点（用于指导模型检测）"
                  rows={2}
                  className="text-xs"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>规则要点（English，无中文说明才写入 prompt）</span>
                <Textarea
                  value={typeForm.rule_en}
                  onValueChange={v => updateFormField('rule_en', v)}
                  disabled={disabled}
                  placeholder="英文规则片段（规则要点为空时的回退内容）"
                  rows={2}
                  className="text-xs"
                />
                <span className={hintClass}>检测 prompt 的 Classification Rules 为每个类型渲染独立条目（所有类型统一处理）；内容优先使用「规则要点」，此处英文规则仅当规则要点为空时作为回退进入条目，保存后下次检测与预览即生效。</span>
              </label>

              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>Note 子注释（English，写入 prompt）</span>
                <Textarea
                  value={typeForm.rule_note_en}
                  onValueChange={v => updateFormField('rule_note_en', v)}
                  disabled={disabled}
                  placeholder="如 Transaction records/Bill details require judgment based on specific purpose"
                  rows={2}
                  className="text-xs"
                />
                <span className={hintClass}>作为该类型分组的 *[Note]* 子子弹渲染进检测 prompt；留空则不渲染。当前仅个别类型使用（如交易记录的按用途判断说明）。</span>
              </label>

              <div className="mt-2 flex justify-end gap-2">
                <Button variant="secondary" size="small" onClick={() => setTypeForm(null)}>取消</Button>
                <Button variant="primary" size="small" onClick={handleSaveTypeForm} disabled={disabled}>保存</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 类型只读查看弹窗 */}
      <Dialog
        open={!!viewType}
        onOpenChange={(open) => {
          if (!open)
            setViewType(null)
        }}
      >
        <DialogContent className="max-h-[85vh] w-[560px] overflow-y-auto rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">查看敏感类型</DialogTitle>
          {viewType && (
            <div className="mt-4 flex flex-col gap-2.5 px-1 pb-2 text-xs leading-5">
              <div>
                <span className="text-text-tertiary">所属级别：</span>
                <span className="text-text-secondary">{getLevelInfo(viewType.privacy_level).opt}</span>
              </div>
              <div>
                <span className="text-text-tertiary">编号：</span>
                <span className="font-mono text-text-secondary">{viewType.code}</span>
              </div>
              <div>
                <span className="text-text-tertiary">名称：</span>
                <span className="text-text-primary">{viewType.label_zh}</span>
              </div>
              <div>
                <span className="text-text-tertiary">English Tag：</span>
                <span className="font-mono text-text-secondary">{viewType.label_en}</span>
              </div>
              <div>
                <span className="text-text-tertiary">主题分组：</span>
                <span className="text-text-secondary">
                  {viewType.group || '未分组'}
                  {viewType.group_en ? ` / ${viewType.group_en}` : ''}
                </span>
              </div>
              <div>
                <span className="text-text-tertiary">标识符类别：</span>
                <span className="text-text-secondary">
                  {viewType.identifier_kind === 'direct' ? '直接标识符' : viewType.identifier_kind === 'quasi' ? '准标识符' : '非标识符'}
                </span>
              </div>
              <div>
                <span className="text-text-tertiary">排序权重：</span>
                <span className="text-text-secondary">{viewType.sort_order}</span>
              </div>
              <div>
                <span className="text-text-tertiary">图像遮盖字符规则：</span>
                <span className="text-text-secondary">
                  {viewType.maskUseCustom ? `从第 ${viewType.maskStart} 到第 ${viewType.maskEnd || '最后'} 个字符` : '全部遮盖'}
                </span>
              </div>
              <div>
                <span className="text-text-tertiary">别名：</span>
                <span className="font-mono whitespace-pre-wrap text-text-secondary">{viewType.aliases || '—'}</span>
              </div>
              <div>
                <span className="text-text-tertiary">规则要点（中文）：</span>
                <div className="mt-0.5 whitespace-pre-wrap text-text-secondary">{viewType.rule || '—'}</div>
              </div>
              <div>
                <span className="text-text-tertiary">规则要点（English）：</span>
                <div className="mt-0.5 whitespace-pre-wrap text-text-secondary">{viewType.rule_en || '—'}</div>
              </div>
              <div>
                <span className="text-text-tertiary">Note 子注释（English）：</span>
                <div className="mt-0.5 whitespace-pre-wrap text-text-secondary">{viewType.rule_note_en || '—'}</div>
              </div>
              <div className="mt-2 flex justify-end">
                <Button variant="secondary" size="small" onClick={() => setViewType(null)}>关闭</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 级别英文文案编辑弹窗 */}
      <Dialog
        open={!!levelForm}
        onOpenChange={(open) => {
          if (!open)
            setLevelForm(null)
        }}
      >
        <DialogContent className="max-h-[85vh] w-[560px] overflow-y-auto rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            编辑
            {' '}
            {levelForm?.level || ''}
            {' '}
            级别英文文案
          </DialogTitle>
          {levelForm && (
            <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
              <p className={hintClass}>以下英文文案将渲染进检测 prompt 该级别的标题与定义段落；保存后下次检测即按新文案拼装生效。</p>
              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>标题后缀（括号）</span>
                <Input
                  value={levelForm.heading_tag_en}
                  disabled={disabled}
                  onChange={e => setLevelForm(prev => (prev ? { ...prev, heading_tag_en: e.target.value } : prev))}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>标题（【】内英文）</span>
                <Input
                  value={levelForm.heading_en}
                  disabled={disabled}
                  onChange={e => setLevelForm(prev => (prev ? { ...prev, heading_en: e.target.value } : prev))}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>Definition 正文</span>
                <div className={hintClass}>中文为默认英文文案的参考翻译；若修改了英文内容，中文不会同步更新。</div>
                <div className={`${hintClass} mb-1`}>{getLevelInfo(levelForm.level).defHint}</div>
                <Textarea
                  value={levelForm.definition_en}
                  onValueChange={v => setLevelForm(prev => (prev ? { ...prev, definition_en: v } : prev))}
                  disabled={disabled}
                  rows={3}
                  className="text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className={fieldLabelClass}>Core Standard 正文</span>
                <div className={`${hintClass} mb-1`}>{getLevelInfo(levelForm.level).coreHint}</div>
                <Textarea
                  value={levelForm.core_standard_en}
                  onValueChange={v => setLevelForm(prev => (prev ? { ...prev, core_standard_en: v } : prev))}
                  disabled={disabled}
                  rows={2}
                  className="text-xs"
                />
              </label>
              <div className="mt-2 flex justify-end gap-2">
                <Button variant="secondary" size="small" onClick={() => setLevelForm(null)}>取消</Button>
                <Button variant="primary" size="small" onClick={saveLevelForm} disabled={disabled}>保存</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 固定段落编辑弹窗 */}
      <Dialog
        open={sectionEditKey !== null}
        onOpenChange={(open) => {
          if (!open)
            setSectionEditKey(null)
        }}
      >
        <DialogContent className="w-[620px] rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            编辑「
            {STATIC_SECTIONS.find(item => item.key === sectionEditKey)?.title || ''}
            」固定段落
          </DialogTitle>
          <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
            <p className={hintClass}>将修改写入任务参数快照并立即对后续检测生效，确认保存？</p>
            <Textarea
              value={sectionDraft}
              onValueChange={setSectionDraft}
              disabled={disabled}
              rows={12}
              className="font-mono text-xs"
            />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="small" onClick={() => setSectionEditKey(null)}>取消</Button>
              <Button variant="primary" size="small" onClick={saveSection} disabled={disabled}>保存</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* 提示文案编辑弹窗 */}
      <Dialog
        open={tipEditKey !== null}
        onOpenChange={(open) => {
          if (!open)
            setTipEditKey(null)
        }}
      >
        <DialogContent className="w-[560px] rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            编辑「
            {STATIC_SECTIONS.find(item => item.key === tipEditKey)?.title || ''}
            」提示文案
          </DialogTitle>
          <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
            <p className={hintClass}>此处修改的是本段标题旁问号图标的中文提示文案，仅用于界面说明，不会写入检测 prompt。</p>
            <Textarea
              value={tipDraft}
              onValueChange={setTipDraft}
              disabled={disabled}
              rows={5}
              className="text-xs"
            />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="small" onClick={() => setTipEditKey(null)}>取消</Button>
              <Button variant="primary" size="small" onClick={saveTip} disabled={disabled}>保存</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* 删除确认 */}
      <AlertDialog
        open={deleteConfirmId !== null}
        onOpenChange={open => !open && setDeleteConfirmId(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              确认删除该类型？
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              删除后「
              {deleteTarget?.label_zh ?? ''}
              」将不再参与检测，历史检测结果不受影响。
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>取消</AlertDialogCancelButton>
            <AlertDialogConfirmButton
              onClick={() => {
                if (deleteConfirmId)
                  handleDeleteType(deleteConfirmId)
              }}
            >
              确定
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>

      {/* Prompt 预览（按当前任务快照配置在内存中拼装，不落库） */}
      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-h-[85vh] w-[760px] overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            Prompt 预览
          </DialogTitle>
          {previewLoading
            ? <div className="mt-4 text-xs text-text-tertiary">正在拼装 Prompt…</div>
            : (
                <pre className="mt-3 max-h-[60vh] overflow-auto rounded-md border border-divider-subtle bg-components-input-bg-normal p-3 text-xs leading-5 whitespace-pre-wrap text-text-secondary">
                  {previewText || '（空）'}
                </pre>
              )}
        </DialogContent>
      </Dialog>

      {/* 加载勾选快照 */}
      <Dialog open={snapDialogOpen} onOpenChange={setSnapDialogOpen}>
        <DialogContent className="max-h-[85vh] w-[560px] overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            加载勾选快照
          </DialogTitle>
          <p className="mt-1 text-xs leading-5 text-text-tertiary">
            加载后仅恢复当前任务的勾选状态，不会写入系统设置；点击保存后才会写入任务参数。
          </p>
          <div className="mt-4 max-h-[50vh] space-y-2 overflow-y-auto">
            {snapListLoading && <div className="text-xs text-text-tertiary">加载中…</div>}
            {!snapListLoading && snapList.length === 0 && <div className="text-xs text-text-tertiary">暂无快照</div>}
            {!snapListLoading && snapList.map(snap => (
              <div key={snap.id} className="flex items-center justify-between gap-3 rounded-lg border border-divider-subtle px-3 py-2">
                <div className="min-w-0">
                  <div className="truncate text-sm text-text-primary">{snap.name}</div>
                  <div className="text-xs text-text-tertiary">
                    已选
                    {' '}
                    {snap.enabled_count}
                    {' '}
                    项 · 更新于
                    {' '}
                    {snap.updated_at || '—'}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost-accent" size="small" disabled={disabled} onClick={() => handleApplySnapshot(snap)}>加载</Button>
                  <Button variant="ghost" tone="destructive" size="small" disabled={disabled} onClick={() => setSnapDeleteId(snap.id)}>删除</Button>
                </div>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* 存为勾选快照 */}
      <Dialog open={snapSaveOpen} onOpenChange={open => !open && !snapSaving && setSnapSaveOpen(false)}>
        <DialogContent className="w-[460px] overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg p-6">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            存为勾选快照
          </DialogTitle>
          <p className="mt-1 text-xs leading-5 text-text-tertiary">
            将当前已勾选的
            {' '}
            {activeCount}
            {' '}
            项保存为系统范围快照，可在设置页与自定义参数页加载；同名快照会被覆盖。
          </p>
          <Input
            className="mt-3"
            value={snapName}
            onChange={e => setSnapName(e.target.value)}
            placeholder="请输入快照名称"
            disabled={snapSaving}
          />
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" size="small" disabled={snapSaving} onClick={() => setSnapSaveOpen(false)}>取消</Button>
            <Button variant="primary" size="small" loading={snapSaving} onClick={() => { void handleSaveSnapshot() }}>保存</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 删除快照确认 */}
      <AlertDialog open={snapDeleteId !== null} onOpenChange={open => !open && !snapDeleting && setSnapDeleteId(null)}>
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              确认删除该快照？
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              删除后不可恢复；已保存到任务中的参数快照不受影响。
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>取消</AlertDialogCancelButton>
            <AlertDialogConfirmButton onClick={() => { void handleDeleteSnapshot() }}>确定</AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default ScopeEditor
