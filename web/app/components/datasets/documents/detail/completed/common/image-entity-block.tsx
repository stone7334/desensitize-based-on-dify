'use client'
import type { CSSProperties, FC } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { useTranslation } from 'react-i18next'

/**
 * 敏感信息类型配色 — 保持跟 NerHighlightText 一致。
 * 键名 = 后端返回的 entity_type 精确字符串。
 */
type EntityConfig = {
  labelKey: string
  style: CSSProperties
}

const ENTITY_CONFIGS: Record<string, EntityConfig> = {
  人名: { labelKey: 'ner.type.person', style: { background: 'linear-gradient(135deg, #ece0ff, #ddc9fd)', color: '#5b21b6' } },
  组织机构: { labelKey: 'ner.type.organization', style: { background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)', color: '#15803d' } },
  地名: { labelKey: 'ner.type.location', style: { background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)', color: '#c2410c' } },
  手机号码: { labelKey: 'ner.type.phone', style: { background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)', color: '#1d4ed8' } },
  身份证号: { labelKey: 'ner.type.idCard', style: { background: 'linear-gradient(135deg, #fcdada, #f9bcbc)', color: '#b91c1c' } },
  银行卡号: { labelKey: 'ner.type.bankCard', style: { background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)', color: '#be185d' } },
  IP地址: { labelKey: 'ner.type.ip', style: { background: 'linear-gradient(135deg, #cffafe, #a5f3fc)', color: '#0e7490' } },
  邮箱: { labelKey: 'ner.type.email', style: { background: 'linear-gradient(135deg, #e0e7ff, #c7d2fe)', color: '#4338ca' } },
  医疗健康: { labelKey: 'ner.type.medical', style: { background: 'linear-gradient(135deg, #fee2e2, #fecaca)', color: '#991b1b' } },
  密码: { labelKey: 'ner.type.password', style: { background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)', color: '#1f2937' } },
  验证码: { labelKey: 'ner.type.verificationCode', style: { background: 'linear-gradient(135deg, #fed7aa, #fdba74)', color: '#7c2d12' } },
  令牌: { labelKey: 'ner.type.token', style: { background: 'linear-gradient(135deg, #f3f4f6, #e5e7eb)', color: '#374151' } },
  API密钥: { labelKey: 'ner.type.apiKey', style: { background: 'linear-gradient(135deg, #f3e8ff, #e9d5ff)', color: '#581c87' } },
  其他: { labelKey: 'ner.type.other', style: { background: 'linear-gradient(135deg, #fef3c7, #fde68a)', color: '#78350f' } },
}

const DEFAULT_CONFIG: EntityConfig = {
  labelKey: 'ner.defaultType',
  style: { background: 'linear-gradient(135deg, #fef3c7, #fde68a)', color: '#92400e' },
}

function getEntityConfig(type: string): EntityConfig {
  return ENTITY_CONFIGS[type] || { ...DEFAULT_CONFIG, labelKey: type }
}

// ===========================================================================
// 实体卡片（身份证号 / 340824199509295619 / 98%）
// ===========================================================================
export const EntityCard: FC<{ entity: SensitiveEntity }> = ({ entity }) => {
  const { t } = useTranslation('datasetDocuments')
  const cfg = getEntityConfig(entity.entity_type)
  return (
    <div
      className="flex items-center gap-2 rounded-md border border-components-panel-border bg-background-body px-2 py-1 text-xs"
      style={{ borderLeft: `3px solid ${cfg.style.color}` }}
    >
      <span className="rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap" style={cfg.style}>
        {t(cfg.labelKey)}
      </span>
      <span className="font-mono break-all text-text-secondary">{entity.entity_text}</span>
      {entity.image_bbox && (
        <span
          className="shrink-0 font-mono text-[11px] whitespace-nowrap text-text-tertiary"
          title="bbox [x1, y1, x2, y2] (0-1000)"
        >
          [
          {entity.image_bbox.map(n => Math.round(n)).join(', ')}
          ]
        </span>
      )}
      {entity.prob != null && (
        <span className="ml-auto shrink-0 text-text-tertiary">
          {Math.round(entity.prob * 100)}
          %
        </span>
      )}
    </div>
  )
}

// ===========================================================================
// 图片敏感检测结果块：标题 + 该图片下所有实体卡片
// 直接挂在 Markdown 后面，不需要跟 Markdown renderer 打任何交道。
// ===========================================================================
export type ImageBlockEntities = {
  /** entity.image_url 去掉 ?query 后的 pathname 匹配字段 — 对应 content 里出现过的一张图 */
  imageUuid: string
  /** markdown 里的原始 src，用于标题里没匹配到时显示的调试信息 */
  rawSrc?: string
  entities: SensitiveEntity[]
}

export const ImageEntityBlock: FC<{ block: ImageBlockEntities }> = ({ block }) => {
  const { t } = useTranslation('datasetDocuments')
  return (
    <div
      data-image-detect="ENTITY_BLOCK"
      data-image-uuid={block.imageUuid}
      data-image-entity-count={block.entities.length}
      className="mt-3 rounded-md border border-dashed border-amber-300 bg-amber-50/60 p-3 shadow-sm"
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-amber-400 text-[10px] text-white shadow-sm">!</span>
        <span className="text-[13px] font-semibold text-amber-900">
          {t('datasetSettings.piid.imageDetection.title', { defaultValue: '图片敏感检测结果' })}
        </span>
        <span className="ml-auto text-[11px] text-amber-700">
          {block.entities.length}
          {' '}
          项
        </span>
      </div>
      <div className="space-y-2">
        {block.entities.map(e => (
          <EntityCard
            key={`${e.entity_type}-${e.entity_text}-${e.prob ?? 'NA'}`}
            entity={e}
          />
        ))}
      </div>
    </div>
  )
}

// ===========================================================================
// 工具：把一个分段的 sensitive_entities 数组按 image_uuid 分组
// 每个分组对应 markdown 里的一张图片
// ===========================================================================
function normaliseImageUrl(input: string): string {
  try {
    const u = new URL(input, typeof window !== 'undefined' ? window.location.origin : 'http://localhost')
    return u.pathname // "/files/{uuid}/file-preview"
  }
  catch {
    return input.split('?')[0]
  }
}

// eslint-disable-next-line react-refresh/only-export-components
export function groupImageEntities(entities: SensitiveEntity[]): ImageBlockEntities[] {
  const map = new Map<string, ImageBlockEntities>()
  for (const e of entities) {
    if (!e.image_url)
      continue
    const path = normaliseImageUrl(e.image_url)
    // 从 /files/{uuid}/file-preview 里扒 uuid 作为分组 key
    const m = /\/files\/([0-9a-f-]{36})\//i.exec(path)
    const key = m ? m[1] : path
    let blk = map.get(key)
    if (!blk) {
      blk = { imageUuid: key, rawSrc: e.image_url, entities: [] }
      map.set(key, blk)
    }
    blk.entities.push(e)
  }
  return Array.from(map.values())
}
