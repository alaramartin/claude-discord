import type { Attachment } from './attachments'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { randomBytes } from 'crypto'

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type PermissionMode = 'auto' | 'acceptEdits' | 'manual' | 'plan'

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'acceptEdits', 'manual', 'plan']

export type SessionRecord = {
  /** Slug, unique. Thread sessions are "<project>--<branch>". */
  name: string
  kind: 'project' | 'thread'
  /** Thread: the project session's name. */
  parent?: string
  cwd: string
  /**
   * Thread only: the git worktree the session works in, from its transcript's worktree-state entries.
   * A session started with `-w` keeps the folder it was started from as `cwd` and works here.
   */
  worktree?: string
  /** The Claude Code session id this record is linked to. */
  claudeSessionId: string
  /** Project: its channel. Thread: the parent's channel. */
  channelId?: string
  /** Thread only. */
  threadId?: string
  /** Discord user ids allowed to talk, besides the owner. Thread sessions use the parent's list. */
  members: string[]
  /** Cut off: nothing from Discord is delivered and nothing is posted to Discord. */
  paused: boolean
  model?: string
  effort?: Effort
  permissionMode: PermissionMode
  createdAt: string
  /** Thread only: `branch close` asked for the thread to be closed at this time; the bridge closes it once the session is free. */
  closeRequestedAt?: string
  /** Thread only: when the thread was closed. Nothing is delivered or posted for a closed thread. */
  closedAt?: string
  /** Thread only: the thread's Discord name, set when it is renamed. */
  threadName?: string
  /** Set while the chat runs in the cloud: nothing from it is delivered to the local session. */
  cloud?: CloudMode
}

export type CloudMode = {
  /** moving: the local session was asked to push and hand over. cloud: cloud runs handle the chat. */
  state: 'moving' | 'cloud'
  since: string
  /** Who turned it on: the bridge, or the cloud checker while the Mac was away. */
  via: 'bridge' | 'checker'
  repo?: string
  branch?: string
  /** The owner's /cloud message. */
  commandId?: string
  /** The bot's "Cloud mode on" marker. */
  markerId?: string
}

export type Config = {
  guildId: string
  ownerId: string
  /** Post and edit a progress message during long turns. Default true. */
  progressUpdates?: boolean
  /** Public channels where anyone posts feedback about a project; the owner's 👍 starts work. */
  feedback?: { channelId: string; project: string }[]
  /** The owner's private channel of things to do. */
  ideas?: { channelId: string }
  /** Where an idea's thread goes: its project's channel (default) or the idea message in #ideas. */
  ideaThreads?: 'project-channel' | 'idea-message'
  /** Channels created for projects that ideas targeted, by project folder. */
  projectChannels?: Record<string, string>
  /** Tag aliases for #ideas: tag to project folder. */
  aliases?: Record<string, string>
  /** Folders searched for projects, two levels deep. Default ~/Projects. */
  projectRoots?: string[]
  /** Tasks running at once. Default 1. */
  taskConcurrency?: number
  /** Model for tasks unless an idea names one. Default sonnet. */
  taskModel?: string
  /** Effort for task sessions; unset uses Claude Code's default. */
  taskEffort?: Effort
  /** How far back a #feedback sweep reads. Defaults 200 messages and 30 days. */
  sweepMessages?: number
  sweepDays?: number
  /** Messages missed while the bridge was not connected and older than this are asked about first. Default 5. */
  catchUpAskAfterMinutes?: number
  /** A catch-up question nobody answered expires this long after it was asked, and its messages are dropped. Default 24. */
  catchUpExpireAfterHours?: number
  /** Cloud runs: the repositories attached to the cloud routine, owner/name. */
  cloud?: { repos: string[] }
}

/**
 * A Discord message the bridge has accepted but whose turn has not ended. Kept beside the cursor so a
 * restarted bridge can finish it: `held` was never given to Claude, `sent` went into the inbox under
 * `msgId`, `working` is a turn in progress (`msgId` set for inbox turns, absent for headless ones).
 */
export type Inflight = {
  chatId: string
  messageId: string
  emoji: string
  stage?: 'held' | 'sent' | 'working'
  /** The text given to the session, so a message that never got its turn can be sent again. */
  text?: string
  msgId?: string
  /** Attachments still being downloaded; gone once `text` says where they are. */
  attachments?: Attachment[]
}

/** State directory: env CLAUDE_DISCORD_HOME, else ~/.claude/channels/claude-discord. */
export function homeDir(env: Record<string, string | undefined> = process.env): string {
  return env.CLAUDE_DISCORD_HOME || join(homedir(), '.claude', 'channels', 'claude-discord')
}

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*(--[a-z0-9]+(-[a-z0-9]+)*)?$/

export function isValidName(name: string): boolean {
  return name.length <= 130 && NAME_RE.test(name)
}

/** Lowercase ascii letters, digits and single hyphens, at most 60 chars, never empty. Never contains "--". */
export function slugify(raw: string): string {
  const s = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
  return s || 'session'
}

/** base, then base-2, base-3, ... until the name is not taken. */
export function uniqueName(base: string, taken: Iterable<string>): string {
  const set = new Set(taken)
  if (!set.has(base)) return base
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`
    if (!set.has(candidate)) return candidate
  }
}

/** The project a record belongs to: itself for a project, its parent for a thread. */
export function projectOf(rec: SessionRecord): string {
  return rec.kind === 'thread' ? rec.parent ?? rec.name : rec.name
}

/** Records that change when a project and every thread under it are set to `paused`. */
export function setProjectPaused(records: SessionRecord[], project: string, paused: boolean): SessionRecord[] {
  return records
    .filter((r) => (r.kind === 'project' && r.name === project) || (r.kind === 'thread' && r.parent === project))
    .filter((r) => r.paused !== paused)
    .map((r) => ({ ...r, paused }))
}

/** Name for a new branch of `parent`: "<project>--<slug>", made unique. */
export function threadName(parent: SessionRecord, branch: string, taken: Iterable<string>): string {
  return uniqueName(`${parent.name}--${slugify(branch)}`, taken)
}

/**
 * Thread record for a branch of `parent`. It takes the parent's channel, and the parent's model, effort
 * and mode unless the fork gives its own.
 */
export function newThreadRecord(
  parent: SessionRecord,
  fork: {
    name: string
    threadId: string
    claudeSessionId: string
    cwd: string
    model?: string
    effort?: Effort
    permissionMode?: PermissionMode
  },
  now: Date = new Date(),
): SessionRecord {
  const { name, threadId } = fork
  const rec: SessionRecord = {
    name,
    kind: 'thread',
    parent: parent.name,
    cwd: fork.cwd,
    claudeSessionId: fork.claudeSessionId,
    channelId: parent.channelId,
    threadId,
    members: [],
    paused: false,
    permissionMode: fork.permissionMode ?? parent.permissionMode,
    createdAt: now.toISOString(),
  }
  const model = fork.model ?? parent.model
  const effort = fork.effort ?? parent.effort
  if (model) rec.model = model
  if (effort) rec.effort = effort
  return rec
}

export type Registry = {
  home: string
  readConfig(): Config | null
  writeConfig(config: Config): void
  list(): SessionRecord[]
  get(name: string): SessionRecord | null
  /** Atomic write: temp file in the same directory, then rename. */
  put(record: SessionRecord): void
  update(name: string, patch: Partial<SessionRecord>): SessionRecord
  remove(name: string): void
  /** Uuid of the last transcript entry already handled for Discord, kept beside the record. */
  getCursor(name: string): string | null
  setCursor(name: string, uuid: string): void
  /** Messages with an unsettled status reaction, kept beside the cursor so a restarted bridge can settle them. */
  getInflight(name: string): Inflight[]
  setInflight(name: string, list: Inflight[]): void
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {}
}

function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, data, { mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function isRecord(v: unknown): v is SessionRecord {
  const r = v as SessionRecord
  return (
    !!r &&
    typeof r === 'object' &&
    typeof r.name === 'string' &&
    (r.kind === 'project' || r.kind === 'thread') &&
    typeof r.cwd === 'string' &&
    typeof r.claudeSessionId === 'string'
  )
}

function normalize(r: SessionRecord): SessionRecord {
  return {
    ...r,
    members: Array.isArray(r.members) ? r.members.filter((m) => typeof m === 'string') : [],
    paused: r.paused === true,
    permissionMode: PERMISSION_MODES.includes(r.permissionMode) ? r.permissionMode : 'auto',
    ...(r.worktree !== undefined && (typeof r.worktree !== 'string' || !r.worktree) ? { worktree: undefined } : {}),
  }
}

export function openRegistry(home: string): Registry {
  const sessionsDir = join(home, 'sessions')
  const cursorsDir = join(home, 'cursors')
  const cursorPath = (name: string) => {
    if (!isValidName(name)) throw new Error(`invalid session name: ${JSON.stringify(name)}`)
    return join(cursorsDir, name)
  }
  const configPath = join(home, 'config.json')
  const recordPath = (name: string) => {
    if (!isValidName(name)) throw new Error(`invalid session name: ${JSON.stringify(name)}`)
    return join(sessionsDir, `${name}.json`)
  }

  const reg: Registry = {
    home,
    readConfig() {
      const c = readJson(configPath) as Config | null
      if (!c || typeof c.guildId !== 'string' || typeof c.ownerId !== 'string') return null
      return { ...c }
    },
    writeConfig(config) {
      ensureDir(home)
      writeAtomic(configPath, JSON.stringify(config, null, 2) + '\n')
    },
    list() {
      let files: string[]
      try {
        files = readdirSync(sessionsDir)
      } catch {
        return []
      }
      const out: SessionRecord[] = []
      for (const f of files) {
        if (!f.endsWith('.json')) continue
        const r = readJson(join(sessionsDir, f))
        if (isRecord(r) && `${r.name}.json` === f) out.push(normalize(r))
      }
      return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },
    get(name) {
      if (!isValidName(name)) return null
      const r = readJson(recordPath(name))
      return isRecord(r) && r.name === name ? normalize(r) : null
    },
    put(record) {
      const path = recordPath(record.name)
      ensureDir(home)
      ensureDir(sessionsDir)
      writeAtomic(path, JSON.stringify(record, null, 2) + '\n')
    },
    update(name, patch) {
      const cur = reg.get(name)
      if (!cur) throw new Error(`no session named ${name}`)
      const next = { ...cur, ...patch, name: cur.name }
      for (const k of Object.keys(next) as (keyof SessionRecord)[]) {
        if (next[k] === undefined) delete next[k]
      }
      reg.put(next)
      return next
    },
    remove(name) {
      rmSync(recordPath(name), { force: true })
      rmSync(cursorPath(name), { force: true })
      rmSync(cursorPath(name) + '.inflight.json', { force: true })
    },
    getCursor(name) {
      try {
        return readFileSync(cursorPath(name), 'utf8').trim() || null
      } catch {
        return null
      }
    },
    setCursor(name, uuid) {
      ensureDir(home)
      ensureDir(cursorsDir)
      writeAtomic(cursorPath(name), uuid + '\n')
    },
    getInflight(name) {
      const list = readJson(cursorPath(name) + '.inflight.json')
      return Array.isArray(list) ? (list as Inflight[]).filter((i) => i && typeof i.messageId === 'string' && typeof i.chatId === 'string') : []
    },
    setInflight(name, list) {
      const path = cursorPath(name) + '.inflight.json'
      if (list.length === 0) {
        rmSync(path, { force: true })
        return
      }
      ensureDir(home)
      ensureDir(cursorsDir)
      writeAtomic(path, JSON.stringify(list) + '\n')
    },
  }
  return reg
}

/** Read KEY=value lines from <home>/.env into env. Variables already set win. Locks the file to 0600. */
export function loadEnvFile(home: string, env: Record<string, string | undefined> = process.env): void {
  const file = join(home, '.env')
  try {
    chmodSync(file, 0o600)
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^(\w+)=(.*)$/)
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].trim()
    }
  } catch {}
}
