/**
 * What people on Discord see while Claude works: a status square on each message they send, and one
 * progress message per long turn. Everything here is best effort: Discord calls run off the delivery
 * queue, and a failed call is logged and ignored.
 */
import type { Attachment } from './attachments'
import type { ChatPort } from './bridge'
import type { Inflight, Registry } from './registry'
import { sawFold, type Entry } from './transcript'
import { activityOf, interimText, nextProgressAt, noReplyText, PROGRESS_FIRST_MS, progressText, turnSignal } from './turns'

export const SQUARE = {
  /** Received and waiting: held until the session is free, or not picked up yet. */
  waiting: '🟨',
  /** Claude is working on it. */
  working: '🟦',
  done: '🟩',
  failed: '🟥',
} as const

export type Square = (typeof SQUARE)[keyof typeof SQUARE]
export type MessageRef = { chatId: string; messageId: string }
export type Stage = NonNullable<Inflight['stage']>

type Mark = MessageRef & { session: string; emoji: Square | null; stage: Stage; text?: string; msgId?: string; attachments?: Attachment[]; chain: Promise<void> }

type Turn = {
  /** When the turn started, ms. */
  start: number
  /** The Discord message this turn answers, when it came from Discord. */
  ref?: MessageRef
  /** The inbox msg_id that started it. */
  msgId?: string
  /** Uuid of the entry that started it. */
  startUuid?: string
  /** Chat the turn answers in, where the progress message goes. */
  chatId: string
  replied: boolean
  /** Set while a turn the session started by itself has no assistant entry yet. */
  selfStarting?: boolean
  interim?: string
  activity?: string
  lastEntryAt: number
  nextAt: number
  /** Resolves to the progress message's id once posted. */
  progress?: Promise<string | null>
  progressText?: string
}

export type ActivityDeps = {
  chat: ChatPort
  registry: Registry
  log: (line: string) => void
  now: () => number
  /** Called when a session's turn ends, however that was noticed. */
  onTurnEnd?: (session: string) => void
}

const FINAL = new Set<Square | null>([SQUARE.done, SQUARE.failed, null])

/**
 * A message left by a previous bridge process, and what the new one does with it:
 * - 'again': it never reached the session, so it is delivered again.
 * - 'resend': it was shown to a running turn without its own turn; it goes again with a note.
 * - 'follow': it was handed over but its turn has not started yet (waiting in the inbox queue, or a
 *   process that has not written its prompt). The bridge waits for it and never hands it over again.
 */
export type Leftover = {
  ref: MessageRef
  text: string
  how: 'again' | 'resend' | 'follow'
  /** For 'again': attachments the previous process had not finished downloading. */
  attachments?: Attachment[]
  /** For 'follow': the inbox msg_id it went under, when it went through the inbox. */
  msgId?: string
  /** For 'follow': transcript entries after its hand-over, as read by the settle. */
  after?: Entry[]
}

const timeOf = (e: Entry, fallback: number) =>
  typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)) ? Date.parse(e.timestamp) : fallback

export function createActivity(deps: ActivityDeps) {
  const { chat, registry, log, now } = deps
  const marks = new Map<string, Mark>()
  const peers = new Map<string, { session: string; ref: MessageRef }>()
  /** Prompts handed to a process by a previous bridge whose turn has not started yet, by message id. */
  const prompts = new Map<string, { session: string; ref: MessageRef; text: string }>()
  const turns = new Map<string, Turn>()
  const ops = new Set<Promise<unknown>>()

  const fail = (what: string) => (err: unknown) => log(`${what}: ${err instanceof Error ? err.message : err}`)
  function track<T>(p: Promise<T>): Promise<T> {
    ops.add(p)
    void p.finally(() => ops.delete(p))
    return p
  }

  function persist(session: string): void {
    const list: Inflight[] = []
    for (const m of marks.values()) {
      if (m.session !== session || !m.emoji) continue
      list.push({ chatId: m.chatId, messageId: m.messageId, emoji: m.emoji, stage: m.stage, ...(m.text ? { text: m.text } : {}), ...(m.msgId ? { msgId: m.msgId } : {}), ...(m.attachments?.length ? { attachments: m.attachments } : {}) })
    }
    try {
      registry.setInflight(session, list)
    } catch (err) {
      fail(`${session}: saving reactions`)(err)
    }
  }

  /**
   * Show one square on a message, replacing the bot's previous one (null removes it), and record how
   * far the message has got.
   */
  function mark(session: string, ref: MessageRef, emoji: Square | null, at: { stage?: Stage; text?: string; msgId?: string; attachments?: Attachment[] } = {}): void {
    let m = marks.get(ref.messageId)
    if (!m) {
      m = { ...ref, session, emoji: null, stage: 'held', chain: Promise.resolve() }
      marks.set(ref.messageId, m)
    }
    if (at.stage) m.stage = at.stage
    if (at.text !== undefined) m.text = at.text
    if (at.msgId !== undefined) m.msgId = at.msgId
    if (at.attachments !== undefined) m.attachments = at.attachments
    const prev = m.emoji
    if (prev !== emoji) {
      m.emoji = emoji
      // Add the new square before removing the old one, so the message is never left without one.
      m.chain = track(
        m.chain.then(async () => {
          if (emoji) await chat.react(ref.chatId, ref.messageId, emoji).catch(fail(`reaction ${emoji} on ${ref.messageId}`))
          if (prev) await chat.unreact(ref.chatId, ref.messageId, prev).catch(fail(`removing ${prev} from ${ref.messageId}`))
        }),
      )
    }
    if (FINAL.has(emoji)) marks.delete(ref.messageId)
    persist(session)
  }

  /** A message held for a session until it is free. `attachments` are those still being downloaded. */
  function hold(session: string, ref: MessageRef, text: string, attachments: Attachment[] = []): void {
    mark(session, ref, SQUARE.waiting, { stage: 'held', text, attachments })
  }

  /** Stop following a message without any Discord call: it was deleted there. */
  function drop(session: string, ref: MessageRef): void {
    marks.delete(ref.messageId)
    persist(session)
  }

  /** A message going into a live session's inbox under this msg_id; its own turn start turns it blue. */
  function expectPeer(msgId: string, session: string, ref: MessageRef): void {
    peers.set(msgId, { session, ref })
    mark(session, ref, SQUARE.waiting, { stage: 'sent', msgId })
  }

  /** The message was not given its own turn (folded into another, or never picked up). */
  function forgetPeer(msgId: string, session: string, ref: MessageRef): void {
    peers.delete(msgId)
    mark(session, ref, SQUARE.waiting, { stage: 'held', msgId: '' })
  }

  function beginTurn(session: string, chatId: string, at: number, ref?: MessageRef, msgId?: string, startUuid?: string): void {
    endTurn(session)
    const t = now()
    turns.set(session, { start: Math.min(at, t), chatId, ref, msgId, startUuid, replied: false, lastEntryAt: t, nextAt: PROGRESS_FIRST_MS })
    if (ref) mark(session, ref, SQUARE.working, { stage: 'working' })
  }

  /**
   * The turn for an inbox message has started (seen by the delivery that sent it). The same start
   * entry seen again by the transcript poll is not a new turn.
   */
  function peerStarted(session: string, msgId: string, chatId: string, at: number): void {
    if (turns.get(session)?.msgId === msgId) return
    const peer = peers.get(msgId)
    peers.delete(msgId)
    beginTurn(session, chatId, at, peer?.ref, msgId)
  }

  /** End a session's current turn: settle its square, and drop or update its progress message. */
  function endTurn(session: string): void {
    const turn = turns.get(session)
    if (!turn) return
    turns.delete(session)
    if (turn.ref) mark(session, turn.ref, SQUARE.done)
    try {
      deps.onTurnEnd?.(session)
    } catch (err) {
      fail(`${session}: after turn end`)(err)
    }
    if (turn.progress && !turn.replied) {
      const text = noReplyText(now() - turn.start)
      const p = turn.progress
      track(p.then(async (id) => { if (id) await chat.edit(turn.chatId, id, text) }).catch(fail(`${session}: progress edit`)))
    }
  }

  /**
   * Follow one transcript entry of a session. `chatFor` gives the chat a turn of that origin answers
   * in. Discord calls happen in the background.
   */
  function onEntry(session: string, e: Entry, chatFor: (origin: 'local' | 'discord') => string): void {
    const sig = turnSignal(e)
    const turn = turns.get(session)
    if (turn) turn.lastEntryAt = now()
    if (sig && 'end' in sig) {
      endTurn(session)
      return
    }
    if (sig && 'start' in sig) {
      // The start entry of a turn picked up from a previous bridge, read again by the poll.
      if (turn?.startUuid && turn.startUuid === e.uuid) return
      // Several background results can arrive together and open one turn between them.
      if (sig.start === 'other' && turn?.selfStarting) return
      const at = timeOf(e, now())
      const uuid = typeof e.uuid === 'string' ? e.uuid : undefined
      if (sig.start === 'peer') peerStarted(session, sig.msgId, chatFor('discord'), at)
      else if (sig.start === 'headless') {
        const content = typeof e.message?.content === 'string' ? e.message.content : ''
        const waited = [...prompts].find(([, p]) => p.session === session && p.text === content)
        if (waited) prompts.delete(waited[0])
        beginTurn(session, chatFor('discord'), at, waited?.[1].ref, undefined, uuid)
      } else beginTurn(session, chatFor(sig.start === 'local' ? 'local' : 'discord'), at, undefined, undefined, uuid)
      const begun = turns.get(session)
      if (begun && sig.start === 'other') begun.selfStarting = true
      return
    }
    if (turn && e.type === 'assistant') turn.selfStarting = false
    if (turn && e.type === 'assistant' && e.message?.stop_reason === 'tool_use' && Array.isArray(e.message.content)) {
      for (const b of e.message.content) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) turn.interim = interimText(b.text)
        if (b?.type === 'tool_use') turn.activity = activityOf(b)
      }
    }
  }

  /** The turn's reply has been posted: the progress message goes. */
  function replied(session: string): void {
    const turn = turns.get(session)
    if (!turn || turn.replied) return
    turn.replied = true
    if (turn.progress) {
      const p = turn.progress
      turn.progress = undefined
      track(p.then(async (id) => { if (id) await chat.delete(turn.chatId, id) }).catch(fail(`${session}: progress delete`)))
    }
  }

  /** Post or edit the progress message of a session's running turn when its schedule says so. */
  function tick(session: string, enabled: boolean): void {
    const turn = turns.get(session)
    if (!turn || turn.replied || !enabled) return
    const elapsed = now() - turn.start
    if (elapsed < turn.nextAt) return
    turn.nextAt = nextProgressAt(elapsed)
    const text = progressText({ elapsedMs: elapsed, interim: turn.interim, activity: turn.activity })
    if (text === turn.progressText) return
    turn.progressText = text
    if (!turn.progress) {
      turn.progress = track(chat.send(turn.chatId, text).catch((err) => (fail(`${session}: progress post`)(err), null)))
    } else {
      const p = turn.progress
      track(p.then(async (id) => { if (id) await chat.edit(turn.chatId, id, text) }).catch(fail(`${session}: progress edit`)))
    }
  }

  function current(session: string): { start: number; lastEntryAt: number; chatId: string } | null {
    const t = turns.get(session)
    return t ? { start: t.start, lastEntryAt: t.lastEntryAt, chatId: t.chatId } : null
  }

  /**
   * Finish what a previous bridge process left. A message is delivered again only when the transcript
   * shows it never got to the session (or was shown to a running turn without its own turn):
   * - its own turn ended: green;
   * - its own turn is still running: followed, and green when it ends;
   * - handed over and waiting (in the inbox queue, or for a process to write its prompt): returned to
   *   be followed, never handed over again;
   * - folded into a running turn: returned to go again with a note;
   * - never handed over, or written to the inbox with no trace of it arriving: returned to go again
   *   (red when its text was not kept).
   */
  function settle(session: string, entries: Entry[], chatId: string): Leftover[] {
    // Messages this process already tracks are its own, not leftovers.
    const list = registry.getInflight(session).filter((i) => !marks.has(i.messageId))
    if (list.length === 0) return []
    const out: Leftover[] = []
    for (const i of list) {
      const ref = { chatId: i.chatId, messageId: i.messageId }
      marks.set(i.messageId, { ...ref, session, emoji: i.emoji as Square, stage: i.stage ?? 'held', text: i.text, msgId: i.msgId, attachments: i.attachments, chain: Promise.resolve() })
      const startAt = ownTurnStart(entries, i)
      if (startAt >= 0) {
        const start = entries[startAt]
        if (turnEnded(entries, startAt)) mark(session, ref, SQUARE.done)
        else if (i.msgId) {
          peers.set(i.msgId, { session, ref })
          peerStarted(session, i.msgId, chatId, timeOf(start, now()))
        } else beginTurn(session, chatId, timeOf(start, now()), ref, undefined, typeof start.uuid === 'string' ? start.uuid : undefined)
        continue
      }
      if (!i.text) {
        mark(session, ref, SQUARE.failed)
        continue
      }
      if (i.msgId) {
        // Written to the inbox: Claude Code logs an "enqueue" for it as soon as it arrives.
        let at = -1
        for (let k = entries.length - 1; k >= 0; k--) {
          const e = entries[k]
          if (e.type === 'queue-operation' && e.operation === 'enqueue' && e.content === i.text) {
            at = k
            break
          }
        }
        const after = at >= 0 ? entries.slice(at + 1) : []
        if (at >= 0 && !sawFold(after, i.text)) {
          peers.set(i.msgId, { session, ref })
          out.push({ ref, text: i.text, how: 'follow', msgId: i.msgId, after })
          continue
        }
        mark(session, ref, SQUARE.waiting, { stage: 'held', msgId: '' })
        out.push({ ref, text: i.text, how: at >= 0 ? 'resend' : 'again' })
        continue
      }
      if (i.stage === 'working') {
        // Given to a headless or background process as its prompt: wait for the prompt to show up.
        prompts.set(i.messageId, { session, ref, text: i.text })
        out.push({ ref, text: i.text, how: 'follow', after: [] })
        continue
      }
      mark(session, ref, SQUARE.waiting, { stage: 'held', msgId: '' })
      out.push({ ref, text: i.text, how: 'again', ...(i.attachments?.length ? { attachments: i.attachments } : {}) })
    }
    const again = out.filter((l) => l.how !== 'follow').length
    const follow = out.length - again
    log(`${session}: picked up ${list.length} message(s) left by the previous bridge (${again} to deliver again${follow ? `, ${follow} handed over and waited for` : ''})`)
    return out
  }

  /** Whether a message picked up from a previous bridge is still waiting for its turn to start. */
  function awaiting(messageId: string): boolean {
    if (prompts.has(messageId)) return true
    for (const p of peers.values()) if (p.ref.messageId === messageId) return true
    return false
  }

  /** Stop waiting for a picked-up message's turn. */
  function unawait(messageId: string): void {
    prompts.delete(messageId)
    for (const [msgId, p] of peers) if (p.ref.messageId === messageId) peers.delete(msgId)
  }

  /**
   * Drop everything shown for a session that is going away: its turn ends without a note, its progress
   * message is deleted, and the bot's squares come off its messages.
   */
  function forget(session: string): void {
    const turn = turns.get(session)
    turns.delete(session)
    if (turn?.progress) {
      const p = turn.progress
      track(p.then(async (id) => { if (id) await chat.delete(turn.chatId, id) }).catch(fail(`${session}: progress delete`)))
    }
    for (const [msgId, peer] of peers) if (peer.session === session) peers.delete(msgId)
    for (const [id, p] of prompts) if (p.session === session) prompts.delete(id)
    for (const m of [...marks.values()]) if (m.session === session) mark(session, { chatId: m.chatId, messageId: m.messageId }, null)
    persist(session)
  }

  /** Wait for every Discord call started so far. */
  async function flush(): Promise<void> {
    while (ops.size) await Promise.all([...ops])
  }

  return { mark, hold, drop, expectPeer, forgetPeer, peerStarted, beginTurn, endTurn, onEntry, replied, tick, current, settle, awaiting, unawait, forget, flush }
}

/** Index of the entry that started this message's own turn, or -1. */
function ownTurnStart(entries: Entry[], i: Inflight): number {
  return entries.findIndex((e) => {
    const sig = turnSignal(e)
    if (!sig || !('start' in sig)) return false
    if (sig.start === 'peer') return !!i.msgId && sig.msgId === i.msgId
    if (sig.start === 'headless' && i.text) {
      const c = e.message?.content
      return (typeof c === 'string' ? c : '') === i.text
    }
    return false
  })
}

/** Whether the turn starting at `from` has ended: an end entry, or another turn's start, comes after it. */
function turnEnded(entries: Entry[], from: number): boolean {
  for (let k = from + 1; k < entries.length; k++) if (turnSignal(entries[k])) return true
  return false
}

export type Activity = ReturnType<typeof createActivity>
