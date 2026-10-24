import * as React from 'react'
import DataAudit from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const DataAuditPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <DataAudit datasetId={datasetId} />
  )
}

export default DataAuditPage
