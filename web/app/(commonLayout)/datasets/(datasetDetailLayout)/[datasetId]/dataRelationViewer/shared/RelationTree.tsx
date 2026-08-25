'use client'
import type { FC } from 'react'
import type { OverviewData, SelectionNode, TaskDetailData, TreeNode, TreeNodeType } from './types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

const STORAGE_KEY = 'data-relation-viewer-expanded'

const safeSlice = (s: string | null | undefined, a: number, b?: number): string => {
  if (typeof s !== 'string')
    return ''
  return b != null ? s.slice(a, b) : s.slice(a)
}

type StatusColor = 'green' | 'blue' | 'gray' | 'red'

const getStatusColor = (status?: string): StatusColor => {
  if (!status)
    return 'gray'
  switch (status) {
    case 'detected':
    case 'completed':
    case 'available':
      return 'green'
    case 'detecting':
    case 'running':
    case 'uploading':
    case 'indexing':
      return 'blue'
    case 'failed':
      return 'red'
    default:
      return 'gray'
  }
}

const statusColorClass: Record<StatusColor, string> = {
  green: 'bg-util-colors-green-green-500',
  blue: 'bg-text-accent animate-pulse',
  gray: 'bg-text-tertiary',
  red: 'bg-util-colors-red-red-500',
}

type RelationTreeProps = {
  datasetId: string
  overview: OverviewData | null
  taskDetailsMap: Record<string, TaskDetailData | null>
  currentTaskId: string | null
  selection: SelectionNode | null
  onSelect: (sel: SelectionNode | null) => void
  onTaskSelect?: (taskId: string) => void
  filterTaskId: string | null
  filterStatus: string
  filterKeyword: string
  scrollToNodeId?: string | null
  taskLoading?: boolean
}

const typeIconClass: Record<TreeNodeType, string> = {
  root: 'i-ri-database-2-line',
  task: 'i-ri-task-line',
  taskContainer: 'i-ri-file-4-line',
  file: 'i-ri-file-4-line',
  document: 'i-ri-article-line',
  segments: 'i-ri-layout-grid-line',
  segment: 'i-ri-layout-grid-line',
  upload: 'i-ri-upload-2-line',
  childChunks: 'i-ri-nested-masks-line',
  child_chunk: 'i-ri-nested-masks-line',
  metadata: 'i-ri-price-tag-3-line',
}

const RelationTree: FC<RelationTreeProps> = ({
  overview,
  taskDetailsMap,
  currentTaskId,
  selection,
  onSelect,
  onTaskSelect,
  filterTaskId,
  filterStatus,
  filterKeyword,
  scrollToNodeId,
  taskLoading,
}) => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    try {
      const raw = typeof window !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
      if (raw)
        return new Set(JSON.parse(raw))
    }
    catch {}
    return new Set(['root'])
  })

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(expanded)))
    }
    catch {}
  }, [expanded])

  const findNodePath = useCallback((node: TreeNode, targetId: string, path: string[] = []): string[] | null => {
    if (node.id === targetId)
      return path
    if (node.children) {
      for (const child of node.children) {
        const result = findNodePath(child, targetId, [...path, node.id])
        if (result)
          return result
      }
    }
    return null
  }, [])

  useEffect(() => {
    if (selection?.type === 'task' && selection.id) {
      // eslint-disable-next-line react/set-state-in-effect
      setExpanded((prev) => {
        const next = new Set(prev)
        next.add(`task-${selection.id}`)
        next.add(`files-${selection.id}`)
        return next
      })
    }
  }, [selection])

  const toggleExpand = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id))
        next.delete(id)
      else
        next.add(id)
      return next
    })
  }, [])

  const expandAll = useCallback(() => {
    if (!overview)
      return
    setExpanded(() => {
      const s = new Set(['root'])
      for (const tk of overview.tasks) {
        s.add(`task-${tk.id}`)
        const td = taskDetailsMap[tk.id]
        if (td?.files_chain) {
          for (const fc of td.files_chain) {
            s.add(`file-${fc.task_file.id}`)
          }
        }
      }
      return s
    })
  }, [overview, taskDetailsMap])

  const collapseAll = useCallback(() => {
    setExpanded(new Set(['root']))
  }, [])

  const keywordMatch = useCallback((text: string): boolean => {
    if (!filterKeyword)
      return true
    return text.toLowerCase().includes(filterKeyword.toLowerCase())
  }, [filterKeyword])

  const statusMatch = useCallback((status?: string): boolean => {
    if (filterStatus === 'all' || !filterStatus)
      return true
    return status === filterStatus
  }, [filterStatus])

  const tree = useMemo<TreeNode>(() => {
    const root: TreeNode = {
      id: 'root',
      type: 'root',
      label: overview
        ? (overview.dataset.name ?? `Dataset ${safeSlice(overview.dataset.id, 0, 8)}`)
        : t('dataRelationViewer.tree.root', { ns: 'datasetDocuments' }),
      refId: overview?.dataset.id,
      raw: overview?.dataset,
      children: [],
    }

    if (!overview)
      return root

    const tasks = filterTaskId
      ? overview.tasks.filter(tk => tk.id === filterTaskId)
      : overview.tasks

    for (const task of tasks) {
      const td = taskDetailsMap[task.id]
      const taskNode: TreeNode = {
        id: `task-${task.id}`,
        type: 'task',
        label: task.name,
        status: task.status,
        refId: task.id,
        raw: task,
        children: [],
      }

      if (td) {
        const filesChain = td.files_chain.filter(fc => fc.task_file.task_id === task.id)

        for (const fc of filesChain) {
          const f = fc.task_file
          if (!keywordMatch(f.file_name) && !keywordMatch(f.id))
            continue
          if (!statusMatch(f.status))
            continue

          const children: TreeNode[] = []

          if (fc.upload_file) {
            children.push({
              id: `upload-${fc.upload_file.id}`,
              type: 'upload',
              label: fc.upload_file.name,
              refId: fc.upload_file.id,
              raw: fc.upload_file,
            })
          }

          if (fc.segments_count > 0) {
            children.push({
              id: `segments-${f.id}`,
              type: 'segments',
              label: t('dataRelationViewer.tree.segmentsNode', { ns: 'datasetDocuments' }),
              count: fc.segments_count,
              children: (fc.segments_preview ?? []).slice(0, 3).map((s, i) => ({
                id: `segment-${s.id}`,
                type: 'segment',
                label: `#${s.position} ${safeSlice(s.content, 0, 30) || `Segment ${i + 1}`}`,
                refId: s.id,
                raw: s,
                count: s.sensitive_entities_count,
              })),
            })
          }

          if (fc.child_chunks_count > 0) {
            children.push({
              id: `childchunks-${f.id}`,
              type: 'childChunks',
              label: t('dataRelationViewer.tree.childChunksNode', { ns: 'datasetDocuments' }),
              count: fc.child_chunks_count,
            })
          }

          if (fc.metadata_bindings_count > 0) {
            children.push({
              id: `metadata-${f.id}`,
              type: 'metadata',
              label: t('dataRelationViewer.tree.metadataNode', { ns: 'datasetDocuments' }),
              count: fc.metadata_bindings_count,
              refId: fc.document?.id ?? f.id,
            })
          }

          const fileNode: TreeNode = {
            id: `file-${f.id}`,
            type: 'file',
            label: f.file_name,
            status: f.status,
            refId: f.id,
            raw: f,
            children,
          }

          if (fc.document) {
            fileNode.docId = fc.document.id
            const subParts: string[] = []
            if (fc.document.indexing_status) {
              const idxLabel = fc.document.indexing_status === 'completed'
                ? t('dataRelationViewer.tree.idxReady', { ns: 'datasetDocuments' })
                : fc.document.indexing_status
              subParts.push(idxLabel)
            }
            if (fc.segments_count > 0)
              subParts.push(t('dataRelationViewer.tree.segmentsCount', { count: fc.segments_count, ns: 'datasetDocuments' }))
            if (fc.child_chunks_count > 0)
              subParts.push(t('dataRelationViewer.tree.childChunksCount', { count: fc.child_chunks_count, ns: 'datasetDocuments' }))
            fileNode.subLabel = subParts.join(' · ')
            fileNode.subStatus = fc.document.indexing_status
          }

          taskNode.children!.push(fileNode)
        }
      }

      root.children!.push(taskNode)
    }

    return root
  }, [overview, taskDetailsMap, filterTaskId, filterStatus, filterKeyword, keywordMatch, statusMatch, t])

  const expandPathAndScroll = useCallback((targetId: string) => {
    const path = findNodePath(tree, targetId)
    if (path && path.length > 0) {
      // eslint-disable-next-line react/set-state-in-effect
      setExpanded((prev) => {
        const next = new Set(prev)
        for (const id of path)
          next.add(id)
        return next
      })
    }
    requestAnimationFrame(() => {
      const el = document.getElementById(`drv-node-${targetId}`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    })
  }, [tree, findNodePath])

  useEffect(() => {
    if (scrollToNodeId) {
      expandPathAndScroll(scrollToNodeId)
    }
  }, [scrollToNodeId, expandPathAndScroll])

  const handleNodeClick = useCallback((node: TreeNode) => {
    if (node.type === 'task' && node.refId) {
      onTaskSelect?.(node.refId)
      setExpanded((prev) => {
        const next = new Set(prev)
        next.add(node.id)
        return next
      })
    }
    if (node.type === 'file') {
      onSelect({
        type: 'file',
        id: node.refId ?? node.id,
        data: node.raw,
        tableName: 'detectionTaskFile',
      })
      return
    }
    const map: Partial<Record<TreeNodeType, { type: SelectionNode['type'], tableName?: string }>> = {
      root: { type: 'dataset', tableName: 'dataset' },
      metadata: { type: 'dataset', tableName: 'dataset' },
      task: { type: 'task', tableName: 'detectionTask' },
      file: { type: 'file', tableName: 'detectionTaskFile' },
      document: { type: 'document', tableName: 'document' },
      upload: { type: 'upload', tableName: 'uploadFile' },
      segment: { type: 'segment', tableName: 'documentSegment' },
      child_chunk: { type: 'child_chunk', tableName: 'childChunk' },
    }
    const cfg = map[node.type]
    if (!cfg)
      return
    onSelect({
      type: cfg.type,
      id: node.refId ?? node.id,
      data: node.raw,
      tableName: cfg.tableName,
    })
  }, [onSelect, onTaskSelect])

  const selectionId = useMemo(() => {
    if (!selection)
      return null
    if (selection.type === 'dataset')
      return 'root'
    if (selection.type === 'document')
      return null
    const prefix: Partial<Record<SelectionNode['type'], string>> = {
      task: 'task-',
      file: 'file-',
      upload: 'upload-',
      segment: 'segment-',
      child_chunk: 'childchunks-',
    }
    const p = prefix[selection.type]
    return p ? `${p}${selection.id}` : null
  }, [selection])

  const renderNode = (node: TreeNode, depth: number): JSX.Element => {
    const hasChildren = node.children && node.children.length > 0
    const isExpanded = expanded.has(node.id)
    const isSelected = selectionId === node.id
    const iconClass = typeIconClass[node.type] ?? 'i-ri-database-2-line'
    const dotColor = node.status ? getStatusColor(node.status) : null
    const isCurrentLoading = node.type === 'task' && node.refId === currentTaskId && taskLoading

    return (
      <div key={node.id}>
        <div
          id={`drv-node-${node.id}`}
          onClick={() => handleNodeClick(node)}
          className={`group flex cursor-pointer items-center gap-1.5 py-1 pr-2 text-sm ${
            isSelected
              ? 'bg-state-base-hover'
              : 'hover:bg-background-default-hover'
          }`}
          style={{ paddingLeft: `${depth * 14 + 8}px` }}
        >
          {hasChildren
            ? (
                <button
                  type="button"
                  className="size-4 shrink-0 cursor-pointer border-none bg-transparent p-0 text-text-tertiary hover:text-text-primary"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleExpand(node.id)
                  }}
                  aria-label="toggle"
                >
                  <span className={`inline-block size-4 ${isExpanded ? 'i-ri-arrow-down-s-line' : 'i-ri-arrow-right-s-line'}`} />
                </button>
              )
            : (
                <span className="size-4 shrink-0" />
              )}
          <span className={`inline-block size-4 shrink-0 text-components-button-secondary-text ${iconClass}`} />
          {dotColor && (
            <span className={`size-1.5 shrink-0 rounded-full ${statusColorClass[dotColor]}`} />
          )}
          <span className={`flex-1 truncate ${isSelected ? 'font-medium text-text-primary' : 'text-text-secondary'}`} title={node.label}>
            {node.label}
            {node.subLabel && (
              <span className="ml-1 text-[10px] font-normal text-text-tertiary">
                {node.subLabel}
              </span>
            )}
          </span>
          {isCurrentLoading && (
            <span className="ml-1 inline-flex size-3 shrink-0 items-center justify-center">
              <span className="i-ri-loader-4-line inline-block size-3 animate-spin text-text-tertiary" />
            </span>
          )}
          {node.count != null && (
            <span className="bg-bg-subtle shrink-0 rounded-full px-1.5 py-0.5 text-[10px] text-text-tertiary">
              {node.count}
            </span>
          )}
        </div>
        {hasChildren && isExpanded && (
          <div>
            {node.children!.map(child => renderNode(child, depth + 1))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col text-sm">
      <div className="border-b border-divider-subtle px-4 py-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">
              {t('dataRelationViewer.title', { ns: 'datasetDocuments' })}
            </h2>
            <p className="mt-0.5 text-[11px] text-text-tertiary">
              {t('dataRelationViewer.subtitle', { ns: 'datasetDocuments' })}
            </p>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={expandAll}
              className="flex items-center gap-0.5 rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-1.5 py-0.5 text-[10px] text-components-button-secondary-text hover:bg-state-base-hover"
              title={t('dataRelationViewer.tree.expandAll', { ns: 'datasetDocuments' })}
            >
              <span className="i-ri-arrow-down-s-line inline-block size-3" />
              {t('dataRelationViewer.tree.expandAll', { ns: 'datasetDocuments' })}
            </button>
            <button
              type="button"
              onClick={collapseAll}
              className="flex items-center gap-0.5 rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-1.5 py-0.5 text-[10px] text-components-button-secondary-text hover:bg-state-base-hover"
              title={t('dataRelationViewer.tree.collapseAll', { ns: 'datasetDocuments' })}
            >
              <span className="i-ri-arrow-right-s-line inline-block size-3" />
              {t('dataRelationViewer.tree.collapseAll', { ns: 'datasetDocuments' })}
            </button>
          </div>
        </div>
      </div>
      <div className="flex-1 overflow-auto p-2">
        {!overview
          ? (
              <div className="p-4 text-center text-xs text-text-tertiary">
                {t('sensitiveDetection.noTasks', { ns: 'datasetDocuments' })}
              </div>
            )
          : renderNode(tree, 0)}
      </div>
    </div>
  )
}

export default RelationTree
