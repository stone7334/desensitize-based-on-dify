'use client'
import type { FC } from 'react'
import type { LocalFolderNode } from '@/service/knowledge/sensitive-detection'
import { cn } from '@langgenius/dify-ui/cn'
import { useQuery } from '@tanstack/react-query'
import { memo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { browseLocalDirectory } from '@/service/knowledge/sensitive-detection'

type LocalFileTreeProps = {
  datasetId: string
  rootFolders: LocalFolderNode[]
  selectedPath: string
  expandedFolders: Set<string>
  onFolderSelect: (path: string) => void
  onToggleExpand: (path: string) => void
}

const LocalFileTreeRow: FC<{
  datasetId: string
  folder: LocalFolderNode
  level: number
  selectedPath: string
  expandedFolders: Set<string>
  onFolderSelect: (path: string) => void
  onToggleExpand: (path: string) => void
}> = memo(({
  datasetId,
  folder,
  level,
  selectedPath,
  expandedFolders,
  onFolderSelect,
  onToggleExpand,
}) => {
  const { t } = useTranslation()
  const expanded = expandedFolders.has(folder.path)
  const selected = selectedPath === folder.path

  const { data: childrenRes, isFetching: isChildrenFetching } = useQuery({
    queryKey: ['folderChildren', datasetId, folder.path],
    queryFn: () => browseLocalDirectory(datasetId, { path: folder.path, page: 1, limit: 200 }),
    enabled: expanded && !!folder.has_children,
    staleTime: 30_000,
  })

  const children = childrenRes?.folders ?? []

  const handleToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation()
    if (folder.has_children)
      onToggleExpand(folder.path)
  }, [folder.path, folder.has_children, onToggleExpand])

  const handleSelect = useCallback(() => {
    onFolderSelect(folder.path)
  }, [folder.path, onFolderSelect])

  return (
    <div>
      <div
        className={cn(
          'group flex h-7 cursor-pointer items-center rounded-md pr-2 text-[13px] leading-[18px] text-text-secondary',
          'hover:bg-state-base-hover',
          selected && 'bg-state-base-hover text-text-primary',
        )}
        style={{ paddingLeft: `${8 + level * 16}px` }}
        title={folder.path || folder.name}
        onClick={handleSelect}
      >
        <div
          className="mr-0.5 flex size-4 shrink-0 items-center justify-center"
          onClick={handleToggle}
        >
          {folder.has_children
            ? (
                isChildrenFetching
                  ? <span className="i-ri-loader-4-line size-3.5 animate-spin text-text-tertiary" />
                  : (
                      <span
                        className={cn(
                          'i-ri-arrow-right-s-line size-3.5 text-text-tertiary transition-transform',
                          expanded && 'rotate-90',
                        )}
                      />
                    )
              )
            : (
                <span className="size-3.5" />
              )}
        </div>
        <div className="mr-1.5 flex size-4 shrink-0 items-center justify-center text-[#444CE7]">
          {expanded
            ? <span className="i-ri-folder-open-line size-4" />
            : <span className="i-ri-folder-line size-4" />}
        </div>
        <span className="truncate">
          {folder.name || t('sensitiveDetection.localFile.folder', { ns: 'datasetDocuments' })}
        </span>
      </div>

      {expanded && children.length > 0 && (
        <div>
          {children.map(child => (
            <LocalFileTreeRow
              key={child.path}
              datasetId={datasetId}
              folder={child}
              level={level + 1}
              selectedPath={selectedPath}
              expandedFolders={expandedFolders}
              onFolderSelect={onFolderSelect}
              onToggleExpand={onToggleExpand}
            />
          ))}
        </div>
      )}
    </div>
  )
})
LocalFileTreeRow.displayName = 'LocalFileTreeRow'

const LocalFileTree: FC<LocalFileTreeProps> = ({
  datasetId,
  rootFolders,
  selectedPath,
  expandedFolders,
  onFolderSelect,
  onToggleExpand,
}) => {
  const { t } = useTranslation()
  return (
    <div
      className="dt-scroll flex h-full flex-col overflow-y-auto py-2"
      onMouseEnter={(e) => {
        e.currentTarget.classList.add('dt-scroll-hover')
      }}
      onMouseLeave={(e) => {
        e.currentTarget.classList.remove('dt-scroll-hover')
      }}
    >
      {rootFolders.length === 0 && (
        <div className="px-4 py-2 text-xs text-text-tertiary">
          {t('sensitiveDetection.localFile.emptyFolder', { ns: 'datasetDocuments' })}
        </div>
      )}
      {rootFolders.map(folder => (
        <LocalFileTreeRow
          key={folder.path}
          datasetId={datasetId}
          folder={folder}
          level={0}
          selectedPath={selectedPath}
          expandedFolders={expandedFolders}
          onFolderSelect={onFolderSelect}
          onToggleExpand={onToggleExpand}
        />
      ))}
    </div>
  )
}

export default memo(LocalFileTree)
