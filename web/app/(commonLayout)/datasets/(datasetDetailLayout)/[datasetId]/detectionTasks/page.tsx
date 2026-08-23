import * as React from 'react'
import DetectionTasks from './client'

export type IProps = {
  params: Promise<{ datasetId: string }>
}

const DetectionTasksPage = async (props: IProps) => {
  const params = await props.params

  const {
    datasetId,
  } = params

  return (
    <DetectionTasks datasetId={datasetId} />
  )
}

export default DetectionTasksPage
