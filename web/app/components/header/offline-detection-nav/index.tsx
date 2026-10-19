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
  RiShieldFill,
  RiShieldLine,
} from '@remixicon/react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams, useRouter, useSelectedLayoutSegments } from '@/next/navigation'
import { useDatasetDetail } from '@/service/knowledge/use-dataset'

type OfflineDetectionNavProps = {
  className?: string
}

const OfflineDetectionNav = ({
  className,
}: OfflineDetectionNavProps) => {
  const { t } = useTranslation()
  const router = useRouter()
  const { datasetId } = useParams()
  const segments = useSelectedLayoutSegments()
  const { data: currentDataset } = useDatasetDetail(datasetId as string)

  const activated = segments[0] === 'datasets' && segments[2] === 'offlineDetection'

  // Keep in sync with the dataset detail sidebar (layout-main.tsx) so the
  // top nav sub-menu behaves exactly like its sidebar counterpart.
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
            ? <RiShieldFill className="size-4" />
            : <RiShieldLine className="size-4" />
        }
        <div className="ml-2 max-[1024px]:hidden">
          {t('menus.offlineDetection', { ns: 'common' })}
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
        <DropdownMenuItem
          className="h-9 gap-2 px-3 py-[6px] font-normal text-text-secondary"
          disabled={isButtonDisabledWithPipeline}
          onClick={() => router.push(`/datasets/${datasetId}/offlineDetection`)}
        >
          <RiShieldLine className="size-4 shrink-0 text-text-secondary" />
          {t('datasetMenus.offlineDocDetection', { ns: 'common' })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export default OfflineDetectionNav
