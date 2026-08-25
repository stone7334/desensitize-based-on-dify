import type { FC } from 'react'
import DataRelationViewer from './client'

type PageProps = {
  params: Promise<{ datasetId: string }>
}

const Page: FC<PageProps> = async ({ params }) => {
  const resolved = await params
  const datasetId = resolved.datasetId

  return (
    <DataRelationViewer datasetId={datasetId} />
  )
}

export default Page
