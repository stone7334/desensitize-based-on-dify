'use client'
import type { FC } from 'react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import useDocumentTitle from '@/hooks/use-document-title'

const NS = 'datasetSettings'

type ModelRow = {
  vram: string
  model: '1.7B' | '4B'
  kvBudget?: string
  window?: string
  overLimit?: boolean
  recommended?: string
  total?: string
  margin?: string
  notRunnable?: boolean
  note?: 'same' | 'shrink'
}

type ConcurrencyRow = {
  vram: string
  model: '1.7B' | '4B'
  pool: string
  c40960: string
  c8192: string
}

// 显存对照数据（bf16 精度，总占用单位 GB）：见 modelReference.notes 的计算说明
const OLLAMA_ROWS: ModelRow[] = [
  { vram: '6 GB', model: '1.7B', kvBudget: '1.80 GB', window: '~17K', recommended: '8192', total: '3.40 + 0.88 + 0.80 = 5.08 GB', margin: '0.92 GB' },
  { vram: '6 GB', model: '4B', notRunnable: true },
  { vram: '12 GB', model: '1.7B', kvBudget: '7.80 GB', window: '~73K', overLimit: true, recommended: '40960', total: '3.40 + 4.38 + 0.80 = 8.58 GB', margin: '3.42 GB' },
  { vram: '12 GB', model: '4B', kvBudget: '3.20 GB', window: '~23K', recommended: '16384', total: '8.00 + 2.25 + 0.80 = 11.05 GB', margin: '0.95 GB' },
  { vram: '20 GB', model: '1.7B', kvBudget: '15.80 GB', window: '~148K', overLimit: true, recommended: '40960', total: '3.40 + 4.38 + 0.80 = 8.58 GB', margin: '11.42 GB' },
  { vram: '20 GB', model: '4B', kvBudget: '11.20 GB', window: '~82K', overLimit: true, recommended: '40960', total: '8.00 + 5.63 + 0.80 = 14.43 GB', margin: '5.57 GB' },
  { vram: '40 GB', model: '1.7B', kvBudget: '35.80 GB', window: '~335K', overLimit: true, recommended: '40960', total: '3.40 + 4.38 + 0.80 = 8.58 GB', margin: '31.42 GB' },
  { vram: '40 GB', model: '4B', kvBudget: '31.20 GB', window: '~227K', overLimit: true, recommended: '40960', total: '8.00 + 5.63 + 0.80 = 14.43 GB', margin: '25.57 GB' },
]

// vLLM（生产环境）单请求推荐（--max-model-len）：框架开销按 ~1.5 GB 计
const VLLM_ROWS: ModelRow[] = [
  { vram: '6 GB', model: '1.7B', recommended: '4096', note: 'shrink' },
  { vram: '6 GB', model: '4B', notRunnable: true },
  { vram: '12 GB', model: '1.7B', recommended: '40960', note: 'same' },
  { vram: '12 GB', model: '4B', recommended: '8192', note: 'shrink' },
  { vram: '20 GB', model: '1.7B', recommended: '40960', note: 'same' },
  { vram: '20 GB', model: '4B', recommended: '40960', note: 'same' },
  { vram: '40 GB', model: '1.7B', recommended: '40960', note: 'same' },
  { vram: '40 GB', model: '4B', recommended: '40960', note: 'same' },
]

// vLLM 并发预测：KV 池 ≈ 显存 × 0.9 − 权重 − 1.5 GB；并发数 = KV 池 ÷ 单请求 KV 占用（向下取整）
const CONCURRENCY_ROWS: ConcurrencyRow[] = [
  { vram: '12 GB', model: '1.7B', pool: '5.90 GB', c40960: '1', c8192: '6' },
  { vram: '12 GB', model: '4B', pool: '1.30 GB', c40960: '-', c8192: '1' },
  { vram: '20 GB', model: '1.7B', pool: '13.10 GB', c40960: '2', c8192: '14' },
  { vram: '20 GB', model: '4B', pool: '8.50 GB', c40960: '1', c8192: '7' },
  { vram: '40 GB', model: '1.7B', pool: '31.10 GB', c40960: '7', c8192: '35' },
  { vram: '40 GB', model: '4B', pool: '26.50 GB', c40960: '4', c8192: '23' },
]

const FIXED_PARAMS = [
  { icon: 'i-ri-database-2-line', key: 'weights' },
  { icon: 'i-ri-calculator-line', key: 'kvCost' },
  { icon: 'i-ri-shield-check-line', key: 'officialLimit' },
  { icon: 'i-ri-settings-3-line', key: 'runtimeOverhead' },
] as const

const VLLM_DIFFS = ['overhead', 'pool', 'len'] as const

const ModelReference: FC = () => {
  const { t } = useTranslation()
  useDocumentTitle(t('modelReference.title', { ns: NS }))

  return (
    <div className="mx-auto w-full max-w-[1200px] px-6 py-4">
      <div className="system-xl-semibold text-text-primary">
        {t('modelReference.title', { ns: NS })}
      </div>
      <p className="mt-1 text-xs text-text-tertiary">
        {t('modelReference.desc', { ns: NS })}
      </p>

      {/* Fixed parameters */}
      <div className="mt-3 system-sm-semibold-uppercase text-text-secondary">
        {t('modelReference.fixedParams.title', { ns: NS })}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-3">
        {FIXED_PARAMS.map(({ icon, key }) => (
          <div key={key} className="rounded-xl border border-components-panel-border bg-components-panel-bg-blur p-3">
            <div className="flex items-center gap-1.5 system-sm-semibold text-text-secondary">
              <span aria-hidden="true" className={`${icon} h-4 w-4 text-text-tertiary`} />
              {t(`modelReference.fixedParams.${key}`, { ns: NS })}
            </div>
            <div className="mt-1 text-xs text-text-tertiary">
              {t(`modelReference.fixedParams.${key}Value`, { ns: NS })}
            </div>
          </div>
        ))}
      </div>

      {/* Ollama (testing) table */}
      <div className="mt-4 system-sm-semibold-uppercase text-text-secondary">
        {t('modelReference.table.title', { ns: NS })}
      </div>
      <div className="dt-scroll mt-2 overflow-x-auto rounded-xl border border-components-panel-border">
        <table className="w-full table-auto text-left text-sm">
          <thead className="bg-components-input-bg-normal">
            <tr>
              <th className="w-[90px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.vram', { ns: NS })}
              </th>
              <th className="w-[70px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.model', { ns: NS })}
              </th>
              <th className="w-[130px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.kvBudget', { ns: NS })}
              </th>
              <th className="w-[150px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.theoreticalWindow', { ns: NS })}
              </th>
              <th className="w-[90px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.recommended', { ns: NS })}
              </th>
              <th className="px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.totalUsage', { ns: NS })}
              </th>
              <th className="w-[100px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.margin', { ns: NS })}
              </th>
            </tr>
          </thead>
          <tbody>
            {OLLAMA_ROWS.map(row => (
              <tr
                key={`${row.vram}-${row.model}`}
                className="border-t border-divider-subtle bg-components-panel-bg hover:bg-components-panel-bg-blur"
              >
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.vram}</td>
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.model}</td>
                {row.notRunnable
                  ? (
                      <td colSpan={5} className="px-3 py-1.5 text-xs text-text-secondary">
                        {t('modelReference.table.notRunnable', { ns: NS })}
                      </td>
                    )
                  : (
                      <>
                        <td className="px-3 py-1.5 text-xs text-text-primary">{row.kvBudget}</td>
                        <td className="px-3 py-1.5 text-xs text-text-primary">
                          {row.window}
                          {row.overLimit && t('modelReference.table.overLimitSuffix', { ns: NS })}
                        </td>
                        <td className="px-3 py-1.5 text-xs font-semibold text-text-accent">{row.recommended}</td>
                        <td className="px-3 py-1.5 text-xs text-text-primary">{row.total}</td>
                        <td className="px-3 py-1.5 text-xs text-text-primary">{row.margin}</td>
                      </>
                    )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="mt-2 text-xs text-text-tertiary">
        {t('modelReference.notes', { ns: NS })}
      </p>

      {/* vLLM (production) */}
      <div className="mt-6 system-sm-semibold-uppercase text-text-secondary">
        {t('modelReference.vllm.title', { ns: NS })}
      </div>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-text-tertiary">
        {VLLM_DIFFS.map(key => (
          <li key={key}>{t(`modelReference.vllm.desc${key.charAt(0).toUpperCase()}${key.slice(1)}`, { ns: NS })}</li>
        ))}
      </ul>

      <div className="mt-3 system-sm-semibold text-xs text-text-secondary">
        {t('modelReference.vllm.table.title', { ns: NS })}
      </div>
      <div className="dt-scroll mt-2 overflow-x-auto rounded-xl border border-components-panel-border">
        <table className="w-full table-auto text-left text-sm">
          <thead className="bg-components-input-bg-normal">
            <tr>
              <th className="w-[90px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.vram', { ns: NS })}
              </th>
              <th className="w-[70px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.model', { ns: NS })}
              </th>
              <th className="w-[150px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.recommended', { ns: NS })}
              </th>
              <th className="px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.vllm.table.note', { ns: NS })}
              </th>
            </tr>
          </thead>
          <tbody>
            {VLLM_ROWS.map(row => (
              <tr
                key={`${row.vram}-${row.model}`}
                className="border-t border-divider-subtle bg-components-panel-bg hover:bg-components-panel-bg-blur"
              >
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.vram}</td>
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.model}</td>
                {row.notRunnable
                  ? (
                      <td colSpan={2} className="px-3 py-1.5 text-xs text-text-secondary">
                        {t('modelReference.table.notRunnable', { ns: NS })}
                      </td>
                    )
                  : (
                      <>
                        <td className="px-3 py-1.5 text-xs font-semibold text-text-accent">{row.recommended}</td>
                        <td className="px-3 py-1.5 text-xs text-text-primary">
                          {t(`modelReference.vllm.note${row.note === 'same' ? 'Same' : 'Shrink'}`, { ns: NS })}
                        </td>
                      </>
                    )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* vLLM concurrency */}
      <div className="mt-4 system-sm-semibold-uppercase text-text-secondary">
        {t('modelReference.concurrency.title', { ns: NS })}
      </div>
      <p className="mt-1 text-xs text-text-tertiary">
        {t('modelReference.concurrency.desc', { ns: NS })}
      </p>
      <div className="dt-scroll mt-2 overflow-x-auto rounded-xl border border-components-panel-border">
        <table className="w-full table-auto text-left text-sm">
          <thead className="bg-components-input-bg-normal">
            <tr>
              <th className="w-[90px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.vram', { ns: NS })}
              </th>
              <th className="w-[70px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.table.model', { ns: NS })}
              </th>
              <th className="w-[130px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.concurrency.table.pool', { ns: NS })}
              </th>
              <th className="w-[150px] px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.concurrency.table.c40960', { ns: NS })}
              </th>
              <th className="px-3 py-1.5 text-xs font-semibold text-text-primary">
                {t('modelReference.concurrency.table.c8192', { ns: NS })}
              </th>
            </tr>
          </thead>
          <tbody>
            {CONCURRENCY_ROWS.map(row => (
              <tr
                key={`${row.vram}-${row.model}`}
                className="border-t border-divider-subtle bg-components-panel-bg hover:bg-components-panel-bg-blur"
              >
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.vram}</td>
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.model}</td>
                <td className="px-3 py-1.5 text-xs text-text-primary">{row.pool}</td>
                <td className="px-3 py-1.5 text-xs font-semibold text-text-accent">{row.c40960}</td>
                <td className="px-3 py-1.5 text-xs font-semibold text-text-accent">{row.c8192}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
export default React.memo(ModelReference)
