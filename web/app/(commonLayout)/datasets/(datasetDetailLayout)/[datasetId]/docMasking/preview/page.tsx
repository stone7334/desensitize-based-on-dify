'use client'
import { use } from 'react'
import { useTranslation } from 'react-i18next'
import MaskingFileCompare from '@/app/components/datasets/doc-masking/components/masking-file-compare'
import { useRouter, useSearchParams } from '@/next/navigation'

type IProps = {
  params: Promise<{ datasetId: string }>
}

const DocMaskingPreviewPage = (props: IProps) => {
  const { datasetId } = use(props.params)
  const router = useRouter()
  const searchParams = useSearchParams()
  const { t } = useTranslation()

  const filePath = searchParams.get('path') || ''

  const handleBack = () => {
    router.back()
  }

  if (!filePath) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        {t('docMasking.noMaskedVersion', { ns: 'datasetDocuments' })}
      </div>
    )
  }

  return (
    <MaskingFileCompare
      datasetId={datasetId}
      filePath={filePath}
      onBack={handleBack}
    />
  )
}

export default DocMaskingPreviewPage
