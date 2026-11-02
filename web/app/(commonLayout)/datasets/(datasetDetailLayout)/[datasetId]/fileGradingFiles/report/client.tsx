'use client'
import type { FC } from 'react'
import type { FileGrade } from '@/service/knowledge/file-grading'
import { Button } from '@langgenius/dify-ui/button'
import { cn } from '@langgenius/dify-ui/cn'
import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'
import Loading from '@/app/components/base/loading'
import { useRouter, useSearchParams } from '@/next/navigation'
import { buildFileGradingReportPdfUrl, getFileGradingReport } from '@/service/knowledge/file-grading'
import GradeStamp from '../grade-stamp'

// Badge palette mirrors the fileGrading analysis page exactly.
const GRADE_BADGE: Record<FileGrade, { bg: string, text: string, dot: string }> = {
  'PL4': { bg: 'bg-red-50', text: 'text-red-600', dot: 'bg-red-500' },
  'PL3-3': { bg: 'bg-orange-50', text: 'text-orange-600', dot: 'bg-orange-500' },
  'PL3-2': { bg: 'bg-amber-50', text: 'text-amber-600', dot: 'bg-amber-500' },
  'PL3-1': { bg: 'bg-blue-50', text: 'text-blue-600', dot: 'bg-blue-500' },
  'PL2': { bg: 'bg-green-50', text: 'text-green-600', dot: 'bg-green-500' },
  'PL1': { bg: 'bg-gray-100', text: 'text-gray-600', dot: 'bg-gray-400' },
}

// detail[].level uses the coarse PL2/PL3/PL4 buckets.
const LEVEL_COLORS: Record<string, { bg: string, text: string, bar: string }> = {
  PL4: { bg: 'bg-red-50', text: 'text-red-600', bar: '#dc2626' },
  PL3: { bg: 'bg-orange-50', text: 'text-orange-600', bar: '#f97316' },
  PL2: { bg: 'bg-green-50', text: 'text-green-600', bar: '#22c55e' },
}

const FALLBACK_LEVEL = { bg: 'bg-blue-50', text: 'text-blue-600', bar: '#3b82f6' }

const formatTime = (v: string | null): string => (v ? dayjs(v).format('YYYY-MM-DD HH:mm') : '-')

const GradeBadge: FC<{ grade: FileGrade, label: string }> = ({ grade, label }) => (
  <span
    className={cn(
      'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs whitespace-nowrap',
      GRADE_BADGE[grade].bg,
      GRADE_BADGE[grade].text,
    )}
  >
    <span className={cn('h-1.5 w-1.5 rounded-full', GRADE_BADGE[grade].dot)} />
    {label}
  </span>
)

const LevelBadge: FC<{ level: string }> = ({ level }) => {
  const c = LEVEL_COLORS[level] ?? FALLBACK_LEVEL
  return (
    <span className={cn('inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[11px]', c.bg, c.text)}>
      {level}
    </span>
  )
}

const SectionHeading: FC<{ children: React.ReactNode }> = ({ children }) => (
  <h2 className="mt-8 mb-3 border-l-4 border-text-accent pl-2 text-sm font-semibold text-gray-900">
    {children}
  </h2>
)

const GradingReportPreview: FC<{ datasetId: string }> = ({ datasetId }) => {
  const { t } = useTranslation()
  const router = useRouter()
  const searchParams = useSearchParams()
  const recordId = searchParams.get('recordId') || ''

  const { data: report, isLoading, isError } = useQuery({
    queryKey: ['file-grading-report', datasetId, recordId],
    queryFn: () => getFileGradingReport(datasetId, recordId),
    enabled: !!recordId,
  })

  const gradeLabel = (g: FileGrade): string => t(`grade.${g}`, { ns: 'fileGrading' })

  return (
    <div className="report-page-bg h-full overflow-y-auto bg-gray-100">
      {/* print rules: hide toolbar/background, flatten the paper */}
      <style>
        {`
        @media print {
          .report-toolbar { display: none !important; }
          .report-page-bg { background: #ffffff !important; padding: 0 !important; }
          .report-paper {
            box-shadow: none !important;
            width: 100% !important;
            min-height: auto !important;
            margin: 0 !important;
            border-radius: 0 !important;
          }
        }
        @page { size: A4; margin: 0; }
      `}
      </style>

      {/* Floating toolbar (outside the paper) */}
      <div className="report-toolbar sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-divider-subtle bg-components-panel-bg px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => router.back()}
            className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-text-secondary hover:bg-state-base-hover"
            aria-label={t('report.back', { ns: 'fileGrading' })}
          >
            <span className="i-ri-arrow-left-line size-4" aria-hidden="true" />
          </button>
          <h1 className="truncate system-xl-semibold text-text-primary">
            {t('report.title', { ns: 'fileGrading' })}
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="secondary" size="small" onClick={() => window.print()}>
            <span className="i-ri-printer-line size-3.5" aria-hidden="true" />
            {t('report.print', { ns: 'fileGrading' })}
          </Button>
          {recordId && (
            <a href={buildFileGradingReportPdfUrl(datasetId, recordId)} download>
              <Button variant="primary" size="small">
                <span className="i-ri-download-2-line size-3.5" aria-hidden="true" />
                {t('report.downloadPdf', { ns: 'fileGrading' })}
              </Button>
            </a>
          )}
        </div>
      </div>

      {/* Paper area */}
      <div className="flex justify-center px-4 py-8">
        {isLoading
          ? (
              <div className="flex h-64 items-center justify-center">
                <Loading type="area" />
              </div>
            )
          : !recordId || isError || !report
              ? (
                  <div className="flex h-64 flex-col items-center justify-center">
                    <span className="i-ri-file-warning-line size-12 text-text-tertiary" aria-hidden="true" />
                    <p className="mt-3 system-sm-regular text-text-tertiary">
                      {!recordId
                        ? t('report.missingRecordId', { ns: 'fileGrading' })
                        : t('report.loadFailed', { ns: 'fileGrading' })}
                    </p>
                  </div>
                )
              : (
                  <div className="report-paper min-h-[1123px] w-[794px] rounded-sm bg-white p-16 shadow-lg">
                    {/* 1. Report header */}
                    <div className="flex items-start justify-between gap-6">
                      <div className="min-w-0 pt-2">
                        <h1 className="text-2xl font-bold text-gray-900">
                          {t('report.docTitle', { ns: 'fileGrading' })}
                        </h1>
                        <p className="mt-1 text-[11px] tracking-widest text-gray-400 uppercase">
                          {t('report.docSubtitle', { ns: 'fileGrading' })}
                        </p>
                      </div>
                      <div className="shrink-0">
                        <GradeStamp
                          grade={report.grade}
                          arcText={t('report.stampText', { ns: 'fileGrading' })}
                          size={150}
                        />
                      </div>
                    </div>
                    <div className="mt-4 flex items-center gap-6 text-xs text-gray-500">
                      <span>
                        {t('report.reportNo', { ns: 'fileGrading' })}
                        ：
                        <span className="font-mono">{report.report_no || '-'}</span>
                      </span>
                      <span>
                        {t('report.field.gradedAt', { ns: 'fileGrading' })}
                        ：
                        {formatTime(report.graded_at)}
                      </span>
                    </div>
                    <div className="mt-4 h-0.5 w-full bg-text-accent" />

                    {/* 2. Basic info */}
                    <SectionHeading>{t('report.sectionBasic', { ns: 'fileGrading' })}</SectionHeading>
                    <table className="w-full border-collapse text-sm">
                      <tbody>
                        {[
                          [
                            { label: t('report.field.fileName', { ns: 'fileGrading' }), value: report.file_name },
                            { label: t('report.field.fileType', { ns: 'fileGrading' }), value: `.${report.ext}` },
                          ],
                          [
                            { label: t('report.field.filePath', { ns: 'fileGrading' }), value: report.file_path || '-', span: true },
                          ],
                          [
                            { label: t('report.field.detectedAt', { ns: 'fileGrading' }), value: formatTime(report.detected_at) },
                            { label: t('report.field.gradedAt', { ns: 'fileGrading' }), value: formatTime(report.graded_at) },
                          ],
                        ].map(row => (
                          <tr key={row.map(c => c.label).join('|')} className="border border-gray-200">
                            {row.map(cell => (
                              <td key={cell.label} colSpan={'span' in cell && cell.span ? 2 : 1} className="border border-gray-200 px-3 py-2 align-top">
                                <span className="mr-2 text-xs text-gray-400">{cell.label}</span>
                                <span className="text-gray-800">{cell.value}</span>
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>

                    {/* 3. Grading conclusion */}
                    <SectionHeading>{t('report.sectionConclusion', { ns: 'fileGrading' })}</SectionHeading>
                    <div className="flex items-center gap-3">
                      <GradeBadge grade={report.grade} label={gradeLabel(report.grade)} />
                      <p className="text-sm text-gray-800">
                        {report.grade === 'PL1'
                          ? t('report.conclusionPl1', { ns: 'fileGrading' })
                          : t('report.conclusion', { ns: 'fileGrading', grade: report.grade, count: report.entity_count })}
                      </p>
                    </div>
                    {report.entity_count > 0 && (
                      <div className="mt-3">
                        <div className="flex h-4 w-full overflow-hidden rounded-full">
                          {([
                            { count: report.pl4_count, color: '#dc2626' },
                            { count: report.pl3_count, color: '#f97316' },
                            { count: report.pl2_count, color: '#22c55e' },
                          ]).map(seg => seg.count > 0 && (
                            <div
                              key={seg.color}
                              style={{ width: `${seg.count / report.entity_count * 100}%`, backgroundColor: seg.color }}
                            />
                          ))}
                        </div>
                        <div className="mt-1.5 flex gap-4 text-xs text-gray-500">
                          {report.pl4_count > 0 && (
                            <span>
                              PL4 ×
                              {report.pl4_count}
                            </span>
                          )}
                          {report.pl3_count > 0 && (
                            <span>
                              PL3 ×
                              {report.pl3_count}
                            </span>
                          )}
                          {report.pl2_count > 0 && (
                            <span>
                              PL2 ×
                              {report.pl2_count}
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    {/* 4. Sensitive type distribution (pure CSS bars, print friendly) */}
                    {(report.type_distribution ?? []).length > 0 && (
                      <>
                        <SectionHeading>{t('report.sectionTypeDist', { ns: 'fileGrading' })}</SectionHeading>
                        <div className="space-y-2">
                          {[...report.type_distribution]
                            .sort((a, b) => b.count - a.count)
                            .map((item) => {
                              const max = Math.max(...report.type_distribution.map(x => x.count), 1)
                              return (
                                <div key={`${item.type}-${item.level}`} className="flex items-center gap-3">
                                  <span className="w-36 shrink-0 truncate text-sm text-gray-700" title={item.type}>
                                    {item.type}
                                  </span>
                                  <div className="h-3.5 min-w-0 flex-1 rounded-sm bg-gray-100">
                                    <div
                                      className="h-full rounded-sm"
                                      style={{
                                        width: `${Math.max(Math.round(item.count / max * 100), 3)}%`,
                                        backgroundColor: (LEVEL_COLORS[item.level] ?? FALLBACK_LEVEL).bar,
                                      }}
                                    />
                                  </div>
                                  <span className="w-16 shrink-0 text-right text-xs text-gray-500">
                                    {item.count}
                                    {' · '}
                                    {item.level}
                                  </span>
                                </div>
                              )
                            })}
                        </div>
                      </>
                    )}

                    {/* 5. Hit details */}
                    {(report.detail ?? []).length > 0 && (
                      <>
                        <SectionHeading>{t('report.sectionDetail', { ns: 'fileGrading' })}</SectionHeading>
                        <table className="w-full border-collapse text-sm">
                          <thead>
                            <tr className="bg-gray-50 text-left text-xs text-gray-500">
                              <th className="border border-gray-200 px-3 py-2 font-medium">{t('report.detail.type', { ns: 'fileGrading' })}</th>
                              <th className="w-20 border border-gray-200 px-3 py-2 font-medium">{t('report.detail.level', { ns: 'fileGrading' })}</th>
                              <th className="w-16 border border-gray-200 px-3 py-2 text-right font-medium">{t('report.detail.count', { ns: 'fileGrading' })}</th>
                              <th className="border border-gray-200 px-3 py-2 font-medium">{t('report.detail.sample', { ns: 'fileGrading' })}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {report.detail.map((d, i) => (
                              <tr key={`${d.type}-${d.level}-${d.sample}`} className={i % 2 === 1 ? 'bg-gray-50' : ''}>
                                <td className="border border-gray-200 px-3 py-2 text-gray-800">{d.type}</td>
                                <td className="border border-gray-200 px-3 py-2"><LevelBadge level={d.level} /></td>
                                <td className="border border-gray-200 px-3 py-2 text-right text-gray-800">{d.count}</td>
                                <td className="max-w-[220px] truncate border border-gray-200 px-3 py-2 font-mono text-xs text-gray-500" title={d.sample}>
                                  {d.sample || '-'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </>
                    )}

                    {/* 6. Grading rules */}
                    {(report.rules ?? []).length > 0 && (
                      <>
                        <SectionHeading>{t('report.sectionRules', { ns: 'fileGrading' })}</SectionHeading>
                        <ul className="space-y-1.5">
                          {report.rules.map(rule => (
                            <li key={rule.grade} className="flex items-start gap-2 text-sm">
                              <span className="mt-0.5 shrink-0">
                                <GradeBadge grade={rule.grade} label={gradeLabel(rule.grade)} />
                              </span>
                              <span className="text-gray-700">{rule.description}</span>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}

                    {/* 7. Suggestion */}
                    {report.suggestion && (
                      <>
                        <SectionHeading>{t('report.sectionSuggestion', { ns: 'fileGrading' })}</SectionHeading>
                        <blockquote className="border-l-4 border-gray-300 bg-gray-50 px-4 py-3 text-sm leading-6 text-gray-700">
                          {report.suggestion}
                        </blockquote>
                      </>
                    )}

                    {/* 8. Footer */}
                    <div className="mt-10 flex items-center justify-between border-t border-dashed border-gray-300 pt-3 text-xs text-gray-400">
                      <span>{t('report.footer', { ns: 'fileGrading' })}</span>
                      <span className="font-mono">{report.report_no || '-'}</span>
                    </div>
                  </div>
                )}
      </div>
    </div>
  )
}

export default GradingReportPreview
