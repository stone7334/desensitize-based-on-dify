'use client'
import type { MpScopeType } from '@/service/knowledge/ner'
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
import { Input } from '@langgenius/dify-ui/input'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  createMemprivacyCustomType,
  deleteMemprivacyScopeType,
  fetchMemprivacyScope,
  saveMemprivacyScope,
  updateMemprivacyScopeType,
} from '@/service/knowledge/ner'

// MemPrivacy 文本检测（模式 2/3）的敏感信息类型管理清单。
// 类型定义（28 个内置类型 + 管理员自定义类型）持久化在 memprivacy_scope_types
// 表，是检测时的唯一数据源（任务级加载一次）；勾选状态对应行内 enabled 字段。
// 所有类型（内置 + 自定义）均可在表格中行内编辑（分组/名称/Tag/规则）；
// 自定义类型可删除，内置类型只能通过勾选停用。每张分级表头部提供"+"按钮
// 用于在该级别下新增自定义类型（编号自动生成 C001…）。
// 正则+RaNER 模式（mode=1）与图像检测不受影响。

const LEVEL_GROUPS = ['PL4', 'PL3', 'PL2'] as const

type EditableScopeType = MpScopeType & { isNew?: boolean }

const MemprivacyScopeSection = () => {
  const { t } = useTranslation()
  const [types, setTypes] = useState<EditableScopeType[]>([])
  const [checkedCodes, setCheckedCodes] = useState<Set<string>>(new Set())
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  // 行内编辑：editingId 指向正在编辑的行（含新增的临时行）；编辑既有行时
  // 先快照原值，取消时还原，避免整表刷新丢失未保存的勾选状态。
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editSnapshot, setEditSnapshot] = useState<MpScopeType | null>(null)
  const [rowSaving, setRowSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)

  useEffect(() => {
    fetchMemprivacyScope()
      .then((res) => {
        setTypes(res.types ?? [])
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

  const toggleGroup = useCallback((level: string, checked: boolean) => {
    setCheckedCodes((prev) => {
      const next = new Set(prev)
      types
        .filter(item => item.privacy_level === level)
        .forEach((item) => {
          if (checked)
            next.add(item.code)
          else
            next.delete(item.code)
        })
      return next
    })
  }, [types])

  const selectAll = useCallback(() => {
    setCheckedCodes(new Set(types.map(item => item.code)))
  }, [types])

  const clearAll = useCallback(() => {
    setCheckedCodes(new Set())
  }, [])

  const handleSave = useCallback(() => {
    setSaving(true)
    saveMemprivacyScope(Array.from(checkedCodes))
      .then(() => {
        toast.success(t('form.mpScope.saveSuccess', { ns: 'datasetSettings' }))
      })
      .catch(() => {
        toast.error(t('form.mpScope.saveError', { ns: 'datasetSettings' }))
      })
      .finally(() => setSaving(false))
  }, [checkedCodes, t])

  const updateRowField = <K extends keyof MpScopeType>(id: string, field: K, value: MpScopeType[K]) => {
    setTypes(prev => prev.map(item => item.id === id ? { ...item, [field]: value } : item))
  }

  const handleStartEdit = (row: MpScopeType) => {
    if (editingId !== null)
      return
    setEditingId(row.id)
    setEditSnapshot({ ...row })
  }

  const handleCancelEdit = useCallback(() => {
    if (editingId) {
      const row = types.find(item => item.id === editingId)
      if (row?.isNew)
        setTypes(prev => prev.filter(item => item.id !== editingId))
      else if (editSnapshot)
        setTypes(prev => prev.map(item => item.id === editingId ? { ...editSnapshot } : item))
    }
    setEditingId(null)
    setEditSnapshot(null)
  }, [editingId, editSnapshot, types])

  const handleSaveRow = useCallback(async (row: EditableScopeType) => {
    const labelEn = row.label_en.trim()
    const labelZh = row.label_zh.trim()
    if (!labelEn || !labelZh) {
      toast.error(t('form.mpScope.requiredFields', { ns: 'datasetSettings' }))
      return
    }
    setRowSaving(true)
    try {
      if (row.isNew) {
        const res = await createMemprivacyCustomType({
          label_en: labelEn,
          label_zh: labelZh,
          privacy_level: row.privacy_level,
          group: row.group.trim(),
          rule: row.rule.trim(),
        })
        setTypes(prev => prev.map(item => item.id === row.id
          ? { ...item, id: res.id, code: res.code, label_en: res.label_en, isNew: false }
          : item))
        setCheckedCodes((prev) => {
          const next = new Set(prev)
          next.add(res.code)
          return next
        })
        toast.success(t('form.mpScope.createSuccess', { ns: 'datasetSettings' }))
      }
      else {
        await updateMemprivacyScopeType(row.id, {
          label_en: labelEn,
          label_zh: labelZh,
          group: row.group.trim(),
          rule: row.rule.trim(),
        })
        toast.success(t('form.mpScope.updateSuccess', { ns: 'datasetSettings' }))
      }
      setEditingId(null)
      setEditSnapshot(null)
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      toast.error(err?.message || t('form.mpScope.rowSaveError', { ns: 'datasetSettings' }))
    }
    finally {
      setRowSaving(false)
    }
  }, [t])

  const handleAddType = useCallback((level: string) => {
    if (editingId !== null)
      return
    const newId = `new-${Date.now()}`
    const newRow: EditableScopeType = {
      id: newId,
      code: '',
      privacy_level: level,
      label_en: '',
      label_zh: '',
      group: '',
      rule: '',
      aliases: [],
      is_builtin: false,
      enabled: true,
      isNew: true,
    }
    setTypes(prev => [...prev, newRow])
    setEditingId(newId)
    setEditSnapshot(null)
  }, [editingId])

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

  const total = types.length
  const checkedCount = useMemo(
    () => types.filter(item => checkedCodes.has(item.code)).length,
    [types, checkedCodes],
  )

  return (
    <>
      <div className="mt-6 -ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
        <i className="i-ri-shield-keyhole-line size-4 shrink-0 text-text-secondary" />
        {t('form.mpScope.title', { ns: 'datasetSettings' })}
      </div>
      <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur p-4 shadow-xs">
        {/* 顶部：说明 + 计数/全选/清空 */}
        <div className="flex items-start justify-between gap-6">
          <p className="text-xs leading-5 text-text-tertiary">
            {t('form.mpScope.description', { ns: 'datasetSettings' })}
          </p>
          <div className="flex shrink-0 items-center gap-3 pt-0.5">
            <span className="text-xs text-text-tertiary">
              {t('form.mpScope.selectedCount', { ns: 'datasetSettings', count: checkedCount, total })}
            </span>
            <Button variant="ghost-accent" size="small" onClick={selectAll}>
              {t('form.mpScope.selectAll', { ns: 'datasetSettings' })}
            </Button>
            <Button variant="ghost-accent" size="small" onClick={clearAll}>
              {t('form.mpScope.clearAll', { ns: 'datasetSettings' })}
            </Button>
          </div>
        </div>

        {/* 三张分级表（PL4 / PL3 / PL2） */}
        {loaded && LEVEL_GROUPS.map((level) => {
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
          const groupTypes = types.filter(item => item.privacy_level === level)
          const groupChecked = groupTypes.filter(item => checkedCodes.has(item.code)).length
          const groupAll = groupChecked === groupTypes.length && groupTypes.length > 0
          const groupSome = groupChecked > 0 && !groupAll
          return (
            <div key={level} className="mt-4">
              {/* 分级标题行：组三态复选框 + 计数 + 核心标准 + 添加类型 */}
              <div className="flex items-center justify-between gap-4">
                <label className="flex cursor-pointer items-center gap-x-2">
                  <Checkbox
                    checked={groupAll}
                    indeterminate={groupSome}
                    onCheckedChange={checked => toggleGroup(level, !!checked)}
                    aria-label={titleKey}
                  />
                  <span className="system-sm-medium text-text-secondary">
                    {titleKey}
                  </span>
                  <span className="text-xs text-text-tertiary">
                    {groupChecked}
                    /
                    {groupTypes.length}
                  </span>
                </label>
                <div className="flex items-center gap-2">
                  <span className="truncate text-xs text-text-tertiary">
                    {coreText}
                  </span>
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={() => handleAddType(level)}
                    disabled={editingId !== null}
                    title={t('form.mpScope.addType', { ns: 'datasetSettings' })}
                    className="shrink-0 px-1"
                  >
                    <i className="i-ri-add-line size-4" />
                  </Button>
                </div>
              </div>
              {/* 类型明细表：整行点击切换勾选，复选框仅作视觉呈现；操作列支持行内编辑/删除 */}
              <div className="mt-2 overflow-x-auto rounded-lg border border-components-panel-border">
                <table className="w-full table-auto text-left text-sm">
                  <thead className="bg-components-input-bg-normal">
                    <tr>
                      <th className="w-10 px-3 py-1 text-center text-xs font-semibold text-text-primary">
                        {t('form.mpScope.colCheck', { ns: 'datasetSettings' })}
                      </th>
                      <th className="w-28 border-l border-divider-subtle px-3 py-1 text-xs font-semibold text-text-primary">
                        {t('form.mpScope.colGroup', { ns: 'datasetSettings' })}
                      </th>
                      <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">
                        {t('form.mpScope.colCode', { ns: 'datasetSettings' })}
                      </th>
                      <th className="w-28 px-3 py-1 text-xs font-semibold text-text-primary">
                        {t('form.mpScope.colName', { ns: 'datasetSettings' })}
                      </th>
                      <th className="w-44 px-3 py-1 text-xs font-semibold text-text-primary">
                        {t('form.mpScope.colTag', { ns: 'datasetSettings' })}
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
                    {groupTypes.map((item, idx) => {
                      const checked = checkedCodes.has(item.code)
                      const isFirstOfGroup = idx === 0 || groupTypes[idx - 1]?.group !== item.group
                      const isEditing = editingId === item.id
                      const isBeingDeleted = deletingId === item.id
                      const inputDisabled = rowSaving
                      return (
                        <tr
                          key={item.id}
                          className={`border-t border-divider-subtle ${isEditing ? '' : 'cursor-pointer hover:bg-components-panel-bg-blur'}`}
                          onClick={isEditing ? undefined : () => toggleOne(item.code, !checked)}
                        >
                          <td className="w-10 px-3 py-1 text-center">
                            <span className="pointer-events-none inline-flex">
                              <Checkbox checked={checked} aria-label={item.label_zh || item.label_en} />
                            </span>
                          </td>
                          <td className="w-28 border-l border-divider-subtle px-3 py-1 align-middle text-xs text-text-tertiary">
                            {isEditing
                              ? (
                                  <Input
                                    value={item.group}
                                    onChange={e => updateRowField(item.id, 'group', e.target.value)}
                                    disabled={inputDisabled}
                                    placeholder={t('form.mpScope.groupPlaceholder', { ns: 'datasetSettings' })}
                                    className="h-6 w-full text-xs"
                                  />
                                )
                              : isFirstOfGroup
                                ? item.group
                                : ''}
                          </td>
                          <td className="w-14 px-3 py-1 align-middle font-mono text-xs text-text-secondary">{item.code || '—'}</td>
                          <td className="w-28 px-3 py-1 align-middle text-sm whitespace-nowrap text-text-primary">
                            {isEditing
                              ? (
                                  <Input
                                    value={item.label_zh}
                                    onChange={e => updateRowField(item.id, 'label_zh', e.target.value)}
                                    disabled={inputDisabled}
                                    placeholder={t('form.mpScope.namePlaceholder', { ns: 'datasetSettings' })}
                                    className="h-6 w-full text-xs"
                                  />
                                )
                              : item.label_zh}
                          </td>
                          <td className="w-44 px-3 py-1 align-middle text-xs text-text-secondary">
                            {isEditing
                              ? (
                                  <Input
                                    value={item.label_en}
                                    onChange={e => updateRowField(item.id, 'label_en', e.target.value)}
                                    disabled={inputDisabled}
                                    placeholder={t('form.mpScope.tagPlaceholder', { ns: 'datasetSettings' })}
                                    className="h-6 w-full font-mono text-xs"
                                  />
                                )
                              : item.label_en}
                          </td>
                          <td className="px-3 py-1 align-middle text-xs leading-4 text-text-tertiary">
                            {isEditing
                              ? (
                                  <Input
                                    value={item.rule}
                                    onChange={e => updateRowField(item.id, 'rule', e.target.value)}
                                    disabled={inputDisabled}
                                    placeholder={t('form.mpScope.rulePlaceholder', { ns: 'datasetSettings' })}
                                    className="h-6 w-full text-xs"
                                  />
                                )
                              : item.rule}
                          </td>
                          <td className="w-14 border-l border-divider-subtle px-3 py-1 text-center align-middle">
                            {isEditing
                              ? (
                                  <div className="flex justify-center gap-1">
                                    <Button
                                      variant="ghost"
                                      size="small"
                                      className="px-1"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        handleSaveRow(item)
                                      }}
                                      disabled={rowSaving}
                                      title={t('form.mpScope.save', { ns: 'datasetSettings' })}
                                    >
                                      <i className="i-ri-check-line size-4" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="small"
                                      className="px-1"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        handleCancelEdit()
                                      }}
                                      disabled={rowSaving}
                                      title={t('form.mpScope.cancel', { ns: 'datasetSettings' })}
                                    >
                                      <i className="i-ri-close-line size-4" />
                                    </Button>
                                  </div>
                                )
                              : (
                                  <div className="flex justify-center gap-1">
                                    <Button
                                      variant="ghost"
                                      size="small"
                                      className="px-1"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        handleStartEdit(item)
                                      }}
                                      disabled={editingId !== null}
                                      title={t('form.mpScope.edit', { ns: 'datasetSettings' })}
                                    >
                                      <i className="i-ri-edit-line size-4" />
                                    </Button>
                                    {!item.is_builtin
                                      ? (
                                          <Button
                                            variant="ghost"
                                            tone="destructive"
                                            size="small"
                                            className="px-1"
                                            onClick={(e) => {
                                              e.stopPropagation()
                                              setDeleteConfirmId(item.id)
                                            }}
                                            disabled={isBeingDeleted || editingId !== null}
                                            title={t('form.mpScope.delete', { ns: 'datasetSettings' })}
                                          >
                                            <i className="i-ri-delete-bin-line size-4" />
                                          </Button>
                                        )
                                      : null}
                                  </div>
                                )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )
        })}

        {/* 保存按钮（左对齐，与 image-detection-section 等区块的标准按钮风格一致） */}
        <div className="mt-5">
          <Button
            variant="primary"
            size="small"
            onClick={handleSave}
            disabled={!loaded}
            loading={saving}
          >
            {t('form.mpScope.save', { ns: 'datasetSettings' })}
          </Button>
        </div>
      </div>

      {/* 删除确认（仅自定义类型可删除） */}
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
              onClick={handleDelete}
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
