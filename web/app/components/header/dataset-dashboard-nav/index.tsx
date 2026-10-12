'use client'

import { cn } from '@langgenius/dify-ui/cn'
import {
  RiDashboardFill,
  RiDashboardLine,
} from '@remixicon/react'
import { useTranslation } from 'react-i18next'
import Link from '@/next/link'
import { useParams, useSelectedLayoutSegments } from '@/next/navigation'

type DatasetDashboardNavProps = {
  className?: string
}

const DatasetDashboardNav = ({
  className,
}: DatasetDashboardNavProps) => {
  const { t } = useTranslation()
  const { datasetId } = useParams()
  const segments = useSelectedLayoutSegments()
  const activated = segments[0] === 'datasets' && segments[2] === 'dashboard'

  if (!datasetId)
    return null

  return (
    <Link
      href={`/datasets/${datasetId}/dashboard`}
      className={cn(className, 'group', activated && 'bg-components-main-nav-nav-button-bg-active shadow-md', activated ? 'text-components-main-nav-nav-button-text-active' : 'text-components-main-nav-nav-button-text hover:bg-components-main-nav-nav-button-bg-hover')}
    >
      {
        activated
          ? <RiDashboardFill className="size-4" />
          : <RiDashboardLine className="size-4" />
      }
      <div className="ml-2 max-[1024px]:hidden">
        {t('datasetMenus.dashboard', { ns: 'common' })}
      </div>
    </Link>
  )
}

export default DatasetDashboardNav
