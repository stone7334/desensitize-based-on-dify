import type { FC } from 'react'
import type { SegmentListContextValue } from '..'
import type { SensitiveEntity } from '@/models/datasets'
import { cn } from '@langgenius/dify-ui/cn'
import * as React from 'react'
import { useMemo } from 'react'
import { collectMaskedUuids, maskContentImages } from '@/app/components/base/image-gallery/bbox-utils'
import { Markdown } from '@/app/components/base/markdown'
import { useSegmentListContext } from '..'
import NerHighlightText from '../../components/ner-highlight-text'
import { hasNerAnnotations, hasSensitiveEntities } from '../../utils/parse-ner-text'
import { BboxLayer } from '../common/bbox-layer'
import { groupImageEntities, ImageEntityBlock } from '../common/image-entity-block'

type ChunkContentProps = {
  detail: {
    answer?: string
    content: string
    sign_content: string
    sensitive_entities?: SensitiveEntity[]
    annotated_text?: string
  }
  isFullDocMode: boolean
  className?: string
}

const selectIsCollapsed = (s: SegmentListContextValue) => s.isCollapsed

const ChunkContent: FC<ChunkContentProps> = ({
  detail,
  isFullDocMode,
  className,
}) => {
  const { answer, content, sign_content, sensitive_entities, annotated_text } = detail
  const isCollapsed = useSegmentListContext(selectIsCollapsed)

  // 把敏感实体按"有没有 image_url"劈成两条通路
  const imageEntities = sensitive_entities?.filter(e => !!e.image_url) ?? []
  const textEntities = sensitive_entities?.filter(e => !e.image_url) ?? []
  const hasImageEntities = imageEntities.length > 0
  const hasTextAnnotations = hasSensitiveEntities(textEntities) || hasNerAnnotations(annotated_text || sign_content || content || '')
  const imageBlocks = hasImageEntities ? groupImageEntities(imageEntities) : []

  // content 预处理：把"有敏感实体的图片"地址在字符串层直接换成 masked-image。
  // 必须在传给 Markdown 之前做 —— 后端每次序列化都重新签名，翻页/滚动 refetch
  // 后 sign_content 变化会触发 React 把 img.src 写回原图，事后改 DOM 的方式
  // 防不住这一步。预处理后 React 渲染出来的 src 天生是打码地址，重渲染也稳定。
  const maskedUuids = useMemo(() => collectMaskedUuids(sensitive_entities), [sensitive_entities])
  const displayContent = useMemo(
    () => maskContentImages(annotated_text || content || '', maskedUuids),
    [annotated_text, content, maskedUuids],
  )
  const textContent = useMemo(
    () => maskContentImages(annotated_text || sign_content || content || '', maskedUuids),
    [annotated_text, sign_content, content, maskedUuids],
  )

  // 样式复用
  const contentStyle = cn('text-[14px]! text-text-secondary', isCollapsed ? 'line-clamp-2' : 'line-clamp-20')
  const plainContentStyle = cn('mt-0.5! text-[14px]! text-text-secondary!', isFullDocMode ? 'line-clamp-3' : isCollapsed ? 'line-clamp-2' : 'line-clamp-20', className)

  // ----- Q 部分（通用分段时就是 content，没有 Q/A 时也复用这段逻辑） -----
  const renderQ = () => {
    // 有图片实体：不管有没有文本实体，都先正常 Markdown 渲染图和文字，
    // 然后在下面追加上 imageBlocks（标题 + 卡片列表）—— 100% 不受 Markdown renderer
    // customComponents API 兼容性影响。
    if (hasImageEntities) {
      return (
        <div className={plainContentStyle}>
          <BboxLayer entities={sensitive_entities}>
            <Markdown content={displayContent} customDisallowedElements={['input']} />
          </BboxLayer>
          <div className="mt-1 space-y-2">
            {imageBlocks.map(blk => (
              <ImageEntityBlock key={blk.imageUuid} block={blk} />
            ))}
          </div>
        </div>
      )
    }

    // 纯文本实体：走已有的 NerHighlightText
    if (hasTextAnnotations) {
      return (
        <NerHighlightText
          className={contentStyle}
          text={displayContent}
          entities={textEntities}
        />
      )
    }

    // 无实体兜底也要经过 BboxLayer：实体刷新瞬间（有 ↔ 无）若切到裸 Markdown
    // 分支，原图会直接绘制（闪原图）。BboxLayer 对无实体图直接放行，行为等价。
    return (
      <BboxLayer entities={sensitive_entities}>
        <Markdown className={contentStyle} content={displayContent} customDisallowedElements={['input']} />
      </BboxLayer>
    )
  }

  // ----- Q/A mode 分段 -----
  if (answer) {
    const aContent = hasNerAnnotations(answer)
      ? <NerHighlightText className={contentStyle} text={answer} />
      : <Markdown className={contentStyle} content={answer} customDisallowedElements={['input']} />
    return (
      <div className={className}>
        <div className="flex gap-x-1">
          <div className="w-4 shrink-0 text-[13px]! leading-[20px] font-medium text-text-tertiary">Q</div>
          {renderQ()}
        </div>
        <div className="flex gap-x-1">
          <div className="w-4 shrink-0 text-[13px]! leading-[20px] font-medium text-text-tertiary">A</div>
          {aContent}
        </div>
      </div>
    )
  }

  // ----- 普通（General mode）分段 -----

  if (hasImageEntities) {
    return (
      <div className={plainContentStyle}>
        <BboxLayer entities={sensitive_entities}>
          <Markdown content={textContent} customDisallowedElements={['input']} />
        </BboxLayer>
        <div className="mt-1 space-y-2">
          {imageBlocks.map(blk => (
            <ImageEntityBlock key={blk.imageUuid} block={blk} />
          ))}
        </div>
      </div>
    )
  }

  if (hasTextAnnotations) {
    return (
      <NerHighlightText
        className={plainContentStyle}
        text={textContent}
        entities={textEntities}
      />
    )
  }

  // 无实体兜底也要经过 BboxLayer：避免实体刷新瞬间切到裸 Markdown 分支闪原图。
  return (
    <BboxLayer entities={sensitive_entities}>
      <Markdown className={plainContentStyle} content={textContent} customDisallowedElements={['input']} />
    </BboxLayer>
  )
}

export default React.memo(ChunkContent)
