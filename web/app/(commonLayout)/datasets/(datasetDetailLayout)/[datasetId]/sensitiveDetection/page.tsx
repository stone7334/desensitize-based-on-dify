import * as React from 'react'
import Main from '@/app/components/datasets/sensitive-detection'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const SensitiveDetection = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <Main datasetId={datasetId} />
  )
}

export default SensitiveDetection
