import { readdirSync, readFileSync } from 'fs'
import { connect } from 'net'
import { join } from 'path'
import { randomUUID } from 'crypto'

/** Where a live session runs. 'none' means no live process. */
export type Host = 'desktop' | 'terminal' | 'background' | 'none'

/** A running Claude Code process, from ~/.claude/sessions/<pid>.json. */
export type LiveSession = {
  pid: number
  sessionId: string
  hostSessionId?: string
  cwd?: string
  name?: string
  kind?: string
  entrypoint?: string
  /** "idle", "busy", "shell", or "waiting" while a permission prompt is open. */
  status?: string
  /** What a waiting session waits for, e.g. "permission prompt". */
  waitingFor?: string
  /** When `status` last changed, ms. */
  statusUpdatedAt?: number
  jobId?: string
  messagingSocketPath?: string
}

export const HOST_LABEL: Record<Host, string> = {
  desktop: 'the Claude desktop app',
  terminal: 'a terminal',
  background: 'the background',
  none: 'not running',
}

export function hostOf(s: LiveSession | null): Host {
  if (!s) return 'none'
  if (s.kind === 'bg' || s.kind === 'background' || s.jobId) return 'background'
  if (s.entrypoint === 'claude-desktop') return 'desktop'
  return 'terminal'
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Every live session whose process still exists. */
export function liveSessions(claudeHome: string, isAlive: (pid: number) => boolean = alive): LiveSession[] {
  const dir = join(claudeHome, 'sessions')
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  const out: LiveSession[] = []
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    try {
      const d = JSON.parse(readFileSync(join(dir, f), 'utf8')) as LiveSession
      if (typeof d.pid === 'number' && typeof d.sessionId === 'string' && isAlive(d.pid)) out.push(d)
    } catch {}
  }
  return out
}

export function findLive(claudeHome: string, sessionId: string, isAlive?: (pid: number) => boolean): LiveSession | null {
  return liveSessions(claudeHome, isAlive).find((s) => s.sessionId === sessionId || s.hostSessionId === sessionId) ?? null
}

/** The line written to a session's inbox socket. */
export function inboxFrame(text: string, msgId: string = randomUUID()): { frame: string; msgId: string } {
  const frame = { type: 'user', msgV: 1, msg_id: msgId, from: 'claude-discord', message: { role: 'user', content: text } }
  return { frame: JSON.stringify(frame) + '\n', msgId }
}

/** Write one message to an inbox socket. The socket never answers; delivery shows up in the transcript. */
export function inject(socketPath: string, text: string, msgId?: string): Promise<string> {
  const { frame, msgId: id } = inboxFrame(text, msgId)
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath)
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error('timed out writing to the session inbox'))
    }, 5000)
    sock.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    sock.on('connect', () => {
      sock.end(frame, () => {
        clearTimeout(timer)
        resolve(id)
      })
    })
  })
}
