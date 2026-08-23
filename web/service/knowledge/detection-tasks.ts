// eslint-disable-next-line no-restricted-imports
import { del, get, post } from '../base'

export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'interrupted'

export type TaskFileStatus = 'pending' | 'uploading' | 'indexing' | 'detecting' | 'detected' | 'failed'

export type DetectionTaskFile = {
  id: string
  task_id: string
  file_path: string
  file_name: string
  file_size: number | null
  char_count: number | null
  status: TaskFileStatus
  document_id: string | null
  error_message: string | null
  uploaded_at: string | null
  detected_at: string | null
  created_at: string | null
  updated_at: string | null
}

export type DetectionTask = {
  id: string
  dataset_id: string
  name: string
  description: string | null
  status: TaskStatus
  mode: string
  total_files: number
  completed_files: number
  failed_files: number
  current_file_index: number
  current_file_name: string | null
  current_chunk_index: number
  current_chunk_total: number
  current_file_indexing_status: string | null
  current_file_completed_segments: number
  current_file_total_segments: number
  created_by: string
  created_at: string | null
  updated_at: string | null
}

export type DetectionTaskDetail = DetectionTask & {
  files?: DetectionTaskFile[]
}

export type DetectionTaskProgressResponse = {
  task: DetectionTask
  files: DetectionTaskFile[]
}

export type DetectionTaskListResponse = {
  tasks: DetectionTask[]
  total: number
}

export type CreateDetectionTaskRequest = {
  name: string
  description?: string
  file_paths: string[]
  mode?: string
}

export function listDetectionTasks(datasetId: string): Promise<DetectionTaskListResponse> {
  return get<DetectionTaskListResponse>(`/datasets/${datasetId}/detection-tasks`)
}

export function createDetectionTask(
  datasetId: string,
  data: CreateDetectionTaskRequest,
): Promise<DetectionTask> {
  return post<DetectionTask>(`/datasets/${datasetId}/detection-tasks`, { body: data })
}

export function getDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<DetectionTaskDetail> {
  return get<DetectionTaskDetail>(`/datasets/${datasetId}/detection-tasks/${taskId}`)
}

export function deleteDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<{ success: boolean }> {
  return del<{ success: boolean }>(`/datasets/${datasetId}/detection-tasks/${taskId}`)
}

export function runDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<DetectionTask> {
  return post<DetectionTask>(`/datasets/${datasetId}/detection-tasks/${taskId}/run`, { body: {} })
}

export function getDetectionTaskProgress(
  datasetId: string,
  taskId: string,
): Promise<DetectionTaskProgressResponse> {
  return get<DetectionTaskProgressResponse>(`/datasets/${datasetId}/detection-tasks/${taskId}/progress`)
}

export function stopDetectionTask(
  datasetId: string,
  taskId: string,
): Promise<DetectionTask> {
  return post<DetectionTask>(`/datasets/${datasetId}/detection-tasks/${taskId}/stop`, { body: {} })
}
