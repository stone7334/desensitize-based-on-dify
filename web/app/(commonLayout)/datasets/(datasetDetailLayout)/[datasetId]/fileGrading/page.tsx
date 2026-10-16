import * as React from 'react'
import FileGrading from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const FileGradingPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <FileGrading datasetId={datasetId} />
  )
}

export default FileGradingPage
