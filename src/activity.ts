/**
 * What people on Discord see while Claude works: a status square on each message they send, and one
 * progress message per long turn. Everything here is best effort: Discord calls run off the delivery
 * queue, and a failed call is logged and ignored.
 */
import type { ChatPort } from './bridge'
import type { Inflight, Registry } from './registry'
import type { Entry } from './transcript'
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

type Mark = MessageRef & { session: string; emoji: Square | null; stage: Stage; text?: string; msgId?: string; chain: Promise<void> }

type Turn = {
  /** When the turn started, ms. */
  start: number
  /** The Discord message this turn answers, when it came from Discord. */
  ref?: MessageRef
  /** The inbox msg_id that started it. */
  msgId?: string
  /** Chat the turn answers in, where the progress message goes. */
  chatId: string
  replied: boolean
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

const timeOf = (e: Entry, fallback: number) =>
  typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)) ? Date.parse(e.timestamp) : fallback

export function createActivity(deps: ActivityDeps) {
  const { chat, registry, log, now } = deps
  const marks = new Map<string, Mark>()
  const peers = new Map<string, { session: string; ref: MessageRef }>()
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
      list.push({ chatId: m.chatId, messageId: m.messageId, emoji: m.emoji, stage: m.stage, ...(m.text ? { text: m.text } : {}), ...(m.msgId ? { msgId: m.msgId } : {}) })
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
  function mark(session: string, ref: MessageRef, emoji: Square | null, at: { stage?: Stage; text?: string; msgId?: string } = {}): void {
    let m = marks.get(ref.messageId)
    if (!m) {
      m = { ...ref, session, emoji: null, stage: 'held', chain: Promise.resolve() }
      marks.set(ref.messageId, m)
    }
    if (at.stage) m.stage = at.stage
    if (at.text !== undefined) m.text = at.text
    if (at.msgId !== undefined) m.msgId = at.msgId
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

  /** A message held for a session until it is free. */
  function hold(session: string, ref: MessageRef, text: string): void {
    mark(session, ref, SQUARE.waiting, { stage: 'held', text })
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

  function beginTurn(session: string, chatId: string, at: number, ref?: MessageRef, msgId?: string): void {
    endTurn(session)
    const t = now()
    turns.set(session, { start: Math.min(at, t), chatId, ref, msgId, replied: false, lastEntryAt: t, nextAt: PROGRESS_FIRST_MS })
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
      const at = timeOf(e, now())
      if (sig.start === 'peer') peerStarted(session, sig.msgId, chatFor('discord'), at)
      else beginTurn(session, chatFor(sig.start === 'local' ? 'local' : 'discord'), at)
      return
    }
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
   * Finish what a previous bridge process left: a message whose own turn ended turns green; one whose
   * turn is still running stays blue until it ends; one that never got its own turn is returned to be
   * delivered again (red when its text was not kept).
   */
  function settle(session: string, entries: Entry[], chatId: string): { ref: MessageRef; text: string }[] {
    // Messages this process already tracks are its own, not leftovers.
    const list = registry.getInflight(session).filter((i) => !marks.has(i.messageId))
    if (list.length === 0) return []
    const again: { ref: MessageRef; text: string }[] = []
    for (const i of list) {
      const ref = { chatId: i.chatId, messageId: i.messageId }
      marks.set(i.messageId, { ...ref, session, emoji: i.emoji as Square, stage: i.stage ?? 'held', text: i.text, msgId: i.msgId, chain: Promise.resolve() })
      const startAt = ownTurnStart(entries, i)
      if (startAt >= 0) {
        if (turnEnded(entries, startAt)) mark(session, ref, SQUARE.done)
        else if (i.msgId) {
          peers.set(i.msgId, { session, ref })
          peerStarted(session, i.msgId, chatId, timeOf(entries[startAt], now()))
        } else mark(session, ref, SQUARE.failed)
      } else if (i.text) {
        mark(session, ref, SQUARE.waiting, { stage: 'held', msgId: '' })
        again.push({ ref, text: i.text })
      } else mark(session, ref, SQUARE.failed)
    }
    log(`${session}: picked up ${list.length} message(s) left by the previous bridge (${again.length} to deliver again)`)
    return again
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
    for (const m of [...marks.values()]) if (m.session === session) mark(session, { chatId: m.chatId, messageId: m.messageId }, null)
    persist(session)
  }

  /** Wait for every Discord call started so far. */
  async function flush(): Promise<void> {
    while (ops.size) await Promise.all([...ops])
  }

  return { mark, hold, drop, expectPeer, forgetPeer, peerStarted, beginTurn, endTurn, onEntry, replied, tick, current, settle, forget, flush }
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
