/** Resolving an #ideas tag to a project folder. Matching is pure; finding candidates reads the disk. */
import { readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, join, resolve } from 'path'

export type Candidate = { path: string; /** Where it came from: a linked record's name, or "folder". */ via: string }

/** Lowercase words of a name: "Laptop_Tools" and "laptop-tools" both give ["laptop", "tools"]. */
export function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

const lastTwo = (path: string) => [basename(dirname(path)), basename(path)]

/** Every token of the tag appears, in order, in the words of the path's last two components. */
export function tagFits(tag: string, path: string): boolean {
  const want = tokens(tag)
  if (want.length === 0) return false
  const have = lastTwo(path).flatMap(tokens)
  let i = 0
  for (const w of have) if (w === want[i]) i++
  if (i === want.length) return true
  // Also accept the tag's words run together, e.g. "laptoptools" for "laptop-tools".
  const joined = have.join('')
  return joined.includes(want.join('')) && want.join('').length >= 4
}

const exactBase = (tag: string, path: string) => tokens(basename(path)).join('') === tokens(tag).join('')

export type Match = { winner: string } | { options: string[] }

/**
 * Pick the project for a tag. Aliases win outright. Otherwise every candidate that fits; when several
 * do, those whose base name equals the tag are preferred; one clear winner is required.
 */
export function matchProject(tag: string, aliases: Record<string, string>, candidates: Candidate[]): Match {
  const key = tokens(tag).join('-')
  for (const [alias, path] of Object.entries(aliases)) if (tokens(alias).join('-') === key) return { winner: path }
  // A linked record also answers to its own name.
  const byName = (c: Candidate) => c.via !== 'folder' && c.via !== 'option' && tokens(c.via).join('') === tokens(tag).join('')
  const fits = candidates.filter((c) => tagFits(tag, c.path) || byName(c))
  const paths = [...new Set(fits.map((c) => c.path))]
  if (paths.length === 1) return { winner: paths[0] }
  const named = [...new Set(fits.filter(byName).map((c) => c.path))]
  const exact = [...new Set([...named, ...paths.filter((p) => exactBase(tag, p))])]
  if (exact.length === 1) return { winner: exact[0] }
  return { options: paths.sort().slice(0, 9) }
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
