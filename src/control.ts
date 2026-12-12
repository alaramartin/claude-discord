import { EFFORTS, type Effort, type PermissionMode, type SessionRecord, projectOf } from './registry'
import { HOST_LABEL, type Host } from './inbox'

/** Commands the server handles itself. None of them reach Claude. */
export type ControlCommand =
  | { kind: 'cutoff' }
  | { kind: 'reconnect' }
  | { kind: 'mode'; mode: PermissionMode }
  | { kind: 'mode-bypass' }
  | { kind: 'mode-invalid'; raw: string }
  | { kind: 'model'; model: string }
  | { kind: 'model-missing' }
  | { kind: 'effort'; effort: Effort }
  | { kind: 'effort-invalid'; raw: string }
  | { kind: 'status' }
  | { kind: 'close'; name?: string }
  /** Mark a task done and close its thread; the text after /done is a note. */
  | { kind: 'done'; note?: string }
  /** Everything after /rename; what it means depends on where it was sent. */
  | { kind: 'rename'; arg: string }
  /** Move the chat's work to a cloud run, or bring it back. */
  | { kind: 'cloud' }
  | { kind: 'local' }

const MODE_WORDS: Record<string, PermissionMode> = {
  auto: 'auto',
  edits: 'acceptEdits',
  acceptedits: 'acceptEdits',
  ask: 'manual',
  manual: 'manual',
  plan: 'plan',
}

const BYPASS_WORDS = new Set(['bypass', 'bypasspermissions'])

/** Map a mode word used in Discord or the CLI (auto, edits, ask, plan or the stored names) to a stored mode. */
export function parseModeWord(word: string): PermissionMode | 'bypass' | null {
  const w = word.trim().toLowerCase()
  if (BYPASS_WORDS.has(w)) return 'bypass'
  return MODE_WORDS[w] ?? null
}

const CUTOFF_RE = /^[/!]?\s*cut\s+off\s+from\s+claude[\s.!?]*$/i
const RECONNECT_RE = /^(?:[/!]?\s*reconnect\s+to\s+claude[\s.!?]*|[/!]reconnect)$/i
const CLOSE_RE = /^(?:[/!]?\s*close\s+this\s+thread|close\s+(?:the\s+)?thread)[\s.!?]*$/i
const DONE_RE = /^mark\s+(?:this|it|as)\s+(?:done|successful)[\s.!?]*$/i

/** Parse a whole message. Returns null for ordinary chat. */
export function parseControl(content: string): ControlCommand | null {
  const text = content.trim()
  if (CUTOFF_RE.test(text)) return { kind: 'cutoff' }
  if (RECONNECT_RE.test(text)) return { kind: 'reconnect' }
  if (CLOSE_RE.test(text)) return { kind: 'close' }
  if (DONE_RE.test(text)) return { kind: 'done' }

  const m = /^[/!](mode|model|effort|status|close|done|rename|cloud|local)(?:\s+([\s\S]*))?$/i.exec(text)
  if (!m) return null
  const cmd = m[1].toLowerCase()
  const arg = (m[2] ?? '').trim()

  switch (cmd) {
    case 'status':
      return arg ? null : { kind: 'status' }
    case 'close':
      return arg ? { kind: 'close', name: arg } : { kind: 'close' }
    case 'done':
      return arg ? { kind: 'done', note: arg } : { kind: 'done' }
    case 'rename':
      return { kind: 'rename', arg }
    case 'cloud':
    case 'local':
      return arg ? null : { kind: cmd }
    case 'mode': {
      const mode = parseModeWord(arg)
      if (mode === 'bypass') return { kind: 'mode-bypass' }
      return mode ? { kind: 'mode', mode } : { kind: 'mode-invalid', raw: arg }
    }
    case 'model':
      return arg && !/\s/.test(arg) ? { kind: 'model', model: arg } : { kind: 'model-missing' }
    case 'effort': {
      const e = arg.toLowerCase() as Effort
      return EFFORTS.includes(e) ? { kind: 'effort', effort: e } : { kind: 'effort-invalid', raw: arg }
    }
  }
  return null
}

/** Owner-only commands. A non-owner sending one gets a refusal and nothing reaches Claude. */
export function isOwnerOnly(cmd: ControlCommand): boolean {
  return cmd.kind !== 'status'
}

export type ControlPlan = {
  /** Text to post in the chat the command came from. */
  reply?: string
  /** Pause this project and every thread under it. */
  pauseProject?: string
  /** Fields to write to a session record. An undefined value clears the field. */
  patch?: { name: string; set: Partial<Pick<SessionRecord, 'model' | 'effort' | 'permissionMode'>> }
  /** Unpause this project and every thread under it. */
  resumeProject?: string
  /** Background session to relaunch with the new settings after the reply is posted. */
  restart?: string
}

export const NOT_OWNER = 'Only the server owner can do that.'
export const BYPASS_REFUSED = 'Bypass mode is only available from the owner\'s computer.'
export const CUT_OFF_CONFIRMATION =
  'Cut off. Claude will not see anything from this channel or its threads, and nothing more from Claude will be posted here. To turn it back on, the owner can send "reconnect to claude" here, or run claude-discord channel on on their computer.'
export const RECONNECTED =
  'Reconnected. Claude sees this channel and its threads again. Nothing from the time it was cut off is delivered or posted.'
export const ALREADY_CONNECTED = 'This channel is already connected to Claude.'

const MODE_LABEL: Record<PermissionMode, string> = {
  auto: 'auto',
  acceptEdits: 'accept edits',
  manual: 'ask before acting',
  plan: 'plan',
}

export function describeMode(mode: PermissionMode): string {
  return MODE_LABEL[mode]
}

/** Whether a saved model name (an alias like "haiku" or a full id) names this model id. */
export function sameModel(saved: string, id: string): boolean {
  const a = saved.toLowerCase()
  const b = id.toLowerCase()
  return a === b || b.includes(a)
}

/** The model a session uses: its latest reply's model when that differs from the saved setting. */
export function modelLine(saved: string | undefined, liveModel?: string | null): string {
  if (!liveModel || (saved && sameModel(saved, liveModel))) return saved ?? liveModel ?? 'default'
  return `${liveModel} (saved setting: ${saved ?? 'default'})`
}

/** What follows a saved settings change, by where the session runs. */
function afterChange(host: Host): { note: string; restart: boolean } {
  switch (host) {
    case 'background':
      return { note: 'Restarting the session with the same conversation; give it a few seconds.', restart: true }
    case 'none':
      return { note: 'It applies from the next message.', restart: false }
    case 'desktop':
    case 'terminal':
      return {
        note: `Saved. It applies whenever the bridge runs this session itself. Right now the session is open in ${HOST_LABEL[host]} on the owner's computer, so it has to be switched there too.`,
        restart: false,
      }
  }
}

/**
 * Decide what a control command does. `session` is the session that owns the chat it was sent in;
 * `host` is where that session runs right now.
 */
export function planControl(
  cmd: ControlCommand,
  ctx: {
    isOwner: boolean
    session: SessionRecord
    host: Host
    /** The session or its project is cut off. */
    paused?: boolean
    /** Model of the session's latest reply, for a running session. */
    liveModel?: string | null
  },
): ControlPlan {
  const { isOwner, session, host } = ctx
  const change = (set: NonNullable<ControlPlan['patch']>['set'], what: string): ControlPlan => {
    const { note, restart } = afterChange(host)
    return {
      patch: { name: session.name, set },
      reply: `${what} ${note}`,
      ...(restart ? { restart: session.name } : {}),
    }
  }
  if (cmd.kind === 'cutoff' && !isOwner) return {}
  if (isOwnerOnly(cmd) && !isOwner) return { reply: NOT_OWNER }

  switch (cmd.kind) {
    case 'cutoff':
      return { pauseProject: projectOf(session), reply: CUT_OFF_CONFIRMATION }
    case 'reconnect':
      return ctx.paused ? { resumeProject: projectOf(session), reply: RECONNECTED } : { reply: ALREADY_CONNECTED }
    case 'status': {
      const lines = [
        `Session: ${session.name}${session.kind === 'thread' ? ` (branch of ${session.parent})` : ''}`,
        `Model: ${modelLine(session.model, ctx.liveModel)}`,
        `Effort: ${session.effort ?? 'default'}`,
        `Permission mode: ${describeMode(session.permissionMode)}`,
        `Paused: ${session.paused ? 'yes' : 'no'}`,
        `Running: ${host === 'none' ? 'not running (each message runs one turn)' : `in ${HOST_LABEL[host]}`}`,
      ]
      return { reply: lines.join('\n') }
    }
    case 'close':
    case 'done':
    case 'rename':
    case 'cloud':
    case 'local':
      // The bridge handles these itself (closeCommand, doneCommand, renameCommand and the cloud module).
      return {}
    case 'mode-bypass':
      return { reply: BYPASS_REFUSED }
    case 'mode-invalid':
      return { reply: 'Usage: /mode auto|edits|ask|plan' }
    case 'model-missing':
      return { reply: 'Usage: /model <name>, for example /model opus' }
    case 'effort-invalid':
      return { reply: `Usage: /effort ${EFFORTS.join('|')}` }
    case 'mode':
      if (cmd.mode === session.permissionMode) return { reply: `Already in ${describeMode(cmd.mode)} mode.` }
      return change(
        { permissionMode: cmd.mode },
        `Permission mode for ${session.name}: ${describeMode(session.permissionMode)} to ${describeMode(cmd.mode)}.`,
      )
    case 'model':
      if (cmd.model === session.model) return { reply: `Already using ${cmd.model}.` }
      return change({ model: cmd.model }, `Model for ${session.name}: ${cmd.model}.`)
    case 'effort':
      if (cmd.effort === session.effort) return { reply: `Effort is already ${cmd.effort}.` }
      return change({ effort: cmd.effort }, `Effort for ${session.name}: ${cmd.effort}.`)
  }
}
