/**
 * Parse NER annotated text into tokens.
 *
 * Format: <【TYPE】>content</【TYPE】>
 * Example: "你好<【人名】>张三</【人名】>在<【地名】>上海</【地名】>"
 *
 * @param text - The NER annotated text
 * @returns Array of tokens with text and optional type
 */

export type NerToken = {
  text: string
  type?: string
  code?: string | null
  prob?: number
  source?: string
  privacy_level?: string | null
  /** Start offset in the original (unannotated) text — set for coordinate-based entities */
  start?: number
}

export type SensitiveEntityInput = {
  entity_text: string
  entity_type: string
  code?: string | null
  start: number
  end: number
  prob?: number
  source?: string
  privacy_level?: string | null
}

export function hasNerAnnotations(text: string): boolean {
  return /<【[^】]+】>[\s\S]*?<\/【[^】]+】>/.test(text)
}

export function hasSensitiveEntities(entities?: SensitiveEntityInput[]): boolean {
  return !!(entities && entities.length > 0)
}

/**
 * Build tokens from text + coordinate-based entity list.
 *
 * Sorts entities by start offset, slices the raw text into alternating
 * plain-segment / entity-segment tokens, and skips overlapping entities
 * (first match wins).
 */
export function buildTokensFromEntities(text: string, entities: SensitiveEntityInput[]): NerToken[] {
  if (!entities.length)
    return [{ text }]

  const sorted = [...entities].sort((a, b) => a.start - b.start)
  const tokens: NerToken[] = []
  let cursor = 0

  for (const ent of sorted) {
    if (ent.start < cursor)
      continue
    if (ent.start > cursor)
      tokens.push({ text: text.slice(cursor, ent.start) })
    tokens.push({ text: ent.entity_text, type: ent.entity_type, code: ent.code, prob: ent.prob, source: ent.source, privacy_level: ent.privacy_level, start: ent.start })
    cursor = ent.end
  }

  if (cursor < text.length)
    tokens.push({ text: text.slice(cursor) })

  return tokens
}

export function parseNerText(text: string): NerToken[] {
  const tokens: NerToken[] = []
  const regex = /<【([^】]+)】>([\s\S]*?)<\/【\1】>/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while (true) {
    match = regex.exec(text)
    if (match === null)
      break
    if (match.index > lastIndex) {
      tokens.push({ text: text.slice(lastIndex, match.index) })
    }
    tokens.push({ text: match[2], type: match[1] })
    lastIndex = regex.lastIndex
  }

  if (lastIndex < text.length) {
    tokens.push({ text: text.slice(lastIndex) })
  }

  return tokens
}
