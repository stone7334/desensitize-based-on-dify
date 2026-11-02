import type { FileGradingRecord } from '@/service/knowledge/file-grading'
import { basePath } from '@/utils/var'

type GbtTraceRecord = Pick<
  FileGradingRecord,
  'file_name' | 'ext' | 'grade' | 'entity_count' | 'pl4_count' | 'pl3_count' | 'pl2_count' | 'report_no' | 'detected_at' | 'graded_at'
>

/**
 * Build the static GB/T 42460 grading-trace page URL for one grading record.
 * Shared by the trace page's iframe and the grading card's new-window button.
 */
export function buildGbtTraceUrl(record: GbtTraceRecord): string {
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
    // Cache-buster: the static page was previously served with X-Frame-Options: DENY.
    v: '2',
  })
  return `${basePath}/gbt/gbt-grading-trace.html?${sp.toString()}`
}
