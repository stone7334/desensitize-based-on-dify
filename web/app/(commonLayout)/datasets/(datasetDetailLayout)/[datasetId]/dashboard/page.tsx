import * as React from 'react'
import Main from '@/app/components/datasets/dashboard'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const DashboardPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <Main datasetId={datasetId} />
  )
}

export default DashboardPage
