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
  RiScales3Line,
  RiTaskFill,
  RiTaskLine,
} from '@remixicon/react'
import { useTranslation } from 'react-i18next'
import { useParams, useRouter, useSelectedLayoutSegments } from '@/next/navigation'

type TaskAnalysisNavProps = {
  className?: string
}

const TaskAnalysisNav = ({
  className,
}: TaskAnalysisNavProps) => {
  const { t } = useTranslation()
  const router = useRouter()
  const { datasetId } = useParams()
  const segments = useSelectedLayoutSegments()

  // Keep in sync with the dataset detail sidebar (layout-main.tsx): both
  // entries are always available, so the sub-menu items are never disabled.
  const activated = segments[0] === 'datasets'
    && (segments[2] === 'detectionTasks'
      || segments[2] === 'modelComparison')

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
            ? <RiTaskFill className="size-4" />
            : <RiTaskLine className="size-4" />
        }
        <div className="ml-2 max-[1024px]:hidden">
          {t('menus.taskAnalysis', { ns: 'common' })}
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
          onClick={() => router.push(`/datasets/${datasetId}/detectionTasks`)}
        >
          <RiTaskLine className="size-4 shrink-0 text-text-secondary" />
          {t('datasetMenus.detectionTaskManagement', { ns: 'common' })}
        </DropdownMenuItem>
        <DropdownMenuItem
          className="h-9 gap-2 px-3 py-[6px] font-normal text-text-secondary"
          onClick={() => router.push(`/datasets/${datasetId}/modelComparison`)}
        >
          <RiScales3Line className="size-4 shrink-0 text-text-secondary" />
          {t('datasetMenus.modelComparison', { ns: 'common' })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export default TaskAnalysisNav
