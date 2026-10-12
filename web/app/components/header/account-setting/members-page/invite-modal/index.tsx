'use client'
import type { InvitationResult } from '@/models/common'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { Dialog, DialogCloseButton, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { toast } from '@langgenius/dify-ui/toast'
import { useBoolean } from 'ahooks'
import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocale } from '@/context/i18n'
import { useProviderContextSelector } from '@/context/provider-context'
import { inviteMember } from '@/service/common'
import { isBuiltinRoleKey } from '../role-utils'
import RoleSelector from './role-selector'

type IInviteModalProps = {
  onCancel: () => void
  onSend: (invitationResults: InvitationResult[]) => void
}

const InviteModal = ({
  onCancel,
  onSend,
}: IInviteModalProps) => {
  const { t } = useTranslation()
  const licenseLimit = useProviderContextSelector(s => s.licenseLimit)
  const refreshLicenseLimit = useProviderContextSelector(s => s.refreshLicenseLimit)
  const [account, setAccount] = useState<string>('')
  const isLimited = licenseLimit.workspace_members.limit > 0
  // One account per invitation; the backend still accepts an email list.
  const usedSize = (account.trim() ? 1 : 0) + licenseLimit.workspace_members.size
  const isLimitExceeded = isLimited && (usedSize > licenseLimit.workspace_members.limit)

  const locale = useLocale()
  // Built-in role key, or a custom role id (uuid) when a custom role is picked.
  const [role, setRole] = useState<string>('normal')
  const [password, setPassword] = useState<string>('')
  const [confirmPassword, setConfirmPassword] = useState<string>('')

  const [isSubmitting, {
    setTrue: setIsSubmitting,
    setFalse: setIsSubmitted,
  }] = useBoolean(false)

  const handleSend = useCallback(async () => {
    if (isLimitExceeded || isSubmitting)
      return
    setIsSubmitting()
    if (!password || password.length < 8) {
      toast.error(t('members.passwordInvalid', { ns: 'common' }))
      setIsSubmitted()
      return
    }
    if (password !== confirmPassword) {
      toast.error(t('members.passwordMismatch', { ns: 'common' }))
      setIsSubmitted()
      return
    }
    try {
      const isCustomRole = !isBuiltinRoleKey(role)
      const { result, invitation_results } = await inviteMember({
        url: '/workspaces/current/members/invite-email',
        body: {
          emails: account.trim() ? [account.trim()] : [],
          // Custom roles keep a valid built-in role in the payload; the
          // backend derives the real tier from the role's menus.
          role: isCustomRole ? 'normal' : role,
          ...(isCustomRole ? { custom_role_id: role } : {}),
          language: locale,
          password,
        },
      })

      if (result === 'success') {
        refreshLicenseLimit()
        onCancel()
        onSend(invitation_results)
      }
    }
    catch { }
    setIsSubmitted()
  }, [isLimitExceeded, account, role, password, confirmPassword, locale, onCancel, onSend, t, isSubmitting, refreshLicenseLimit, setIsSubmitted, setIsSubmitting])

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
        <div className="mb-2 pr-8">
          <DialogTitle className="text-xl font-semibold text-text-primary">
            {t('members.inviteTeamMember', { ns: 'common' })}
          </DialogTitle>
        </div>
        <div className="mb-3 text-[13px] text-text-tertiary">{t('members.inviteTeamMemberTip', { ns: 'common' })}</div>

        <div>
          <div className="mb-2 text-sm font-medium text-text-primary">{t('members.email', { ns: 'common' })}</div>
          <div className="mb-8">
            <input
              type="text"
              className="w-full rounded-lg border border-components-input-border-active bg-components-input-bg-normal px-3 py-2 text-sm text-text-primary outline-hidden"
              autoFocus
              placeholder={t('members.emailPlaceholder', { ns: 'common' }) || ''}
              value={account}
              onChange={e => setAccount(e.target.value)}
            />
            <div className={
              cn('mt-1 flex items-center justify-end system-xs-regular text-text-tertiary', (isLimited && usedSize > licenseLimit.workspace_members.limit) ? 'text-text-destructive' : '')
            }
            >
              <span>{usedSize}</span>
              <span>/</span>
              <span>{isLimited ? licenseLimit.workspace_members.limit : t('license.unlimited', { ns: 'common' })}</span>
            </div>
          </div>
          <div className="mb-6">
            <RoleSelector value={role} onChange={setRole} />
          </div>
          <div className="mb-6">
            <div className="mb-2 text-sm font-medium text-text-primary">{t('members.password', { ns: 'common' })}</div>
            <input
              type="password"
              autoComplete="new-password"
              className="w-full rounded-lg border border-components-input-border-active bg-components-input-bg-normal px-3 py-2 text-sm text-text-primary outline-hidden"
              placeholder={t('members.passwordPlaceholder', { ns: 'common' }) || ''}
              value={password}
              onChange={e => setPassword(e.target.value)}
            />
            <div className="mt-1 mb-2 text-xs text-text-tertiary">{t('members.passwordTip', { ns: 'common' })}</div>
            <div className="mb-2 text-sm font-medium text-text-primary">{t('members.confirmPassword', { ns: 'common' })}</div>
            <input
              type="password"
              autoComplete="new-password"
              className="w-full rounded-lg border border-components-input-border-active bg-components-input-bg-normal px-3 py-2 text-sm text-text-primary outline-hidden"
              placeholder={t('members.confirmPassword', { ns: 'common' }) || ''}
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
            />
          </div>
          <Button
            tabIndex={0}
            className="w-full"
            onClick={handleSend}
            disabled={!account.trim() || !password || !confirmPassword || isLimitExceeded || isSubmitting}
            variant="primary"
          >
            {t('members.sendInvite', { ns: 'common' })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default InviteModal
