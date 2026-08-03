'use client'
import type { CSSProperties } from 'react'
import type { NerToken } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import { parseNerText } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'
import styles from './ner-highlight-text.module.css'

type EntityConfig = {
  className: string
  numeric?: boolean
  label: string
}

const ENTITY_CONFIGS: Record<string, EntityConfig> = {
  人名: { className: styles.sensitiveName, label: '姓名' },
  组织机构: { className: styles.sensitiveOrg, label: '组织机构' },
  地名: { className: styles.sensitivePlace, label: '地名' },
  手机号码: { className: styles.sensitivePhone, numeric: true, label: '手机号' },
  身份证号: { className: styles.sensitiveIdCard, numeric: true, label: '身份证号' },
  银行卡号: { className: styles.sensitiveBankCard, numeric: true, label: '银行卡号' },
  IP地址: { className: styles.sensitiveIp, label: 'IP地址' },
  邮箱: { className: styles.sensitiveEmail, label: '邮箱' },
}

const DEFAULT_CONFIG: EntityConfig = {
  className: styles.sensitiveDefault,
  label: '敏感信息',
}

type NerHighlightTextProps = {
  text: string
  className?: string
  style?: CSSProperties
}

function EntityToken({ token }: { token: NerToken }) {
  const config = ENTITY_CONFIGS[token.type!] || DEFAULT_CONFIG
  const className = `${styles.sensitive} ${config.className}${config.numeric ? `${styles.sensitiveNumeric}` : ''}`

  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className={className}>{token.text}</span>}
      />
      <TooltipContent className="border-[0.5px] border-components-panel-border system-xs-medium text-text-secondary">
        敏感类型：
        {config.label}
      </TooltipContent>
    </Tooltip>
  )
}

export default function NerHighlightText({ text, className = '', style }: NerHighlightTextProps) {
  const tokens = parseNerText(text)

  return (
    <div className={className} style={style}>
      {tokens.map((token: NerToken, index: number) => {
        if (token.type) {
          return <EntityToken key={index} token={token} />
        }
        return <span key={index}>{token.text}</span>
      })}
    </div>
  )
}
