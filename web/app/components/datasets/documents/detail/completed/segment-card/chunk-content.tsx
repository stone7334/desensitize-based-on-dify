import type { FC } from 'react'
import type { SegmentListContextValue } from '..'
import type { SensitiveEntity } from '@/models/datasets'
import { cn } from '@langgenius/dify-ui/cn'
import * as React from 'react'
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
            <Markdown content={annotated_text || content} customDisallowedElements={['input']} />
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
          text={annotated_text || content}
          entities={textEntities}
        />
      )
    }

    return (
      <Markdown className={contentStyle} content={annotated_text || content} customDisallowedElements={['input']} />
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
  const textContent = annotated_text || sign_content || content || ''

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

  return (
    <Markdown className={plainContentStyle} content={textContent} customDisallowedElements={['input']} />
  )
}

export default React.memo(ChunkContent)
