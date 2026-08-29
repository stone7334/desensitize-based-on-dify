export type IProps = {
  params: Promise<{ datasetId: string }>
}

export type MockDocument = {
  id: string
  name: string
  size: string
  charCount: number
  status: 'available' | 'indexing' | 'error'
  uploadTime: string
}
