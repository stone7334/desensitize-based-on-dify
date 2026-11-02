import * as React from 'react'
import GbtGradingTrace from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const FileGradingGbtPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <GbtGradingTrace datasetId={datasetId} />
  )
}

export default FileGradingGbtPage
