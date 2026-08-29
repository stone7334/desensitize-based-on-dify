import type { IProps } from './types'
import * as React from 'react'
import ModelComparisonClient from './client'

const ModelComparisonPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <ModelComparisonClient datasetId={datasetId} />
  )
}

export default ModelComparisonPage
