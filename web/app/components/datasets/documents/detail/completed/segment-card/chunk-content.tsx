import type { FC } from 'react'
import type { SegmentListContextValue } from '..'
import { cn } from '@langgenius/dify-ui/cn'
import * as React from 'react'
import { Markdown } from '@/app/components/base/markdown'
import { useSegmentListContext } from '..'
import NerHighlightText from '../../components/ner-highlight-text'
import { hasNerAnnotations } from '../../utils/parse-ner-text'

type ChunkContentProps = {
  detail: {
    answer?: string
    content: string
    sign_content: string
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
  const { answer, content, sign_content } = detail
  const isCollapsed = useSegmentListContext(selectIsCollapsed)

  if (answer) {
    const qContent = hasNerAnnotations(content)
      ? <NerHighlightText className={cn('text-[14px]! text-text-secondary', isCollapsed ? 'line-clamp-2' : 'line-clamp-20')} text={content} />
      : <Markdown className={cn('text-[14px]! text-text-secondary', isCollapsed ? 'line-clamp-2' : 'line-clamp-20')} content={content} customDisallowedElements={['input']} />
    const aContent = hasNerAnnotations(answer)
      ? <NerHighlightText className={cn('text-[14px]! text-text-secondary', isCollapsed ? 'line-clamp-2' : 'line-clamp-20')} text={answer} />
      : <Markdown className={cn('text-[14px]! text-text-secondary', isCollapsed ? 'line-clamp-2' : 'line-clamp-20')} content={answer} customDisallowedElements={['input']} />
    return (
      <div className={className}>
        <div className="flex gap-x-1">
          <div className="w-4 shrink-0 text-[13px]! leading-[20px] font-medium text-text-tertiary">Q</div>
          {qContent}
        </div>
        <div className="flex gap-x-1">
          <div className="w-4 shrink-0 text-[13px]! leading-[20px] font-medium text-text-tertiary">A</div>
          {aContent}
        </div>
      </div>
    )
  }

  const textContent = sign_content || content || ''
  const hasAnnotations = hasNerAnnotations(textContent)
  if (hasAnnotations) {
    return (
      <NerHighlightText
        className={cn('mt-0.5! text-[14px]! text-text-secondary!', isFullDocMode ? 'line-clamp-3' : isCollapsed ? 'line-clamp-2' : 'line-clamp-20', className)}
        text={textContent}
      />
    )
  }
  return (
    <Markdown
      className={cn('mt-0.5! text-[14px]! text-text-secondary!', isFullDocMode ? 'line-clamp-3' : isCollapsed ? 'line-clamp-2' : 'line-clamp-20', className)}
      content={textContent}
      customDisallowedElements={['input']}
    />
  )
}

export default React.memo(ChunkContent)
