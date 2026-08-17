export type IProps = {
  params: Promise<{ datasetId: string, documentId: string }>
}

export type StatCard = {
  key: string
  label: string
  value: string
  subText: string
  color: 'green' | 'blue' | 'purple' | 'orange' | 'red'
}

export type EntityComparison = {
  type: string
  modelACount: number
  modelBCount: number
  totalA: number
  totalB: number
}

export type SampleEntity = {
  text: string
  modelA: boolean
  modelB: boolean
  isHighlighted: boolean
  highlightColor?: 'green' | 'blue' | 'purple' | 'orange'
}

export type SampleItem = {
  id: number
  status: 'consistent' | 'only_a' | 'only_b' | 'field_conflict' | 'boundary_diff'
  statusLabel: string
  modelACount: number
  modelBCount: number
  text: string
  entities: SampleEntity[]
}

export type FilterTab = {
  key: string
  label: string
  count: number
}
