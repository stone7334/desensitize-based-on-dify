import * as React from 'react'
import Main from '@/app/components/datasets/file-manager/uploads-list'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const UploadsListPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <Main datasetId={datasetId} />
  )
}

export default UploadsListPage
