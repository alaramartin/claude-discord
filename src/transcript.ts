import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { Glob } from 'bun'

/** Claude Code's own state directory: env CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeHome(env: Record<string, string | undefined> = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

/** Prefix on every message the bridge gives Claude. User entries starting with it are never posted back. */
export const DISCORD_PREFIX = '[Discord '
/** Prefix on primers and other text claude-discord sends that nobody on Discord needs to see. */
export const TOOL_PREFIX = '[claude-discord]'

/**
 * Transcript path for a session id, or null. The project folder is not always the cwd slug, and a session
 * that changed folder can have a file in each, so search them all and take the most recently written.
 */
export function findTranscript(home: string, sessionId: string): string | null {
  if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) return null
  const dir = join(home, 'projects')
  if (!existsSync(dir)) return null
  let best: { path: string; mtime: number } | null = null
  for (const rel of new Glob(`*/${sessionId}.jsonl`).scanSync({ cwd: dir, onlyFiles: true })) {
    const path = join(dir, rel)
    const mtime = statSync(path).mtimeMs
    if (!best || mtime > best.mtime) best = { path, mtime }
  }
  return best?.path ?? null
}

export type Entry = Record<string, any>

/** Something from a transcript that people on Discord should see. */
export type Item = {
  uuid: string
  /** 'prompt': typed by the owner on their computer. 'reply': Claude's text that ended a turn. */
  kind: 'prompt' | 'reply'
  text: string
  ts: string
}

/**
 * Remove <system-reminder> blocks, and the tags (not the text) the Claude app wraps pasted text in:
 * <pasted_content id="…">…</pasted_content id="…">.
 */
export function stripReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<\/?pasted_content(?:\s+id="[^"]*")?\s*>/g, '')
    .trim()
}

function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  if (content.some((b) => b?.type === 'tool_result')) return null
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/** Text of a user entry as the owner typed it, if the entry is a typed prompt. */
export function promptText(e: Entry): string | null {
  if (e.type !== 'user' || e.isMeta) return null
  if (e.origin?.kind !== 'human') return null
  const raw = contentText(e.message?.content)
  if (raw === null) return null
  const text = stripReminders(raw)
  return text || null
}

/**
 * A message the owner typed while Claude was working. The transcript records it as an attachment entry
 * (attachment.type "queued_command") instead of a user entry; peer and task-notification ones carry another origin.
 */
function queuedPromptText(e: Entry): string | null {
  const a = e.attachment
  if (e.type !== 'attachment' || a?.type !== 'queued_command' || e.isMeta || a.isMeta) return null
  if (a.origin?.kind !== 'human' || (a.commandMode !== undefined && a.commandMode !== 'prompt')) return null
  const raw = contentText(a.prompt)
  if (raw === null) return null
  return stripReminders(raw) || null
}

/** Marks an answer slot the owner skipped by sending a message instead; that message is its own entry. */
const UNANSWERED = '[User did not answer'

/**
 * The owner's answers to an AskUserQuestion dialog, one "header: answer" line each. They sit in the
 * tool result's toolUseResult as `answers` (question text to a string or a list of strings).
 */
function answersText(e: Entry): string | null {
  if (e.type !== 'user' || e.origin) return null
  const answers = e.toolUseResult?.answers
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null
  const blocks = e.message?.content
  if (Array.isArray(blocks) && blocks.some((b: any) => b?.is_error)) return null
  const headers = new Map<string, string>()
  const questions = e.toolUseResult.questions
  if (Array.isArray(questions)) {
    for (const q of questions) if (typeof q?.question === 'string' && typeof q.header === 'string') headers.set(q.question, q.header)
  }
  const lines: string[] = []
  for (const [question, value] of Object.entries(answers)) {
    const answer = (Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : '').trim()
    if (!answer || answer.startsWith(UNANSWERED)) continue
    lines.push(`${headers.get(question) ?? question}: ${answer}`)
  }
  return lines.length ? lines.join('\n') : null
}

/**
 * Decide what an entry means for Discord. Only what the owner typed (prompts, messages sent mid-turn,
 * dialog answers) and turn-ending assistant text count. Peer messages, subagent hand-backs, tool results,
 * task notifications, meta entries, headless turns (no origin) and anything starting with the Discord or
 * claude-discord prefix are never posted.
 */
export function classify(e: Entry): Item | null {
  if (typeof e?.uuid !== 'string') return null
  const ts = typeof e.timestamp === 'string' ? e.timestamp : ''
  if (e.type === 'user' || e.type === 'attachment') {
    const text = e.type === 'attachment' ? queuedPromptText(e) : (promptText(e) ?? answersText(e))
    if (!text || text.startsWith(DISCORD_PREFIX) || text.startsWith(TOOL_PREFIX)) return null
    return { uuid: e.uuid, kind: 'prompt', text, ts }
  }
  if (e.type === 'assistant') {
    const m = e.message
    if (m?.stop_reason !== 'end_turn' || !Array.isArray(m.content)) return null
    const text = m.content
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('\n')
      .trim()
    if (!text) return null
    return { uuid: e.uuid, kind: 'reply', text, ts }
  }
  return null
}

export function parseLines(text: string): Entry[] {
  const out: Entry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {}
  }
  return out
}

export function readEntries(path: string): Entry[] {
  return parseLines(readFileSync(path, 'utf8'))
}

/**
 * Items in a transcript, oldest first, deduped by uuid. With `until`, stop after that uuid.
 * File order is the order Claude processed entries: a message typed while a question dialog was open
 * is written before the dialog's answer. Items are ordered by when they happened.
 */
export function history(entries: Entry[], until?: string | null): Item[] {
  const seen = new Set<string>()
  const out: Item[] = []
  for (const e of entries) {
    const item = classify(e)
    if (item && !seen.has(item.uuid)) {
      seen.add(item.uuid)
      out.push(item)
    }
    if (until && e.uuid === until) break
  }
  if (out.every((i) => i.ts)) out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
  return out
}

/** Uuid of the last entry that has one. */
export function lastUuid(entries: Entry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) if (typeof entries[i].uuid === 'string') return entries[i].uuid
  return null
}

/**
 * What a "worktree-state" entry of this session says about its git worktree: the worktree's path, null
 * when the entry has no worktree (the session left it), undefined for any other entry or another
 * session's entry.
 */
export function worktreeFromEntry(e: Entry, sessionId: string): string | null | undefined {
  if (e?.type !== 'worktree-state' || !('worktreeSession' in e)) return undefined
  const w = e.worktreeSession
  const owner = (w && typeof w === 'object' && typeof w.sessionId === 'string' ? w.sessionId : null) ?? e.sessionId
  if (owner !== sessionId) return undefined
  if (w === null) return null
  return typeof w?.worktreePath === 'string' && w.worktreePath ? w.worktreePath : undefined
}

/** The worktree a session's latest worktree-state entry names: a path, null when it left, undefined when none says. */
export function latestWorktree(entries: Entry[], sessionId: string): string | null | undefined {
  let found: string | null | undefined
  for (const e of entries) {
    const w = worktreeFromEntry(e, sessionId)
    if (w !== undefined) found = w
  }
  return found
}

/** Title and cwd from a transcript: the latest custom or AI title, else the last prompt. */
export function transcriptInfo(entries: Entry[]): { title?: string; cwd?: string } {
  let title: string | undefined
  let fallback: string | undefined
  let cwd: string | undefined
  for (const e of entries) {
    if (e.type === 'custom-title' && typeof e.customTitle === 'string') title = e.customTitle
    else if (e.type === 'ai-title' && typeof e.aiTitle === 'string' && !title) title = e.aiTitle
    else if (e.type === 'last-prompt' && typeof e.lastPrompt === 'string') fallback = e.lastPrompt
    if (typeof e.cwd === 'string') cwd = e.cwd
  }
  const t = title ?? fallback
  return { title: t ? t.replace(/\s+/g, ' ').slice(0, 80) : undefined, cwd }
}

/** Read the last `bytes` of a file and parse whole lines from it. */
export function readTail(path: string, bytes = 256 * 1024): Entry[] {
  const size = statSync(path).size
  const start = Math.max(0, size - bytes)
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    let text = buf.toString('utf8')
    if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    return parseLines(text)
  } finally {
    closeSync(fd)
  }
}

export type TailerOpts = {
  /** Resume after this uuid. With no cursor, or one that is not in the file, start at the end. */
  cursor?: string | null
  /** Return everything written after this byte offset; the cursor is not used. */
  startOffset?: number
  /** Read from the start, skipping these uuids (a fork's copy of its parent's history). */
  ignore?: Set<string>
}

/** Follows a transcript. `poll()` returns entries appended since the last call, deduped by uuid. */
export class Tailer {
  private offset = 0
  private buf = ''
  private started = false
  private seen = new Set<string>()
  private cursor: string | null

  constructor(
    readonly path: string,
    opts: TailerOpts = {},
  ) {
    this.cursor = opts.cursor ?? null
    if (opts.startOffset !== undefined) {
      this.offset = opts.startOffset
      this.started = true
    }
    if (opts.ignore) {
      this.seen = new Set(opts.ignore)
      this.started = true
    }
  }

  /** Uuids of every entry read so far, so a tailer on a moved copy of the file can skip them. */
  get seenUuids(): Set<string> {
    return new Set(this.seen)
  }

  /** Byte offset reached so far. */
  get position(): number {
    return this.offset
  }

  poll(): Entry[] {
    let size: number
    try {
      size = statSync(this.path).size
    } catch {
      return []
    }
    if (size < this.offset) {
      this.offset = 0
      this.buf = ''
    }
    if (size === this.offset) {
      // An empty file has nothing to skip: everything written later is new.
      this.started = true
      return []
    }
    const fd = openSync(this.path, 'r')
    let chunk: string
    try {
      const b = Buffer.alloc(size - this.offset)
      readSync(fd, b, 0, b.length, this.offset)
      chunk = b.toString('utf8')
    } finally {
      closeSync(fd)
    }
    this.offset = size
    this.buf += chunk
    const cut = this.buf.lastIndexOf('\n')
    if (cut < 0) return []
    const entries = parseLines(this.buf.slice(0, cut))
    this.buf = this.buf.slice(cut + 1)

    if (!this.started) {
      this.started = true
      const i = this.cursor ? entries.findIndex((e) => e.uuid === this.cursor) : -1
      for (const e of entries) if (typeof e.uuid === 'string') this.seen.add(e.uuid)
      if (i < 0) return []
      return entries.slice(i + 1)
    }

    const out: Entry[] = []
    for (const e of entries) {
      if (typeof e.uuid === 'string') {
        if (this.seen.has(e.uuid)) continue
        this.seen.add(e.uuid)
      }
      out.push(e)
    }
    return out
  }
}

/** True when the entries show a peer message with this msg_id was queued or delivered. */
export function sawDelivery(entries: Entry[], msgId: string, text: string): boolean {
  return entries.some(
    (e) =>
      (e.type === 'user' && e.origin?.kind === 'peer' && e.origin?.msg_id === msgId) ||
      (e.type === 'queue-operation' && e.operation === 'enqueue' && e.content === text),
  )
}

/**
 * Whether the inbox queue dropped this text without giving it a turn of its own. Claude Code does
 * that when a message arrives during a turn and is shown to the running turn at a tool boundary
 * ("queue-operation" "remove", reason "absorbed_mid_turn").
 */
export function sawFold(entries: Entry[], text: string): boolean {
  return entries.some((e) => e.type === 'queue-operation' && e.operation === 'remove' && e.content === text)
}

/** Model of the latest assistant entry, e.g. "claude-haiku-5-5", or null. */
export function latestModel(entries: Entry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    const m = e.type === 'assistant' ? e.message?.model : null
    if (typeof m === 'string' && m && !m.startsWith('<')) return m
  }
  return null
}
