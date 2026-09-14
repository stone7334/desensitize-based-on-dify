import type { ComponentProps, FC } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { cn } from '@langgenius/dify-ui/cn'
import * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { collectMaskedUuids, maskContentImages } from '@/app/components/base/image-gallery/bbox-utils'
import { Markdown } from '@/app/components/base/markdown'
import { ChunkingMode } from '@/models/datasets'
import NerHighlightText from '../../components/ner-highlight-text'
import { hasNerAnnotations, hasSensitiveEntities } from '../../utils/parse-ner-text'
import { BboxLayer } from './bbox-layer'
import { groupImageEntities, ImageEntityBlock } from './image-entity-block'

type IContentProps = ComponentProps<'textarea'>

const Textarea: FC<IContentProps> = React.memo(({
  value,
  placeholder,
  className,
  disabled,
  ...rest
}) => {
  return (
    <textarea
      className={cn('inset-0 w-full resize-none appearance-none overflow-y-auto border-none bg-transparent outline-hidden', className)}
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      {...rest}
    />
  )
})

Textarea.displayName = 'Textarea'

type IAutoResizeTextAreaProps = ComponentProps<'textarea'> & {
  containerRef: React.RefObject<HTMLDivElement | null>
  labelRef: React.RefObject<HTMLDivElement | null>
}

const AutoResizeTextArea: FC<IAutoResizeTextAreaProps> = React.memo(({
  className,
  placeholder,
  value,
  disabled,
  containerRef,
  labelRef,
  ...rest
}) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const observerRef = useRef<ResizeObserver>(null)
  const [maxHeight, setMaxHeight] = useState(0)

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea)
      return
    textarea.style.height = 'auto'
    const lineHeight = Number.parseInt(getComputedStyle(textarea).lineHeight)
    const textareaHeight = Math.max(textarea.scrollHeight, lineHeight)
    textarea.style.height = `${textareaHeight}px`
  }, [value])

  useEffect(() => {
    const container = containerRef.current
    const label = labelRef.current
    if (!container || !label)
      return
    const updateMaxHeight = () => {
      const containerHeight = container.clientHeight
      const labelHeight = label.clientHeight
      const padding = 32
      const space = 12
      const maxHeight = Math.floor((containerHeight - 2 * labelHeight - padding - space) / 2)
      setMaxHeight(maxHeight)
    }
    updateMaxHeight()
    observerRef.current = new ResizeObserver(updateMaxHeight)
    observerRef.current.observe(container)
    return () => {
      observerRef.current?.disconnect()
    }
  }, [])

  return (
    <textarea
      ref={textareaRef}
      className={cn('inset-0 w-full resize-none appearance-none border-none bg-transparent outline-hidden', className)}
      style={{
        maxHeight,
      }}
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      {...rest}
    />
  )
})

AutoResizeTextArea.displayName = 'AutoResizeTextArea'

type IQATextAreaProps = {
  question: string
  answer?: string
  onQuestionChange: (question: string) => void
  onAnswerChange?: (answer: string) => void
  isEditMode?: boolean
}

const QATextArea: FC<IQATextAreaProps> = React.memo(({
  question,
  answer,
  onQuestionChange,
  onAnswerChange,
  isEditMode = true,
}) => {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const labelRef = useRef<HTMLDivElement>(null)

  return (
    <div ref={containerRef} className="h-full overflow-hidden">
      <div ref={labelRef} className="mb-1 text-xs font-medium text-text-tertiary">QUESTION</div>
      <AutoResizeTextArea
        className="text-sm tracking-[-0.07px] text-text-secondary caret-[#295EFF]"
        value={question}
        placeholder={t('segment.questionPlaceholder', { ns: 'datasetDocuments' }) || ''}
        onChange={e => onQuestionChange(e.target.value)}
        disabled={!isEditMode}
        containerRef={containerRef}
        labelRef={labelRef}
      />
      <div className="mt-6 mb-1 text-xs font-medium text-text-tertiary">ANSWER</div>
      <AutoResizeTextArea
        className="text-sm tracking-[-0.07px] text-text-secondary caret-[#295EFF]"
        value={answer}
        placeholder={t('segment.answerPlaceholder', { ns: 'datasetDocuments' }) || ''}
        onChange={e => onAnswerChange?.(e.target.value)}
        disabled={!isEditMode}
        autoFocus
        containerRef={containerRef}
        labelRef={labelRef}
      />
    </div>
  )
})

QATextArea.displayName = 'QATextArea'

type IChunkContentProps = {
  question: string
  answer?: string
  onQuestionChange: (question: string) => void
  onAnswerChange?: (answer: string) => void
  isEditMode?: boolean
  docForm: ChunkingMode
  entities?: SensitiveEntity[]
}

const ChunkContent: FC<IChunkContentProps> = ({
  question,
  answer,
  onQuestionChange,
  onAnswerChange,
  isEditMode,
  docForm,
  entities,
}) => {
  const { t } = useTranslation()

  // content 预处理：把"有敏感实体的图片"地址在字符串层直接换成 masked-image，
  // React 渲染出来的 src 天生是打码地址（refetch 重新签名后重渲染也稳定），
  // 不能依赖 BboxLayer 事后改 DOM 防 React 覆盖 src。
  const maskedUuids = useMemo(() => collectMaskedUuids(entities), [entities])
  const displayContent = useMemo(
    () => maskContentImages(question || '', maskedUuids),
    [question, maskedUuids],
  )

  if (docForm === ChunkingMode.qa) {
    return (
      <QATextArea
        question={question}
        answer={answer}
        onQuestionChange={onQuestionChange}
        onAnswerChange={onAnswerChange}
        isEditMode={isEditMode}
      />
    )
  }

  if (!isEditMode) {
    const imageEntities = entities?.filter(e => !!e.image_url) ?? []
    const textEntities = entities?.filter(e => !e.image_url) ?? []
    const hasImageEntities = imageEntities.length > 0
    const imageBlocks = hasImageEntities ? groupImageEntities(imageEntities) : []

    if (hasImageEntities) {
      // Markdown 正常出图 + 下方追加实体块。不再依赖 customComponents.img 接口，
      // 避免与具体 Markdown 实现的 prop 命名不兼容导致完全没渲染。
      // BboxLayer 在此作为兜底 + 404 报错占位层。
      return (
        <div className="size-full text-[14px]! text-text-secondary!">
          <BboxLayer entities={entities}>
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
    if (hasSensitiveEntities(textEntities) || hasNerAnnotations(question)) {
      return (
        <NerHighlightText
          className="size-full text-[14px]! text-text-secondary!"
          text={displayContent}
          entities={textEntities}
        />
      )
    }
    // 无实体兜底也要经过 BboxLayer：避免实体刷新瞬间切到裸 Markdown 分支闪原图。
    return (
      <BboxLayer entities={entities}>
        <Markdown
          className="size-full text-[14px]! text-text-secondary!"
          content={displayContent}
          customDisallowedElements={['input']}
        />
      </BboxLayer>
    )
  }

  return (
    <Textarea
      className="h-full w-full pb-6 body-md-regular tracking-[-0.07px] text-text-secondary caret-[#295EFF]"
      value={question}
      placeholder={t('segment.contentPlaceholder', { ns: 'datasetDocuments' }) || ''}
      onChange={e => onQuestionChange(e.target.value)}
      disabled={!isEditMode}
      autoFocus
    />
  )
}

ChunkContent.displayName = 'ChunkContent'

export default React.memo(ChunkContent)
