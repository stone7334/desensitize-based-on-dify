'use client'

import type { MockDocument } from './types'
import { cn } from '@langgenius/dify-ui/cn'
import { PaginationContent, PaginationNavigation, PaginationNext, PaginationPageJump, PaginationPageSize, PaginationPrevious, PaginationRoot } from '@langgenius/dify-ui/pagination'
import * as React from 'react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ModelComparisonClient from '../documents/[documentId]/model-comparison/client'

type ModelComparisonClientProps = {
  datasetId: string
}

const mockDocuments: MockDocument[] = [
  { id: 'doc-001', name: 'jibing测试文件-内规-含敏感信息-bak.docx', size: '18.2 KB', charCount: 4309, status: 'available', uploadTime: '2026-08-28 15:05' },
  { id: 'doc-002', name: 'jibing测试文件-内规.docx', size: '13.3 KB', charCount: 926, status: 'available', uploadTime: '2026-08-28 15:05' },
  { id: 'doc-003', name: 'jibing测试文件-内规-含敏感信息.docx', size: '18.0 KB', charCount: 4200, status: 'available', uploadTime: '2026-08-28 13:33' },
  { id: 'doc-004', name: 'jibing测试文件-内规-含敏感信息.docx', size: '18.0 KB', charCount: 4300, status: 'available', uploadTime: '2026-08-28 12:09' },
  { id: 'doc-005', name: 'xx.docx', size: '18.2 KB', charCount: 4200, status: 'available', uploadTime: '2026-08-27 23:16' },
  { id: 'doc-006', name: 'xx银行文件1.docx', size: '17.9 KB', charCount: 3900, status: 'available', uploadTime: '2026-08-27 23:15' },
  { id: 'doc-007', name: 'xx公司贷前调查报告.docx', size: '18.2 KB', charCount: 4200, status: 'available', uploadTime: '2026-08-27 23:14' },
  { id: 'doc-008', name: 'xx银行信息安全策略及指导原则.docx', size: '341 B', charCount: 341, status: 'available', uploadTime: '2026-08-27 23:14' },
  { id: 'doc-009', name: 'xx银行文件2.docx', size: '17.5 KB', charCount: 3500, status: 'available', uploadTime: '2026-08-27 23:14' },
  { id: 'doc-010', name: '银行xx分行合规体系文件2.docx', size: '11.1 KB', charCount: 1100, status: 'available', uploadTime: '2026-08-27 23:14' },
]

function ModelComparisonPageClient({ datasetId }: ModelComparisonClientProps) {
  const { t } = useTranslation()
  const [selectedDocumentId, setSelectedDocumentId] = React.useState<string | null>(
    () => mockDocuments[0]?.id ?? null,
  )
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [hoverRow, setHoverRow] = useState<number | null>(null)

  const totalPages = Math.max(1, Math.ceil(mockDocuments.length / pageSize))

  const pagedDocuments = useMemo(() => {
    const start = (page - 1) * pageSize
    return mockDocuments.slice(start, start + pageSize)
  }, [page, pageSize])

  const selectedDocument = mockDocuments.find(d => d.id === selectedDocumentId) ?? null
  const selectedDocIndex = Math.max(0, mockDocuments.findIndex(d => d.id === selectedDocumentId))

  return (
    <div className="flex h-full w-full bg-background-default">
      {/* Left panel: document list */}
      <div className="my-3 ml-3 flex w-[320px] shrink-0 flex-col overflow-hidden rounded-xl border border-divider-intense bg-components-panel-bg shadow-xs">
        {/* Panel title */}
        <div className="flex h-12 shrink-0 items-center border-b border-divider-subtle px-4">
          <span className="system-sm-semibold text-text-primary">
            {t('datasetMenus.modelComparison', { ns: 'common' })}
          </span>
          <span className="ml-2 system-xs-regular text-text-tertiary">
            {t('modelComparison.docCount', { count: mockDocuments.length })}
          </span>
        </div>

        {/* Document list */}
        <div
          className="dt-scroll mx-3 flex-1 overflow-auto"
          onMouseEnter={(e) => {
            e.currentTarget.classList.add('dt-scroll-hover')
          }}
          onMouseLeave={(e) => {
            e.currentTarget.classList.remove('dt-scroll-hover')
          }}
        >
          <table className="w-full border-collapse text-left">
            <thead className="sticky top-0 z-10 bg-components-panel-bg">
              <tr className="border-b border-divider-subtle">
                <th className="px-3 py-2 text-left system-xs-medium text-text-tertiary">
                  {t('detectionTasks.fileList.col.fileName')}
                </th>
              </tr>
            </thead>
            <tbody>
              {pagedDocuments.map((doc, index) => {
                const isSelected = doc.id === selectedDocumentId
                return (
                  <tr
                    key={doc.id}
                    className={cn(
                      'cursor-pointer border-b border-divider-subtle',
                      isSelected && 'bg-components-input-bg-hover',
                      !isSelected && hoverRow === index && 'bg-background-default-hover',
                    )}
                    onClick={() => setSelectedDocumentId(doc.id)}
                    onMouseEnter={() => setHoverRow(index)}
                    onMouseLeave={() => setHoverRow(null)}
                  >
                    <td className="px-3 py-2 align-middle">
                      <span
                        className={cn(
                          'block max-w-[280px] truncate text-sm text-text-primary',
                          isSelected && 'font-medium',
                        )}
                        title={doc.name}
                      >
                        {doc.name}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="mx-3 shrink-0 border-t border-divider-subtle py-2">
          <PaginationRoot
            className="justify-center"
            page={page}
            totalPages={totalPages}
            onPageChange={p => setPage(p)}
          >
            <PaginationContent>
              <PaginationNavigation>
                <PaginationPrevious aria-label={t('pagination.previous', { ns: 'common' })} />
                <PaginationPageJump
                  aria-label={t('pagination.editPageNumber', { ns: 'common', page, totalPages })}
                  inputLabel={t('pagination.pageNumber', { ns: 'common' })}
                />
                <PaginationNext aria-label={t('pagination.next', { ns: 'common' })} />
              </PaginationNavigation>
              <PaginationPageSize
                value={pageSize}
                options={[10, 20, 50]}
                onValueChange={(size) => {
                  setPageSize(size)
                  setPage(1)
                }}
                label={t('pagination.perPage', { ns: 'common' })}
                aria-label={t('pagination.perPage', { ns: 'common' })}
              />
            </PaginationContent>
          </PaginationRoot>
        </div>
      </div>

      {/* Right panel: comparison result */}
      <div className="min-w-0 flex-1">
        {selectedDocument
          ? (
              <ModelComparisonClient
                key={selectedDocument.id}
                datasetId={datasetId}
                documentId={selectedDocument.id}
                mode="in-panel"
                mockDataIndex={selectedDocIndex}
              />
            )
          : (
              <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
                {t('modelComparison.emptyHint')}
              </div>
            )}
      </div>
    </div>
  )
}

export default ModelComparisonPageClient
