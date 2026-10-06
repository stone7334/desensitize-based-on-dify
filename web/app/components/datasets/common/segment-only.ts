import { useEffect, useState } from 'react'
import { fetchCodeDictionary } from '@/service/knowledge/ner'

// code_dictionary row backing the frontend-only "segment only" index mode
// (settings → index settings → 只分段、不量化索引). Must stay in sync with
// api/internal/masking_common.py (SEGMENT_ONLY_INDEX_CODE_TYPE).
export const SEGMENT_ONLY_CODE_TYPE = 'segmentonlyindex'

const TRUTHY_CODE_VALUES = new Set(['1', 'true', 'yes', 'on'])

export const isSegmentOnlyCodeValue = (value?: string | null) =>
  !!value && TRUTHY_CODE_VALUES.has(value.trim().toLowerCase())

// Global detection toggle: true only when the code table row exists and is
// truthy. A missing row or a failed lookup keeps the normal indexing flow
// (high_quality / economy) everywhere.
export const useSegmentOnlyEnabled = () => {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    let cancelled = false
    fetchCodeDictionary(SEGMENT_ONLY_CODE_TYPE)
      .then((res) => {
        if (cancelled)
          return
        const entry = res.entries?.find(item => item.code_type === SEGMENT_ONLY_CODE_TYPE)
        setEnabled(isSegmentOnlyCodeValue(entry?.code_name))
      })
      .catch(() => {
        // Missing row / failed lookup keeps the normal indexing flow.
      })
    return () => {
      cancelled = true
    }
  }, [])
  return enabled
}
