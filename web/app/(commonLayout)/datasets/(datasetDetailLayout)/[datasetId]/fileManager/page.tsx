import * as React from 'react'
import Main from '@/app/components/datasets/file-manager'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const FileManagerPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <Main datasetId={datasetId} />
  )
}

export default FileManagerPage
