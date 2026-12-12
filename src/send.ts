import { realpathSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { basename, isAbsolute, resolve, sep } from 'path'
import type { DiscordApi } from './discord-api'
import { isPaused } from './routing'
import type { Registry, SessionRecord } from './registry'

function real(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)

/** The system temp folders, resolved. */
export function tempDirs(): string[] {
  return [...new Set([tmpdir(), '/tmp', '/private/tmp'].map(real).filter((d): d is string => !!d))]
}

export type PathRules = {
  /** The tool's own state folder, which holds the bot token. Nothing inside it is ever sent. */
  home: string
  /** The session's working folder (its project or worktree). */
  cwd: string
  temp: string[]
  /** Allow files outside cwd and the temp folders. */
  outsideProject: boolean
}

/**
 * Resolve a path (symlinks included) and decide whether it may be sent. Throws with the reason;
 * returns the resolved path. The tool's home is always refused. Files in the session's folder or a
 * temp folder are allowed; anything else needs `outsideProject`.
 */
export function checkSendable(path: string, rules: PathRules, base: string = rules.cwd): string {
  const abs = isAbsolute(path) ? path : resolve(base, path)
  const resolved = real(abs)
  if (!resolved) throw new Error(`no such file: ${path}`)
  if (!statSync(resolved).isFile()) throw new Error(`not a file: ${path}`)
  const home = real(rules.home) ?? resolve(rules.home)
  if (inside(resolved, home)) throw new Error(`refusing to send ${path}: it is inside claude-discord's own folder, which holds the bot token`)
  const cwd = real(rules.cwd) ?? resolve(rules.cwd)
  if (inside(resolved, cwd) || rules.temp.some((d) => inside(resolved, real(d) ?? resolve(d)))) return resolved
  if (rules.outsideProject) return resolved
  throw new Error(`refusing to send ${path}: it is outside the session's folder (${rules.cwd}) and the temp folders. Add --outside-project to send it anyway`)
}

export type SendOpts = {
  registry: Registry
  api: DiscordApi
  record: SessionRecord
  files: string[]
  text?: string
  outsideProject?: boolean
  /** Folder relative paths are resolved against; defaults to the session's cwd. */
  base?: string
  temp?: string[]
}

/** Post files to a session's chat: a project's channel or a thread session's thread. */
export async function sendToSession(o: SendOpts): Promise<{ chatId: string; id: string; attachments: { name: string; size: number }[] }> {
  const rec = o.record
  if (isPaused(rec, o.registry.list())) throw new Error(`${rec.name} is cut off from Discord`)
  if (rec.closedAt) throw new Error(`the thread of ${rec.name} is closed`)
  const chatId = rec.kind === 'thread' ? rec.threadId : rec.channelId
  if (!chatId) throw new Error(`${rec.name} has no Discord channel`)
  if (o.files.length === 0) throw new Error('name at least one file to send')
  if (o.text && o.text.length > 2000) throw new Error(`the text is ${o.text.length} characters; Discord takes at most 2000`)
  const rules: PathRules = { home: o.registry.home, cwd: rec.cwd, temp: o.temp ?? tempDirs(), outsideProject: !!o.outsideProject }
  const files = o.files.map((f) => ({ path: checkSendable(f, rules, o.base), name: basename(f) }))
  const sent = await o.api.sendFiles(chatId, files, o.text)
  return { chatId, ...sent }
}
