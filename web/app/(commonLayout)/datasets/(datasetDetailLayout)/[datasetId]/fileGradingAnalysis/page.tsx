import * as React from 'react'
import FileGradingAnalysis from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const FileGradingAnalysisPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <FileGradingAnalysis datasetId={datasetId} />
  )
}

export default FileGradingAnalysisPage
