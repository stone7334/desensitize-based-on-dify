import type { FileGradingRecord } from '@/service/knowledge/file-grading'
import { API_PREFIX } from '@/config'
import { basePath } from '@/utils/var'

type GbtTraceRecord = Pick<
  FileGradingRecord,
  'file_name' | 'ext' | 'gb_level' | 'entity_count' | 'report_no' | 'detected_at' | 'graded_at'
> & {
  /** Optional real-time source tag ("masking" / "detection"). */
  data_source?: 'masking' | 'detection' | null
}

/**
 * Build the static GB/T 42460 grading-trace page URL for one grading record.
 * Shared by the trace page's iframe and the grading card's new-window button.
 * PL 口径字段已于 2026-11 下线，query 只携带 GB/T 等级与通用文件信息。
 */
export function buildGbtTraceUrl(record: GbtTraceRecord, datasetId: string, recordId: string): string {
  const sp = new URLSearchParams({
    name: record.file_name,
    ext: record.ext || '',
    gbLevel: record.gb_level != null ? String(record.gb_level) : '',
    entities: String(record.entity_count),
    reportNo: record.report_no || '',
    detectedAt: record.detected_at || '',
    gradedAt: record.graded_at || '',
    source: record.data_source || '',
    datasetId,
    recordId,
    // 静态页在 web/public 下，无法读取 NEXT_PUBLIC_API_PREFIX，需显式传入 API 基地址；
    // 开发环境下前端(3000)与 API(5001)不同源，相对路径会被 Next 当作 404。
    apiBase: API_PREFIX,
    // Cache-buster: the static page was previously served with X-Frame-Options: DENY.
    v: '3',
  })
  return `${basePath}/gbt/gbt-grading-trace.html?${sp.toString()}`
}
