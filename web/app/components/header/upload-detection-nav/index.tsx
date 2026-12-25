'use client'

import { cn } from '@langgenius/dify-ui/cn'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@langgenius/dify-ui/dropdown-menu'
import {
  RiArrowDownSLine,
  RiFileShield2Line,
  RiFileTextLine,
  RiFileUploadFill,
  RiFileUploadLine,
  RiShieldLine,
} from '@remixicon/react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppContext } from '@/context/app-context'
import { useParams, useRouter, useSelectedLayoutSegments } from '@/next/navigation'
import { useDatasetDetail } from '@/service/knowledge/use-dataset'

type UploadDetectionNavProps = {
  className?: string
}

const UploadDetectionNav = ({
  className,
}: UploadDetectionNavProps) => {
  const { t } = useTranslation()
  const router = useRouter()
  const { accessibleMenus } = useAppContext()
  const { datasetId } = useParams()
  const segments = useSelectedLayoutSegments()
  const { data: currentDataset } = useDatasetDetail(datasetId as string)

  // 合并后的「文件检测脱敏」菜单：文档速检、批次检测、批次脱敏三个页面共用高亮。
  const activated = segments[0] === 'datasets'
    && (segments[2] === 'documents'
      || segments[2] === 'offlineDetection'
      || segments[2] === 'docMasking')

  // Keep in sync with the dataset detail sidebar (layout-main.tsx) so the
  // top nav sub-menus behave exactly like their sidebar counterparts.
  const isButtonDisabledWithPipeline = useMemo(() => {
    if (!currentDataset)
      return true
    if (currentDataset.provider === 'external')
      return false
    if (currentDataset.runtime_mode === 'general')
      return false
    return !currentDataset.is_published
  }, [currentDataset])

  if (!datasetId)
    return null

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        className={cn(
          className,
          'group outline-hidden',
          activated && 'bg-components-main-nav-nav-button-bg-active shadow-md',
          activated
            ? 'text-components-main-nav-nav-button-text-active data-popup-open:bg-components-main-nav-nav-button-bg-active'
            : 'text-components-main-nav-nav-button-text hover:bg-components-main-nav-nav-button-bg-hover data-popup-open:bg-components-main-nav-nav-button-bg-hover',
        )}
      >
        {
          activated
            ? <RiFileUploadFill className="size-4" />
            : <RiFileUploadLine className="size-4" />
        }
        <div className="ml-2 max-[1024px]:hidden">
          {t('menus.fileDetectMask', { ns: 'common' })}
        </div>
        <RiArrowDownSLine
          className="ml-1 size-3 shrink-0 opacity-50 group-hover:opacity-100 group-data-popup-open:opacity-100"
          aria-hidden="true"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        placement="bottom-start"
        sideOffset={6}
        popupClassName="min-w-[200px] bg-components-panel-bg-blur p-1"
      >
        {
          currentDataset?.provider !== 'external' && (
            <DropdownMenuItem
              className="h-9 gap-2 px-3 py-[6px] font-normal text-text-secondary"
              disabled={isButtonDisabledWithPipeline}
              onClick={() => router.push(`/datasets/${datasetId}/documents`)}
            >
              <RiFileTextLine className="size-4 shrink-0 text-text-secondary" />
              {t('datasetMenus.documentUploadCheck', { ns: 'common' })}
            </DropdownMenuItem>
          )
        }
        {
          accessibleMenus.includes('offline_detection') && (
            <DropdownMenuItem
              className="h-9 gap-2 px-3 py-[6px] font-normal text-text-secondary"
              disabled={isButtonDisabledWithPipeline}
              onClick={() => router.push(`/datasets/${datasetId}/offlineDetection`)}
            >
              <RiShieldLine className="size-4 shrink-0 text-text-secondary" />
              {t('datasetMenus.offlineDocDetection', { ns: 'common' })}
            </DropdownMenuItem>
          )
        }
        {
          accessibleMenus.includes('file_masking') && (
            <DropdownMenuItem
              className="h-9 gap-2 px-3 py-[6px] font-normal text-text-secondary"
              disabled={isButtonDisabledWithPipeline}
              onClick={() => router.push(`/datasets/${datasetId}/docMasking`)}
            >
              <RiFileShield2Line className="size-4 shrink-0 text-text-secondary" />
              {t('datasetMenus.docMasking', { ns: 'common' })}
            </DropdownMenuItem>
          )
        }
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export default UploadDetectionNav
