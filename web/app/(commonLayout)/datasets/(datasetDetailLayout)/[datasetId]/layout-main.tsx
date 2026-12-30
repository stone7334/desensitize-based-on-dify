'use client'
import type { RemixiconComponentType } from '@remixicon/react'
import type { FC } from 'react'
import { cn } from '@langgenius/dify-ui/cn'
import {
  RiAwardFill,
  RiAwardLine,
  RiDashboardFill,
  RiDashboardLine,
  RiEqualizer2Fill,
  RiEqualizer2Line,
  RiFileChartFill,
  RiFileChartLine,
  RiFileHistoryFill,
  RiFileHistoryLine,
  RiFileShield2Fill,
  RiFileShield2Line,
  RiFileTextFill,
  RiFileTextLine,
  RiFocus2Fill,
  RiFocus2Line,
  RiFolderUploadFill,
  RiFolderUploadLine,
  RiGitBranchFill,
  RiGitBranchLine,
  RiScales3Fill,
  RiScales3Line,
  RiShieldFill,
  RiShieldKeyholeFill,
  RiShieldKeyholeLine,
  RiShieldLine,
  RiTaskFill,
  RiTaskLine,
} from '@remixicon/react'
import * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import AppSideBar from '@/app/components/app-sidebar'
import { useStore } from '@/app/components/app/store'
import { PipelineFill, PipelineLine } from '@/app/components/base/icons/src/vender/pipeline'
import Loading from '@/app/components/base/loading'
import ExtraInfo from '@/app/components/datasets/extra-info'
import { useAppContext } from '@/context/app-context'
import DatasetDetailContext from '@/context/dataset-detail'
import { useEventEmitterContextContext } from '@/context/event-emitter'
import useBreakpoints, { MediaType } from '@/hooks/use-breakpoints'
import useDocumentTitle from '@/hooks/use-document-title'
import { usePathname, useRouter } from '@/next/navigation'
import { useDatasetDetail, useDatasetRelatedApps } from '@/service/knowledge/use-dataset'

type IAppDetailLayoutProps = {
  children: React.ReactNode
  datasetId: string
}

const getResponseStatus = (error: unknown) => {
  if (error instanceof Response)
    return error.status

  if (typeof error === 'object' && error && 'status' in error && typeof error.status === 'number')
    return error.status
}

const shouldRedirectToDatasetList = (error: unknown) => {
  const status = getResponseStatus(error)
  return status === 403 || status === 404
}

const DatasetDetailLayout: FC<IAppDetailLayoutProps> = (props) => {
  const {
    children,
    datasetId,
  } = props
  const { t } = useTranslation()
  const router = useRouter()
  const pathname = usePathname()
  const hideSideBar = pathname.endsWith('documents/create') || pathname.endsWith('documents/create-from-pipeline')
  const isPipelineCanvas = pathname.endsWith('/pipeline')
  const [hideHeader, setHideHeader] = useState(() => {
    if (typeof localStorage === 'undefined')
      return false
    return localStorage.getItem('workflow-canvas-maximize') === 'true'
  })
  const { eventEmitter } = useEventEmitterContextContext()

  // eslint-disable-next-line ts/no-explicit-any
  eventEmitter?.useSubscription((v: any) => {
    if (v?.type === 'workflow-canvas-maximize')
      setHideHeader(v.payload)
  })
  const { isCurrentWorkspaceDatasetOperator, accessibleMenus } = useAppContext()

  const media = useBreakpoints()
  const isMobile = media === MediaType.mobile

  const { data: datasetRes, error, refetch: mutateDatasetRes } = useDatasetDetail(datasetId)
  const shouldRedirect = shouldRedirectToDatasetList(error)

  const { data: relatedApps } = useDatasetRelatedApps(datasetId, { enabled: !!datasetRes && !shouldRedirect })

  const isButtonDisabledWithPipeline = useMemo(() => {
    if (!datasetRes)
      return true
    if (datasetRes.provider === 'external')
      return false
    if (datasetRes.runtime_mode === 'general')
      return false
    return !datasetRes.is_published
  }, [datasetRes])

  const navigation = useMemo(() => {
    const baseNavigation = [
      {
        name: t('datasetMenus.dashboard', { ns: 'common' }),
        href: `/datasets/${datasetId}/dashboard`,
        icon: RiDashboardLine,
        selectedIcon: RiDashboardFill,
        disabled: false,
      },
      {
        name: t('datasetMenus.localDocDetection', { ns: 'common' }),
        href: `/datasets/${datasetId}/sensitiveDetection`,
        icon: RiShieldKeyholeLine,
        selectedIcon: RiShieldKeyholeFill,
        disabled: isButtonDisabledWithPipeline,
      },
      {
        name: t('datasetMenus.offlineDocDetection', { ns: 'common' }),
        href: `/datasets/${datasetId}/offlineDetection`,
        icon: RiShieldLine,
        selectedIcon: RiShieldFill,
        disabled: isButtonDisabledWithPipeline,
      },
      {
        name: t('datasetMenus.docMasking', { ns: 'common' }),
        href: `/datasets/${datasetId}/docMasking`,
        icon: RiFileShield2Line,
        selectedIcon: RiFileShield2Fill,
        disabled: isButtonDisabledWithPipeline,
      },
      {
        name: t('datasetMenus.detectionTaskManagement', { ns: 'common' }),
        href: `/datasets/${datasetId}/detectionTasks`,
        icon: RiTaskLine,
        selectedIcon: RiTaskFill,
        disabled: false,
      },
      {
        name: t('datasetMenus.fileGrading', { ns: 'common' }),
        href: `/datasets/${datasetId}/fileGrading`,
        icon: RiFileChartLine,
        selectedIcon: RiFileChartFill,
        disabled: false,
      },
      {
        name: t('datasetMenus.fileGradingCenter', { ns: 'common' }),
        href: `/datasets/${datasetId}/fileGradingFiles`,
        icon: RiAwardLine,
        selectedIcon: RiAwardFill,
        disabled: false,
      },
      {
        name: t('datasetMenus.modelComparison', { ns: 'common' }),
        href: `/datasets/${datasetId}/modelComparison`,
        icon: RiScales3Line,
        selectedIcon: RiScales3Fill,
        disabled: false,
      },
      {
        name: t('datasetMenus.dataAudit', { ns: 'common' }),
        href: `/datasets/${datasetId}/dataAudit`,
        icon: RiFileHistoryLine,
        selectedIcon: RiFileHistoryFill,
        disabled: false,
      },
      {
        name: t('datasetMenus.dataRelationViewer', { ns: 'common' }),
        href: `/datasets/${datasetId}/dataRelationViewer`,
        icon: RiGitBranchLine,
        selectedIcon: RiGitBranchFill,
        disabled: false,
      },
      {
        name: t('datasetMenus.hitTesting', { ns: 'common' }),
        href: `/datasets/${datasetId}/hitTesting`,
        icon: RiFocus2Line,
        selectedIcon: RiFocus2Fill,
        disabled: isButtonDisabledWithPipeline,
      },
      {
        name: t('datasetMenus.settings', { ns: 'common' }),
        href: `/datasets/${datasetId}/settings`,
        icon: RiEqualizer2Line,
        selectedIcon: RiEqualizer2Fill,
        disabled: false,
      },
    ]

    if (datasetRes?.provider !== 'external') {
      // Pipeline intentionally placed at the end of the menu
      baseNavigation.push({
        name: t('datasetMenus.pipeline', { ns: 'common' }),
        href: `/datasets/${datasetId}/pipeline`,
        icon: PipelineLine as RemixiconComponentType,
        selectedIcon: PipelineFill as RemixiconComponentType,
        disabled: false,
      })
      // Insert after "概览首页" (dashboard) so the overview stays first.
      // 文档上传管理 goes in front of 文档上传检测 per product spec.
      baseNavigation.splice(1, 0, {
        name: t('datasetMenus.documentUploadManage', { ns: 'common' }),
        href: `/datasets/${datasetId}/fileManager`,
        icon: RiFolderUploadLine,
        selectedIcon: RiFolderUploadFill,
        disabled: isButtonDisabledWithPipeline,
      })
      baseNavigation.splice(2, 0, {
        name: t('datasetMenus.documentUploadCheck', { ns: 'common' }),
        href: `/datasets/${datasetId}/documents`,
        icon: RiFileTextLine,
        selectedIcon: RiFileTextFill,
        disabled: isButtonDisabledWithPipeline,
      })
    }

    // 侧边栏条目跟随「菜单分配」权限显隐
    return baseNavigation.filter((item) => {
      if (item.href === `/datasets/${datasetId}/sensitiveDetection`)
        return accessibleMenus.includes('local_doc_detection')
      if (item.href === `/datasets/${datasetId}/settings`)
        return accessibleMenus.includes('dataset_settings')
      return true
    })
  }, [t, datasetId, isButtonDisabledWithPipeline, datasetRes?.provider, accessibleMenus])

  useDocumentTitle(datasetRes?.name || t('menus.datasets', { ns: 'common' }))

  const setAppSidebarExpand = useStore(state => state.setAppSidebarExpand)

  useEffect(() => {
    const localeMode = localStorage.getItem('app-detail-collapse-or-expand') || 'expand'
    const mode = isMobile ? 'collapse' : 'expand'
    setAppSidebarExpand(isMobile ? mode : localeMode)
  }, [isMobile, setAppSidebarExpand])

  useEffect(() => {
    if (shouldRedirect)
      router.replace('/datasets')
  }, [router, shouldRedirect])

  if (!datasetRes && !error)
    return <Loading type="app" />

  if (shouldRedirect)
    return <Loading type="app" />

  return (
    <div
      className={cn(
        'flex grow overflow-hidden',
        hideHeader && isPipelineCanvas ? '' : 'rounded-t-2xl',
      )}
    >
      <DatasetDetailContext.Provider value={{
        indexingTechnique: datasetRes?.indexing_technique,
        dataset: datasetRes,
        mutateDatasetRes,
      }}
      >
        {!hideSideBar && (
          <AppSideBar
            navigation={navigation}
            extraInfo={
              !isCurrentWorkspaceDatasetOperator
                ? mode => <ExtraInfo relatedApps={relatedApps} expand={mode === 'expand'} documentCount={datasetRes?.document_count} />
                : undefined
            }
            iconType="dataset"
          />
        )}
        <div className="grow overflow-hidden bg-background-default-subtle">{children}</div>
      </DatasetDetailContext.Provider>
    </div>
  )
}
export default React.memo(DatasetDetailLayout)
