import { EFFORTS, type Effort, type PermissionMode, type SessionRecord, projectOf } from './registry'

/** Commands the server handles itself. None of them reach Claude. */
export type ControlCommand =
  | { kind: 'cutoff' }
  | { kind: 'mode'; mode: PermissionMode }
  | { kind: 'mode-bypass' }
  | { kind: 'mode-invalid'; raw: string }
  | { kind: 'model'; model: string }
  | { kind: 'model-missing' }
  | { kind: 'effort'; effort: Effort }
  | { kind: 'effort-invalid'; raw: string }
  | { kind: 'status' }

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

/** Parse a whole message. Returns null for ordinary chat. */
export function parseControl(content: string): ControlCommand | null {
  const text = content.trim()
  if (CUTOFF_RE.test(text)) return { kind: 'cutoff' }

  const m = /^[/!](mode|model|effort|status)(?:\s+([\s\S]*))?$/i.exec(text)
  if (!m) return null
  const cmd = m[1].toLowerCase()
  const arg = (m[2] ?? '').trim()

  switch (cmd) {
    case 'status':
      return arg ? null : { kind: 'status' }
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
  /** Session to restart after the reply is posted. */
  restart?: string
}

export const NOT_OWNER = 'Only the server owner can do that.'
export const BYPASS_REFUSED = 'Bypass mode is only available from the owner\'s computer.'
export const CUT_OFF_CONFIRMATION =
  'Cut off. Claude will not see anything from this channel or its threads. Only the owner can turn it back on, from their own computer.'

const MODE_LABEL: Record<PermissionMode, string> = {
  auto: 'auto',
  acceptEdits: 'accept edits',
  manual: 'ask before acting',
  plan: 'plan',
}

export function describeMode(mode: PermissionMode): string {
  return MODE_LABEL[mode]
}

const RESTARTING = 'The session restarts with the same conversation; give it a few seconds.'

/** Decide what a control command does. `session` is the session that owns the chat it was sent in. */
export function planControl(cmd: ControlCommand, ctx: { isOwner: boolean; session: SessionRecord }): ControlPlan {
  const { isOwner, session } = ctx
  if (cmd.kind === 'cutoff' && !isOwner) return {}
  if (isOwnerOnly(cmd) && !isOwner) return { reply: NOT_OWNER }

  switch (cmd.kind) {
    case 'cutoff':
      return { pauseProject: projectOf(session), reply: CUT_OFF_CONFIRMATION }
    case 'status': {
      const lines = [
        `Session: ${session.name}${session.kind === 'thread' ? ` (branch of ${session.parent})` : ''}`,
        `Model: ${session.model ?? 'default'}`,
        `Effort: ${session.effort ?? 'default'}`,
        `Permission mode: ${describeMode(session.permissionMode)}`,
      ]
      return { reply: lines.join('\n') }
    }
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
      return {
        patch: { name: session.name, set: { permissionMode: cmd.mode } },
        reply: `Switching ${session.name} from ${describeMode(session.permissionMode)} to ${describeMode(cmd.mode)} mode. ${RESTARTING}`,
        restart: session.name,
      }
    case 'model':
      if (cmd.model === session.model) return { reply: `Already using ${cmd.model}.` }
      return {
        patch: { name: session.name, set: { model: cmd.model } },
        reply: `Switching ${session.name} to model ${cmd.model}. ${RESTARTING}`,
        restart: session.name,
      }
    case 'effort':
      if (cmd.effort === session.effort) return { reply: `Effort is already ${cmd.effort}.` }
      return {
        patch: { name: session.name, set: { effort: cmd.effort } },
        reply: `Switching ${session.name} to ${cmd.effort} effort. ${RESTARTING}`,
        restart: session.name,
      }
  }
}

/**
 * Reply to a permission prompt: "yes abcde" / "no abcde" (y/n accepted).
 * Request ids are 5 lowercase letters a-z without 'l'.
 */
const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

export function parsePermissionReply(content: string): { requestId: string; behavior: 'allow' | 'deny' } | null {
  const m = PERMISSION_REPLY_RE.exec(content)
  if (!m) return null
  return { requestId: m[2].toLowerCase(), behavior: m[1].toLowerCase().startsWith('y') ? 'allow' : 'deny' }
}
