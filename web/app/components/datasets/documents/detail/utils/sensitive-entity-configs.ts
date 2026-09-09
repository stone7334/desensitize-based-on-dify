import type { CSSProperties } from 'react'

/**
 * 敏感信息类型的统一样式/文案配置。
 *
 * 键有两套，互相独立查找（双轨）：
 * - 中文键：`entity_type` 精确字符串（RaNER / regex / 历史检测数据没有编码，走这条轨）
 * - 编码键（CODE_ENTITY_CONFIGS）：MemPrivacy 稳定分类编码（P201…），检测输出会持久化
 *   ``code`` 字段；设置里改类型名称后，结果列表按编码实时显示当前名称。
 *
 * 三处消费方（结果列表 / 正文高亮 / 图片实体块）统一从这里取配置，
 * 名称解析配合 useSensitiveEntityLabel()（scope 表优先，i18n 兜底）。
 */
export type EntityConfig = {
  style: CSSProperties
  numeric?: boolean
  labelKey: string
  /** 仅结果列表使用：分组前的类型圆点 */
  dotColor?: string
}

export const ENTITY_CONFIGS: Record<string, EntityConfig> = {
  人名: {
    labelKey: 'ner.type.person',
    dotColor: 'bg-[#5b21b6]',
    style: {
      background: 'linear-gradient(135deg, #ece0ff, #ddc9fd)',
      color: '#5b21b6',
    },
  },
  组织机构: {
    labelKey: 'ner.type.organization',
    dotColor: 'bg-[#15803d]',
    style: {
      background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)',
      color: '#15803d',
    },
  },
  地名: {
    labelKey: 'ner.type.location',
    dotColor: 'bg-[#c2410c]',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  手机号码: {
    labelKey: 'ner.type.phone',
    numeric: true,
    dotColor: 'bg-[#1d4ed8]',
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  身份证号: {
    labelKey: 'ner.type.idCard',
    numeric: true,
    dotColor: 'bg-[#b91c1c]',
    style: {
      background: 'linear-gradient(135deg, #fcdada, #f9bcbc)',
      color: '#b91c1c',
    },
  },
  银行卡号: {
    labelKey: 'ner.type.bankCard',
    numeric: true,
    dotColor: 'bg-[#be185d]',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  IP地址: {
    labelKey: 'ner.type.ip',
    dotColor: 'bg-[#0e7490]',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  邮箱: {
    labelKey: 'ner.type.email',
    dotColor: 'bg-[#4338ca]',
    style: {
      background: 'linear-gradient(135deg, #e0e7ff, #c7d2fe)',
      color: '#4338ca',
    },
  },
  // MemPrivacy-specific types (not produced by RaNER)
  医疗健康: {
    labelKey: 'ner.type.medical',
    dotColor: 'bg-[#991b1b]',
    style: {
      background: 'linear-gradient(135deg, #fee2e2, #fecaca)',
      color: '#991b1b',
    },
  },
  密码: {
    labelKey: 'ner.type.password',
    dotColor: 'bg-[#1f2937]',
    style: {
      background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)',
      color: '#1f2937',
    },
  },
  验证码: {
    labelKey: 'ner.type.verificationCode',
    numeric: true,
    dotColor: 'bg-[#7c2d12]',
    style: {
      background: 'linear-gradient(135deg, #fed7aa, #fdba74)',
      color: '#7c2d12',
    },
  },
  令牌: {
    labelKey: 'ner.type.token',
    dotColor: 'bg-[#374151]',
    style: {
      background: 'linear-gradient(135deg, #f3f4f6, #e5e7eb)',
      color: '#374151',
    },
  },
  API密钥: {
    labelKey: 'ner.type.apiKey',
    dotColor: 'bg-[#581c87]',
    style: {
      background: 'linear-gradient(135deg, #f3e8ff, #e9d5ff)',
      color: '#581c87',
    },
  },
  其他: {
    labelKey: 'ner.type.other',
    dotColor: 'bg-[#78350f]',
    style: {
      background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
      color: '#78350f',
    },
  },
  // MemPrivacy PL4 additions
  密钥: {
    labelKey: 'ner.type.key',
    dotColor: 'bg-[#1f2937]',
    style: {
      background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)',
      color: '#1f2937',
    },
  },
  私钥: {
    labelKey: 'ner.type.privateKey',
    dotColor: 'bg-[#1f2937]',
    style: {
      background: 'linear-gradient(135deg, #374151, #1f2937)',
      color: '#f3f4f6',
    },
  },
  支付安全码: {
    labelKey: 'ner.type.paymentSecurityCode',
    numeric: true,
    dotColor: 'bg-[#be185d]',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  数据库连接串: {
    labelKey: 'ner.type.dbConnectionString',
    dotColor: 'bg-[#0e7490]',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  漏洞详情: {
    labelKey: 'ner.type.vulnerabilityDetails',
    dotColor: 'bg-[#991b1b]',
    style: {
      background: 'linear-gradient(135deg, #fee2e2, #fecaca)',
      color: '#991b1b',
    },
  },
  商业机密: {
    labelKey: 'ner.type.businessSecret',
    dotColor: 'bg-[#78350f]',
    style: {
      background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
      color: '#78350f',
    },
  },
  // MemPrivacy PL3 additions
  精确位置: {
    labelKey: 'ner.type.preciseLocation',
    dotColor: 'bg-[#c2410c]',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  交易记录: {
    labelKey: 'ner.type.transactionRecord',
    dotColor: 'bg-[#be185d]',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  资产收入: {
    labelKey: 'ner.type.assetsIncome',
    numeric: true,
    dotColor: 'bg-[#78350f]',
    style: {
      background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
      color: '#78350f',
    },
  },
  行程轨迹: {
    labelKey: 'ner.type.itineraryTrajectory',
    dotColor: 'bg-[#4338ca]',
    style: {
      background: 'linear-gradient(135deg, #e0e7ff, #c7d2fe)',
      color: '#4338ca',
    },
  },
  生物特征: {
    labelKey: 'ner.type.biometrics',
    dotColor: 'bg-[#be185d]',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
  通信内容: {
    labelKey: 'ner.type.communicationContent',
    dotColor: 'bg-[#1d4ed8]',
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  敏感身份: {
    labelKey: 'ner.type.sensitiveIdentity',
    dotColor: 'bg-[#b91c1c]',
    style: {
      background: 'linear-gradient(135deg, #fcdada, #f9bcbc)',
      color: '#b91c1c',
    },
  },
  司法记录: {
    labelKey: 'ner.type.judicialRecord',
    dotColor: 'bg-[#1f2937]',
    style: {
      background: 'linear-gradient(135deg, #e5e7eb, #d1d5db)',
      color: '#1f2937',
    },
  },
  // MemPrivacy PL2 additions
  详细地址: {
    labelKey: 'ner.type.detailedAddress',
    dotColor: 'bg-[#c2410c]',
    style: {
      background: 'linear-gradient(135deg, #fbe6cb, #f6d4a3)',
      color: '#c2410c',
    },
  },
  账号: {
    labelKey: 'ner.type.accountId',
    dotColor: 'bg-[#0e7490]',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  // 历史检测数据使用的旧中文标签，与“账号”同色同名展示
  账号标识: {
    labelKey: 'ner.type.accountId',
    dotColor: 'bg-[#0e7490]',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  用户名: {
    labelKey: 'ner.type.accountId',
    dotColor: 'bg-[#0e7490]',
    style: {
      background: 'linear-gradient(135deg, #cffafe, #a5f3fc)',
      color: '#0e7490',
    },
  },
  网络标识: {
    labelKey: 'ner.type.networkIdentifier',
    dotColor: 'bg-[#1d4ed8]',
    style: {
      background: 'linear-gradient(135deg, #d3e2fb, #bcd2f9)',
      color: '#1d4ed8',
    },
  },
  身份背景: {
    labelKey: 'ner.type.identityBackground',
    dotColor: 'bg-[#5b21b6]',
    style: {
      background: 'linear-gradient(135deg, #ece0ff, #ddc9fd)',
      color: '#5b21b6',
    },
  },
  关系信息: {
    labelKey: 'ner.type.relationshipInfo',
    dotColor: 'bg-[#15803d]',
    style: {
      background: 'linear-gradient(135deg, #dcfce7, #bbf7d0)',
      color: '#15803d',
    },
  },
  // MemPrivacy P302：设置范围的内置类型（RaNER/regex 输出为“银行卡号”键）
  金融账户: {
    labelKey: 'ner.type.financialAccount',
    numeric: true,
    dotColor: 'bg-[#be185d]',
    style: {
      background: 'linear-gradient(135deg, #fce7f3, #fbcfe8)',
      color: '#be185d',
    },
  },
}

export const DEFAULT_CONFIG: EntityConfig = {
  labelKey: 'ner.defaultType',
  dotColor: 'bg-[#92400e]',
  style: {
    background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
    color: '#92400e',
  },
}

/**
 * MemPrivacy 分类编码 → 样式配置（稳定键，与中文键共享同一配置对象）。
 * P302（金融账户）在此处补齐了此前缺失的前端映射。
 */
export const CODE_ENTITY_CONFIGS: Record<string, EntityConfig> = {
  // PL2 直接标识
  P201: ENTITY_CONFIGS.人名,
  P202: ENTITY_CONFIGS.手机号码,
  P203: ENTITY_CONFIGS.邮箱,
  P204: ENTITY_CONFIGS.详细地址,
  P205: ENTITY_CONFIGS.账号,
  P206: ENTITY_CONFIGS.网络标识,
  P207: ENTITY_CONFIGS.身份背景,
  P208: ENTITY_CONFIGS.关系信息,
  // PL3
  P301: ENTITY_CONFIGS.身份证号,
  P302: ENTITY_CONFIGS.金融账户,
  P303: ENTITY_CONFIGS.交易记录,
  P304: ENTITY_CONFIGS.资产收入,
  P305: ENTITY_CONFIGS.医疗健康,
  P306: ENTITY_CONFIGS.精确位置,
  P307: ENTITY_CONFIGS.行程轨迹,
  P308: ENTITY_CONFIGS.生物特征,
  P309: ENTITY_CONFIGS.通信内容,
  P310: ENTITY_CONFIGS.敏感身份,
  P311: ENTITY_CONFIGS.司法记录,
  // PL4
  P401: ENTITY_CONFIGS.密码,
  P402: ENTITY_CONFIGS.验证码,
  P403: ENTITY_CONFIGS.令牌,
  P404: ENTITY_CONFIGS.密钥,
  P405: ENTITY_CONFIGS.私钥,
  P406: ENTITY_CONFIGS.支付安全码,
  P407: ENTITY_CONFIGS.数据库连接串,
  P408: ENTITY_CONFIGS.漏洞详情,
  P409: ENTITY_CONFIGS.商业机密,
}

/**
 * 解析实体样式：编码优先（新 MemPrivacy 数据），中文键兜底（RaNER/regex/历史数据），
 * 均未命中时回退默认橙色。
 */
export function resolveEntityConfig(code?: string | null, type?: string | null): EntityConfig {
  if (code && CODE_ENTITY_CONFIGS[code])
    return CODE_ENTITY_CONFIGS[code]
  const key = type ?? code
  if (key && ENTITY_CONFIGS[key])
    return ENTITY_CONFIGS[key]
  return DEFAULT_CONFIG
}
