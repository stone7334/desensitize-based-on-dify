'use client'

import type { CreateSensitiveRegexRuleRequest, SensitiveRegexRule } from '@/service/knowledge/ner'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogCancelButton,
  AlertDialogConfirmButton,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Switch } from '@langgenius/dify-ui/switch'
import { toast } from '@langgenius/dify-ui/toast'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Spinner from '@/app/components/base/spinner'
import { useButtonPermission } from '@/app/components/datasets/settings/use-button-permission'
import {
  createSensitiveRegexRule,
  deleteSensitiveRegexRule,
  fetchSensitiveRegexRules,
  updateSensitiveRegexRule,
} from '@/service/knowledge/ner'

const rowClass = 'flex gap-x-1'

type EditableRule = SensitiveRegexRule & { isNew?: boolean }

const defaultNewRule: CreateSensitiveRegexRuleRequest = {
  name: '',
  entity_type: '',
  pattern: '',
  priority: 0,
  enabled: true,
  description: '',
}

const SensitiveRegexRulesSection = () => {
  const { t } = useTranslation()
  const { guardButton } = useButtonPermission()
  const [rules, setRules] = useState<EditableRule[]>([])
  const [loading, setLoading] = useState(true)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)

  const loadRules = useCallback(async () => {
    try {
      const res = await fetchSensitiveRegexRules()
      setRules(res.rules)
    }
    catch {
      toast.error(t('form.sensitiveRegexRules.loadError', { ns: 'datasetSettings' }))
      setRules([])
    }
    finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    loadRules()
  }, [loadRules])

  const handleStartEdit = (id: string) => {
    if (!guardButton('text.edit_regex_rule'))
      return
    setEditingId(id)
  }

  const handleCancel = () => {
    setEditingId(null)
    loadRules()
  }

  const handleSave = async (rule: EditableRule) => {
    if (!guardButton('text.save_regex_rule'))
      return
    if (!rule.name || !rule.entity_type || !rule.pattern) {
      toast.error(t('form.sensitiveRegexRules.requiredFields', { ns: 'datasetSettings' }))
      return
    }

    setSaving(true)
    try {
      if (rule.isNew) {
        await createSensitiveRegexRule({
          name: rule.name,
          entity_type: rule.entity_type,
          pattern: rule.pattern,
          priority: rule.priority,
          enabled: rule.enabled,
          description: rule.description || '',
        })
        toast.success(t('form.sensitiveRegexRules.createSuccess', { ns: 'datasetSettings' }))
      }
      else {
        await updateSensitiveRegexRule(rule.id, {
          name: rule.name,
          entity_type: rule.entity_type,
          pattern: rule.pattern,
          priority: rule.priority,
          enabled: rule.enabled,
          description: rule.description || '',
        })
        toast.success(t('form.sensitiveRegexRules.updateSuccess', { ns: 'datasetSettings' }))
      }
      setEditingId(null)
      loadRules()
    }
    catch (error: unknown) {
      const err = error as { message?: string }
      const msg = err?.message || t('form.sensitiveRegexRules.saveError', { ns: 'datasetSettings' })
      toast.error(msg)
    }
    finally {
      setSaving(false)
    }
  }

  const handleDelete = async (id: string) => {
    if (!guardButton('text.delete_regex_rule'))
      return
    setDeletingId(id)
    try {
      await deleteSensitiveRegexRule(id)
      toast.success(t('form.sensitiveRegexRules.deleteSuccess', { ns: 'datasetSettings' }))
      setDeleteConfirmId(null)
      loadRules()
    }
    catch {
      toast.error(t('form.sensitiveRegexRules.deleteError', { ns: 'datasetSettings' }))
    }
    finally {
      setDeletingId(null)
    }
  }

  const handleAddRule = () => {
    if (!guardButton('text.add_regex_rule'))
      return
    const newId = `new-${Date.now()}`
    const newRule: EditableRule = {
      id: newId,
      ...defaultNewRule,
      isNew: true,
    }
    setRules(prev => [...prev, newRule])
    setEditingId(newId)
  }

  const updateRuleField = <K extends keyof EditableRule>(id: string, field: K, value: EditableRule[K]) => {
    setRules(prev => prev.map(r => r.id === id ? { ...r, [field]: value } : r))
  }

  const deleteTargetRule = rules.find(r => r.id === deleteConfirmId)

  return (
    <>
      <div className={rowClass}>
        <div className="flex w-[180px] shrink-0 flex-col">
          <div className="pt-1 body-xs-regular text-text-tertiary">
            {t('form.sensitiveRegexRules.description', { ns: 'datasetSettings' })}
          </div>
          <div className="mt-2">
            <button
              type="button"
              onClick={handleAddRule}
              disabled={editingId !== null}
              className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              +
              {' '}
              {t('form.sensitiveRegexRules.addRule', { ns: 'datasetSettings' })}
            </button>
          </div>
        </div>
        <div className="min-w-0 flex-1">
          {loading
            ? (
                <div className="flex items-center gap-2 py-2 text-text-tertiary">
                  <Spinner loading className="text-text-tertiary" />
                  <span className="text-xs">
                    {t('form.sensitiveRegexRules.loading', { ns: 'datasetSettings' })}
                  </span>
                </div>
              )
            : rules.length === 0
              ? (
                  <div className="py-2 text-xs text-text-tertiary">
                    {t('form.sensitiveRegexRules.empty', { ns: 'datasetSettings' })}
                  </div>
                )
              : (
                  <div className="overflow-x-auto rounded-lg border border-components-panel-border">
                    <table className="w-full table-auto text-left text-sm">
                      <thead className="bg-components-input-bg-normal">
                        <tr>
                          <th className="w-10 px-3 py-1 text-xs font-semibold text-text-primary">
                            {t('form.sensitiveRegexRules.priority', { ns: 'datasetSettings' })}
                          </th>
                          <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">
                            {t('form.sensitiveRegexRules.name', { ns: 'datasetSettings' })}
                          </th>
                          <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">
                            {t('form.sensitiveRegexRules.entityType', { ns: 'datasetSettings' })}
                          </th>
                          <th className="px-3 py-1 text-xs font-semibold text-text-primary">
                            {t('form.sensitiveRegexRules.pattern', { ns: 'datasetSettings' })}
                          </th>
                          <th className="w-10 px-3 py-1 text-xs font-semibold text-text-primary">
                            {t('form.sensitiveRegexRules.status', { ns: 'datasetSettings' })}
                          </th>
                          <th className="w-14 px-3 py-1 text-xs font-semibold text-text-primary">
                            {t('form.sensitiveRegexRules.actions', { ns: 'datasetSettings' })}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {rules.map((rule) => {
                          const isEditing = editingId === rule.id
                          const isBeingDeleted = deletingId === rule.id

                          return (
                            <tr
                              key={rule.id}
                              className="border-t border-divider-subtle hover:bg-components-panel-bg-blur"
                            >
                              <td className="px-3 py-1 text-xs text-text-secondary">
                                {isEditing
                                  ? (
                                      <Input
                                        type="number"
                                        value={rule.priority}
                                        onChange={e => updateRuleField(rule.id, 'priority', Number(e.target.value))}
                                        disabled={saving}
                                        className="w-16"
                                      />
                                    )
                                  : rule.priority}
                              </td>
                              <td className="px-3 py-1 text-xs text-text-primary">
                                {isEditing
                                  ? (
                                      <Input
                                        value={rule.name}
                                        onChange={e => updateRuleField(rule.id, 'name', e.target.value)}
                                        disabled={saving}
                                        placeholder={t('form.sensitiveRegexRules.namePlaceholder', { ns: 'datasetSettings' })}
                                      />
                                    )
                                  : rule.name}
                              </td>
                              <td className="px-3 py-1 text-xs text-text-primary">
                                {isEditing
                                  ? (
                                      <Input
                                        value={rule.entity_type}
                                        onChange={e => updateRuleField(rule.id, 'entity_type', e.target.value)}
                                        disabled={saving}
                                        placeholder={t('form.sensitiveRegexRules.entityTypePlaceholder', { ns: 'datasetSettings' })}
                                      />
                                    )
                                  : rule.entity_type}
                              </td>
                              <td className="px-3 py-1 font-mono text-xs break-all text-text-tertiary">
                                {isEditing
                                  ? (
                                      <Input
                                        value={rule.pattern}
                                        onChange={e => updateRuleField(rule.id, 'pattern', e.target.value)}
                                        disabled={saving}
                                        placeholder={t('form.sensitiveRegexRules.patternPlaceholder', { ns: 'datasetSettings' })}
                                        className="font-mono"
                                      />
                                    )
                                  : rule.pattern}
                              </td>
                              <td className="px-3 py-1 text-xs">
                                {isEditing
                                  ? (
                                      <Switch
                                        checked={rule.enabled}
                                        onCheckedChange={checked => updateRuleField(rule.id, 'enabled', checked)}
                                        disabled={saving}
                                      />
                                    )
                                  : rule.enabled
                                    ? (
                                        <span className="inline-flex items-center text-emerald-600">
                                          <i className="i-ri-check-line size-4" />
                                        </span>
                                      )
                                    : (
                                        <span className="inline-flex items-center text-gray-400">
                                          <i className="i-ri-close-line size-4" />
                                        </span>
                                      )}
                              </td>
                              <td className="px-3 py-1 text-xs">
                                {isEditing
                                  ? (
                                      <div className="flex gap-1">
                                        <button
                                          type="button"
                                          onClick={() => handleSave(rule)}
                                          disabled={saving}
                                          title={t('form.sensitiveRegexRules.save', { ns: 'datasetSettings' })}
                                          className="rounded bg-primary-600 px-2 py-1 text-white hover:bg-primary-700 disabled:opacity-50"
                                        >
                                          {t('form.sensitiveRegexRules.save', { ns: 'datasetSettings' })}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={handleCancel}
                                          disabled={saving}
                                          title={t('form.sensitiveRegexRules.cancel', { ns: 'datasetSettings' })}
                                          className="rounded bg-gray-200 px-2 py-1 text-gray-700 hover:bg-gray-300 disabled:opacity-50"
                                        >
                                          {t('form.sensitiveRegexRules.cancel', { ns: 'datasetSettings' })}
                                        </button>
                                      </div>
                                    )
                                  : (
                                      <div className="flex gap-1">
                                        <button
                                          type="button"
                                          onClick={() => handleStartEdit(rule.id)}
                                          disabled={editingId !== null}
                                          title={t('form.sensitiveRegexRules.edit', { ns: 'datasetSettings' })}
                                          className="rounded bg-transparent p-1 text-text-primary hover:bg-gray-100 disabled:opacity-50"
                                        >
                                          <i className="i-ri-edit-line size-4" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setDeleteConfirmId(rule.id)}
                                          disabled={isBeingDeleted || editingId !== null}
                                          title={t('form.sensitiveRegexRules.delete', { ns: 'datasetSettings' })}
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

      <AlertDialog
        open={deleteConfirmId !== null}
        onOpenChange={open => !open && setDeleteConfirmId(null)}
      >
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('form.sensitiveRegexRules.confirmDeleteTitle', { ns: 'datasetSettings' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-text-tertiary">
              {t('form.sensitiveRegexRules.confirmDeleteDesc', {
                ns: 'datasetSettings',
                name: deleteTargetRule?.name ?? '',
              })}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>
              {t('operation.cancel', { ns: 'common' })}
            </AlertDialogCancelButton>
            <AlertDialogConfirmButton
              onClick={async () => {
                if (deleteConfirmId)
                  await handleDelete(deleteConfirmId)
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

export default SensitiveRegexRulesSection
