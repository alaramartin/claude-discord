/** Resolving an #ideas tag to a project folder. Matching is pure; finding candidates reads the disk. */
import { readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'

export { tokens, tagFits, matchProject, type Candidate, type Match } from './match'
import type { Candidate } from './match'
import { matchProject } from './match'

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
