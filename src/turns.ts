import { basename } from 'path'
import { DISCORD_PREFIX, TOOL_PREFIX, type Entry } from './transcript'

/** How a transcript entry starts or ends a turn. */
export type TurnSignal =
  | { start: 'local' }
  | { start: 'peer'; msgId: string }
  | { start: 'headless' }
  /** A turn the session starts by itself: a background task finished, or a subagent handed back its report. */
  | { start: 'other' }
  | { end: true }
  | null

/**
 * Turn boundaries in a transcript.
 * Start: a prompt typed by the owner, a peer message (carries our msg_id), a peer message
 * without one (a background subagent's report, or another session's message), or the user entry of a turn
 * the bridge started without the inbox, text starting with a claude-discord prefix. A headless
 * `claude -p` turn writes it with no origin; a background session started with the message as its
 * prompt writes it with origin "human".
 * End: the `system` entry `turn_duration` (written after every interactive turn) or
 * `stop_hook_summary` (written after every turn, headless ones included). The bridge also ends a
 * turn when the next one starts and when the session goes idle or exits without either entry.
 */
export function turnSignal(e: Entry): TurnSignal {
  if (e.type === 'system' && (e.subtype === 'turn_duration' || e.subtype === 'stop_hook_summary')) return { end: true }
  if (e.type !== 'user') return null
  const content = e.message?.content
  if (Array.isArray(content) && content.some((b: any) => b?.type === 'tool_result')) return null
  if (e.origin?.kind === 'peer' && typeof e.origin.msg_id === 'string') return { start: 'peer', msgId: e.origin.msg_id }
  if (e.origin?.kind === 'peer') return { start: 'other' }
  if (e.origin?.kind === 'task-notification') return { start: 'other' }
  if (e.isMeta || (e.origin && e.origin.kind !== 'human')) return null
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: any) => b?.text ?? '').join('') : ''
  if (text.startsWith(DISCORD_PREFIX) || text.startsWith(TOOL_PREFIX)) return { start: 'headless' }
  return e.origin ? { start: 'local' } : null
}

const FILE_ACTIONS: Record<string, string> = {
  Read: 'reading',
  Edit: 'editing',
  MultiEdit: 'editing',
  Write: 'writing',
  NotebookEdit: 'editing',
}

const OTHER_ACTIONS: Record<string, string> = {
  Bash: 'running a command',
  Grep: 'searching',
  Glob: 'searching',
  WebFetch: 'reading a web page',
  WebSearch: 'searching the web',
  Task: 'running a subagent',
  Agent: 'running a subagent',
  TodoWrite: 'updating its task list',
}

/**
 * A plain note of what a tool call is doing. File tools name the file's base name only; everything
 * else gets a generic phrase. Never includes commands, inputs, paths or results.
 */
export function activityOf(tool: { name?: unknown; input?: any }): string {
  const name = typeof tool.name === 'string' ? tool.name : ''
  const action = FILE_ACTIONS[name]
  if (action) {
    const path = tool.input?.file_path ?? tool.input?.notebook_path
    const file = typeof path === 'string' ? basename(path).replace(/[`*_~|\r\n<>@#]/g, '').slice(0, 60) : ''
    return file ? `${action} ${file}` : `${action} a file`
  }
  return OTHER_ACTIONS[name] ?? 'using a tool'
}

/** Text Claude wrote before a tool call, trimmed to two lines of at most 300 characters. */
export function interimText(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  let out = lines.slice(0, 2).join('\n')
  if (out.length > 300) out = out.slice(0, 297).trimEnd() + '…'
  else if (lines.length > 2) out += ' …'
  return out
}

const SEC = 1000
const MIN = 60 * SEC

/** First progress message after this long. */
export const PROGRESS_FIRST_MS = 30 * SEC

/**
 * When the next progress update is due, as time since the turn started, given how long it has run.
 * The first message at 30 seconds; then every minute until 10 minutes; every 4 minutes until 90
 * minutes; every 30 minutes after that.
 */
export function nextProgressAt(elapsedMs: number): number {
  if (elapsedMs < PROGRESS_FIRST_MS) return PROGRESS_FIRST_MS
  if (elapsedMs < 10 * MIN) return (Math.floor(elapsedMs / MIN) + 1) * MIN
  if (elapsedMs < 90 * MIN) return 10 * MIN + (Math.floor((elapsedMs - 10 * MIN) / (4 * MIN)) + 1) * 4 * MIN
  return 90 * MIN + (Math.floor((elapsedMs - 90 * MIN) / (30 * MIN)) + 1) * 30 * MIN
}

/** "45s", "3m 05s", "1h 12m". */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / SEC))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** The progress message for a running turn. */
export function progressText(o: { elapsedMs: number; interim?: string; activity?: string }): string {
  const lines = [`⏳ Working for ${formatElapsed(o.elapsedMs)}`]
  if (o.interim) lines.push(o.interim.split('\n').map((l) => `> ${l}`).join('\n'))
  if (o.activity) lines.push(`Now: ${o.activity}`)
  return lines.join('\n')
}

/** What the progress message becomes when a turn ends without a reply. */
export function noReplyText(elapsedMs: number): string {
  return `This turn ended after ${formatElapsed(elapsedMs)} without a reply.`
}
