/** Parsing what the owner writes in #ideas. Pure. */

/** Models a message may ask for in round brackets, e.g. "(opus)". */
export const KNOWN_MODELS = ['opus', 'sonnet', 'haiku', 'fable', 'opusplan'] as const

/**
 * Round-bracket markers that make an #ideas message a note: seen, never acted on. Matched
 * case-insensitively, anywhere in the message. Add phrasings here.
 */
export const NOTE_MARKERS = ['do not act on this', 'do not act', "don't act on this", "don't act", 'dont act', 'note', 'not yet', 'no action'] as const

export type Idea = {
  /** Project tag from a leading "[tag]", if any. */
  tag?: string
  /** Model from "(name)" at the start or right after the tag, when it is a known model. */
  model?: string
  /** What to do. */
  request: string
}

/** Whether a message carries one of the note markers, e.g. "(not yet)". */
export function isNote(text: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim()
  const markers = new Set(NOTE_MARKERS.map(norm))
  for (const m of text.matchAll(/\(([^()]{1,40})\)/g)) if (markers.has(norm(m[1]))) return true
  return false
}

/** The text with its note markers taken out, for a note the owner turned into a task. */
export function stripNoteMarkers(text: string): string {
  const norm = (s: string) => s.toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, ' ').trim()
  const markers = new Set(NOTE_MARKERS.map(norm))
  return text
    .replace(/\s*\(([^()]{1,40})\)/g, (all, inner) => (markers.has(norm(inner)) ? '' : all))
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Whether a message is for the people in the chat only: it starts with /aside or !aside. Nothing
 * gives it to Claude, acts on it or marks it.
 */
export function isAside(text: string): boolean {
  return /^\s*[/!]aside(?![\w-])/i.test(text)
}

/** Leading "[tag]" and "(model)", then the request. */
export function parseIdea(text: string): Idea {
  let rest = text.trim()
  const out: Idea = { request: '' }
  const tag = /^\[([^\]\n]{1,80})\]\s*/.exec(rest)
  if (tag) {
    out.tag = tag[1].trim()
    rest = rest.slice(tag[0].length)
  }
  const model = /^\(([a-z0-9.-]{2,30})\)\s*/i.exec(rest)
  if (model && (KNOWN_MODELS as readonly string[]).includes(model[1].toLowerCase())) {
    out.model = model[1].toLowerCase()
    rest = rest.slice(model[0].length)
  }
  out.request = rest.trim()
  return out
}

/** Thumbs up in any skin tone. */
export function isThumbsUp(emoji: string): boolean {
  return /^👍[\u{1F3FB}-\u{1F3FF}]?$/u.test(emoji) || emoji === '+1' || emoji === 'thumbsup'
}
