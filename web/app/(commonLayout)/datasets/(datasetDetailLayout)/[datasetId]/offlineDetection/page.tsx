import * as React from 'react'
import Main from '@/app/components/datasets/offline-detection'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const OfflineDetectionPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <Main datasetId={datasetId} />
  )
}

export default OfflineDetectionPage
