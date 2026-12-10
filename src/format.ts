/** Discord's hard cap on message length. */
export const MAX_CHUNK_LIMIT = 2000

/**
 * Split text into messages of at most `limit` chars. In 'newline' mode, prefer a paragraph break,
 * then a line break, then a space, and fall back to a hard cut.
 */
export function chunk(text: string, limit: number, mode: 'length' | 'newline'): string[] {
  if (text.length <= limit) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    let cut = limit
    if (mode === 'newline') {
      const para = rest.lastIndexOf('\n\n', limit)
      const line = rest.lastIndexOf('\n', limit)
      const space = rest.lastIndexOf(' ', limit)
      cut = para > limit / 2 ? para : line > limit / 2 ? line : space > 0 ? space : limit
    }
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (rest) out.push(rest)
  return out
}

/**
 * Attachment names are uploader-controlled and end up inside a [...] annotation and in
 * newline-joined tool results, so delimiter characters are replaced.
 */
export function safeAttName(name: string): string {
  return name.replace(/[\[\]\r\n;]/g, '_')
}

/** One line per message in fetch_messages output; newlines in content would forge extra rows. */
export function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ⏎ ')
}
