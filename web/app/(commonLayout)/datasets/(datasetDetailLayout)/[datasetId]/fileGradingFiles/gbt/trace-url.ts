import type { FileGradingRecord } from '@/service/knowledge/file-grading'
import { API_PREFIX } from '@/config'
import { basePath } from '@/utils/var'

type GbtTraceRecord = Pick<
  FileGradingRecord,
  'file_name' | 'ext' | 'grade' | 'entity_count' | 'pl4_count' | 'pl3_count' | 'pl2_count' | 'report_no' | 'detected_at' | 'graded_at'
> & {
  /** Optional real-time source tag ("masking" / "detection") from the live report API. */
  data_source?: 'masking' | 'detection'
}

/**
 * Build the static GB/T 42460 grading-trace page URL for one grading record.
 * Shared by the trace page's iframe (which passes data_source from the live
 * report API) and the grading card's new-window button (which falls back to
 * the persisted snapshot, so data_source is absent).
 */
export function buildGbtTraceUrl(record: GbtTraceRecord, datasetId: string, recordId: string): string {
  const sp = new URLSearchParams({
    name: record.file_name,
    ext: record.ext || '',
    grade: record.grade,
    entities: String(record.entity_count),
    pl4: String(record.pl4_count),
    pl3: String(record.pl3_count),
    pl2: String(record.pl2_count),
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
    v: '2',
  })
  return `${basePath}/gbt/gbt-grading-trace.html?${sp.toString()}`
}
