import * as React from 'react'
import FileGradingCenter from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const FileGradingCenterPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <FileGradingCenter datasetId={datasetId} />
  )
}

export default FileGradingCenterPage
