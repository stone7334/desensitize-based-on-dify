'use client'
import type { FC } from 'react'
import type { FolderNode } from '@/service/knowledge/file-manager'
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
import { cn } from '@langgenius/dify-ui/cn'
import { Input } from '@langgenius/dify-ui/input'
import { toast } from '@langgenius/dify-ui/toast'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  createFolder,
  deleteFolder,
  renameFolder,
} from '@/service/knowledge/file-manager'

type FolderTreeProps = {
  datasetId: string
  tree: FolderNode[]
  selectedFolderId: string | null
  expandedIds: Set<string>
  onToggleExpand: (id: string) => void
  onSelect: (id: string | null) => void
  onRefresh: () => void
  /**
   * 只读模式（例如「文档敏感信息检测（批次）」的左栏）：仍可展开/选中，
   * 但不提供右键新建/重命名/删除。默认 false，文档管理页行为不变。
   */
  readOnly?: boolean
}

type ContextMenuState = {
  x: number
  y: number
  folderId: string | null
  folderName: string
  kind: string
} | null

const FolderTreeRow: FC<{
  node: FolderNode
  level: number
  selectedFolderId: string | null
  expandedIds: Set<string>
  onToggleExpand: (id: string) => void
  onSelect: (id: string | null) => void
  onContextMenu?: (e: React.MouseEvent, id: string | null, name: string, kind: string) => void
}> = memo(({
  node,
  level,
  selectedFolderId,
  expandedIds,
  onToggleExpand,
  onSelect,
  onContextMenu,
}) => {
  const expanded = expandedIds.has(node.id)
  const selected = selectedFolderId === node.id
  const hasChildren = node.children.length > 0

  return (
    <div>
      <div
        className={cn(
          'group flex h-7 cursor-pointer items-center rounded-md pr-2 text-[13px] leading-[18px] text-text-secondary',
          'hover:bg-state-base-hover',
          selected && 'bg-state-base-hover text-text-primary',
        )}
        style={{ paddingLeft: `${8 + level * 16}px` }}
        title={node.name}
        onClick={() => onSelect(node.id)}
        onContextMenu={onContextMenu
          ? e => onContextMenu(e, node.id, node.name, node.kind)
          : undefined}
      >
        <div
          className="mr-0.5 flex size-4 shrink-0 items-center justify-center"
          onClick={(e) => {
            e.stopPropagation()
            if (hasChildren)
              onToggleExpand(node.id)
          }}
        >
          {hasChildren
            ? (
                <span
                  className={cn(
                    'i-ri-arrow-right-s-line size-3.5 text-text-tertiary transition-transform',
                    expanded && 'rotate-90',
                  )}
                />
              )
            : (
                <span className="size-3.5" />
              )}
        </div>
        <div className="mr-1.5 flex size-4 shrink-0 items-center justify-center text-[#444CE7]">
          {hasChildren && expanded
            ? <span className="i-ri-folder-open-line size-4" />
            : <span className="i-ri-folder-line size-4" />}
        </div>
        {/* 系统库分级样式：01 用户库黑色粗体；02/03 系统库浅灰粗体 */}
        <span
          className={cn(
            'truncate',
            node.kind === 'system' && 'font-bold text-text-primary',
            (node.kind === 'system_quick' || node.kind === 'system_masked')
            && 'font-bold text-text-quaternary',
          )}
        >
          {node.name}
        </span>
        {node.file_count > 0 && (
          <span className="ml-auto text-xs text-text-tertiary">{node.file_count}</span>
        )}
      </div>
      {expanded && node.children.map((child: FolderNode) => (
        <FolderTreeRow
          key={child.id}
          node={child}
          level={level + 1}
          selectedFolderId={selectedFolderId}
          expandedIds={expandedIds}
          onToggleExpand={onToggleExpand}
          onSelect={onSelect}
          onContextMenu={onContextMenu}
        />
      ))}
    </div>
  )
})

FolderTreeRow.displayName = 'FolderTreeRow'

const FolderTree: FC<FolderTreeProps> = ({
  datasetId,
  tree,
  selectedFolderId,
  expandedIds,
  onToggleExpand,
  onSelect,
  onRefresh,
  readOnly = false,
}) => {
  const { t } = useTranslation()
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [createParentId, setCreateParentId] = useState<string | null>(null)
  const [newFolderName, setNewFolderName] = useState('')
  const [renameTarget, setRenameTarget] = useState<{ id: string, name: string } | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)

  // Close context menu on click outside
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node))
        setContextMenu(null)
    }
    document.addEventListener('click', handleClick)
    return () => document.removeEventListener('click', handleClick)
  }, [])

  const handleContextMenu = useCallback((e: React.MouseEvent, id: string | null, name: string, kind: string) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ x: e.clientX, y: e.clientY, folderId: id, folderName: name, kind })
  }, [])

  const handleCreate = useCallback(async () => {
    const trimmed = newFolderName.trim()
    if (!trimmed) {
      toast.error(t('fileManager.folderNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    try {
      await createFolder(datasetId, { name: trimmed, parent_id: createParentId })
      toast.success(t('fileManager.folderCreated', { ns: 'datasetDocuments' }))
      setShowCreateDialog(false)
      setNewFolderName('')
      setCreateParentId(null)
      onRefresh()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('fileManager.folderCreateFailed', { ns: 'datasetDocuments' }))
    }
  }, [datasetId, newFolderName, createParentId, onRefresh, t])

  const handleRename = useCallback(async () => {
    if (!renameTarget)
      return
    const trimmed = renameValue.trim()
    if (!trimmed) {
      toast.error(t('fileManager.folderNameRequired', { ns: 'datasetDocuments' }))
      return
    }
    try {
      await renameFolder(datasetId, renameTarget.id, trimmed)
      toast.success(t('fileManager.folderRenamed', { ns: 'datasetDocuments' }))
      setRenameTarget(null)
      setRenameValue('')
      onRefresh()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('fileManager.folderRenameFailed', { ns: 'datasetDocuments' }))
    }
  }, [datasetId, renameTarget, renameValue, onRefresh, t])

  const [deleteFolderTarget, setDeleteFolderTarget] = useState<{ id: string, name: string } | null>(null)
  const [deletingFolder, setDeletingFolder] = useState(false)

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteFolderTarget)
      return
    setDeletingFolder(true)
    try {
      await deleteFolder(datasetId, deleteFolderTarget.id)
      toast.success(t('fileManager.folderDeleted', { ns: 'datasetDocuments' }))
      if (selectedFolderId === deleteFolderTarget.id)
        onSelect(null)
      onRefresh()
    }
    catch (e: unknown) {
      toast.error((e as Error)?.message || t('fileManager.folderDeleteFailed', { ns: 'datasetDocuments' }))
    }
    finally {
      setDeletingFolder(false)
      setDeleteFolderTarget(null)
    }
  }, [datasetId, deleteFolderTarget, selectedFolderId, onSelect, onRefresh, t])

  return (
    <div className="flex h-full flex-col">
      {/* Tree body */}
      <div
        className="dt-scroll min-h-0 flex-1 overflow-auto py-1"
        onMouseEnter={(e) => {
          e.currentTarget.classList.add('dt-scroll-hover')
        }}
        onMouseLeave={(e) => {
          e.currentTarget.classList.remove('dt-scroll-hover')
        }}
      >
        {tree.map(node => (
          <FolderTreeRow
            key={node.id}
            node={node}
            level={0}
            selectedFolderId={selectedFolderId}
            expandedIds={expandedIds}
            onToggleExpand={onToggleExpand}
            onSelect={onSelect}
            onContextMenu={readOnly ? undefined : handleContextMenu}
          />
        ))}
        {tree.length === 0 && (
          <div className="px-3 py-4 text-center text-xs text-text-tertiary">
            {t('fileManager.noFolders', { ns: 'datasetDocuments' })}
          </div>
        )}
      </div>

      {/* Context menu */}
      {contextMenu && (
        <div
          ref={menuRef}
          className="fixed z-50 min-w-[140px] rounded-lg border border-divider-subtle bg-components-panel-bg py-1 shadow-lg"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          {/* 01 敏感文档（用户库，kind=system）：提示 + 允许新建子文件夹；
              02/03 系统库（system_quick/system_masked）：仅提示，禁建子目录 */}
          {contextMenu.folderId && contextMenu.kind !== 'user' && (
            <>
              <div className="px-3 py-1.5 text-sm text-text-tertiary">
                <span className="mr-2 i-ri-shield-check-line size-4" />
                {t('fileManager.systemFolderHint', { ns: 'datasetDocuments' })}
              </div>
              {contextMenu.kind === 'system' && (
                <>
                  <div className="my-1 h-px bg-divider-subtle" />
                  <button
                    type="button"
                    className="flex w-full items-center px-3 py-1.5 text-left text-sm text-text-secondary hover:bg-state-base-hover"
                    onClick={() => {
                      setCreateParentId(contextMenu.folderId!)
                      setNewFolderName('')
                      setShowCreateDialog(true)
                      setContextMenu(null)
                    }}
                  >
                    <span className="mr-2 i-ri-add-line size-4" />
                    {t('fileManager.createSubfolder', { ns: 'datasetDocuments' })}
                  </button>
                </>
              )}
            </>
          )}
          {contextMenu.folderId && contextMenu.kind === 'user' && (
            <>
              <button
                type="button"
                className="flex w-full items-center px-3 py-1.5 text-left text-sm text-text-secondary hover:bg-state-base-hover"
                onClick={() => {
                  setCreateParentId(contextMenu.folderId!)
                  setNewFolderName('')
                  setShowCreateDialog(true)
                  setContextMenu(null)
                }}
              >
                <span className="mr-2 i-ri-add-line size-4" />
                {t('fileManager.createSubfolder', { ns: 'datasetDocuments' })}
              </button>
              <button
                type="button"
                className="flex w-full items-center px-3 py-1.5 text-left text-sm text-text-secondary hover:bg-state-base-hover"
                onClick={() => {
                  setRenameTarget({ id: contextMenu.folderId!, name: contextMenu.folderName })
                  setRenameValue(contextMenu.folderName)
                  setContextMenu(null)
                }}
              >
                <span className="mr-2 i-ri-edit-line size-4" />
                {t('fileManager.rename', { ns: 'datasetDocuments' })}
              </button>
              <button
                type="button"
                className="flex w-full items-center px-3 py-1.5 text-left text-sm text-text-destructive hover:bg-state-base-hover"
                onClick={() => {
                  setDeleteFolderTarget({ id: contextMenu.folderId!, name: contextMenu.folderName })
                  setContextMenu(null)
                }}
              >
                <span className="mr-2 i-ri-delete-bin-line size-4" />
                {t('fileManager.delete', { ns: 'datasetDocuments' })}
              </button>
            </>
          )}
        </div>
      )}

      {/* Create folder dialog */}
      {showCreateDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div className="w-[360px] rounded-xl bg-components-panel-bg p-5 shadow-xl">
            <div className="mb-4 text-sm font-semibold text-text-primary">
              {t('fileManager.createFolderTitle', { ns: 'datasetDocuments' })}
            </div>
            <Input
              value={newFolderName}
              onChange={e => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter')
                  handleCreate()
              }}
              onBlur={() => handleCreate()}
              autoFocus
            />
            <div className="mt-4 flex justify-end gap-2">
              <Button
                variant="secondary"
                size="small"
                onClick={() => {
                  setShowCreateDialog(false)
                  setCreateParentId(null)
                  setNewFolderName('')
                }}
              >
                {t('operation.cancel', { ns: 'common' })}
              </Button>
              <Button variant="primary" size="small" onClick={handleCreate}>
                {t('operation.confirm', { ns: 'common' })}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Rename dialog */}
      {renameTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div className="w-[360px] rounded-xl bg-components-panel-bg p-5 shadow-xl">
            <div className="mb-4 text-sm font-semibold text-text-primary">
              {t('fileManager.renameFolder', { ns: 'datasetDocuments' })}
            </div>
            <Input
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter')
                  handleRename()
              }}
              autoFocus
            />
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="secondary" size="small" onClick={() => setRenameTarget(null)}>
                {t('operation.cancel', { ns: 'common' })}
              </Button>
              <Button variant="primary" size="small" onClick={handleRename}>
                {t('operation.confirm', { ns: 'common' })}
              </Button>
            </div>
          </div>
        </div>
      )}
      {/* Delete folder confirmation dialog */}
      <AlertDialog open={!!deleteFolderTarget} onOpenChange={open => !open && setDeleteFolderTarget(null)}>
        <AlertDialogContent>
          <div className="flex flex-col gap-2 px-6 pt-6 pb-4">
            <AlertDialogTitle className="w-full truncate title-2xl-semi-bold text-text-primary">
              {t('fileManager.delete', { ns: 'datasetDocuments' })}
            </AlertDialogTitle>
            <AlertDialogDescription className="w-full system-md-regular wrap-break-word whitespace-pre-wrap text-text-tertiary">
              {deleteFolderTarget
                ? t('fileManager.confirmDeleteFolder', { ns: 'datasetDocuments', name: deleteFolderTarget.name })
                : ''}
            </AlertDialogDescription>
          </div>
          <AlertDialogActions>
            <AlertDialogCancelButton>{t('operation.cancel', { ns: 'common' })}</AlertDialogCancelButton>
            <AlertDialogConfirmButton loading={deletingFolder} disabled={deletingFolder} onClick={handleDeleteConfirm}>
              {t('operation.sure', { ns: 'common' })}
            </AlertDialogConfirmButton>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default FolderTree
