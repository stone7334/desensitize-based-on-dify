'use client'
import type { FC } from 'react'
import type { ConflictDecision } from './hooks/upload-pump'
import type { NameConflictItem } from '@/service/knowledge/file-manager'
import {
  AlertDialog,
  AlertDialogActions,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@langgenius/dify-ui/alert-dialog'
import { Button } from '@langgenius/dify-ui/button'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

type ConflictDialogProps = {
  /** Same-name files found by the conflict check, one entry per file. */
  conflicts: NameConflictItem[]
  /** Called once with the batch-wide decision; closing the dialog = skip. */
  onResolve: (decision: ConflictDecision) => void
}

const PREVIEW_COUNT = 5

/**
 * Batch-level prompt shown before uploads start when the target folders
 * already contain files with the same name.  Three outcomes: overwrite all,
 * keep both (auto `name (1).ext`), or skip the conflicting files entirely.
 * Overwrite asks a second time because it deletes existing files.
 */
const ConflictDialog: FC<ConflictDialogProps> = ({ conflicts, onResolve }) => {
  const { t } = useTranslation()
  const [confirmingOverwrite, setConfirmingOverwrite] = useState(false)

  const names = conflicts.map(c => c.name)
  const preview = names.slice(0, PREVIEW_COUNT).join('、')
  const rest = names.length - Math.min(names.length, PREVIEW_COUNT)

  return (
    <AlertDialog open onOpenChange={open => !open && onResolve('skip')}>
      <AlertDialogContent>
        {confirmingOverwrite
          ? (
              <>
                <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
                  <AlertDialogTitle className="w-full title-2xl-semi-bold text-text-primary">
                    {t('fileManager.conflictOverwriteTitle', { ns: 'datasetDocuments' })}
                  </AlertDialogTitle>
                  <AlertDialogDescription className="w-full system-md-regular wrap-break-word whitespace-pre-wrap text-text-tertiary">
                    {t('fileManager.conflictOverwriteDesc', { ns: 'datasetDocuments', count: conflicts.length })}
                  </AlertDialogDescription>
                </div>
                <AlertDialogActions>
                  <Button variant="secondary" onClick={() => setConfirmingOverwrite(false)}>
                    {t('operation.cancel', { ns: 'common' })}
                  </Button>
                  <Button variant="primary" tone="destructive" onClick={() => onResolve('overwrite')}>
                    {t('fileManager.conflictConfirmOverwrite', { ns: 'datasetDocuments' })}
                  </Button>
                </AlertDialogActions>
              </>
            )
          : (
              <>
                <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
                  <AlertDialogTitle className="w-full title-2xl-semi-bold text-text-primary">
                    {t('fileManager.conflictTitle', { ns: 'datasetDocuments', count: conflicts.length })}
                  </AlertDialogTitle>
                  <AlertDialogDescription className="w-full system-md-regular wrap-break-word whitespace-pre-wrap text-text-tertiary">
                    {t('fileManager.conflictDesc', { ns: 'datasetDocuments' })}
                  </AlertDialogDescription>
                  <div className="max-h-40 overflow-auto rounded-lg bg-background-section px-3 py-2 system-sm-regular text-text-secondary">
                    {preview}
                    {rest > 0 && t('fileManager.conflictMore', { ns: 'datasetDocuments', count: rest })}
                  </div>
                </div>
                <AlertDialogActions>
                  <Button variant="secondary" onClick={() => setConfirmingOverwrite(true)}>
                    {t('fileManager.conflictOverwrite', { ns: 'datasetDocuments' })}
                  </Button>
                  <Button variant="primary" onClick={() => onResolve('rename')}>
                    {t('fileManager.conflictKeepBoth', { ns: 'datasetDocuments' })}
                  </Button>
                  <Button variant="ghost" onClick={() => onResolve('skip')}>
                    {t('fileManager.conflictSkip', { ns: 'datasetDocuments' })}
                  </Button>
                </AlertDialogActions>
              </>
            )}
      </AlertDialogContent>
    </AlertDialog>
  )
}

export default ConflictDialog
