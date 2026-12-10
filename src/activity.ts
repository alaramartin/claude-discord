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
  /** Received and waiting: queued behind another turn, or waiting for delivery. */
  waiting: '🟨',
  /** Claude is working on it. */
  working: '🟦',
  done: '🟩',
  failed: '🟥',
} as const

export type Square = (typeof SQUARE)[keyof typeof SQUARE]
export type MessageRef = { chatId: string; messageId: string }

type Mark = MessageRef & { session: string; emoji: Square | null; delivered: boolean; chain: Promise<void> }

type Turn = {
  /** When the turn started, ms. */
  start: number
  /** The Discord message this turn answers, when it came from Discord through the inbox. */
  ref?: MessageRef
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
}

const FINAL = new Set<Square | null>([SQUARE.done, SQUARE.failed, null])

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
    const list: (Inflight & { delivered?: boolean })[] = []
    for (const m of marks.values()) {
      if (m.session === session && m.emoji) list.push({ chatId: m.chatId, messageId: m.messageId, emoji: m.emoji, delivered: m.delivered })
    }
    try {
      registry.setInflight(session, list)
    } catch (err) {
      fail(`${session}: saving reactions`)(err)
    }
  }

  /** Show one square on a message, replacing the bot's previous one. null removes it. */
  function mark(session: string, ref: MessageRef, emoji: Square | null, opts: { delivered?: boolean } = {}): void {
    let m = marks.get(ref.messageId)
    if (!m) {
      m = { ...ref, session, emoji: null, delivered: false, chain: Promise.resolve() }
      marks.set(ref.messageId, m)
    }
    if (opts.delivered) m.delivered = true
    if (m.emoji === emoji) return
    const prev = m.emoji
    m.emoji = emoji
    // Add the new square before removing the old one, so the message is never left without one.
    m.chain = track(
      m.chain.then(async () => {
        if (emoji) await chat.react(ref.chatId, ref.messageId, emoji).catch(fail(`reaction ${emoji} on ${ref.messageId}`))
        if (prev) await chat.unreact(ref.chatId, ref.messageId, prev).catch(fail(`removing ${prev} from ${ref.messageId}`))
      }),
    )
    if (FINAL.has(emoji)) marks.delete(ref.messageId)
    persist(session)
  }

  /** A message going into a live session's inbox under this msg_id; its turn start turns it blue. */
  function expectPeer(msgId: string, session: string, ref: MessageRef): void {
    peers.set(msgId, { session, ref })
    mark(session, ref, SQUARE.waiting, { delivered: true })
  }

  function forgetPeer(msgId: string): void {
    peers.delete(msgId)
  }

  function beginTurn(session: string, chatId: string, at: number, ref?: MessageRef): void {
    endTurn(session)
    const t = now()
    turns.set(session, { start: Math.min(at, t), chatId, ref, replied: false, lastEntryAt: t, nextAt: PROGRESS_FIRST_MS })
    if (ref) mark(session, ref, SQUARE.working)
  }

  /** End a session's current turn: settle its square, and drop or update its progress message. */
  function endTurn(session: string): void {
    const turn = turns.get(session)
    if (!turn) return
    turns.delete(session)
    if (turn.ref) mark(session, turn.ref, SQUARE.done)
    if (turn.progress && !turn.replied) {
      const text = noReplyText(now() - turn.start)
      const p = turn.progress
      track(p.then(async (id) => { if (id) await chat.edit(turn.chatId, id, text) }).catch(fail(`${session}: progress edit`)))
    }
  }

  /**
   * Follow one transcript entry of a session. `chatFor` gives the chat a turn of that origin answers
   * in. Returns nothing; Discord calls happen in the background.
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
      const at = typeof e.timestamp === 'string' && !Number.isNaN(Date.parse(e.timestamp)) ? Date.parse(e.timestamp) : now()
      if (sig.start === 'peer') {
        const peer = peers.get(sig.msgId)
        peers.delete(sig.msgId)
        beginTurn(session, chatFor('discord'), at, peer?.ref)
      } else {
        beginTurn(session, chatFor(sig.start === 'local' ? 'local' : 'discord'), at)
      }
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

  function current(session: string): { start: number; lastEntryAt: number } | null {
    const t = turns.get(session)
    return t ? { start: t.start, lastEntryAt: t.lastEntryAt } : null
  }

  /**
   * Settle squares a previous bridge process left behind: a message that reached the session is
   * marked done, one that never did is marked failed.
   */
  function settle(session: string): void {
    // Messages this process already tracks are its own, not leftovers.
    const list = (registry.getInflight(session) as (Inflight & { delivered?: boolean })[]).filter((i) => !marks.has(i.messageId))
    if (list.length === 0) return
    for (const i of list) {
      const final = i.delivered || i.emoji === SQUARE.working ? SQUARE.done : SQUARE.failed
      marks.set(i.messageId, { chatId: i.chatId, messageId: i.messageId, session, emoji: i.emoji as Square, delivered: !!i.delivered, chain: Promise.resolve() })
      mark(session, i, final)
    }
    log(`${session}: settled ${list.length} status reaction(s) left by the previous bridge`)
  }

  /** Wait for every Discord call started so far. */
  async function flush(): Promise<void> {
    while (ops.size) await Promise.all([...ops])
  }

  return { mark, expectPeer, forgetPeer, beginTurn, endTurn, onEntry, replied, tick, current, settle, flush }
}

export type Activity = ReturnType<typeof createActivity>
