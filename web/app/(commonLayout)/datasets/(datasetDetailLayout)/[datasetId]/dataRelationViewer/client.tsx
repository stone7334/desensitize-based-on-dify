'use client'
import type { FC } from 'react'
import type { OverviewData, SegmentsData, SelectionNode, TaskDetailData } from './shared/types'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useRouter } from '@/next/navigation'
import {
  getDataRelationDocumentSegments,
  getDataRelationOverview,
  getDataRelationTaskDetail,
} from '@/service/knowledge/detection-tasks'
import FieldsPanel from './shared/FieldsPanel'
import RelatedTablesPanel from './shared/RelatedTablesPanel'
import RelationTree from './shared/RelationTree'
import ChainViewTab from './tabs/ChainViewTab'
import ConfigTab from './tabs/ConfigTab'
import OverviewTab from './tabs/OverviewTab'
import SegmentsTab from './tabs/SegmentsTab'

type TabKey = 'overview' | 'chain' | 'segments' | 'config'

const TABS: Array<{ key: TabKey, i18n: string }> = [
  { key: 'overview', i18n: 'dataRelationViewer.tabs.overview' },
  { key: 'chain', i18n: 'dataRelationViewer.tabs.chain' },
  { key: 'segments', i18n: 'dataRelationViewer.tabs.segments' },
  { key: 'config', i18n: 'dataRelationViewer.tabs.config' },
]

const SIDEBAR_WIDTH_KEY = 'data-relation-viewer-sidebar-width'
const DEFAULT_SIDEBAR_WIDTH = 320
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_RATIO = 0.6

type DataRelationViewerProps = {
  datasetId: string
}

const DataRelationViewer: FC<DataRelationViewerProps> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()

  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY)
      if (saved) {
        const w = Number.parseInt(saved, 10)
        if (!Number.isNaN(w) && w >= MIN_SIDEBAR_WIDTH)
          return w
      }
    }
    catch {}
    return DEFAULT_SIDEBAR_WIDTH
  })

  const [isDragging, setIsDragging] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const dragStartXRef = useRef(0)
  const dragStartWidthRef = useRef(0)
  const sidebarWidthRef = useRef(sidebarWidth)

  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth
  }, [sidebarWidth])

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setIsDragging(true)
    dragStartXRef.current = e.clientX
    dragStartWidthRef.current = sidebarWidthRef.current
  }, [])

  useEffect(() => {
    if (!isDragging)
      return
    const handleMove = (e: MouseEvent) => {
      const container = containerRef.current
      const delta = e.clientX - dragStartXRef.current
      let newWidth = dragStartWidthRef.current + delta
      if (container) {
        const maxWidth = container.clientWidth * MAX_SIDEBAR_RATIO
        newWidth = Math.min(newWidth, maxWidth)
      }
      newWidth = Math.max(newWidth, MIN_SIDEBAR_WIDTH)
      setSidebarWidth(newWidth)
    }
    const handleUp = () => {
      setIsDragging(false)
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidthRef.current))
      }
      catch {}
    }
    window.addEventListener('mousemove', handleMove)
    window.addEventListener('mouseup', handleUp)
    return () => {
      window.removeEventListener('mousemove', handleMove)
      window.removeEventListener('mouseup', handleUp)
    }
  }, [isDragging])

  const [activeTab, setActiveTab] = useState<TabKey>('overview')
  const [selection, setSelection] = useState<SelectionNode | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [filterStatus, setFilterStatus] = useState<string>('all')
  const [filterKeyword, setFilterKeyword] = useState<string>('')
  const [scrollToNodeId, setScrollToNodeId] = useState<string | null>(null)
  const [segmentsDocumentId, setSegmentsDocumentId] = useState<string | null>(null)

  const [segmentsQuery, setSegmentsQuery] = useState<{
    keyword: string
    onlySensitive: boolean
    limit: number
    offset: number
  }>({
    keyword: '',
    onlySensitive: false,
    limit: 20,
    offset: 0,
  })

  const [segmentsData, setSegmentsData] = useState<SegmentsData | null>(null)

  const [taskDetailsMap, setTaskDetailsMap] = useState<Record<string, TaskDetailData | null>>({})

  const overviewQuery = useQuery({
    queryKey: ['dataRelationOverview', datasetId],
    queryFn: async () => {
      const data = await getDataRelationOverview(datasetId)
      return data as OverviewData
    },
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  })

  const overviewData = overviewQuery.data ?? null

  const autoSelectTaskId = useMemo(() => {
    const firstTask = overviewData?.tasks?.[0]
    return firstTask?.id ?? null
  }, [overviewData])

  const effectiveTaskId = selectedTaskId ?? autoSelectTaskId

  const taskDetailQuery = useQuery({
    queryKey: ['dataRelationTaskDetail', datasetId, effectiveTaskId],
    queryFn: async () => {
      if (!effectiveTaskId)
        return null
      const data = await getDataRelationTaskDetail(datasetId, effectiveTaskId)
      return data as TaskDetailData
    },
    enabled: !!effectiveTaskId,
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  })

  const taskDetailData = taskDetailQuery.data ?? null

  useEffect(() => {
    if (effectiveTaskId && taskDetailData) {
      // eslint-disable-next-line react/set-state-in-effect
      setTaskDetailsMap(prev => ({ ...prev, [effectiveTaskId]: taskDetailData }))
    }
  }, [effectiveTaskId, taskDetailData])

  useEffect(() => {
    if (!segmentsDocumentId && taskDetailData?.files_chain?.length) {
      const firstDoc = taskDetailData.files_chain.find(fc => !!fc.document)?.document
      if (firstDoc)
        // eslint-disable-next-line react/set-state-in-effect
        setSegmentsDocumentId(firstDoc.id)
    }
  }, [taskDetailData, segmentsDocumentId])

  const loadSegments = useCallback(async () => {
    if (!segmentsDocumentId) {
      setSegmentsData(null)
      return
    }
    try {
      const res = await getDataRelationDocumentSegments(
        datasetId,
        segmentsDocumentId,
        {
          keyword: segmentsQuery.keyword || undefined,
          only_sensitive: segmentsQuery.onlySensitive || undefined,
          limit: segmentsQuery.limit,
          offset: segmentsQuery.offset,
        },
      ) as SegmentsData
      setSegmentsData(res)
    }
    catch {
      setSegmentsData(null)
    }
  }, [datasetId, segmentsDocumentId, segmentsQuery])

  useEffect(() => {
    void loadSegments()
  }, [loadSegments])

  useEffect(() => {
    if (!selection && overviewData) {
      // eslint-disable-next-line react/set-state-in-effect
      setSelection({
        type: 'dataset',
        id: overviewData.dataset.id,
        tableName: 'dataset',
        data: overviewData.dataset,
      })
    }
  }, [overviewData, selection])

  useEffect(() => {
    if (selectedTaskId) {
      // eslint-disable-next-line react/set-state-in-effect
      setActiveTab('chain')
    }
  }, [selectedTaskId])

  useEffect(() => {
    if (selection?.type === 'document' && selection.id !== segmentsDocumentId) {
      // eslint-disable-next-line react/set-state-in-effect
      setSegmentsDocumentId(selection.id)
    }
  }, [selection, segmentsDocumentId])

  const handleRefresh = useCallback(() => {
    void loadSegments()
  }, [loadSegments])

  const handleSegmentsSearch = useCallback((keyword: string, onlySensitive: boolean) => {
    setSegmentsQuery(sq => ({ ...sq, keyword, onlySensitive, offset: 0 }))
  }, [])

  const handleFkJump = useCallback((sel: SelectionNode) => {
    setSelection(sel)
    const prefix: Partial<Record<SelectionNode['type'], string>> = {
      dataset: 'root',
      task: 'task-',
      file: 'file-',
      document: 'document-',
      upload: 'upload-',
      segment: 'segment-',
      child_chunk: 'childchunks-',
    }
    const p = prefix[sel.type]
    if (p) {
      const targetId = sel.type === 'dataset' ? 'root' : `${p}${sel.id}`
      setScrollToNodeId(targetId)
      setTimeout(() => setScrollToNodeId(null), 800)
    }
  }, [])

  const handleTabFromCard = useCallback((tab: TabKey) => {
    setActiveTab(tab)
  }, [])

  const breadcrumbBack = useCallback(() => {
    router.push(`/datasets/${datasetId}/documents`)
  }, [datasetId, router])

  const statusOptions = [
    { key: 'all', label: t('dataRelationViewer.filter.statusAll', { ns: 'datasetDocuments' }) },
    { key: 'detected', label: t('dataRelationViewer.status.detected', { ns: 'datasetDocuments' }) },
    { key: 'pending', label: t('dataRelationViewer.status.notDetected', { ns: 'datasetDocuments' }) },
    { key: 'failed', label: t('dataRelationViewer.status.failed', { ns: 'datasetDocuments' }) },
  ]

  if (overviewQuery.isLoading && !overviewData)
    return <Loading type="app" />

  return (
    <div
      ref={containerRef}
      className={`flex h-full gap-4 p-4 text-sm ${isDragging ? 'cursor-col-resize select-none' : ''}`}
    >
      <div
        className="flex h-full shrink-0 flex-col rounded-xl border border-components-panel-border bg-components-panel-bg"
        style={{ width: sidebarWidth }}
      >
        <RelationTree
          datasetId={datasetId}
          overview={overviewData}
          taskDetailsMap={taskDetailsMap}
          currentTaskId={effectiveTaskId}
          selection={selection}
          onSelect={setSelection}
          onTaskSelect={taskId => setSelectedTaskId(taskId)}
          filterTaskId={null}
          filterStatus={filterStatus}
          filterKeyword={filterKeyword}
          scrollToNodeId={scrollToNodeId}
          taskLoading={taskDetailQuery.isLoading}
        />
      </div>

      <div
        onMouseDown={handleDragStart}
        className={`group relative flex h-full w-2 shrink-0 cursor-col-resize items-center justify-center ${
          isDragging ? 'bg-text-accent/30' : 'hover:bg-text-accent/20'
        }`}
      >
        <div className={`h-8 w-0.5 rounded-full transition-colors ${
          isDragging ? 'bg-text-accent' : 'bg-text-tertiary/50 group-hover:bg-text-accent'
        }`}
        />
      </div>

      <div className="flex h-full min-w-0 flex-1 flex-col gap-4">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-components-panel-border bg-components-panel-bg">
          <div className="border-b border-divider-subtle px-4 py-3">
            <div className="flex items-center gap-1 text-xs text-text-tertiary">
              <button
                type="button"
                onClick={breadcrumbBack}
                className="cursor-pointer rounded px-1 hover:bg-state-base-hover hover:text-text-primary"
              >
                {t('dataRelationViewer.breadcrumb.knowledge', { ns: 'datasetDocuments' })}
              </button>
              <span>/</span>
              <span className="text-text-primary">
                {overviewData?.dataset?.name ?? datasetId}
              </span>
              <span>/</span>
              <span className="font-medium text-text-primary">
                {t('dataRelationViewer.breadcrumb.relation', { ns: 'datasetDocuments' })}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <span className="text-xs text-text-tertiary">
                  {t('dataRelationViewer.filter.status', { ns: 'datasetDocuments' })}
                  :
                </span>
                <select
                  value={filterStatus}
                  onChange={e => setFilterStatus(e.target.value)}
                  className="border-components-input-border bg-components-input-bg rounded-md border px-2 py-1 text-xs text-text-primary focus:border-text-accent focus:outline-none"
                >
                  {statusOptions.map(opt => (
                    <option key={opt.key} value={opt.key}>{opt.label}</option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2">
                <span className="i-ri-search-line inline-block size-4 text-text-tertiary" />
                <input
                  type="text"
                  value={filterKeyword}
                  onChange={e => setFilterKeyword(e.target.value)}
                  placeholder={t('dataRelationViewer.filter.search', { ns: 'datasetDocuments' })}
                  className="border-components-input-border bg-components-input-bg w-56 rounded-md border px-2 py-1 text-xs text-text-primary placeholder:text-text-tertiary focus:border-text-accent focus:outline-none"
                />
              </div>

              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRefresh}
                  className="flex items-center gap-1 rounded-md border border-components-button-secondary-border bg-components-button-secondary-bg px-2 py-1 text-xs text-components-button-secondary-text hover:bg-state-base-hover"
                >
                  <span className="i-ri-refresh-line inline-block size-3.5" />
                  {t('dataRelationViewer.filter.refresh', { ns: 'datasetDocuments' })}
                </button>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-6 border-b border-divider-subtle px-4">
            {TABS.map((tb) => {
              const isActive = activeTab === tb.key
              return (
                <button
                  key={tb.key}
                  type="button"
                  onClick={() => setActiveTab(tb.key)}
                  className={`relative -mb-px shrink-0 cursor-pointer border-none bg-transparent py-2.5 text-sm transition-colors ${
                    isActive
                      ? 'border-b-2 border-text-accent text-text-primary'
                      : 'text-text-tertiary hover:text-text-secondary'
                  }`}
                >
                  {isActive && (
                    <span className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-text-accent" />
                  )}
                  {t(tb.i18n, { ns: 'datasetDocuments' })}
                </button>
              )
            })}
          </div>

          <div className="min-h-0 flex-1 overflow-hidden">
            {activeTab === 'overview' && (
              <OverviewTab
                overview={overviewData}
                onSelectTable={handleFkJump}
                onOpenChain={() => handleTabFromCard('chain')}
                onOpenSegments={() => handleTabFromCard('segments')}
              />
            )}
            {activeTab === 'chain' && (
              <ChainViewTab
                taskDetail={taskDetailData}
                onSelect={handleFkJump}
                onGotoSegments={() => handleTabFromCard('segments')}
              />
            )}
            {activeTab === 'segments' && (
              <SegmentsTab
                segmentsData={segmentsData}
                isLoading={!segmentsData}
                onSelectSegment={handleFkJump}
                onRefresh={handleRefresh}
                onSearch={handleSegmentsSearch}
              />
            )}
            {activeTab === 'config' && (
              <ConfigTab
                overview={overviewData}
                taskDetail={taskDetailData}
                onSelect={handleFkJump}
              />
            )}
          </div>
        </div>

        <div className="grid shrink-0 grid-cols-3 gap-4">
          <div className="col-span-2 h-[220px] min-h-[220px] shrink-0">
            <RelatedTablesPanel
              selection={selection}
              overview={overviewData}
              taskDetail={taskDetailData}
              onJump={handleFkJump}
            />
          </div>
          <div className="col-span-1 h-[220px] min-h-[220px] shrink-0">
            <FieldsPanel
              selection={selection}
              onFkClick={handleFkJump}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export default DataRelationViewer
