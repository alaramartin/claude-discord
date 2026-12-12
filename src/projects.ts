/** Resolving an #ideas tag to a project folder. Matching is pure; finding candidates reads the disk. */
import { readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'

export { tokens, tagFits, matchProject, type Candidate, type Match } from './match'
import type { Candidate } from './match'
import { matchProject, tokens } from './match'

/** Shortest name, in letters and digits, that a guess from an idea's words may use. */
const MIN_GUESS_LENGTH = 4

/**
 * The text with quoted phrases taken out: straight and curly double quotes, curly single quotes, and
 * straight single quotes that open after a space or the start and close before a space, punctuation or
 * the end (so apostrophes in "don't" or "users' files" do not start one). An apostrophe between letters
 * inside a single-quoted phrase does not end it. Only closed quotes count.
 */
export function withoutQuotes(text: string): string {
  return text
    .replace(/"[^"\n]*"/g, ' ')
    .replace(/“[^”\n]*”/g, ' ')
    .replace(/‘(?:[^’\n]|’(?=[a-z]))*’(?![a-z0-9])/gi, ' ')
    .replace(/(^|[\s([{:,])'(?:[^'\n]|'(?=[a-z]))+'(?=$|[\s)\]}.,;:!?])/gi, '$1 ')
}

export type Guess = { winner: string; name: string } | { options: string[] }

/**
 * The project an idea with no tag names in its words. Each candidate answers to its folder's last path
 * part and, for a linked record, its name; each alias key answers for its path. A name matches when its
 * words appear next to each other and in order among the text's words (or run together as one word),
 * outside quotes. Names shorter than four letters and digits are skipped. Alias matches win over
 * candidates. A match whose words all sit inside a longer match ("discord" inside "claude-discord") is
 * dropped. One distinct path gives the winner; several give options, sorted; none gives no options.
 */
export function guessProject(text: string, aliases: Record<string, string>, candidates: Candidate[]): Guess {
  const words = tokens(withoutQuotes(text))
  /** Spans [start, end) of the text's words the name covers. */
  const spans = (name: string): [number, number][] => {
    const want = tokens(name)
    if (want.join('').length < MIN_GUESS_LENGTH) return []
    const out: [number, number][] = []
    for (let i = 0; i + want.length <= words.length; i++) if (want.every((w, j) => words[i + j] === w)) out.push([i, i + want.length])
    if (want.length > 1) words.forEach((w, i) => w === want.join('') && out.push([i, i + 1]))
    return out
  }
  type Hit = { path: string; name: string; span: [number, number] }
  const pick = (hits: Hit[]): Guess | null => {
    if (hits.length === 0) return null
    const inside = (a: [number, number], b: [number, number]) => b[0] <= a[0] && a[1] <= b[1] && b[1] - b[0] > a[1] - a[0]
    const kept = hits.filter((h) => !hits.some((o) => o.path !== h.path && inside(h.span, o.span)))
    const paths = [...new Set(kept.map((h) => h.path))]
    if (paths.length === 1) return { winner: paths[0], name: kept.find((h) => h.path === paths[0])!.name }
    return { options: paths.sort() }
  }
  const aliasHits = Object.entries(aliases).flatMap(([key, path]) => spans(key).map((span) => ({ path, name: key, span })))
  const fromAliases = pick(aliasHits)
  if (fromAliases) return fromAliases
  const names = (c: Candidate) => {
    const base = c.path.replace(/\/+$/, '').split('/').pop() ?? ''
    return c.via === 'folder' || c.via === 'option' ? [base] : [base, c.via]
  }
  const hits = candidates.flatMap((c) => names(c).flatMap((name) => spans(name).map((span) => ({ path: c.path, name, span }))))
  return pick(hits) ?? { options: [] }
}

/** Folders under the roots, one and two levels deep, plus linked records' folders. */
export function findCandidates(roots: string[], records: { name: string; cwd: string }[]): Candidate[] {
  const out: Candidate[] = records.map((r) => ({ path: r.cwd, via: r.name }))
  const dirs = (dir: string) => {
    try {
      return readdirSync(dir)
        .filter((n) => !n.startsWith('.') && n !== 'node_modules')
        .map((n) => join(dir, n))
        .filter((p) => {
          try {
            return statSync(p).isDirectory()
          } catch {
            return false
          }
        })
    } catch {
      return []
    }
  }
  for (const root of roots.map(expandHome)) {
    for (const one of dirs(root)) {
      out.push({ path: one, via: 'folder' })
      for (const two of dirs(one)) out.push({ path: two, via: 'folder' })
    }
  }
  return out
}

export function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

/**
 * The owner's answer to "which project?": a number from the list, a path, or a name matched like a
 * tag. Returns the path, or null when it does not pick one.
 */
export function parseProjectAnswer(answer: string, options: string[], aliases: Record<string, string>, candidates: Candidate[]): string | null {
  const a = answer.trim()
  const n = /^\d+$/.exec(a)
  if (n) return options[Number(a) - 1] ?? null
  if (a.startsWith('/') || a.startsWith('~')) return resolve(expandHome(a))
  const inOptions = matchProject(a, {}, options.map((path) => ({ path, via: 'option' })))
  if ('winner' in inOptions) return inOptions.winner
  const any = matchProject(a, aliases, candidates)
  return 'winner' in any ? any.winner : null
}
