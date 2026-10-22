'use client'

import { cn } from '@langgenius/dify-ui/cn'
import {
  RiFolderOpenFill,
  RiFolderOpenLine,
} from '@remixicon/react'
import { useTranslation } from 'react-i18next'
import Link from '@/next/link'
import { useParams, useSelectedLayoutSegments } from '@/next/navigation'

type DocumentManageNavProps = {
  className?: string
}

const DocumentManageNav = ({
  className,
}: DocumentManageNavProps) => {
  const { t } = useTranslation()
  const { datasetId } = useParams()
  const segments = useSelectedLayoutSegments()
  const activated = segments[0] === 'datasets' && segments[2] === 'fileManager'

  if (!datasetId)
    return null

  return (
    <Link
      href={`/datasets/${datasetId}/fileManager`}
      className={cn(className, 'group', activated && 'bg-components-main-nav-nav-button-bg-active shadow-md', activated ? 'text-components-main-nav-nav-button-text-active' : 'text-components-main-nav-nav-button-text hover:bg-components-main-nav-nav-button-bg-hover')}
    >
      {
        activated
          ? <RiFolderOpenFill className="size-4" />
          : <RiFolderOpenLine className="size-4" />
      }
      <div className="ml-2 max-[1024px]:hidden">
        {t('datasetMenus.documentUploadManage', { ns: 'common' })}
      </div>
    </Link>
  )
}

export default DocumentManageNav
