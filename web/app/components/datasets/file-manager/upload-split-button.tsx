'use client'
import type { FC } from 'react'
import { Button } from '@langgenius/dify-ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@langgenius/dify-ui/dropdown-menu'
import { memo, useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFSADirectory } from './hooks/use-fsa-directory'

type UploadSplitButtonProps = {
  onUploadFiles: (files: File[]) => void
  /** webkitdirectory fallback — browsers without FSA support (Firefox/Safari). */
  onUploadFolder: (files: File[]) => void
  /** FSA full-tree path — files + the set of empty sub-directories so the server can mirror them. */
  onUploadFolderTree: (files: File[], emptyDirs: string[][]) => void
  disabled?: boolean
}

const UploadSplitButton: FC<UploadSplitButtonProps> = memo(({
  onUploadFiles,
  onUploadFolder,
  onUploadFolderTree,
  disabled = false,
}) => {
  const { t } = useTranslation()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  // Anti-reentry: handleFileChange fires on every DOM change event; Chrome
  // has a long-standing bug where selecting files via a programmatic click
  // can dispatch ``change`` twice in StrictMode.  The async enqueue that
  // sits downstream isn't idempotent across two separate calls, so we guard
  // at the source.
  const processingFilesRef = useRef(false)
  const processingFolderRef = useRef(false)

  const { picking: fsaPicking, pickDirectory, supported: fsaSupported } = useFSADirectory()
  const [fsaError, setFsaError] = useState<string | null>(null)

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (processingFilesRef.current) {
      e.target.value = ''
      return
    }
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length === 0)
      return
    // Hold the flag for a short window; enqueue's own internal mutex
    // is the real defence — this is just a cheap early exit before we
    // even build the File[] list.
    processingFilesRef.current = true
    // eslint-disable-next-line style/max-statements-per-line -- 保持单行写法
    setTimeout(() => { processingFilesRef.current = false }, 1000)
    onUploadFiles(files)
  }, [onUploadFiles])

  const handleFolderChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (processingFolderRef.current) {
      e.target.value = ''
      return
    }
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (files.length === 0)
      return
    processingFolderRef.current = true
    // eslint-disable-next-line style/max-statements-per-line -- 保持单行写法
    setTimeout(() => { processingFolderRef.current = false }, 1000)
    onUploadFolder(files)
  }, [onUploadFolder])

  const handlePickFolderClick = useCallback(async () => {
    setFsaError(null)
    if (fsaSupported) {
      try {
        const result = await pickDirectory()
        if (result)
          onUploadFolderTree(result.files, result.emptyDirs)
      }
      catch (e) {
        setFsaError((e as Error)?.message || String(e))
      }
    }
    else {
      folderInputRef.current?.click()
    }
  }, [fsaSupported, pickDirectory, onUploadFolderTree])

  return (
    <div className="flex items-center">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileChange}
      />
      {/* webkitdirectory fallback — kept hidden; only wired up when FSA is unavailable. */}
      <input
        ref={folderInputRef}
        type="file"
        // @ts-expect-error non-standard attribute
        webkitdirectory=""
        className="hidden"
        onChange={handleFolderChange}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={(
            <Button variant="primary" disabled={disabled}>
              <span className="mr-1 i-ri-upload-2-line size-4" />
              {t('fileManager.upload', { ns: 'datasetDocuments' })}
              <span className="ml-1 i-ri-arrow-down-s-line size-4" />
            </Button>
          )}
        />
        <DropdownMenuContent>
          <DropdownMenuItem onClick={() => fileInputRef.current?.click()}>
            <span className="mr-2 i-ri-file-upload-line size-4" />
            {t('fileManager.uploadFiles', { ns: 'datasetDocuments' })}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handlePickFolderClick} disabled={fsaPicking}>
            <span className="mr-2 i-ri-folder-upload-line size-4" />
            {fsaPicking ? t('fileManager.pickingFolder', { ns: 'datasetDocuments' }) : t('fileManager.uploadFolder', { ns: 'datasetDocuments' })}
            {fsaError && (
              <span className="ml-2 text-xs text-text-destructive">{fsaError}</span>
            )}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
})

UploadSplitButton.displayName = 'UploadSplitButton'

export default UploadSplitButton
