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
}

export function hasNerAnnotations(text: string): boolean {
  return /<【[^】]+】>[\s\S]*?<\/【[^】]+】>/.test(text)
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
