import * as React from 'react'
import GradingReportPreview from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const FileGradingReportPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <GradingReportPreview datasetId={datasetId} />
  )
}

export default FileGradingReportPage
