'use client'
import type { CSSProperties } from 'react'
import type { NerToken, SensitiveEntityInput } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import { buildTokensFromEntities, parseNerText } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'

type EntityConfig = {
  style: CSSProperties
  numeric?: boolean
  label: string
}

const ENTITY_CONFIGS: Record<string, EntityConfig> = {
  人名: {
    label: '姓名',
    style: {
      background: 'linear-gradient(135deg, #ece0ff, #ddc9fd)',
      color: '#5b21b6',
    },
  },
  组织机构: {
    label: '组织机构',
    style: {
      background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)',
      color: '#15803d',
    },
  },
  地名: {
    label: '地名',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  手机号码: {
    label: '手机号',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  身份证号: {
    label: '身份证号',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fcdada, #f9bcbc)',
      color: '#b91c1c',
    },
  },
  银行卡号: {
    label: '银行卡号',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  IP地址: {
    label: 'IP地址',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  邮箱: {
    label: '邮箱',
    style: {
      background: 'linear-gradient(135deg, #e0e7ff, #c7d2fe)',
      color: '#4338ca',
    },
  },
}

const DEFAULT_CONFIG: EntityConfig = {
  label: '敏感信息',
  style: {
    background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
    color: '#92400e',
  },
}

type NerHighlightTextProps = {
  text: string
  entities?: SensitiveEntityInput[]
  className?: string
  style?: CSSProperties
}

function EntityToken({ token }: { token: NerToken }) {
  const config = ENTITY_CONFIGS[token.type!] || DEFAULT_CONFIG

  const baseStyle: CSSProperties = {
    display: 'inline-block',
    padding: '4px 10px',
    borderRadius: '6px',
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
        敏感类型：
        {config.label}
      </TooltipContent>
    </Tooltip>
  )
}

export default function NerHighlightText({ text, entities, className = '', style }: NerHighlightTextProps) {
  const tokens = entities && entities.length > 0
    ? buildTokensFromEntities(text, entities)
    : parseNerText(text)

  return (
    <div className={className} style={style}>
      {tokens.map((token: NerToken, index: number) => {
        if (token.type) {
          return <EntityToken key={`${index}-${token.type}-${token.text}`} token={token} />
        }
        return <span key={`${index}-${token.text}`}>{token.text}</span>
      })}
    </div>
  )
}
