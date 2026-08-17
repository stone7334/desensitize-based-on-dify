import type { IProps } from './types'
import * as React from 'react'
import ModelComparisonClient from './client'

const ModelComparison = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
    documentId,
  } = params

  return (
    <ModelComparisonClient datasetId={datasetId} documentId={documentId} />
  )
}

export default ModelComparison
