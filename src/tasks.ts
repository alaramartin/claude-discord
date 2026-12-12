/**
 * Tasks from #feedback and #ideas: one file per source message, and the pure decisions about them.
 * The file is what prevents a second start; the bot's reactions on the source message mirror the state.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomBytes } from 'crypto'
import { isThumbsUp } from './ideas'

export type TaskState =
  | 'noted' // an #ideas note: seen, never acted on unless the owner reacts 👍
  | 'queued'
  | 'working'
  | 'question'
  | 'pr'
  | 'merged'
  | 'closed'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'cancelled' // the owner closed the task's thread before it was done
  | 'cloud' // taken by a cloud run; the bridge leaves it alone

export type Question = {
  /** project: which folder; repo: no GitHub repository; trust: folder not trusted; session: asked by the task's session. */
  kind: 'project' | 'repo' | 'trust' | 'session'
  text: string
  /** Numbered choices for a project question. */
  options?: string[]
  /** The bot's message carrying the question, once posted; a Discord reply to it is the answer. */
  messageId?: string
  /** Where it was posted. */
  chatId?: string
}

export type Task = {
  /** The source message id. */
  id: string
  source: { kind: 'feedback' | 'idea' | 'cloud'; channelId: string; messageId: string; authorId: string; authorName: string }
  /** What to do (for ideas, without the tag and model). */
  text: string
  /** Tag as written in #ideas. */
  tag?: string
  /** Project folder. */
  project?: string
  /** The project name found in the words of an idea with no tag, when that picked the folder. */
  projectGuess?: string
  model: string
  /** 'pr' works on a branch and opens a pull request; 'direct' changes the folder in place. */
  mode: 'pr' | 'direct'
  /** Linked record of the task's thread session. */
  record?: string
  threadId?: string
  /** The channel the thread is in. */
  threadChannel?: string
  sessionId?: string
  jobId?: string
  branch?: string
  prUrl?: string
  state: TaskState
  question?: Question
  /** Turn-ends without a pull request or a question that the bridge already nudged. */
  nudged?: boolean
  /** Launch and session failures that were not the task's fault. */
  attempts: number
  /** Do not start again before this time (ms), after a failure. */
  notBefore?: number
  /** Lines waiting to be posted in the task's thread (or, before it exists, under the source message). */
  outbox?: string[]
  /** The bot's status reactions currently on the source message. */
  shown: string[]
  failure?: string
  /** A cloud run made the pull request; the bridge only follows it to its merge. */
  cloud?: boolean
  /** When the task's thread was closed. Nothing more is posted in it. */
  threadClosedAt?: string
  /** Set by /done or `task done` before the thread closes: the close marks the task done. */
  closeAs?: { done: true; note?: string }
  /** The owner marked the task done, with the note given. */
  markedDone?: { at: string; note?: string }
  createdAt: string
  updatedAt: string
}

/** The bot's reactions on the source message for each state. */
export function reactionsFor(state: TaskState): string[] {
  switch (state) {
    case 'noted':
      return ['📝']
    case 'queued':
      return ['🟨']
    case 'working':
      return ['🟦']
    case 'question':
      return ['❓']
    case 'pr':
      return ['🇵', '🇷']
    case 'merged':
      return ['🇵', '🇷', '✅']
    case 'closed':
      return ['🇵', '🇷', '🚫']
    case 'done':
      return ['✅']
    case 'failed':
      return ['🟥']
    case 'skipped':
    case 'cancelled':
      return ['🚫']
    case 'cloud':
      return []
  }
}

/** Reactions to add and remove to go from what is shown to what the state wants. */
export function reactionDiff(shown: string[], state: TaskState): { add: string[]; remove: string[] } {
  const want = reactionsFor(state)
  return { add: want.filter((e) => !shown.includes(e)), remove: shown.filter((e) => !want.includes(e)) }
}

/** Bot reactions that mean a message was already picked up, so a lost task file must not restart it. */
export const HANDLED_MARKS = ['🟦', '🇵', '✅', '❓', '🟥', '🚫'] as const

/** ☁️ with or without the variation selector. */
export const isCloudEmoji = (emoji: string) => emoji.replace(/\uFE0F/g, '') === '☁'

export type SweptMessage = {
  id: string
  authorId: string
  authorIsBot: boolean
  /** Reactions on the message: emoji, and whether the bot is among those who reacted. */
  reactions: { emoji: string; me: boolean }[]
  /** Set when the message is a Discord reply. */
  replyTo?: string
}

/** What a sweep does with one message it finds. */
export type SweepDecision = 'start' | 'check-thumbs' | 'skip'

/**
 * For #feedback: a message needs its 👍 users checked when it has a 👍, no task file and none of the
 * bot's "already handled" marks. Whether the owner is among them is decided after fetching them.
 */
export function feedbackDecision(m: SweptMessage, hasTask: boolean): SweepDecision {
  if (hasTask || m.authorIsBot) return 'skip'
  if (m.reactions.some((r) => r.me && (HANDLED_MARKS as readonly string[]).includes(r.emoji))) return 'skip'
  // The cloud took it.
  if (m.reactions.some((r) => r.me && isCloudEmoji(r.emoji))) return 'skip'
  return m.reactions.some((r) => isThumbsUp(r.emoji)) ? 'check-thumbs' : 'skip'
}

/**
 * For #ideas: every owner message that is not a reply becomes a task (or a note). A message the bot
 * already marked, or one with a ☁️, is left alone, except a note the owner gave a 👍, whose 👍 users
 * are checked.
 */
export function ideaDecision(m: SweptMessage, hasTask: boolean, ownerId: string): SweepDecision {
  if (hasTask || m.authorIsBot || m.authorId !== ownerId || m.replyTo) return 'skip'
  if (m.reactions.some((r) => r.me && (HANDLED_MARKS as readonly string[]).includes(r.emoji))) return 'skip'
  // The cloud took it, or the owner asked for the cloud with ☁️.
  if (m.reactions.some((r) => isCloudEmoji(r.emoji))) return 'skip'
  if (m.reactions.some((r) => r.me && r.emoji === '📝')) return m.reactions.some((r) => isThumbsUp(r.emoji)) ? 'check-thumbs' : 'skip'
  return 'start'
}

/** Tasks to start now: queued, due, oldest source message first, while slots are free. */
export function nextToStart(tasks: Task[], concurrency: number, now: number): Task[] {
  const busy = tasks.filter((t) => t.state === 'working').length
  const free = Math.max(0, concurrency - busy)
  return tasks
    .filter((t) => t.state === 'queued' && (t.notBefore ?? 0) <= now)
    .sort((a, b) => compareIds(a.id, b.id))
    .slice(0, free)
}

/** Discord ids are time-ordered numbers. */
export function compareIds(a: string, b: string): number {
  return a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0
}

/** Delay before retry number `attempt` (1-based) after a failure that was not the task's fault. */
export function backoffMs(attempt: number): number {
  return [60_000, 5 * 60_000, 15 * 60_000][attempt - 1] ?? 15 * 60_000
}
export const MAX_ATTEMPTS = 3

export type TaskStore = {
  list(): Task[]
  get(id: string): Task | null
  put(t: Task): void
  /** Read, change and write one task. */
  update(id: string, f: (t: Task) => void): Task | null
  /** Delete a task's file. */
  remove(id: string): void
  getCursor(key: string): string | null
  setCursor(key: string, id: string): void
}

export function openTasks(home: string): TaskStore {
  const dir = join(home, 'tasks')
  const path = (id: string) => {
    if (!/^\d{5,25}$/.test(id) && !/^[a-z0-9-]{1,40}$/.test(id)) throw new Error(`bad task id ${id}`)
    return join(dir, `${id}.json`)
  }
  const write = (p: string, data: string) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, data, { mode: 0o600 })
    renameSync(tmp, p)
  }
  const read = (p: string) => {
    try {
      return JSON.parse(readFileSync(p, 'utf8'))
    } catch {
      return null
    }
  }
  const store: TaskStore = {
    list() {
      let files: string[] = []
      try {
        files = readdirSync(dir)
      } catch {}
      return files
        .filter((f) => f.endsWith('.json') && !f.startsWith('cursor-'))
        .map((f) => read(join(dir, f)) as Task | null)
        .filter((t): t is Task => !!t && typeof t.id === 'string' && !!t.source)
        .sort((a, b) => compareIds(a.id, b.id))
    },
    get(id) {
      const t = read(path(id)) as Task | null
      return t && t.id === id ? t : null
    },
    put(t) {
      t.updatedAt = new Date().toISOString()
      write(path(t.id), JSON.stringify(t, null, 2) + '\n')
    },
    update(id, f) {
      const t = store.get(id)
      if (!t) return null
      f(t)
      store.put(t)
      return t
    },
    remove(id) {
      rmSync(path(id), { force: true })
    },
    getCursor(key) {
      const c = read(join(dir, `cursor-${key}.json`))
      return typeof c?.id === 'string' ? c.id : null
    },
    setCursor(key, id) {
      write(join(dir, `cursor-${key}.json`), JSON.stringify({ id }) + '\n')
    },
  }
  return store
}

/** Remove a task file (tests and `task retry` only). */
export function dropTask(home: string, id: string): void {
  rmSync(join(home, 'tasks', `${id}.json`), { force: true })
}
