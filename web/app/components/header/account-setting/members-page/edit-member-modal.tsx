'use client'
import type { Member } from '@/models/common'
import { Button } from '@langgenius/dify-ui/button'
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { toast } from '@langgenius/dify-ui/toast'
import { useBoolean } from 'ahooks'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { updateMemberProfile } from '@/service/common'

type EditMemberModalProps = {
  member: Member
  onCancel: () => void
  onSaved: () => void
}

const inputClassName = 'w-full rounded-lg border border-components-input-border-active bg-components-input-bg-normal px-3 py-2 text-sm text-text-primary outline-hidden'

const EditMemberModal = ({
  member,
  onCancel,
  onSaved,
}: EditMemberModalProps) => {
  const { t } = useTranslation()
  const [name, setName] = useState(member.name)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [isSubmitting, {
    setTrue: setIsSubmitting,
    setFalse: setIsSubmitted,
  }] = useBoolean(false)

  const handleSave = useCallback(async () => {
    if (isSubmitting)
      return
    if (!name.trim()) {
      toast.error(t('members.nameRequired', { ns: 'common' }))
      return
    }
    // Password is optional when editing: only validated when either field is filled.
    if (password || confirmPassword) {
      if (!password || password.length < 8) {
        toast.error(t('members.passwordInvalid', { ns: 'common' }))
        return
      }
      if (password !== confirmPassword) {
        toast.error(t('members.passwordMismatch', { ns: 'common' }))
        return
      }
    }
    setIsSubmitting()
    try {
      const { result } = await updateMemberProfile({
        url: `/workspaces/current/members/${member.id}/profile`,
        body: {
          name: name.trim(),
          ...(password ? { password } : {}),
        },
      })
      if (result === 'success') {
        toast.success(t('actionMsg.modifiedSuccessfully', { ns: 'common' }))
        onSaved()
      }
    }
    catch { }
    finally {
      setIsSubmitted()
    }
  }, [isSubmitting, name, password, confirmPassword, member.id, t, onSaved, setIsSubmitted, setIsSubmitting])

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open)
          onCancel()
      }}
    >
      <DialogContent
        backdropProps={{ forceRender: true }}
        className="w-[400px] px-8 py-6"
      >
        <DialogCloseButton className="top-6 right-8" />
        <DialogTitle className="mb-1 pr-8 text-xl font-semibold text-text-primary">
          {t('members.editMember', { ns: 'common' })}
        </DialogTitle>
        <div className="mb-4 system-xs-regular text-text-tertiary">{member.email}</div>
        <div>
          <div className="mb-2 text-sm font-medium text-text-primary">{t('members.name', { ns: 'common' })}</div>
          <input
            className={inputClassName}
            placeholder={t('members.namePlaceholder', { ns: 'common' }) || ''}
            value={name}
            onChange={e => setName(e.target.value)}
          />
          <div className="mt-4 mb-2 text-sm font-medium text-text-primary">{t('members.password', { ns: 'common' })}</div>
          <input
            type="password"
            autoComplete="new-password"
            className={inputClassName}
            placeholder={t('members.editPasswordPlaceholder', { ns: 'common' }) || ''}
            value={password}
            onChange={e => setPassword(e.target.value)}
          />
          <div className="mt-1 mb-2 text-xs text-text-tertiary">{t('members.passwordTip', { ns: 'common' })}</div>
          <div className="mb-2 text-sm font-medium text-text-primary">{t('members.confirmPassword', { ns: 'common' })}</div>
          <input
            type="password"
            autoComplete="new-password"
            className={inputClassName}
            placeholder={t('members.confirmPassword', { ns: 'common' }) || ''}
            value={confirmPassword}
            onChange={e => setConfirmPassword(e.target.value)}
          />
        </div>
        <div className="mt-6 flex items-center justify-end gap-2">
          <Button onClick={onCancel}>{t('operation.cancel', { ns: 'common' })}</Button>
          <Button
            variant="primary"
            disabled={!name.trim() || isSubmitting}
            onClick={handleSave}
          >
            {t('operation.save', { ns: 'common' })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default EditMemberModal
