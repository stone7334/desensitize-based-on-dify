import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { fetchMemprivacyScope } from '@/service/knowledge/ner'
import { DEFAULT_CONFIG, resolveEntityConfig } from '../utils/sensitive-entity-configs'

/**
 * 敏感实体类型名称解析：编码（code）优先反查“敏感检测范围”设置表的当前名称
 * （设置里改名后所有结果实时跟随），其次按中文类型键走 i18n（RaNER/regex/历史
 * 数据），最后回退显示原文。
 */
export function useSensitiveEntityLabel() {
  const { t, i18n } = useTranslation('datasetDocuments')
  const isZh = i18n.language?.startsWith('zh')

  const { data: scopeTypes } = useQuery({
    queryKey: ['memprivacy-scope-types'],
    queryFn: fetchMemprivacyScope,
    staleTime: 5 * 60 * 1000,
    select: res => res.types ?? [],
  })

  const byCode = useMemo(() => {
    const map = new Map<string, { label_zh: string, label_en: string }>()
    for (const row of scopeTypes ?? [])
      map.set(row.code, { label_zh: row.label_zh, label_en: row.label_en })
    return map
  }, [scopeTypes])

  return useCallback((code?: string | null, type?: string | null) => {
    // 1) scope 表当前名称（按界面语言），设置改名后实时生效
    if (code) {
      const row = byCode.get(code)
      if (row)
        return (isZh ? row.label_zh : row.label_en) || row.label_zh || row.label_en
    }
    // 2) 中文类型键 → i18n（RaNER / regex / 历史数据；编码不在 scope 表时也走这里）
    const config = resolveEntityConfig(code, type)
    if (config !== DEFAULT_CONFIG)
      // eslint-disable-next-line ts/no-explicit-any
      return t(config.labelKey as any)
    // 3) 未知类型显示原文
    return type ?? code ?? ''
  }, [byCode, isZh, t])
}
