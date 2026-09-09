'use client'
import type { FC } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { useTranslation } from 'react-i18next'
import { bboxToAABB, uuidOf } from '@/app/components/base/image-gallery/bbox-utils'
import { useSensitiveEntityLabel } from '@/app/components/datasets/documents/detail/hooks/use-sensitive-entity-label'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'

// ===========================================================================
// 实体卡片（身份证号 / 340824199509295619 / 98%）
// ===========================================================================
export const EntityCard: FC<{ entity: SensitiveEntity }> = ({ entity }) => {
  const entityLabel = useSensitiveEntityLabel()
  const cfg = resolveEntityConfig(entity.code, entity.entity_type)
  const aabb = bboxToAABB(entity.image_bbox)
  return (
    <div
      className="flex items-center gap-2 rounded-md border border-components-panel-border bg-background-body px-2 py-1 text-xs"
      style={{ borderLeft: `3px solid ${cfg.style.color}` }}
    >
      <span className="rounded px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap" style={cfg.style}>
        {entityLabel(entity.code, entity.entity_type)}
      </span>
      <span className="font-mono break-all text-text-secondary">{entity.entity_text}</span>
      {aabb && (
        <span
          className="shrink-0 font-mono text-[11px] whitespace-nowrap text-text-tertiary"
          title="bbox [x1, y1, x2, y2] (0-1000)"
        >
          [
          {aabb.map(n => Math.round(n)).join(', ')}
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

// eslint-disable-next-line react-refresh/only-export-components
export function groupImageEntities(entities: SensitiveEntity[]): ImageBlockEntities[] {
  const map = new Map<string, ImageBlockEntities>()
  for (const e of entities) {
    if (!e.image_url)
      continue
    // uuidOf：从 /files/{uuid}/file-preview 里扒 uuid 作为分组 key，扒不到用归一化 pathname
    const key = uuidOf(e.image_url)
    let blk = map.get(key)
    if (!blk) {
      blk = { imageUuid: key, rawSrc: e.image_url, entities: [] }
      map.set(key, blk)
    }
    blk.entities.push(e)
  }
  return Array.from(map.values())
}
