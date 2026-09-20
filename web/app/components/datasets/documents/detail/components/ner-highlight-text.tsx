'use client'
import type { CSSProperties } from 'react'
import type { NerToken, SensitiveEntityInput } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import { useTranslation } from 'react-i18next'
import { buildTokensFromEntities, hasNerAnnotations, parseNerText } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'
import { resolveEntityConfig } from '@/app/components/datasets/documents/detail/utils/sensitive-entity-configs'
import { useSensitiveEntityLabel } from '../hooks/use-sensitive-entity-label'

type NerHighlightTextProps = {
  text: string
  entities?: SensitiveEntityInput[]
  className?: string
  style?: CSSProperties
}

function EntityToken({ token }: { token: NerToken }) {
  const { t } = useTranslation('datasetDocuments')
  const entityLabel = useSensitiveEntityLabel()
  const config = resolveEntityConfig(token.code, token.type)

  const baseStyle: CSSProperties = {
    display: 'inline-block',
    padding: '0px 6px',
    lineHeight: '20px',
    borderRadius: '4px',
    letterSpacing: '0.3px',
    cursor: 'default',
    fontWeight: 500,
    ...config.style,
  }

  if (config.numeric) {
    baseStyle.fontVariantNumeric = 'tabular-nums'
    baseStyle.letterSpacing = '0.5px'
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={<span style={baseStyle}>{token.text}</span>}
      />
      <TooltipContent className="border-[0.5px] border-components-panel-border system-xs-medium text-text-secondary">
        {t('ner.sensitiveType')}
        ：
        {entityLabel(token.code, token.type)}
        {token.source === 'regex'
          ? `（${t('ner.source.regex')}）`
          : token.source === 'memprivacy' && token.privacy_level
            ? `（${t(`ner.privacyLevel.${token.privacy_level}`)}）`
            : token.prob != null && `（${t('ner.confidence')} ${Math.round(token.prob * 100)}%）`}
      </TooltipContent>
    </Tooltip>
  )
}

export default function NerHighlightText({ text, entities, className = '', style }: NerHighlightTextProps) {
  const tokens = hasNerAnnotations(text)
    ? parseNerText(text)
    : entities && entities.length > 0
      ? buildTokensFromEntities(text, entities)
      : [{ text }]

  // Occurrence index among entity tokens with the same text, in render order
  // (matches the per-(segment, text) count in sensitive-entity-list).
  const occurrenceMap = new Map<string, number>()

  return (
    <div className={className} style={{ lineHeight: '26px', ...style }}>
      {tokens.map((token: NerToken, index: number) => {
        if (token.type) {
          const occurrence = occurrenceMap.get(token.text) ?? 0
          occurrenceMap.set(token.text, occurrence + 1)
          return (
            <span
              key={`${index}-${token.type}-${token.text}`}
              data-entity-start={token.start}
              data-entity-text={token.text}
              data-entity-occurrence={occurrence}
            >
              <EntityToken token={token} />
            </span>
          )
        }
        return <span key={`${index}-${token.text}`}>{token.text}</span>
      })}
    </div>
  )
}
