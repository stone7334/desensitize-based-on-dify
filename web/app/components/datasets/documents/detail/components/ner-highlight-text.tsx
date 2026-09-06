'use client'
import type { CSSProperties } from 'react'
import type { NerToken, SensitiveEntityInput } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'
import { Tooltip, TooltipContent, TooltipTrigger } from '@langgenius/dify-ui/tooltip'
import { useTranslation } from 'react-i18next'
import { buildTokensFromEntities, hasNerAnnotations, parseNerText } from '@/app/components/datasets/documents/detail/utils/parse-ner-text'

type EntityConfig = {
  style: CSSProperties
  numeric?: boolean
  labelKey: string
}

const ENTITY_CONFIGS: Record<string, EntityConfig> = {
  人名: {
    labelKey: 'ner.type.person',
    style: {
      background: 'linear-gradient(135deg, #ece0ff, #ddc9fd)',
      color: '#5b21b6',
    },
  },
  组织机构: {
    labelKey: 'ner.type.organization',
    style: {
      background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)',
      color: '#15803d',
    },
  },
  地名: {
    labelKey: 'ner.type.location',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  手机号码: {
    labelKey: 'ner.type.phone',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  身份证号: {
    labelKey: 'ner.type.idCard',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fcdada, #f9bcbc)',
      color: '#b91c1c',
    },
  },
  银行卡号: {
    labelKey: 'ner.type.bankCard',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  IP地址: {
    labelKey: 'ner.type.ip',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  邮箱: {
    labelKey: 'ner.type.email',
    style: {
      background: 'linear-gradient(135deg, #e0e7ff, #c7d2fe)',
      color: '#4338ca',
    },
  },
  // MemPrivacy-specific types (not produced by RaNER)
  医疗健康: {
    labelKey: 'ner.type.medical',
    style: {
      background: 'linear-gradient(135deg, #fee2e2, #fecaca)',
      color: '#991b1b',
    },
  },
  密码: {
    labelKey: 'ner.type.password',
    style: {
      background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)',
      color: '#1f2937',
    },
  },
  验证码: {
    labelKey: 'ner.type.verificationCode',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fed7aa, #fdba74)',
      color: '#7c2d12',
    },
  },
  令牌: {
    labelKey: 'ner.type.token',
    style: {
      background: 'linear-gradient(135deg, #f3f4f6, #e5e7eb)',
      color: '#374151',
    },
  },
  API密钥: {
    labelKey: 'ner.type.apiKey',
    style: {
      background: 'linear-gradient(135deg, #f3e8ff, #e9d5ff)',
      color: '#581c87',
    },
  },
  其他: {
    labelKey: 'ner.type.other',
    style: {
      background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
      color: '#78350f',
    },
  },
  // MemPrivacy PL4 additions
  密钥: {
    labelKey: 'ner.type.key',
    style: {
      background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)',
      color: '#1f2937',
    },
  },
  私钥: {
    labelKey: 'ner.type.privateKey',
    style: {
      background: 'linear-gradient(135deg, #374151, #1f2937)',
      color: '#f3f4f6',
    },
  },
  支付安全码: {
    labelKey: 'ner.type.paymentSecurityCode',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  数据库连接串: {
    labelKey: 'ner.type.dbConnectionString',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  漏洞详情: {
    labelKey: 'ner.type.vulnerabilityDetails',
    style: {
      background: 'linear-gradient(135deg, #fee2e2, #fecaca)',
      color: '#991b1b',
    },
  },
  商业机密: {
    labelKey: 'ner.type.businessSecret',
    style: {
      background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
      color: '#78350f',
    },
  },
  // MemPrivacy PL3 additions
  精确位置: {
    labelKey: 'ner.type.preciseLocation',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  交易记录: {
    labelKey: 'ner.type.transactionRecord',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  资产收入: {
    labelKey: 'ner.type.assetsIncome',
    numeric: true,
    style: {
      background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
      color: '#78350f',
    },
  },
  行程轨迹: {
    labelKey: 'ner.type.itineraryTrajectory',
    style: {
      background: 'linear-gradient(135deg, #e0e7ff, #c7d2fe)',
      color: '#4338ca',
    },
  },
  生物特征: {
    labelKey: 'ner.type.biometrics',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  通信内容: {
    labelKey: 'ner.type.communicationContent',
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  敏感身份: {
    labelKey: 'ner.type.sensitiveIdentity',
    style: {
      background: 'linear-gradient(135deg, #fcdada, #f9bcbc)',
      color: '#b91c1c',
    },
  },
  司法记录: {
    labelKey: 'ner.type.judicialRecord',
    style: {
      background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)',
      color: '#1f2937',
    },
  },
  // MemPrivacy PL2 additions
  详细地址: {
    labelKey: 'ner.type.detailedAddress',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  账号: {
    labelKey: 'ner.type.accountId',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  // 历史检测数据使用的旧中文标签，与“账号”同色同名展示
  账号标识: {
    labelKey: 'ner.type.accountId',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  用户名: {
    labelKey: 'ner.type.accountId',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  网络标识: {
    labelKey: 'ner.type.networkIdentifier',
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  身份背景: {
    labelKey: 'ner.type.identityBackground',
    style: {
      background: 'linear-gradient(135deg, #ece0ff, #ddc9fd)',
      color: '#5b21b6',
    },
  },
  关系信息: {
    labelKey: 'ner.type.relationshipInfo',
    style: {
      background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)',
      color: '#15803d',
    },
  },
}

const DEFAULT_CONFIG: EntityConfig = {
  labelKey: 'ner.defaultType',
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
  const { t } = useTranslation('datasetDocuments')
  const config = ENTITY_CONFIGS[token.type!] || { ...DEFAULT_CONFIG, labelKey: token.type! }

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
        {t(config.labelKey)}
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

  return (
    <div className={className} style={{ lineHeight: '26px', ...style }}>
      {tokens.map((token: NerToken, index: number) => {
        if (token.type) {
          return <EntityToken key={`${index}-${token.type}-${token.text}`} token={token} />
        }
        return <span key={`${index}-${token.text}`}>{token.text}</span>
      })}
    </div>
  )
}
