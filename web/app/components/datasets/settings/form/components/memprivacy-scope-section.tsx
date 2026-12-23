'use client'
import type { MpPromptLevel, MpScopeSnapshot, MpScopeType, MpStaticSections } from '@/service/knowledge/ner'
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
import dayjs from 'dayjs'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Infotip } from '@/app/components/base/infotip'
import { Markdown } from '@/app/components/base/markdown'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import {
  createMemprivacyCustomType,
  deleteMemprivacyScopeSnapshot,
  deleteMemprivacyScopeType,
  fetchMemprivacyPromptPreview,
  fetchMemprivacyScope,
  fetchMemprivacyScopeSnapshots,
  saveMemprivacyScope,
  saveMemprivacyScopeSnapshot,
  updateMemprivacyPromptLevel,
  updateMemprivacyScopeType,
  updateMemprivacyStaticSection,
} from '@/service/knowledge/ner'

// MemPrivacy 文本检测（模式 2/3）的敏感信息类型管理清单。
// 类型定义（28 个内置类型 + 管理员自定义类型）持久化在 memprivacy_scope_types
// 表，是检测时的唯一数据源（任务级加载一次）；勾选状态对应行内 enabled 字段。
// 级别（PL4/3/2）的英文标题/定义/核心标准存在 memprivacy_prompt_levels 表。
// 7 段固定文本存在 code_dictionary（code_type='mpstatic' 的 code_content）。
// 检测时 prompt 完全由这些数据库表现拼装（运行时不再读取 detect.txt）；
// 「Prompt 预览」按当前配置拼装一次并弹出全文供查阅（只读，不再有差异比对/
// 覆盖）。每个检测任务启动时会把当次拼装的模板（占位符原样、不含对话）存档
// 到任务行，可在检测任务列表中打开新窗口查阅。所有类型均可删除（含内置类型
// 与已停用行），删除后下一次检测的拼装结果自动生效。正则+RaNER 模式（mode=1）
// 与图像检测不受影响。

const LEVEL_GROUPS = ['PL4', 'PL3', 'PL2'] as const

// Prompt 固定段落：key -> i18n 标题 key（提示文案已迁移至数据库 code_type='mptip'，不再走 i18n）
const STATIC_SECTION_META = [
  { key: 'role_task', titleKey: 'form.mpScope.staticRoleTask' },
  { key: 'core_principles', titleKey: 'form.mpScope.staticCorePrinciples' },
  { key: 'pl1_negatives', titleKey: 'form.mpScope.staticPl1Negatives' },
  { key: 'granularity', titleKey: 'form.mpScope.staticGranularity' },
  { key: 'output_format', titleKey: 'form.mpScope.staticOutputFormat' },
  { key: 'few_shot', titleKey: 'form.mpScope.staticFewShot' },
  { key: 'input_anchor', titleKey: 'form.mpScope.staticInputAnchor' },
] as const

// 主题分组折叠状态的 key：级别 + 原始分组名（空分组名用 ∅ 占位，显示为「未分组」）
const subgroupKey = (level: string, rawGroup: string) => `${level}::${rawGroup || '∅'}`

// 别名编辑框支持英文逗号、中文逗号、换行混填；拆分后去空白、按首次出现顺序去重
// （归一化匹配区分大小写，故不做大小写折叠）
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

type EditableScopeType = MpScopeType & { isNew?: boolean }

type TypeFormState = {
  id?: string
  privacy_level: string
  label_en: string
  label_zh: string
  group: string
  group_en: string
  rule: string
  rule_en: string
  rule_note_en: string
  // 编辑态用纯文本维护（逗号/换行分隔），保存时拆成数组
  aliases: string
  // GB/T 42460 标识符类别：'direct'(直接标识符) | 'quasi'(准标识符) | ''(非标识符，不参与标识度评估)
  identifier_kind: string
  // 图像遮盖字符规则：maskUseCustom=false = 全部遮盖（默认）；
  // true = 按 maskStart/maskEnd（1-based，负数倒数，end 留空=到最后）区间遮盖
  maskUseCustom: boolean
  maskStart: string
  maskEnd: string
  sort_order: number
  is_builtin: boolean
  isNew: boolean
}

// "start,end" 规则串 -> 表单编辑态；空/非法 = 全部遮盖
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

// 快照默认名称/列表时间统一用本地时区的 MM/DD HH:mm（与检测任务列表一致）
const formatSnapshotClock = (date: Date): string => dayjs(date).format('MM/DD HH:mm')

// 后端返回 ISO(UTC) 时间 -> 本地 MM/DD HH:mm；空值返回空串
const formatSnapshotTimestamp = (iso?: string | null): string => (iso ? dayjs(iso).format('MM/DD HH:mm') : '')

const blankTypeForm = (level: string): TypeFormState => ({
  privacy_level: level,
  label_en: '',
  label_zh: '',
  group: '',
  group_en: '',
  rule: '',
  rule_en: '',
  rule_note_en: '',
  aliases: '',
  identifier_kind: '',
  maskUseCustom: false,
  maskStart: '',
  maskEnd: '',
  sort_order: 0,
  is_builtin: false,
  isNew: true,
})

const MemprivacyScopeSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()
  const [types, setTypes] = useState<EditableScopeType[]>([])
  const [levels, setLevels] = useState<MpPromptLevel[]>([])
  const [staticSections, setStaticSections] = useState<Partial<MpStaticSections>>({})
  const [staticTips, setStaticTips] = useState<Partial<MpStaticSections>>({})
  // 编辑中的正文/提示草稿；加载时从 staticSections/staticTips 复制，与原值 diff 出本段是否有改动
  const [staticDraft, setStaticDraft] = useState<Partial<MpStaticSections>>({})
  const [tipDraft, setTipDraft] = useState<Partial<MpStaticSections>>({})
  const [staticOpen, setStaticOpen] = useState(false)
  // 当前正在编辑提示文案的段 key（弹框）；null 表示无弹框
  const [tipEditingKey, setTipEditingKey] = useState<keyof MpStaticSections | null>(null)
  // 逐段保存：正在保存正文的段 key
  const [savingSectionKey, setSavingSectionKey] = useState<keyof MpStaticSections | null>(null)
  // 提示文案保存：正在保存提示的段 key（与正文保存互不干扰）
  const [savingTipKey, setSavingTipKey] = useState<keyof MpStaticSections | null>(null)
  // 保存确认弹窗
  const [confirmSaveKey, setConfirmSaveKey] = useState<keyof MpStaticSections | null>(null)
  const [checkedCodes, setCheckedCodes] = useState<Set<string>>(new Set())
  // 主题分组展开状态：集合内为已展开的分组 key；默认全部收起
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  const [loaded, setLoaded] = useState(false)
  // 保存生效（写入 enabled）的提交中状态
  const [saving, setSaving] = useState(false)
  // ---- 勾选快照：每次保存按名字存一份，加载时恢复整批勾选 ----
  const [snapshotList, setSnapshotList] = useState<MpScopeSnapshot[]>([])
  const [snapshotListLoading, setSnapshotListLoading] = useState(false)
  const [saveSnapshotOpen, setSaveSnapshotOpen] = useState(false)
  const [snapshotNameDraft, setSnapshotNameDraft] = useState('')
  const [snapshotSaving, setSnapshotSaving] = useState(false)
  const [loadSnapshotOpen, setLoadSnapshotOpen] = useState(false)
  // 同名快照覆盖确认：待提交的名称与 codes
  const [overwriteTarget, setOverwriteTarget] = useState<{ name: string, codes: string[] } | null>(null)
  // 删除快照确认
  const [snapshotDeleteTarget, setSnapshotDeleteTarget] = useState<MpScopeSnapshot | null>(null)
  const [snapshotDeleting, setSnapshotDeleting] = useState(false)
  // 类型编辑弹窗（含新增）
  const [typeForm, setTypeForm] = useState<TypeFormState | null>(null)
  const [formSaving, setFormSaving] = useState(false)
  // 类型只读查阅弹窗：表单结构与编辑弹窗完全一致，仅内容不可修改
  const [viewType, setViewType] = useState<TypeFormState | null>(null)
  // 级别英文文案编辑弹窗
  const [levelForm, setLevelForm] = useState<MpPromptLevel | null>(null)
  const [levelSaving, setLevelSaving] = useState(false)
  // Prompt 预览弹窗（只读：按当前配置拼装一次全文）
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewText, setPreviewText] = useState('')
  // 删除确认
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  // 左侧树形导航：当前选中节点（level 必选；group 为 null 表示该级别全部）
  const [selectedNode, setSelectedNode] = useState<{ level: string, group: string | null } | null>(null)
  // 树一级节点展开状态：默认全部展开
  const [expandedLevels, setExpandedLevels] = useState<Set<string>>(() => new Set(LEVEL_GROUPS))

  useEffect(() => {
    fetchMemprivacyScope()
      .then((res) => {
        setTypes(res.types ?? [])
        setLevels(res.levels ?? [])
        setStaticSections(res.static_sections ?? {})
        setStaticTips(res.static_tips ?? {})
        setStaticDraft(res.static_sections ?? {})
        setTipDraft(res.static_tips ?? {})
        setCheckedCodes(new Set((res.types ?? []).filter(item => item.enabled).map(item => item.code)))
      })
      .catch(() => {
        toast.error(t('form.mpScope.loadError', { ns: 'datasetSettings' }))
      })
      .finally(() => setLoaded(true))
  }, [t])

  const toggleOne = useCallback((code: string, checked: boolean) => {
    setCheckedCodes((prev) => {
      const next = new Set(prev)
      if (checked)
        next.add(code)
      else
        next.delete(code)
      return next
    })
  }, [])

  // group 为 null 时作用于整个级别（一级节点）；传入分组名时仅作用于该主题分组（二级节点）
  const toggleGroup = useCallback((level: string, checked: boolean, group: string | null = null) => {
    setCheckedCodes((prev) => {
      const next = new Set(prev)
      types
        .filter(item => item.privacy_level === level
          && (group === null || (item.group?.trim() || '') === group)
          && !item.ui_disabled)
        .forEach((item) => {
          if (checked)
            next.add(item.code)
          else
            next.delete(item.code)
        })
      return next
    })
  }, [types])

  const toggleGroupExpand = useCallback((key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key))
        next.delete(key)
      else
        next.add(key)
      return next
    })
  }, [])

  const expandAllGroups = useCallback(() => {
    setExpandedGroups(new Set(
      types.map(item => subgroupKey(item.privacy_level, item.group?.trim() || '')),
    ))
  }, [types])

  const collapseAllGroups = useCallback(() => {
    setExpandedGroups(new Set())
  }, [])

  const selectAll = useCallback(() => {
    setCheckedCodes(new Set(types.filter(item => !item.ui_disabled).map(item => item.code)))
  }, [types])

  const clearAll = useCallback(() => {
    setCheckedCodes(new Set())
  }, [])

  // 当前可提交的 code：ui_disabled 的类型永不提交（后端也会强制关闭）
  const currentEnabledCodes = useCallback(
    () => Array.from(checkedCodes).filter(code => !types.find(item => item.code === code)?.ui_disabled),
    [checkedCodes, types],
  )

  // 「保存」：只写入当前生效参数（不改动任何快照）
  const handleSave = useCallback(() => {
    setSaving(true)
    saveMemprivacyScope(currentEnabledCodes())
      .then(() => {
        toast.success(t('form.mpScope.saveSuccess', { ns: 'datasetSettings' }))
      })
      .catch(() => {
        toast.error(t('form.mpScope.saveError', { ns: 'datasetSettings' }))
      })
      .finally(() => setSaving(false))
  }, [currentEnabledCodes, t])

  // 快照列表用于两个弹窗：保存时判重、加载时展示
  const refreshSnapshots = useCallback(() => {
    setSnapshotListLoading(true)
    return fetchMemprivacyScopeSnapshots()
      .then(res => setSnapshotList(res.snapshots ?? []))
      .catch(() => toast.error(t('form.mpScope.snapshotLoadError', { ns: 'datasetSettings' })))
      .finally(() => setSnapshotListLoading(false))
  }, [t])

  const openSaveSnapshot = useCallback(() => {
    // 默认名带回当前勾选数量与时间，可直接回车保存，也可改成 aaa / bbb
    setSnapshotNameDraft(t('form.mpScope.snapshotDefaultName', {
      ns: 'datasetSettings',
      count: currentEnabledCodes().length,
      time: formatSnapshotClock(new Date()),
    }))
    setSaveSnapshotOpen(true)
    refreshSnapshots()
  }, [currentEnabledCodes, refreshSnapshots, t])

  // 「存为快照」：只归档当前勾选，不写 enabled，因此不影响检测
  const submitSnapshot = useCallback(async (name: string, codes: string[]) => {
    setSnapshotSaving(true)
    try {
      const res = await saveMemprivacyScopeSnapshot(name, codes)
      if (res.overwritten)
        toast.success(t('form.mpScope.snapshotOverwriteSuccess', { ns: 'datasetSettings', name: res.name, count: res.enabled_count }))
      else
        toast.success(t('form.mpScope.snapshotSaveSuccess', { ns: 'datasetSettings', name: res.name, count: res.enabled_count }))
      setSaveSnapshotOpen(false)
      setOverwriteTarget(null)
      refreshSnapshots()
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.snapshotSaveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSnapshotSaving(false)
    }
  }, [refreshSnapshots, t])

  const handleConfirmSaveSnapshot = useCallback(() => {
    const name = snapshotNameDraft.trim()
    if (!name) {
      toast.error(t('form.mpScope.snapshotNameRequired', { ns: 'datasetSettings' }))
      return
    }
    const codes = currentEnabledCodes()
    // 同名先确认覆盖，避免手输重名时无意丢掉旧快照
    if (snapshotList.some(item => item.name === name)) {
      setOverwriteTarget({ name, codes })
      return
    }
    submitSnapshot(name, codes)
  }, [currentEnabledCodes, snapshotList, snapshotNameDraft, submitSnapshot, t])

  const openLoadSnapshot = useCallback(() => {
    setLoadSnapshotOpen(true)
    refreshSnapshots()
  }, [refreshSnapshots])

  // 加载只恢复勾选，不写库；已删除的类型自动忽略
  const applySnapshot = useCallback((snapshot: MpScopeSnapshot) => {
    const available = new Set(types.filter(item => !item.ui_disabled).map(item => item.code))
    const restored = snapshot.codes.filter(code => available.has(code))
    const missing = snapshot.codes.length - restored.length
    setCheckedCodes(new Set(restored))
    setLoadSnapshotOpen(false)
    toast.success(
      t('form.mpScope.snapshotLoadSuccess', { ns: 'datasetSettings', name: snapshot.name, count: restored.length })
      + (missing > 0 ? t('form.mpScope.snapshotLoadMissing', { ns: 'datasetSettings', count: missing }) : ''),
    )
  }, [t, types])

  const handleDeleteSnapshot = useCallback(async () => {
    if (!snapshotDeleteTarget)
      return
    setSnapshotDeleting(true)
    try {
      await deleteMemprivacyScopeSnapshot(snapshotDeleteTarget.id)
      setSnapshotList(prev => prev.filter(item => item.id !== snapshotDeleteTarget.id))
      toast.success(t('form.mpScope.snapshotDeleteSuccess', { ns: 'datasetSettings' }))
      setSnapshotDeleteTarget(null)
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.snapshotDeleteError', { ns: 'datasetSettings' }))
    }
    finally {
      setSnapshotDeleting(false)
    }
  }, [snapshotDeleteTarget, t])

  // ---- Prompt 固定段落：逐段保存 ----
  // 本段正文或提示任一与已保存值不同即视为有改动
  const isSectionDirty = (key: keyof MpStaticSections) =>
    (staticDraft[key] ?? '') !== (staticSections[key] ?? '')
    || (tipDraft[key] ?? '') !== (staticTips[key] ?? '')

  const openTipEditor = (key: keyof MpStaticSections) => {
    if (!guardButton('mp.edit_static_tip'))
      return
    // 进入提示编辑弹框时，直接用已保存值初始化（避免取到上一段的残留草稿）
    setTipDraft(prev => ({ ...prev, [key]: staticTips[key] ?? '' }))
    setTipEditingKey(key)
  }

  const handleSaveSection = useCallback(async (key: keyof MpStaticSections) => {
    const contentChanged = (staticDraft[key] ?? '') !== (staticSections[key] ?? '')
    const tipChanged = (tipDraft[key] ?? '') !== (staticTips[key] ?? '')
    if (!contentChanged && !tipChanged)
      return

    setSavingSectionKey(key)
    try {
      const payload: { content?: string, tip?: string } = {}
      if (contentChanged)
        payload.content = (staticDraft[key] ?? '').trim()
      if (tipChanged)
        payload.tip = (tipDraft[key] ?? '').trim()
      await updateMemprivacyStaticSection(key, payload)
      // 保存成功后把草稿回写为已保存值（与 payload 一致使用 trim 后的值，避免与 DB 不一致）
      if (contentChanged)
        setStaticSections(prev => ({ ...prev, [key]: (staticDraft[key] ?? '').trim() }))
      if (tipChanged)
        setStaticTips(prev => ({ ...prev, [key]: (tipDraft[key] ?? '').trim() }))
      toast.success(t('form.mpScope.staticSaveSuccess', { ns: 'datasetSettings' }))
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.staticSaveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingSectionKey(null)
      setConfirmSaveKey(null)
    }
  }, [staticDraft, staticSections, tipDraft, staticTips, t])

  // 提示编辑弹框内的保存：仅写入本段 tip（不碰正文），与段级保存互不干扰
  const handleSaveTip = useCallback(async (key: keyof MpStaticSections) => {
    setSavingTipKey(key)
    try {
      const trimmedTip = (tipDraft[key] ?? '').trim()
      await updateMemprivacyStaticSection(key, { tip: trimmedTip })
      setStaticTips(prev => ({ ...prev, [key]: trimmedTip }))
      toast.success(t('form.mpScope.staticTipSaveSuccess', { ns: 'datasetSettings' }))
      setTipEditingKey(null)
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.staticSaveError', { ns: 'datasetSettings' }))
    }
    finally {
      setSavingTipKey(null)
    }
  }, [tipDraft, t])

  // ---- 类型新增/编辑弹窗 ----
  const openAddType = (level: string) => {
    if (!guardButton('mp.add_type'))
      return
    setTypeForm(blankTypeForm(level))
  }

  // 行数据 -> 弹窗表单结构；编辑弹窗与只读查阅弹窗共用，保证两者字段、内容完全一致
  const toTypeForm = (row: MpScopeType): TypeFormState => ({
    id: row.id,
    privacy_level: row.privacy_level,
    label_en: row.label_en,
    label_zh: row.label_zh,
    group: row.group,
    group_en: row.group_en ?? '',
    rule: row.rule,
    rule_en: row.rule_en ?? '',
    rule_note_en: row.rule_note_en ?? '',
    aliases: (row.aliases ?? []).join(', '),
    identifier_kind: row.identifier_kind ?? '',
    ...parseMaskRule(row.mask_char_rule),
    sort_order: row.sort_order ?? 0,
    is_builtin: row.is_builtin,
    isNew: false,
  })

  const openEditType = (row: MpScopeType) => {
    if (row.ui_disabled)
      return
    if (!guardButton('mp.edit_type'))
      return
    setTypeForm(toTypeForm(row))
  }

  const openViewType = (row: MpScopeType) => {
    setViewType(toTypeForm(row))
  }

  const updateFormField = <K extends keyof TypeFormState>(field: K, value: TypeFormState[K]) => {
    setTypeForm(prev => prev ? { ...prev, [field]: value } : prev)
  }

  const handleSaveTypeForm = useCallback(async () => {
    if (!typeForm)
      return
    const labelEn = typeForm.label_en.trim()
    const labelZh = typeForm.label_zh.trim()
    if (!labelEn || !labelZh) {
      toast.error(t('form.mpScope.requiredFields', { ns: 'datasetSettings' }))
      return
    }
    setFormSaving(true)
    try {
      const aliasList = parseAliases(typeForm.aliases)
      // 图像遮盖字符规则：非自定义 = 空（全部遮盖）；自定义时起点必填（非零整数）、终点可空
      if (typeForm.maskUseCustom) {
        const s = typeForm.maskStart.trim()
        const e = typeForm.maskEnd.trim()
        const intRe = /^-?\d+$/
        if (!intRe.test(s) || Number.parseInt(s, 10) === 0 || (e !== '' && (!intRe.test(e) || Number.parseInt(e, 10) === 0))) {
          toast.error(t('form.mpScope.maskRuleInvalid', { ns: 'datasetSettings' }))
          setFormSaving(false)
          return
        }
      }
      const maskCharRule = typeForm.maskUseCustom ? `${typeForm.maskStart.trim()},${typeForm.maskEnd.trim()}` : ''
      const payload = {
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
        identifier_kind: typeForm.identifier_kind || undefined,
      }
      if (typeForm.isNew) {
        const res = await createMemprivacyCustomType({
          ...payload,
          privacy_level: typeForm.privacy_level,
        })
        const nextSortOrder = types.reduce((m, item) => Math.max(m, item.sort_order ?? 0), -1) + 1
        const newRow: MpScopeType = {
          id: res.id,
          code: res.code,
          privacy_level: typeForm.privacy_level,
          label_en: res.label_en,
          label_zh: labelZh,
          group: payload.group,
          group_en: payload.group_en,
          rule: payload.rule,
          rule_en: payload.rule_en,
          rule_note_en: payload.rule_note_en,
          aliases: aliasList,
          mask_char_rule: maskCharRule,
          identifier_kind: typeForm.identifier_kind || undefined,
          is_builtin: false,
          enabled: true,
          sort_order: nextSortOrder,
        }
        setTypes(prev => [...prev, newRow])
        setCheckedCodes((prev) => {
          const next = new Set(prev)
          next.add(res.code)
          return next
        })
        toast.success(t('form.mpScope.createSuccess', { ns: 'datasetSettings' }))
      }
      else {
        await updateMemprivacyScopeType(typeForm.id!, { ...payload, sort_order: typeForm.sort_order })
        setTypes(prev => prev.map((item) => {
          if (item.id !== typeForm.id)
            return item
          return {
            ...item,
            privacy_level: payload.privacy_level,
            label_en: labelEn,
            label_zh: labelZh,
            group: payload.group,
            group_en: payload.group_en,
            rule: payload.rule,
            rule_en: payload.rule_en,
            rule_note_en: payload.rule_note_en,
            aliases: aliasList,
            mask_char_rule: maskCharRule,
            identifier_kind: typeForm.identifier_kind || undefined,
            sort_order: typeForm.sort_order,
          }
        }))
        toast.success(t('form.mpScope.updateSuccess', { ns: 'datasetSettings' }))
      }
      // sort_order 变更后立即按新顺序重排（与后端 order by sort_order, code 一致）
      setTypes(prev => [...prev].sort((a, b) => ((a.sort_order ?? 0) - (b.sort_order ?? 0)) || a.code.localeCompare(b.code)))
      // 保存后自动展开目标级别下的主题分组，便于立即看到类型所在新位置
      setExpandedGroups((prev) => {
        const next = new Set(prev)
        next.add(subgroupKey(typeForm.privacy_level, payload.group))
        return next
      })
      setTypeForm(null)
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.rowSaveError', { ns: 'datasetSettings' }))
    }
    finally {
      setFormSaving(false)
    }
  }, [t, typeForm])

  // ---- 级别英文文案弹窗 ----
  const openLevelEdit = (level: MpPromptLevel) => {
    if (!guardButton('mp.edit_level'))
      return
    setLevelForm({ ...level })
  }

  const handleSaveLevelForm = useCallback(async () => {
    if (!levelForm)
      return
    setLevelSaving(true)
    try {
      await updateMemprivacyPromptLevel(levelForm.level, {
        heading_en: levelForm.heading_en.trim(),
        heading_tag_en: levelForm.heading_tag_en.trim(),
        definition_en: levelForm.definition_en.trim(),
        core_standard_en: levelForm.core_standard_en.trim(),
      })
      setLevels(prev => prev.map(item => item.level === levelForm.level
        ? { ...levelForm, heading_en: levelForm.heading_en.trim(), heading_tag_en: levelForm.heading_tag_en.trim(), definition_en: levelForm.definition_en.trim(), core_standard_en: levelForm.core_standard_en.trim(), is_customized: true }
        : item))
      toast.success(t('form.mpScope.levelUpdateSuccess', { ns: 'datasetSettings' }))
      setLevelForm(null)
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.levelUpdateError', { ns: 'datasetSettings' }))
    }
    finally {
      setLevelSaving(false)
    }
  }, [levelForm, t])

  // ---- Prompt 预览：按当前配置拼装一次全文，只读展示 ----
  const openPreview = useCallback(() => {
    setPreviewOpen(true)
    setPreviewLoading(true)
    setPreviewText('')
    fetchMemprivacyPromptPreview()
      .then((res) => {
        setPreviewText(res.assembled)
      })
      .catch(() => {
        toast.error(t('form.mpScope.previewError', { ns: 'datasetSettings' }))
      })
      .finally(() => setPreviewLoading(false))
  }, [t])

  const handleDelete = useCallback(async () => {
    if (!deleteConfirmId)
      return
    const target = types.find(item => item.id === deleteConfirmId)
    setDeletingId(deleteConfirmId)
    try {
      await deleteMemprivacyScopeType(deleteConfirmId)
      setTypes(prev => prev.filter(item => item.id !== deleteConfirmId))
      if (target) {
        setCheckedCodes((prev) => {
          const next = new Set(prev)
          next.delete(target.code)
          return next
        })
      }
      toast.success(t('form.mpScope.deleteSuccess', { ns: 'datasetSettings' }))
      setDeleteConfirmId(null)
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.deleteError', { ns: 'datasetSettings' }))
    }
    finally {
      setDeletingId(null)
    }
  }, [deleteConfirmId, t, types])

  const deleteTarget = types.find(item => item.id === deleteConfirmId)

  const total = types.filter(item => !item.ui_disabled).length
  const checkedCount = useMemo(
    () => types.filter(item => !item.ui_disabled && checkedCodes.has(item.code)).length,
    [types, checkedCodes],
  )

  // 左侧树数据：level -> 主题分组列表（分组顺序按数据出现顺序，与表格折叠行一致）
  // checked 为已勾选计数，与 total 一起以 "已选/总数" 形式展示（与右侧表格分组行一致）
  const treeData = useMemo(() => LEVEL_GROUPS.map((level) => {
    const groupTypes = types.filter(item => item.privacy_level === level)
    const groupNames: string[] = []
    groupTypes.forEach((item) => {
      const raw = item.group?.trim() || ''
      if (!groupNames.includes(raw))
        groupNames.push(raw)
    })
    return {
      level,
      total: groupTypes.length,
      checked: groupTypes.filter(item => checkedCodes.has(item.code)).length,
      groups: groupNames.map(raw => ({
        raw,
        count: groupTypes.filter(item => (item.group?.trim() || '') === raw).length,
        checked: groupTypes.filter(item => (item.group?.trim() || '') === raw && checkedCodes.has(item.code)).length,
      })),
    }
  }), [types, checkedCodes])

  // 惰性默认选中：数据加载后默认选中 PL4 的第一个二级节点（分组）
  const effectiveSelection = useMemo(() => {
    if (selectedNode)
      return selectedNode
    const first = treeData[0]
    if (!first)
      return null
    return { level: first.level, group: first.groups[0]?.raw ?? null }
  }, [selectedNode, treeData])

  // GB/T 42460 标识符清单：按 identifier_kind 拆分为直接 / 准标识符，供下方卡片只读展示
  const directTypes = useMemo(
    () => types.filter(t => t.identifier_kind === 'direct').sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
    [types],
  )
  const quasiTypes = useMemo(
    () => types.filter(t => t.identifier_kind === 'quasi').sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
    [types],
  )

  // 级别弹窗中 Definition / Core Standard 的中文参考翻译，按当前编辑级别取。
  // i18n key 必须以字面量传入（动态变量会被宽化为 string 而无法通过类型检查）；
  // 译文仅对应出厂默认英文，用户改过英文后不随之更新（浮层底部有备注）。
  const levelDefHint = levelForm?.level === 'PL4'
    ? t('form.mpScope.levelDefHintPl4', { ns: 'datasetSettings' })
    : levelForm?.level === 'PL3'
      ? t('form.mpScope.levelDefHintPl3', { ns: 'datasetSettings' })
      : t('form.mpScope.levelDefHintPl2', { ns: 'datasetSettings' })
  const levelCoreHint = levelForm?.level === 'PL4'
    ? t('form.mpScope.levelCoreHintPl4', { ns: 'datasetSettings' })
    : levelForm?.level === 'PL3'
      ? t('form.mpScope.levelCoreHintPl3', { ns: 'datasetSettings' })
      : t('form.mpScope.levelCoreHintPl2', { ns: 'datasetSettings' })

  return (
    <>
      <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-shield-keyhole-line size-4 shrink-0 text-text-secondary" />
        {t('form.mpScope.title', { ns: 'datasetSettings' })}
      </div>
      <div className="mt-2 max-w-[1152px] rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
        {/* 顶部：说明 + 计数/全选/清空/比对 */}
        <div className="flex items-start justify-between gap-6">
          <p className="text-xs leading-5 text-text-tertiary">
            {t('form.mpScope.description', { ns: 'datasetSettings' })}
          </p>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <span className="text-xs text-text-tertiary">
              {t('form.mpScope.selectedCount', { ns: 'datasetSettings', count: checkedCount, total })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost-accent"
                size="small"
                onClick={(e) => {
                  if (guardButton('mp.select_all', e))
                    selectAll()
                }}
              >
                {t('form.mpScope.selectAll', { ns: 'datasetSettings' })}
              </Button>
              <Button
                variant="ghost-accent"
                size="small"
                onClick={(e) => {
                  if (guardButton('mp.clear_all', e))
                    clearAll()
                }}
              >
                {t('form.mpScope.clearAll', { ns: 'datasetSettings' })}
              </Button>
            </div>
            <span className="h-3 w-px bg-divider-subtle" />
            <div className="flex items-center gap-2">
              <Button
                variant="ghost-accent"
                size="small"
                onClick={(e) => {
                  if (guardButton('mp.expand_all', e))
                    expandAllGroups()
                }}
              >
                {t('form.mpScope.expandAll', { ns: 'datasetSettings' })}
              </Button>
              <Button
                variant="ghost-accent"
                size="small"
                onClick={(e) => {
                  if (guardButton('mp.collapse_all', e))
                    collapseAllGroups()
                }}
              >
                {t('form.mpScope.collapseAll', { ns: 'datasetSettings' })}
              </Button>
            </div>
            <span className="h-3 w-px bg-divider-subtle" />
            <Button
              variant="primary"
              size="small"
              onClick={(e) => {
                if (guardButton('mp.preview_prompt', e))
                  openPreview()
              }}
            >
              {t('form.mpScope.previewPrompt', { ns: 'datasetSettings' })}
            </Button>
            <span className="h-3 w-px bg-divider-subtle" />
            <Button
              variant="primary"
              size="small"
              onClick={(e) => {
                if (guardButton('mp.load_snapshot', e))
                  openLoadSnapshot()
              }}
              disabled={!loaded}
            >
              {t('form.mpScope.load', { ns: 'datasetSettings' })}
            </Button>
            <Button
              variant="primary"
              size="small"
              onClick={(e) => {
                if (guardButton('mp.save_snapshot', e))
                  openSaveSnapshot()
              }}
              disabled={!loaded}
            >
              {t('form.mpScope.snapshotSaveAction', { ns: 'datasetSettings' })}
            </Button>
            <Button
              variant="primary"
              size="small"
              onClick={(e) => {
                if (guardButton('mp.save_apply', e))
                  handleSave()
              }}
              disabled={!loaded}
              loading={saving}
            >
              {t('form.mpScope.saveApply', { ns: 'datasetSettings' })}
            </Button>
          </div>
        </div>

        {/* 左树右表：树形导航（level -> 主题分组）+ 当前选中节点对应的明细表 */}
        {loaded && effectiveSelection && (
          <div className="mt-4 flex items-start gap-4">
            {/* 左侧树形导航：一级 = 级别（点击显示该级别全部），二级 = 主题分组（过滤到单组） */}
            <div className="w-56 shrink-0 rounded-lg border border-components-panel-border py-1.5">
              {treeData.map((node) => {
                const nodeTitleKey = node.level === 'PL4'
                  ? t('form.mpScope.groupPl4', { ns: 'datasetSettings' })
                  : node.level === 'PL3'
                    ? t('form.mpScope.groupPl3', { ns: 'datasetSettings' })
                    : t('form.mpScope.groupPl2', { ns: 'datasetSettings' })
                // 树一级仅显示 "Privacy Level x" 短名（完整标题保留在右侧表头）
                const shortName = nodeTitleKey.split('·')[0]?.trim() || nodeTitleKey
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
                      className={cn(
                        'flex cursor-pointer items-center gap-x-1 px-2 py-1.5',
                        isLevelSelected ? 'bg-state-base-hover' : 'hover:bg-state-base-hover',
                      )}
                      onClick={() => setSelectedNode({ level: node.level, group: null })}
                    >
                      <i
                        className={cn(
                          'i-ri-arrow-down-s-line size-4 shrink-0 text-text-tertiary transition-transform duration-200',
                          !expanded && '-rotate-90',
                        )}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleExpanded()
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate system-xs-semibold text-text-secondary">{shortName}</span>
                      <span className="shrink-0 text-xs text-text-tertiary">
                        {node.checked}
                        /
                        {node.total}
                      </span>
                    </div>
                    {expanded && node.groups.map((g) => {
                      const gName = g.raw || t('form.mpScope.ungrouped', { ns: 'datasetSettings' })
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
            {/* 右侧：当前选中级别（一级节点 = 全部分组，二级节点 = 单一分组） */}
            <div className="min-w-0 flex-1">
              {[effectiveSelection.level].map((level) => {
                // i18n key 必须以字面量传入（动态变量会被宽化为 string 而无法通过类型检查）
                const titleKey = level === 'PL4'
                  ? t('form.mpScope.groupPl4', { ns: 'datasetSettings' })
                  : level === 'PL3'
                    ? t('form.mpScope.groupPl3', { ns: 'datasetSettings' })
                    : t('form.mpScope.groupPl2', { ns: 'datasetSettings' })
                const coreText = level === 'PL4'
                  ? t('form.mpScope.corePl4', { ns: 'datasetSettings' })
                  : level === 'PL3'
                    ? t('form.mpScope.corePl3', { ns: 'datasetSettings' })
                    : t('form.mpScope.corePl2', { ns: 'datasetSettings' })
                const levelRow = levels.find(item => item.level === level)
                const groupTypes = types.filter(item => item.privacy_level === level)
                // 主题分组：按数据中的出现顺序归组，空分组名归为「未分组」
                const subgroupMap = new Map<string, EditableScopeType[]>()
                groupTypes.forEach((item) => {
                  const raw = item.group?.trim() || ''
                  const list = subgroupMap.get(raw)
                  if (list)
                    list.push(item)
                  else
                    subgroupMap.set(raw, [item])
                })
                const subgroups = Array.from(subgroupMap.entries()).map(([raw, items]) => ({ raw, items }))
                // 二级节点模式：只显示该主题分组的明细行（平铺，不带分组折叠行）；group 可能为空串（未分组），故用 !== null 判断
                const singleGroupMode = effectiveSelection.group !== null
                const visibleSubgroups = singleGroupMode
                  ? subgroups.filter(sg => sg.raw === effectiveSelection.group)
                  : subgroups
                // 表头复选框/计数/标题的作用域随左侧选中节点走：二级节点 = 当前主题分组，一级节点 = 整级别
                const scopeItems = singleGroupMode
                  ? (visibleSubgroups[0]?.items ?? [])
                  : groupTypes
                const scopeActive = scopeItems.filter(item => !item.ui_disabled)
                const scopeCheckedCount = scopeActive.filter(item => checkedCodes.has(item.code)).length
                const scopeAll = scopeCheckedCount === scopeActive.length && scopeActive.length > 0
                const scopeSome = scopeCheckedCount > 0 && !scopeAll
                const headerTitle = singleGroupMode
                  ? (effectiveSelection.group || t('form.mpScope.ungrouped', { ns: 'datasetSettings' }))
                  : titleKey
                // 明细行渲染（两种模式共用）：整行点击切换勾选
                const renderRow = (item: EditableScopeType) => {
                  const checked = checkedCodes.has(item.code)
                  const isBeingDeleted = deletingId === item.id
                  const locked = !!item.ui_disabled
                  return (
                    <tr
                      key={item.id}
                      className={cn(
                        'border-t border-divider-subtle',
                        locked
                          ? 'opacity-40'
                          : 'hover:bg-components-panel-bg-blur',
                      )}
                    >
                      {/* 勾选列：唯一触发勾选切换的列 */}
                      <td
                        className={cn('w-14 cursor-pointer px-3 py-1 text-center', locked && 'cursor-not-allowed')}
                        onClick={() => !locked && toggleOne(item.code, !checked)}
                      >
                        <span className="pointer-events-none inline-flex">
                          <Checkbox checked={checked && !locked} disabled={locked} aria-label={item.label_zh || item.label_en} />
                        </span>
                      </td>
                      {/* 排序 / 编号 / 名称 / English Tag / 规则要点：点击均打开只读查阅弹窗 */}
                      <td
                        className="w-16 cursor-pointer border-l border-divider-subtle px-3 py-1 text-center align-middle font-mono text-xs text-text-tertiary"
                        onClick={() => openViewType(item)}
                      >
                        {item.sort_order ?? '—'}
                      </td>
                      <td
                        className="w-14 cursor-pointer px-3 py-1 align-middle font-mono text-xs text-text-secondary"
                        onClick={() => openViewType(item)}
                      >
                        {item.code || '—'}
                      </td>
                      <td
                        className="w-28 cursor-pointer px-3 py-1 align-middle text-sm break-words text-text-primary"
                        onClick={() => openViewType(item)}
                      >
                        {item.label_zh}
                        {locked && (
                          <span className="ml-2 rounded bg-[#f3f4f6] px-1.5 py-0.5 text-[10px] text-text-tertiary">
                            {t('form.mpScope.disabledBadge', { ns: 'datasetSettings' })}
                          </span>
                        )}
                      </td>
                      <td
                        className="w-32 cursor-pointer px-3 py-1 align-middle text-xs break-all text-text-secondary"
                        onClick={() => openViewType(item)}
                      >
                        {item.label_en}
                      </td>
                      {/* GB/T 42460 标识符类别：direct=直接，quasi=准，空=非标识符 */}
                      <td
                        className="w-24 cursor-pointer px-3 py-1 align-middle text-xs"
                        onClick={() => openViewType(item)}
                      >
                        {item.identifier_kind === 'direct' && (
                          <span className="inline-block rounded bg-[#fee2e2] px-1.5 py-0.5 text-[10px] text-[#b91c1c]">
                            {t('form.mpScope.kindDirect', { ns: 'datasetSettings' })}
                          </span>
                        )}
                        {item.identifier_kind === 'quasi' && (
                          <span className="inline-block rounded bg-[#fef3c7] px-1.5 py-0.5 text-[10px] text-[#b45309]">
                            {t('form.mpScope.kindQuasi', { ns: 'datasetSettings' })}
                          </span>
                        )}
                        {!item.identifier_kind && (
                          <span className="text-[10px] text-text-placeholder">
                            {t('form.mpScope.kindNone', { ns: 'datasetSettings' })}
                          </span>
                        )}
                      </td>
                      {/* 规则要点：单元格内最多显示 5 行，超出省略；点击整格打开只读查阅弹窗 */}
                      <td
                        className="cursor-pointer px-3 py-1 align-middle text-xs leading-4 text-text-tertiary"
                        title={t('form.mpScope.viewRuleTip', { ns: 'datasetSettings' })}
                        onClick={() => openViewType(item)}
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
                            disabled={locked}
                            onClick={(e) => {
                              e.stopPropagation()
                              openEditType(item)
                            }}
                            title={locked ? t('form.mpScope.editLockedTitle', { ns: 'datasetSettings' }) : t('form.mpScope.edit', { ns: 'datasetSettings' })}
                          >
                            <i className="i-ri-edit-line size-4" />
                          </Button>
                          {/* 所有类型均可删除（含内置与已停用行），后端无删除限制 */}
                          <Button
                            variant="ghost"
                            tone="destructive"
                            size="small"
                            className="px-1"
                            disabled={isBeingDeleted}
                            onClick={(e) => {
                              if (!guardButton('mp.delete_type', e))
                                return
                              e.stopPropagation()
                              setDeleteConfirmId(item.id)
                            }}
                            title={t('form.mpScope.delete', { ns: 'datasetSettings' })}
                          >
                            <i className="i-ri-delete-bin-line size-4" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                }
                // 二级节点模式：平铺该分组全部明细行；一级节点模式：分组折叠行 + 已展开分组的明细行
                const tbodyContent = singleGroupMode
                  ? (visibleSubgroups[0]?.items ?? []).map(renderRow)
                  : visibleSubgroups.map((sg) => {
                      const sgKey = subgroupKey(level, sg.raw)
                      const sgExpanded = expandedGroups.has(sgKey)
                      const sgActive = sg.items.filter(item => !item.ui_disabled)
                      const sgCheckedCount = sgActive.filter(item => checkedCodes.has(item.code)).length
                      const sgName = sg.raw || t('form.mpScope.ungrouped', { ns: 'datasetSettings' })
                      return (
                        <Fragment key={sgKey}>
                          {/* 主题分组标题行：整行点击展开/收起，仅展示分组名与勾选计数 */}
                          <tr
                            className="cursor-pointer border-t border-divider-subtle bg-components-input-bg-normal hover:bg-state-base-hover"
                            onClick={() => toggleGroupExpand(sgKey)}
                          >
                            <td colSpan={7} className="px-3 py-1.5">
                              <div className="flex items-center gap-x-2">
                                <i
                                  className={cn(
                                    'i-ri-arrow-down-s-line size-4 shrink-0 text-text-tertiary transition-transform duration-200',
                                    !sgExpanded && '-rotate-90',
                                  )}
                                />
                                <span className="system-xs-semibold text-text-secondary">{sgName}</span>
                                <span className="text-xs text-text-tertiary">
                                  {sgCheckedCount}
                                  /
                                  {sg.items.length}
                                </span>
                              </div>
                            </td>
                          </tr>
                          {sgExpanded && sg.items.map(renderRow)}
                        </Fragment>
                      )
                    })
                return (
                  <div key={level} className="mt-1.5">
                    {/* 分级标题行：组三态复选框 + 计数 + 核心标准 + 级别英文编辑 + 添加类型 */}
                    <div className="flex items-center justify-between gap-4">
                      <label className="flex cursor-pointer items-center gap-x-2">
                        <Checkbox
                          checked={scopeAll}
                          indeterminate={scopeSome}
                          onCheckedChange={checked => toggleGroup(level, !!checked, singleGroupMode ? effectiveSelection.group : null)}
                          aria-label={headerTitle}
                        />
                        <span className="system-sm-medium text-text-secondary">
                          {headerTitle}
                        </span>
                        <span className="text-xs text-text-tertiary">
                          {scopeCheckedCount}
                          /
                          {scopeItems.length}
                        </span>
                      </label>
                      <div className="flex items-center gap-2">
                        <span className="truncate text-xs text-text-tertiary">
                          {coreText}
                        </span>
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => levelRow && openLevelEdit(levelRow)}
                          disabled={!levelRow}
                          title={t('form.mpScope.editLevel', { ns: 'datasetSettings' })}
                          className="shrink-0 px-1"
                        >
                          <i className="i-ri-translate-2 size-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="small"
                          onClick={() => openAddType(level)}
                          title={t('form.mpScope.addType', { ns: 'datasetSettings' })}
                          className="shrink-0 px-1"
                        >
                          <i className="i-ri-add-line size-4" />
                        </Button>
                      </div>
                    </div>
                    {/* 类型明细表：按主题分组折叠展示；分组标题行点击展开/收起，整行点击切换勾选 */}
                    <div className="mt-2 overflow-x-auto rounded-lg border border-components-panel-border">
                      <table className="w-full table-fixed text-left text-sm">
                        <thead className="bg-components-input-bg-normal">
                          <tr>
                            <th className="w-14 px-3 py-1 text-center text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colCheck', { ns: 'datasetSettings' })}
                            </th>
                            <th className="w-12 border-l border-divider-subtle px-3 py-1 text-center text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colSortOrder', { ns: 'datasetSettings' })}
                            </th>
                            <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colCode', { ns: 'datasetSettings' })}
                            </th>
                            <th className="w-28 px-3 py-1 text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colName', { ns: 'datasetSettings' })}
                            </th>
                            <th className="w-28 px-3 py-1 text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colTag', { ns: 'datasetSettings' })}
                            </th>
                            <th className="w-24 px-3 py-1 text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colIdentifierKind', { ns: 'datasetSettings' })}
                            </th>
                            <th className="px-3 py-1 text-xs font-semibold text-text-primary">
                              {t('form.mpScope.colRule', { ns: 'datasetSettings' })}
                            </th>
                            <th className="w-14 border-l border-divider-subtle px-3 py-1 text-center text-xs font-semibold text-text-primary">
                              {t('form.mpScope.actions', { ns: 'datasetSettings' })}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {tbodyContent}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

      </div>

      {/* GB/T 42460 标识符清单：只读汇总当前已配置的直接 / 准标识符 */}
      {loaded && (directTypes.length > 0 || quasiTypes.length > 0) && (
        <div className="mt-4 max-w-[1152px] rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
          <div className="mb-3 flex items-center gap-2">
            <i className="i-ri-shield-keyhole-line size-3.5 shrink-0 text-text-tertiary" />
            <span className="system-md-semibold text-text-secondary">
              {t('form.mpScope.identifierListTitle', { ns: 'datasetSettings' })}
            </span>
            <span className="text-[11px] text-text-tertiary">
              {t('form.mpScope.identifierListHint', { ns: 'datasetSettings' })}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* 直接标识符 */}
            <div className="rounded-lg border border-divider-subtle bg-components-input-bg-normal p-3">
              <div className="mb-2 flex items-center gap-1.5">
                <span className="inline-block rounded bg-[#fee2e2] px-1.5 py-0.5 text-[10px] font-medium text-[#b91c1c]">
                  {t('form.mpScope.kindDirect', { ns: 'datasetSettings' })}
                </span>
                <span className="text-[11px] text-text-tertiary">
                  {t('form.mpScope.identifierCount', { count: directTypes.length, ns: 'datasetSettings' })}
                </span>
              </div>
              <div className="space-y-1.5">
                {directTypes.length === 0 && (
                  <span className="text-[11px] text-text-placeholder">{t('form.mpScope.identifierEmpty', { ns: 'datasetSettings' })}</span>
                )}
                {Array.from(
                  directTypes.reduce<Map<string, typeof directTypes>>((m, it) => {
                    const g = it.group || '其它'
                    if (!m.has(g))
                      m.set(g, [])
                    m.get(g)!.push(it)
                    return m
                  }, new Map()),
                ).map(([group, items]) => (
                  <div key={group} className="text-[11px] leading-relaxed">
                    <span className="text-text-secondary">
                      {group}
                      ：
                    </span>
                    <span className="text-text-tertiary">{items.map(i => i.label_zh).join('、')}</span>
                  </div>
                ))}
              </div>
            </div>
            {/* 准标识符 */}
            <div className="rounded-lg border border-divider-subtle bg-components-input-bg-normal p-3">
              <div className="mb-2 flex items-center gap-1.5">
                <span className="inline-block rounded bg-[#fef3c7] px-1.5 py-0.5 text-[10px] font-medium text-[#b45309]">
                  {t('form.mpScope.kindQuasi', { ns: 'datasetSettings' })}
                </span>
                <span className="text-[11px] text-text-tertiary">
                  {t('form.mpScope.identifierCount', { count: quasiTypes.length, ns: 'datasetSettings' })}
                </span>
              </div>
              <div className="space-y-1.5">
                {quasiTypes.length === 0 && (
                  <span className="text-[11px] text-text-placeholder">{t('form.mpScope.identifierEmpty', { ns: 'datasetSettings' })}</span>
                )}
                {Array.from(
                  quasiTypes.reduce<Map<string, typeof quasiTypes>>((m, it) => {
                    const g = it.group || '其它'
                    if (!m.has(g))
                      m.set(g, [])
                    m.get(g)!.push(it)
                    return m
                  }, new Map()),
                ).map(([group, items]) => (
                  <div key={group} className="text-[11px] leading-relaxed">
                    <span className="text-text-secondary">
                      {group}
                      ：
                    </span>
                    <span className="text-text-tertiary">{items.map(i => i.label_zh).join('、')}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Prompt 固定段落参数：独立只读框体（默认折叠），内容为 detect.txt 骨架中不走结构化编辑的 7 段 */}
      {loaded && Object.keys(staticSections).length > 0 && (
        <div className="mt-4 max-w-[1152px] rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
          <button
            type="button"
            className="flex w-full items-center gap-x-2 text-left hover:bg-state-base-hover"
            onClick={() => setStaticOpen(prev => !prev)}
            aria-expanded={staticOpen}
          >
            <i className="i-ri-lock-line size-3.5 shrink-0 text-text-tertiary" />
            <span className="grow system-md-semibold text-text-secondary">
              {t('form.mpScope.staticTitle', { ns: 'datasetSettings' })}
            </span>
            <span
              className={cn(
                'i-ri-arrow-down-s-line size-3.5 shrink-0 text-text-tertiary transition-transform duration-200',
                !staticOpen && '-rotate-90',
              )}
            />
          </button>
          {staticOpen && (
            <div className="mt-2 border-t border-divider-subtle">
              <p className="pt-2.5 text-[11px] leading-4 text-text-tertiary">
                {t('form.mpScope.staticHint', { ns: 'datasetSettings' })}
              </p>
              {STATIC_SECTION_META.map(({ key, titleKey }) => {
                const title = t(titleKey, { ns: 'datasetSettings' })
                const text = staticSections[key]
                if (!text)
                  return null
                const dirty = isSectionDirty(key)
                const saving = savingSectionKey === key
                return (
                  <div key={key} className="pt-2 pb-3">
                    <div className="mb-1 flex items-center gap-1 system-xs-medium text-text-secondary">
                      {title}
                      <Infotip
                        aria-label={title}
                        className="size-3.5"
                        popupClassName="max-w-[360px]"
                      >
                        {staticTips[key] || ''}
                      </Infotip>
                      <Button
                        variant="ghost"
                        size="small"
                        className="px-1"
                        onClick={(e) => {
                          if (guardButton('mp.edit_static_tip', e))
                            openTipEditor(key)
                        }}
                        title={t('form.mpScope.staticEditTip', { ns: 'datasetSettings' })}
                      >
                        <i className="i-ri-edit-line size-3.5" />
                      </Button>
                    </div>
                    <Textarea
                      value={staticDraft[key] ?? ''}
                      onValueChange={value => setStaticDraft(prev => ({ ...prev, [key]: value }))}
                      rows={8}
                      className="max-h-72 font-mono text-[11px] leading-5"
                    />
                    <div className="mt-1.5 flex justify-end">
                      <Button
                        variant="primary"
                        size="small"
                        disabled={!dirty}
                        loading={saving}
                        onClick={(e) => {
                          if (guardButton('mp.save_static_section', e))
                            setConfirmSaveKey(key)
                        }}
                      >
                        {t('form.mpScope.save', { ns: 'datasetSettings' })}
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 类型新增/编辑弹窗 */}
      <Dialog
        open={typeForm !== null}
        onOpenChange={open => !open && setTypeForm(null)}
      >
        <DialogContent className="!w-[960px] max-w-[90vw]">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {typeForm?.isNew
              ? t('form.mpScope.addTypeTitle', { ns: 'datasetSettings' })
              : t('form.mpScope.editTypeTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          {typeForm && (
            <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
              {/* 所属级别：修改后保存即移动到对应分级表，并自动重组 detect.txt */}
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldLevel', { ns: 'datasetSettings' })}
                </span>
                <RadioGroup
                  value={typeForm.privacy_level}
                  onValueChange={value => updateFormField('privacy_level', value)}
                  className="flex w-full flex-col gap-y-1.5"
                >
                  {LEVEL_GROUPS.map(level => (
                    <label key={level} className="flex w-full cursor-pointer items-center gap-1.5">
                      <Radio value={level} />
                      <span className="text-xs text-text-secondary">
                        {level === 'PL4'
                          ? t('form.mpScope.levelOptPl4', { ns: 'datasetSettings' })
                          : level === 'PL3'
                            ? t('form.mpScope.levelOptPl3', { ns: 'datasetSettings' })
                            : t('form.mpScope.levelOptPl2', { ns: 'datasetSettings' })}
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
              {/* GB/T 42460 标识符类别：直接标识符(附录A) / 准标识符(附录B) / 空(非标识符，不参与标识度评估) */}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldIdentifierKind', { ns: 'datasetSettings' })}
                </span>
                <select
                  value={typeForm.identifier_kind}
                  onChange={e => updateFormField('identifier_kind', e.target.value)}
                  className="border-components-input-border h-8 w-full rounded-md border bg-components-input-bg-normal px-2 text-xs text-text-primary focus:border-components-input-border-active focus:outline-none"
                >
                  <option value="">{t('form.mpScope.kindNoneOption', { ns: 'datasetSettings' })}</option>
                  <option value="direct">{t('form.mpScope.kindDirectOption', { ns: 'datasetSettings' })}</option>
                  <option value="quasi">{t('form.mpScope.kindQuasiOption', { ns: 'datasetSettings' })}</option>
                </select>
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.identifierKindHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              {/* 排序权重：数字越小越靠前，仅影响同级别内的排列；新建类型自动追加末尾 */}
              {!typeForm.isNew && (
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldSortOrder', { ns: 'datasetSettings' })}
                  </span>
                  <div className="flex items-center">
                    <Input
                      type="number"
                      min={0}
                      value={typeForm.sort_order}
                      onChange={e => updateFormField('sort_order', Number.isNaN(Number(e.target.value)) ? 0 : Number(e.target.value))}
                      className="w-24"
                    />
                  </div>
                </label>
              )}
              {/* 图像遮盖字符规则：黑色方块模式下该类型实体遮盖哪些字符；全部遮盖为默认 */}
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldMaskRule', { ns: 'datasetSettings' })}
                </span>
                <div className="flex items-center gap-4">
                  <RadioGroup
                    value={typeForm.maskUseCustom ? 'custom' : 'all'}
                    onValueChange={value => updateFormField('maskUseCustom', value === 'custom')}
                    className="flex items-center gap-x-4"
                  >
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Radio value="all" />
                      <span className="text-xs text-text-secondary">
                        {t('form.mpScope.maskRuleAll', { ns: 'datasetSettings' })}
                      </span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Radio value="custom" />
                      <span className="text-xs text-text-secondary">
                        {t('form.mpScope.maskRuleCustom', { ns: 'datasetSettings' })}
                      </span>
                    </label>
                  </RadioGroup>
                  {typeForm.maskUseCustom && (
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs whitespace-nowrap text-text-secondary">
                        {t('form.mpScope.maskRuleFrom', { ns: 'datasetSettings' })}
                      </span>
                      <Input
                        value={typeForm.maskStart}
                        onChange={e => updateFormField('maskStart', e.target.value)}
                        placeholder={t('form.mpScope.maskRuleStartPlaceholder', { ns: 'datasetSettings' })}
                        className="w-20 text-center"
                      />
                      <span className="text-xs whitespace-nowrap text-text-secondary">
                        {t('form.mpScope.maskRuleTo', { ns: 'datasetSettings' })}
                      </span>
                      <Input
                        value={typeForm.maskEnd}
                        onChange={e => updateFormField('maskEnd', e.target.value)}
                        placeholder={t('form.mpScope.maskRuleEndPlaceholder', { ns: 'datasetSettings' })}
                        className="w-20 text-center"
                      />
                      <span className="text-xs whitespace-nowrap text-text-secondary">
                        {t('form.mpScope.maskRuleCharUnit', { ns: 'datasetSettings' })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldNameZh', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={typeForm.label_zh}
                    onChange={e => updateFormField('label_zh', e.target.value)}
                    placeholder={t('form.mpScope.namePlaceholder', { ns: 'datasetSettings' })}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldTagEn', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={typeForm.label_en}
                    onChange={e => updateFormField('label_en', e.target.value)}
                    placeholder={t('form.mpScope.tagPlaceholder', { ns: 'datasetSettings' })}
                    className="font-mono"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldGroupZh', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={typeForm.group}
                    onChange={e => updateFormField('group', e.target.value)}
                    placeholder={t('form.mpScope.groupPlaceholder', { ns: 'datasetSettings' })}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldGroupEn', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={typeForm.group_en}
                    onChange={e => updateFormField('group_en', e.target.value)}
                    placeholder={t('form.mpScope.groupEnPlaceholder', { ns: 'datasetSettings' })}
                    className="font-mono"
                  />
                </label>
              </div>
              {/* 别名：只参与检测结果归一化（模型输出标签 → 本类型），不写入 prompt；匹配区分大小写 */}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldAliases', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={typeForm.aliases}
                  onValueChange={value => updateFormField('aliases', value)}
                  placeholder={t('form.mpScope.aliasesPlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="font-mono text-xs"
                />
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.aliasesHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldRuleZh', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={typeForm.rule}
                  onValueChange={value => updateFormField('rule', value)}
                  placeholder={t('form.mpScope.rulePlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldRuleEn', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={typeForm.rule_en}
                  onValueChange={value => updateFormField('rule_en', value)}
                  placeholder={t('form.mpScope.ruleEnPlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="text-xs"
                />
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.ruleEnHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldNoteEn', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={typeForm.rule_note_en}
                  onValueChange={value => updateFormField('rule_note_en', value)}
                  placeholder={t('form.mpScope.noteEnPlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="text-xs"
                />
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.noteEnHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              <div className="mt-2 flex justify-end gap-2">
                <Button variant="secondary" size="small" onClick={() => setTypeForm(null)}>
                  {t('form.mpScope.cancel', { ns: 'datasetSettings' })}
                </Button>
                <Button
                  variant="primary"
                  size="small"
                  loading={formSaving}
                  onClick={(e) => {
                    if (guardButton(typeForm?.isNew ? 'mp.add_type' : 'mp.edit_type', e))
                      handleSaveTypeForm()
                  }}
                >
                  {t('form.mpScope.save', { ns: 'datasetSettings' })}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 类型只读查阅弹窗：布局/字段与新增编辑弹窗逐一对应，所有控件 readOnly，底部仅保留关闭 */}
      <Dialog
        open={viewType !== null}
        onOpenChange={open => !open && setViewType(null)}
      >
        <DialogContent className="!w-[960px] max-w-[90vw]">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('form.mpScope.viewTypeTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          {viewType && (
            <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
              {/* 所属级别（只读）：pointer-events-none 屏蔽单选交互但保持正常外观 */}
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldLevel', { ns: 'datasetSettings' })}
                </span>
                <RadioGroup
                  value={viewType.privacy_level}
                  onValueChange={() => {}}
                  className="pointer-events-none flex w-full flex-col gap-y-1.5 select-none"
                >
                  {LEVEL_GROUPS.map(level => (
                    <label key={level} className="flex w-full cursor-default items-center gap-1.5">
                      <Radio value={level} />
                      <span className="text-xs text-text-secondary">
                        {level === 'PL4'
                          ? t('form.mpScope.levelOptPl4', { ns: 'datasetSettings' })
                          : level === 'PL3'
                            ? t('form.mpScope.levelOptPl3', { ns: 'datasetSettings' })
                            : t('form.mpScope.levelOptPl2', { ns: 'datasetSettings' })}
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
              {/* GB/T 42460 标识符类别（只读） */}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldIdentifierKind', { ns: 'datasetSettings' })}
                </span>
                <div className="text-xs text-text-secondary">
                  {viewType.identifier_kind === 'direct' && t('form.mpScope.kindDirectOption', { ns: 'datasetSettings' })}
                  {viewType.identifier_kind === 'quasi' && t('form.mpScope.kindQuasiOption', { ns: 'datasetSettings' })}
                  {!viewType.identifier_kind && t('form.mpScope.kindNoneOption', { ns: 'datasetSettings' })}
                </div>
              </label>
              {/* 排序权重（只读） */}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldSortOrder', { ns: 'datasetSettings' })}
                </span>
                <div className="flex items-center">
                  <Input
                    type="number"
                    min={0}
                    value={viewType.sort_order}
                    readOnly
                    className="w-24"
                  />
                </div>
              </label>
              {/* 图像遮盖字符规则（只读）：与编辑弹窗位置、样式一一对应 */}
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldMaskRule', { ns: 'datasetSettings' })}
                </span>
                <div className="flex items-center gap-4">
                  <RadioGroup
                    value={viewType.maskUseCustom ? 'custom' : 'all'}
                    className="flex items-center gap-x-4"
                  >
                    <label className="flex items-center gap-1.5">
                      <Radio value="all" disabled />
                      <span className="text-xs text-text-secondary">
                        {t('form.mpScope.maskRuleAll', { ns: 'datasetSettings' })}
                      </span>
                    </label>
                    <label className="flex items-center gap-1.5">
                      <Radio value="custom" disabled />
                      <span className="text-xs text-text-secondary">
                        {t('form.mpScope.maskRuleCustom', { ns: 'datasetSettings' })}
                      </span>
                    </label>
                  </RadioGroup>
                  {viewType.maskUseCustom && (
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs whitespace-nowrap text-text-secondary">
                        {t('form.mpScope.maskRuleFrom', { ns: 'datasetSettings' })}
                      </span>
                      <Input
                        value={viewType.maskStart}
                        readOnly
                        className="w-20 text-center"
                      />
                      <span className="text-xs whitespace-nowrap text-text-secondary">
                        {t('form.mpScope.maskRuleTo', { ns: 'datasetSettings' })}
                      </span>
                      <Input
                        value={viewType.maskEnd}
                        readOnly
                        className="w-20 text-center"
                      />
                      <span className="text-xs whitespace-nowrap text-text-secondary">
                        {t('form.mpScope.maskRuleCharUnit', { ns: 'datasetSettings' })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldNameZh', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={viewType.label_zh}
                    readOnly
                    placeholder={t('form.mpScope.namePlaceholder', { ns: 'datasetSettings' })}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldTagEn', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={viewType.label_en}
                    readOnly
                    placeholder={t('form.mpScope.tagPlaceholder', { ns: 'datasetSettings' })}
                    className="font-mono"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldGroupZh', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={viewType.group}
                    readOnly
                    placeholder={t('form.mpScope.groupPlaceholder', { ns: 'datasetSettings' })}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.fieldGroupEn', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={viewType.group_en}
                    readOnly
                    placeholder={t('form.mpScope.groupEnPlaceholder', { ns: 'datasetSettings' })}
                    className="font-mono"
                  />
                </label>
              </div>
              {/* 别名（只读）：与编辑弹窗位置、样式一一对应 */}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldAliases', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={viewType.aliases}
                  onValueChange={() => {}}
                  readOnly
                  placeholder={t('form.mpScope.aliasesPlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="font-mono text-xs"
                />
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.aliasesHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              {/* 规则要点等文本域保持编辑弹窗的 rows=2，完整内容框内滚动阅读 */}
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldRuleZh', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={viewType.rule}
                  onValueChange={() => {}}
                  readOnly
                  placeholder={t('form.mpScope.rulePlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldRuleEn', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={viewType.rule_en}
                  onValueChange={() => {}}
                  readOnly
                  placeholder={t('form.mpScope.ruleEnPlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="text-xs"
                />
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.ruleEnHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium text-text-secondary">
                  {t('form.mpScope.fieldNoteEn', { ns: 'datasetSettings' })}
                </span>
                <Textarea
                  value={viewType.rule_note_en}
                  onValueChange={() => {}}
                  readOnly
                  placeholder={t('form.mpScope.noteEnPlaceholder', { ns: 'datasetSettings' })}
                  rows={2}
                  className="text-xs"
                />
                <span className="text-[11px] leading-4 text-text-tertiary">
                  {t('form.mpScope.noteEnHint', { ns: 'datasetSettings' })}
                </span>
              </label>
              <div className="mt-2 flex justify-end gap-2">
                <Button variant="secondary" size="small" onClick={() => setViewType(null)}>
                  {t('form.mpScope.close', { ns: 'datasetSettings' })}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 级别英文文案编辑弹窗 */}
      <Dialog
        open={levelForm !== null}
        onOpenChange={open => !open && setLevelForm(null)}
      >
        <DialogContent className="max-w-2xl">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('form.mpScope.levelEditTitle', { ns: 'datasetSettings', level: levelForm?.level ?? '' })}
          </DialogTitle>
          {levelForm && (
            <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
              <p className="text-xs leading-5 text-text-tertiary">
                {t('form.mpScope.levelEditHint', { ns: 'datasetSettings' })}
              </p>
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.levelFieldHeading', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={levelForm.heading_en}
                    onChange={e => setLevelForm({ ...levelForm, heading_en: e.target.value })}
                    className="font-mono text-xs"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-text-secondary">
                    {t('form.mpScope.levelFieldTag', { ns: 'datasetSettings' })}
                  </span>
                  <Input
                    value={levelForm.heading_tag_en}
                    onChange={e => setLevelForm({ ...levelForm, heading_tag_en: e.target.value })}
                    className="font-mono text-xs"
                  />
                </label>
              </div>
              <label className="flex flex-col gap-1">
                <span className="flex items-center gap-0.5 text-xs font-medium text-text-secondary">
                  {t('form.mpScope.levelFieldDefinition', { ns: 'datasetSettings' })}
                  <Infotip
                    aria-label={t('form.mpScope.levelFieldDefinition', { ns: 'datasetSettings' })}
                    className="size-3.5"
                    popupClassName="max-w-[360px]"
                  >
                    <div>{levelDefHint}</div>
                    <div className="mt-1.5 border-t border-divider-subtle pt-1.5 text-text-quaternary">
                      {t('form.mpScope.levelHintNote', { ns: 'datasetSettings' })}
                    </div>
                  </Infotip>
                </span>
                <Textarea
                  value={levelForm.definition_en}
                  onValueChange={value => setLevelForm({ ...levelForm, definition_en: value })}
                  rows={3}
                  className="text-xs"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="flex items-center gap-0.5 text-xs font-medium text-text-secondary">
                  {t('form.mpScope.levelFieldCore', { ns: 'datasetSettings' })}
                  <Infotip
                    aria-label={t('form.mpScope.levelFieldCore', { ns: 'datasetSettings' })}
                    className="size-3.5"
                    popupClassName="max-w-[360px]"
                  >
                    <div>{levelCoreHint}</div>
                    <div className="mt-1.5 border-t border-divider-subtle pt-1.5 text-text-quaternary">
                      {t('form.mpScope.levelHintNote', { ns: 'datasetSettings' })}
                    </div>
                  </Infotip>
                </span>
                <Textarea
                  value={levelForm.core_standard_en}
                  onValueChange={value => setLevelForm({ ...levelForm, core_standard_en: value })}
                  rows={2}
                  className="text-xs"
                />
              </label>
              <div className="mt-2 flex justify-end gap-2">
                <Button variant="secondary" size="small" onClick={() => setLevelForm(null)}>
                  {t('form.mpScope.cancel', { ns: 'datasetSettings' })}
                </Button>
                <Button
                  variant="primary"
                  size="small"
                  loading={levelSaving}
                  onClick={(e) => {
                    if (guardButton('mp.edit_level', e))
                      handleSaveLevelForm()
                  }}
                >
                  {t('form.mpScope.save', { ns: 'datasetSettings' })}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Prompt 预览弹窗：按当前配置拼装的全文（只读，占位符原样，不含对话） */}
      <Dialog
        open={previewOpen}
        onOpenChange={open => !open && setPreviewOpen(false)}
      >
        {/* 预览窗口宽度：4xl(896px) + 5cm(≈189px) = 1085px；!w 盖过 dify-ui 默认宽度，90vw 兜底小屏 */}
        <DialogContent className="!w-[1085px] max-w-[90vw]">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('form.mpScope.previewTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          <div className="mt-3 flex flex-col gap-3 px-1 pb-2">
            <p className="text-xs leading-5 text-text-tertiary">
              {t('form.mpScope.previewDesc', { ns: 'datasetSettings' })}
            </p>
            {previewLoading && (
              <div className="py-8 text-center text-xs text-text-tertiary">
                {t('form.mpScope.previewLoading', { ns: 'datasetSettings' })}
              </div>
            )}
            {!previewLoading && previewText && (
              /* 上下文计数：字符精确值 + tokens 粗估（中英混合按 3 字符/token） */
              <div className="flex justify-end text-xs text-text-tertiary">
                {t('form.mpScope.previewCount', {
                  ns: 'datasetSettings',
                  count: previewText.length.toLocaleString(),
                  tokens: Math.round(previewText.length / 3).toLocaleString(),
                })}
              </div>
            )}
            {!previewLoading && previewText && (
              /* Markdown 渲染（复用聊天回答的 base/markdown 组件）；markdown-body 为固定 px 字号，用 zoom 整体统一小一号 */
              <div className="max-h-[70vh] overflow-auto rounded-lg bg-components-input-bg-normal p-3">
                <Markdown content={previewText} className="[zoom:0.85] break-words" />
              </div>
            )}
            <div className="flex justify-end">
              <Button variant="secondary" size="small" onClick={() => setPreviewOpen(false)}>
                {t('form.mpScope.close', { ns: 'datasetSettings' })}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Prompt 固定段落：单段保存确认 */}
      <AlertDialog
        open={confirmSaveKey !== null}
        onOpenChange={open => !open && setConfirmSaveKey(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('form.mpScope.staticConfirmSaveTitle', { ns: 'datasetSettings' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              {t('form.mpScope.staticConfirmSaveDesc', { ns: 'datasetSettings' })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>
              {t('operation.cancel', { ns: 'common' })}
            </AlertDialogCancelButton>
            <AlertDialogConfirmButton
              disabled={savingSectionKey !== null}
              onClick={(e) => {
                if (guardButton('mp.save_static_section', e) && confirmSaveKey)
                  handleSaveSection(confirmSaveKey)
              }}
            >
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>

      {/* Prompt 固定段落：单段中文提示编辑 */}
      <Dialog
        open={tipEditingKey !== null}
        onOpenChange={open => !open && setTipEditingKey(null)}
      >
        <DialogContent className="max-w-2xl">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('form.mpScope.staticTipEditTitle', {
              ns: 'datasetSettings',
              title: tipEditingKey
                ? t(STATIC_SECTION_META.find(s => s.key === tipEditingKey)!.titleKey, { ns: 'datasetSettings' })
                : '',
            })}
          </DialogTitle>
          {tipEditingKey && (
            <div className="mt-4 flex flex-col gap-3 px-1 pb-2">
              <p className="text-xs leading-5 text-text-tertiary">
                {t('form.mpScope.staticTipEditHint', { ns: 'datasetSettings' })}
              </p>
              <Textarea
                value={tipDraft[tipEditingKey] ?? ''}
                onValueChange={value => setTipDraft(prev => ({ ...prev, [tipEditingKey]: value }))}
                rows={4}
                className="text-xs"
              />
              <div className="flex justify-end gap-2">
                <Button variant="secondary" size="small" onClick={() => setTipEditingKey(null)}>
                  {t('form.mpScope.cancel', { ns: 'datasetSettings' })}
                </Button>
                <Button
                  variant="primary"
                  size="small"
                  loading={savingTipKey === tipEditingKey}
                  onClick={(e) => {
                    if (guardButton('mp.edit_static_tip', e))
                      handleSaveTip(tipEditingKey)
                  }}
                >
                  {t('form.mpScope.save', { ns: 'datasetSettings' })}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 删除确认（所有类型均可删除） */}
      <AlertDialog
        open={deleteConfirmId !== null}
        onOpenChange={open => !open && setDeleteConfirmId(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('form.mpScope.confirmDeleteTitle', { ns: 'datasetSettings' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              {t('form.mpScope.confirmDeleteDesc', {
                ns: 'datasetSettings',
                name: deleteTarget?.label_zh || deleteTarget?.label_en || '',
              })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>
              {t('operation.cancel', { ns: 'common' })}
            </AlertDialogCancelButton>
            <AlertDialogConfirmButton
              onClick={(e) => {
                if (guardButton('mp.delete_type', e))
                  handleDelete()
              }}
            >
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>

      {/* 勾选快照：存为快照（只归档当前勾选，不写生效参数） */}
      <Dialog
        open={saveSnapshotOpen}
        onOpenChange={open => !open && !snapshotSaving && setSaveSnapshotOpen(false)}
      >
        <DialogContent className="max-w-lg">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('form.mpScope.snapshotSaveTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          <p className="mt-2 text-xs leading-5 text-text-tertiary">
            {t('form.mpScope.snapshotSaveDesc', {
              ns: 'datasetSettings',
              count: currentEnabledCodes().length,
            })}
          </p>
          <div className="mt-4 flex flex-col gap-1.5">
            <span className="text-xs font-medium text-text-secondary">
              {t('form.mpScope.snapshotNameLabel', { ns: 'datasetSettings' })}
            </span>
            <Input
              value={snapshotNameDraft}
              onChange={e => setSnapshotNameDraft(e.target.value)}
              placeholder={t('form.mpScope.snapshotNamePlaceholder', { ns: 'datasetSettings' })}
              onKeyDown={(e) => {
                if (e.key === 'Enter')
                  handleConfirmSaveSnapshot()
              }}
            />
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <Button
              variant="secondary"
              size="small"
              disabled={snapshotSaving}
              onClick={() => setSaveSnapshotOpen(false)}
            >
              {t('form.mpScope.cancel', { ns: 'datasetSettings' })}
            </Button>
            <Button
              variant="primary"
              size="small"
              loading={snapshotSaving}
              onClick={(e) => {
                if (guardButton('mp.save_snapshot', e))
                  handleConfirmSaveSnapshot()
              }}
            >
              {t('form.mpScope.snapshotSaveAction', { ns: 'datasetSettings' })}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 勾选快照：加载（只恢复勾选，需再点保存生效） */}
      <Dialog
        open={loadSnapshotOpen}
        onOpenChange={open => !open && setLoadSnapshotOpen(false)}
      >
        <DialogContent className="max-w-xl">
          <DialogTitle className="title-2xl-semi-bold text-text-primary">
            {t('form.mpScope.snapshotLoadTitle', { ns: 'datasetSettings' })}
          </DialogTitle>
          <p className="mt-2 text-xs leading-5 text-text-tertiary">
            {t('form.mpScope.snapshotLoadDesc', { ns: 'datasetSettings' })}
          </p>
          <div className="mt-3 max-h-[50vh] overflow-y-auto rounded-lg border border-components-panel-border">
            {snapshotListLoading && snapshotList.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-text-tertiary">
                {t('form.mpScope.snapshotLoading', { ns: 'datasetSettings' })}
              </div>
            )}
            {!snapshotListLoading && snapshotList.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-text-tertiary">
                {t('form.mpScope.snapshotLoadEmpty', { ns: 'datasetSettings' })}
              </div>
            )}
            {snapshotList.map(snapshot => (
              <div
                key={snapshot.id}
                className="flex cursor-pointer items-center gap-3 border-b border-divider-subtle px-3 py-2.5 last:border-b-0 hover:bg-state-base-hover"
                onClick={() => applySnapshot(snapshot)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-text-primary">{snapshot.name}</div>
                  <div className="mt-0.5 text-xs text-text-tertiary">
                    {t('form.mpScope.snapshotItemCount', { ns: 'datasetSettings', count: snapshot.enabled_count })}
                    {formatSnapshotTimestamp(snapshot.updated_at) && (
                      <>
                        {' · '}
                        {t('form.mpScope.snapshotSavedAt', {
                          ns: 'datasetSettings',
                          time: formatSnapshotTimestamp(snapshot.updated_at),
                        })}
                      </>
                    )}
                  </div>
                </div>
                <Button
                  variant="ghost-accent"
                  size="small"
                  onClick={(e) => {
                    if (!guardButton('mp.delete_snapshot', e))
                      return
                    e.stopPropagation()
                    setSnapshotDeleteTarget(snapshot)
                  }}
                >
                  {t('form.mpScope.delete', { ns: 'datasetSettings' })}
                </Button>
              </div>
            ))}
          </div>
          <div className="mt-4 flex justify-end">
            <Button variant="secondary" size="small" onClick={() => setLoadSnapshotOpen(false)}>
              {t('form.mpScope.close', { ns: 'datasetSettings' })}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 勾选快照：同名覆盖确认 */}
      <AlertDialog
        open={overwriteTarget !== null}
        onOpenChange={open => !open && setOverwriteTarget(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('form.mpScope.snapshotOverwriteTitle', { ns: 'datasetSettings' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              {t('form.mpScope.snapshotOverwriteDesc', {
                ns: 'datasetSettings',
                name: overwriteTarget?.name ?? '',
              })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>
              {t('operation.cancel', { ns: 'common' })}
            </AlertDialogCancelButton>
            <AlertDialogConfirmButton
              disabled={snapshotSaving}
              onClick={(e) => {
                if (guardButton('mp.save_snapshot', e) && overwriteTarget)
                  submitSnapshot(overwriteTarget.name, overwriteTarget.codes)
              }}
            >
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>

      {/* 勾选快照：删除确认 */}
      <AlertDialog
        open={snapshotDeleteTarget !== null}
        onOpenChange={open => !open && setSnapshotDeleteTarget(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('form.mpScope.snapshotDeleteTitle', { ns: 'datasetSettings' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              {t('form.mpScope.snapshotDeleteDesc', {
                ns: 'datasetSettings',
                name: snapshotDeleteTarget?.name ?? '',
              })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>
              {t('operation.cancel', { ns: 'common' })}
            </AlertDialogCancelButton>
            <AlertDialogConfirmButton
              disabled={snapshotDeleting}
              onClick={(e) => {
                if (guardButton('mp.delete_snapshot', e))
                  handleDeleteSnapshot()
              }}
            >
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export default MemprivacyScopeSection
