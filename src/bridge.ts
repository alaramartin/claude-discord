import { existsSync, statSync } from 'fs'
import { randomUUID } from 'crypto'
import { createActivity, SQUARE, type MessageRef } from './activity'
import { turnSignal } from './turns'
import { findLive, hostOf, inject as injectSocket, type LiveSession } from './inbox'
import { planControl, type ControlCommand } from './control'
import { cleanName, neutralise } from './label'
import { chunk, MAX_CHUNK_LIMIT } from './format'
import { route, isPaused } from './routing'
import { setProjectPaused, type Registry, type SessionRecord } from './registry'
import type { Runner } from './runner'
import {
  classify,
  findTranscript,
  lastUuid,
  readEntries,
  sawDelivery,
  sawFold,
  latestModel,
  readTail,
  Tailer,
  DISCORD_PREFIX,
  TOOL_PREFIX,
  type Entry,
  type TailerOpts,
} from './transcript'

export type Attachment = { name: string; type?: string | null; size: number; url: string }

export type ChatMessage = {
  id: string
  chatId: string
  /** Set when the message is in a thread: the parent channel. */
  parentId: string | null
  guildId: string | null
  authorId: string
  authorIsBot: boolean
  authorName: string
  /** Discord's own notices (thread created, pins, joins, boosts and so on), never delivered. */
  isSystem?: boolean
  /** Set when the message is a Discord reply: the message it replies to. */
  replyTo?: string
  /** Message text, with mentions already turned into names. */
  content: string
  attachments: Attachment[]
}

/** The bridge's view of Discord. */
export type ChatPort = {
  /** Post one message of at most 2000 characters. Mentions never ping. Returns the message id. */
  send(chatId: string, text: string): Promise<string>
  /** Replace the text of a message the bot posted. */
  edit(chatId: string, messageId: string, text: string): Promise<void>
  /** Delete a message the bot posted. */
  delete(chatId: string, messageId: string): Promise<void>
  /** Add the bot's reaction to a message. */
  react(chatId: string, messageId: string, emoji: string): Promise<void>
  /** Remove the bot's own reaction from a message. */
  unreact(chatId: string, messageId: string, emoji: string): Promise<void>
  /** Channel or thread name, without '#'. */
  chatName(chatId: string): Promise<string>
  /** Display name of a user. */
  userName(userId: string): Promise<string>
}

export type BridgeDeps = {
  registry: Registry
  claudeHome: string
  runner: Runner
  chat: ChatPort
  log?: (line: string) => void
  /** Writes a message to a session's inbox under the given msg_id. */
  inject?: (socketPath: string, text: string, msgId: string) => Promise<string>
  isAlive?: (pid: number) => boolean
  now?: () => number
  /** How long a session may sit idle, with no transcript growth, before its open turn counts as ended. */
  idleEndMs?: number
  /** Called when a session's turn ends. */
  onTurnEnd?: (session: string) => void
  /** How long a busy session must look still before a message goes in between its turns. */
  settleMs?: number
  /** How long to wait for a delivered message to show up in the transcript. */
  deliveryTimeoutMs?: number
  /** Poll interval while waiting for a session to leave the "waiting" state, or for delivery. */
  pollMs?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const WAITING_NOTICE = "Claude is waiting for the owner's approval in the Claude app. It carries on once that is answered."

/** Added to a message that was shown to a running turn instead of getting its own, when it is sent again. */
export const RESENT_NOTE =
  '\n\n(claude-discord: this message arrived while you were busy and was shown to you mid-turn without its own turn. It is sent again so it gets its own answer. If you already answered it, say so in one line.)'

export { cleanName, neutralise } from './label'

/**
 * The text a session receives for a Discord message: the label first, then the message. The label is
 * the only place that says who is speaking; nothing a person on Discord controls can produce another one.
 */
export function formatInbound(m: { chatName: string; authorName: string; role: 'owner' | 'member'; content: string; attachments: Attachment[] }): string {
  let text = `${DISCORD_PREFIX}#${cleanName(m.chatName)} · ${cleanName(m.authorName)} (${m.role})] ${neutralise(m.content)}`
  if (m.attachments.length > 0) {
    const list = m.attachments
      .map((a) => `${cleanName(a.name).replace(/;/g, '_')} (${cleanName(a.type ?? 'unknown')}, ${Math.max(1, Math.round(a.size / 1024))}KB) ${neutralise(a.url).replace(/\s/g, '')}`)
      .join('; ')
    text += `\nAttachments: ${list}`
  }
  return text
}

/** Discord text for a transcript item. */
export function formatOutbound(kind: 'prompt' | 'reply', text: string, ownerName: string): string {
  return kind === 'prompt' ? `**${ownerName} (on their computer):** ${text}` : text
}

/**
 * The ChatPort with one log line for every post, edit and delete, and every failure: chat id, record,
 * what was done, the error. Never the text.
 */
export function loggedChat(chat: ChatPort, log: (line: string) => void, recordOf: (chatId: string) => string): ChatPort {
  const wrap = async <T>(kind: string, chatId: string, f: () => Promise<T>, id?: (r: T) => string | undefined): Promise<T> => {
    try {
      const r = await f()
      const shown = id?.(r)
      log(`discord ${kind} in ${chatId} (${recordOf(chatId)})${shown ? `: ${shown}` : ''}`)
      return r
    } catch (err) {
      log(`discord ${kind} in ${chatId} (${recordOf(chatId)}) failed: ${err instanceof Error ? err.message : err}`)
      throw err
    }
  }
  return {
    ...chat,
    send: (chatId, text) => wrap('post', chatId, () => chat.send(chatId, text), (id) => `message ${id}`),
    edit: (chatId, messageId, text) => wrap('edit', chatId, () => chat.edit(chatId, messageId, text), () => `message ${messageId}`),
    delete: (chatId, messageId) => wrap('delete', chatId, () => chat.delete(chatId, messageId), () => `message ${messageId}`),
  }
}

export async function postChunked(chat: ChatPort, chatId: string, text: string): Promise<void> {
  for (const part of chunk(text, MAX_CHUNK_LIMIT, 'newline')) await chat.send(chatId, part)
}

/** How long a session with background work must look still before a message goes in between turns. */
export const SETTLE_MS = 5000

/**
 * Whether a session can take a new message as a turn of its own.
 * - Never while a turn is open by the transcript (or a headless turn runs).
 * - Not while a permission prompt is open (status "waiting").
 * - Gone or "idle": yes.
 * - "busy" with no open turn happens between turns when background tasks or agents still run; such a
 *   session takes new turns. It counts as free once its status and transcript have been still for a
 *   moment, which covers a turn just typed whose first entry is not written yet. A message that still
 *   lands in a starting turn is caught by the fold check and sent again.
 */
export function sessionFree(o: {
  turnOpen: boolean
  headless: boolean
  status: string | null | undefined
  statusSince?: number
  lastGrowth?: number
  now: number
  settleMs: number
}): boolean {
  if (o.turnOpen || o.headless) return false
  if (o.status === null || o.status === undefined || o.status === 'idle') return true
  if (o.status === 'waiting') return false
  const still = (t?: number) => t === undefined || o.now - t >= o.settleMs
  return still(o.statusSince) && still(o.lastGrowth)
}

export function createBridge(deps: BridgeDeps) {
  const { registry, claudeHome, runner } = deps
  const chat = loggedChat(deps.chat, deps.log ?? (() => {}), (chatId) => {
    const records = registry.list()
    return (records.find((r) => r.threadId === chatId) ?? records.find((r) => r.kind === 'project' && r.channelId === chatId))?.name ?? '-'
  })
  const log = deps.log ?? (() => {})
  const inject = deps.inject ?? injectSocket
  const pollMs = deps.pollMs ?? 200
  const deliveryTimeoutMs = deps.deliveryTimeoutMs ?? 20_000

  const now = deps.now ?? Date.now
  const idleEndMs = deps.idleEndMs ?? 5000
  const activity = createActivity({ chat, registry, log, now, onTurnEnd: (s) => deps.onTurnEnd?.(s) })
  /** Sessions with a headless `claude -p` turn running right now. */
  const headlessRunning = new Set<string>()
  /** Records whose in-flight reactions from an earlier bridge process have been settled. */
  const settled = new Set<string>()

  const queues = new Map<string, Promise<void>>()
  /** When each record's transcript last grew, ms. */
  const lastGrowth = new Map<string, number>()
  const settleMs = deps.settleMs ?? SETTLE_MS
  /** One tailer per record, with the session id whose transcript it reads. */
  const tailers = new Map<string, { tailer: Tailer; sessionId: string; /** Poll count when the path was last looked up. */ checked: number }>()
  let pollCount = 0
  /** Polls between lookups of a transcript's path while the file still exists. */
  const RESOLVE_EVERY = 40
  /** Where a session's next reply goes: the chat of the last Discord message it was given. */
  const replyChat = new Map<string, string>()
  let ownerName: string | null = null

  const mainChat = (r: SessionRecord) => r.threadId ?? r.channelId!
  const live = (r: SessionRecord): LiveSession | null => findLive(claudeHome, r.claudeSessionId, deps.isAlive)

  function enqueue(name: string, job: () => Promise<void>): Promise<void> {
    const prev = queues.get(name) ?? Promise.resolve()
    const next = prev.then(job).catch((err) => log(`${name}: ${err instanceof Error ? err.message : err}`))
    queues.set(name, next)
    return next
  }

  /** True while the session can take a new message: no turn in progress and, when it runs, idle. */
  function free(rec: SessionRecord, proc: LiveSession | null): boolean {
    return sessionFree({
      turnOpen: !!activity.current(rec.name),
      headless: headlessRunning.has(rec.name),
      status: proc ? proc.status : null,
      statusSince: proc?.statusUpdatedAt,
      lastGrowth: lastGrowth.get(rec.name),
      now: now(),
      settleMs,
    })
  }

  /**
   * After writing a message to the inbox, watch the transcript until it gets its own turn ('started'),
   * is dropped into a running turn ('folded'), or never shows up at all ('lost'). A message waiting in
   * the inbox queue is watched for as long as the session runs.
   */
  async function watchDelivery(rec: SessionRecord, path: string | null, from: number, msgId: string, text: string): Promise<'started' | 'folded' | 'lost'> {
    if (!path) return 'lost'
    let t = new Tailer(path, { startOffset: from })
    const seen: Entry[] = []
    const giveUp = Date.now() + deliveryTimeoutMs
    for (;;) {
      if (!existsSync(t.path)) {
        // The transcript moved (the session changed folder): read the new file from its start.
        const moved = findTranscript(claudeHome, rec.claudeSessionId)
        if (moved) t = new Tailer(moved, { startOffset: 0 })
      }
      seen.push(...t.poll())
      const start = seen.find((e) => {
        const sig = turnSignal(e)
        return !!sig && 'start' in sig && sig.start === 'peer' && sig.msgId === msgId
      })
      if (start) {
        activity.peerStarted(rec.name, msgId, replyChat.get(rec.name) ?? mainChat(rec), Date.parse(start.timestamp) || now())
        return 'started'
      }
      if (sawFold(seen, text)) return 'folded'
      const queued = sawDelivery(seen, msgId, text)
      if (!queued && Date.now() > giveUp) return 'lost'
      if (queued && !live(rec)) return 'lost'
      await sleep(pollMs)
    }
  }

  /**
   * Give one Discord message to its session, one at a time per session. It is held until the session
   * is free (no turn running, including one the owner typed), so it gets a turn of its own. When a turn
   * starts in the moment between that check and the write, Claude Code shows the message to that turn
   * instead; the bridge then sends it again once the session is free, with a note saying so.
   */
  async function deliver(name: string, chatId: string, text: string, ref?: MessageRef): Promise<void> {
    let body = text
    for (let attempt = 0; ; attempt++) {
      let rec = registry.get(name)
      if (!rec || isPaused(rec, registry.list())) {
        if (ref) activity.mark(name, ref, null)
        return
      }
      let proc = live(rec)
      while (!free(rec, proc)) {
        await sleep(pollMs * 5)
        rec = registry.get(name)
        if (!rec || isPaused(rec, registry.list())) {
          if (ref) activity.mark(name, ref, null)
          return
        }
        proc = live(rec)
      }
      replyChat.set(name, chatId)

      if (!proc) {
        log(`${name}: no live process, running one headless turn`)
        if (ref) activity.mark(name, ref, SQUARE.working, { stage: 'working', text: body })
        headlessRunning.add(name)
        try {
          await runner.headless({
            sessionId: rec.claudeSessionId,
            cwd: rec.cwd,
            model: rec.model,
            effort: rec.effort,
            mode: rec.permissionMode,
            prompt: body,
          })
          if (ref) activity.mark(name, ref, SQUARE.done)
        } catch (err) {
          if (ref) activity.mark(name, ref, SQUARE.failed)
          throw err
        } finally {
          // The turn's transcript entries (and its end) are picked up by the next poll.
          headlessRunning.delete(name)
        }
        return
      }
      if (!proc.messagingSocketPath) {
        if (ref) activity.mark(name, ref, SQUARE.failed)
        await chat.send(chatId, 'Could not reach Claude: the session has no inbox. Try again after it restarts.')
        return
      }
      const path = findTranscript(claudeHome, rec.claudeSessionId)
      let from = 0
      try {
        if (path) from = statSync(path).size
      } catch {}
      const msgId = randomUUID()
      if (ref) activity.expectPeer(msgId, name, ref)
      await inject(proc.messagingSocketPath, body, msgId)
      const outcome = await watchDelivery(rec, path, from, msgId, body)
      if (outcome === 'started') return
      if (ref) activity.forgetPeer(msgId, name, ref)
      if (outcome === 'folded' && attempt < 3) {
        log(`${name}: message ${msgId} was shown to a running turn; sending it again once the session is free`)
        body = text + RESENT_NOTE
        if (ref) activity.hold(name, ref, body)
        continue
      }
      log(`${name}: message ${msgId} ${outcome === 'folded' ? 'kept being folded into running turns' : 'not seen in the transcript'}`)
      if (ref) activity.mark(name, ref, SQUARE.failed)
      await chat.send(chatId, 'Claude did not pick up that message. It may be stuck; the owner can check on their computer.')
      return
    }
  }

  async function control(msg: ChatMessage, cmd: ControlCommand, name: string, ownerId: string): Promise<void> {
    const session = registry.get(name)
    if (!session) return
    const proc = live(session)
    const host = hostOf(proc)
    const path = host !== 'none' && cmd.kind === 'status' ? findTranscript(claudeHome, session.claudeSessionId) : null
    const liveModel = path ? latestModel(readTail(path)) : null
    const plan = planControl(cmd, { isOwner: msg.authorId === ownerId, session, host, paused: isPaused(session, registry.list()), liveModel })
    if (plan.pauseProject) {
      for (const r of setProjectPaused(registry.list(), plan.pauseProject, true)) registry.put(r)
    }
    if (plan.resumeProject) {
      for (const r of setProjectPaused(registry.list(), plan.resumeProject, false)) registry.put(r)
    }
    const updated = plan.patch ? registry.update(plan.patch.name, plan.patch.set) : session
    if (plan.reply) await chat.send(msg.chatId, plan.reply)
    if (plan.restart && proc?.jobId) {
      replyChat.set(name, msg.chatId)
      const after = await runner.restart({
        jobId: proc.jobId,
        sessionId: updated.claudeSessionId,
        cwd: proc.cwd ?? updated.cwd,
        name: proc.name ?? updated.name,
        model: updated.model,
        effort: updated.effort,
        mode: updated.permissionMode,
        prompt: `${TOOL_PREFIX} The owner changed this session's settings from Discord (model ${updated.model ?? 'default'}, effort ${updated.effort ?? 'default'}, permission mode ${updated.permissionMode}). Reply with one short line confirming you are back.`,
      })
      noteSessionId(registry, name, updated.claudeSessionId, after.sessionId, log)
    }
  }

  /** Handle one Discord message. Resolves once it is queued (deliveries) or handled (control). */
  async function handleMessage(msg: ChatMessage): Promise<void> {
    const config = registry.readConfig()
    if (!config || msg.guildId !== config.guildId) return
    const records = registry.list()
    const r = route(
      { channelId: msg.chatId, parentId: msg.parentId, authorId: msg.authorId, authorIsBot: msg.authorIsBot, isSystem: msg.isSystem, content: msg.content },
      records,
      config,
    )
    if ('drop' in r) return
    if ('control' in r) {
      // Control commands do not wait behind held messages.
      await control(msg, r.control, r.session, config.ownerId).catch((err) => log(`${r.session}: ${err instanceof Error ? err.message : err}`))
      return
    }
    const chatName = await chat.chatName(msg.chatId).catch(() => msg.chatId)
    const text = formatInbound({
      chatName,
      authorName: msg.authorName,
      role: msg.authorId === config.ownerId ? 'owner' : 'member',
      content: msg.content,
      attachments: msg.attachments,
    })
    const ref = { chatId: msg.chatId, messageId: msg.id }
    activity.hold(r.deliverTo, ref, text)
    void enqueue(r.deliverTo, () => deliver(r.deliverTo, msg.chatId, text, ref))
  }

  /**
   * Where mirroring starts for a record: after its saved cursor. A branch with no cursor yet is
   * read from the start, skipping the history its fork copied from the parent.
   */
  function tailerStart(rec: SessionRecord): TailerOpts {
    const cursor = registry.getCursor(rec.name)
    if (cursor || rec.kind !== 'thread') return { cursor }
    // A thread session without a cursor is new: read it from the start, minus what it copied from a parent.
    const parent = rec.parent ? registry.get(rec.parent) : null
    const parentPath = parent && findTranscript(claudeHome, parent.claudeSessionId)
    const ignore = new Set<string>()
    if (parentPath) for (const e of readEntries(parentPath)) if (typeof e.uuid === 'string') ignore.add(e.uuid)
    return { ignore }
  }

  /** Post what a tailer has new for a record, then move the record's cursor past it. */
  async function drain(rec: SessionRecord, t: Tailer, records: SessionRecord[]): Promise<void> {
    const entries = t.poll()
    if (entries.length === 0) return
    lastGrowth.set(rec.name, now())
    const paused = isPaused(rec, records)
    const chatFor = (origin: 'local' | 'discord') => (origin === 'local' ? mainChat(rec) : (replyChat.get(rec.name) ?? mainChat(rec)))
    let last: string | null = null
    for (const e of entries) {
      if (e.type === 'relocated' && typeof e.relocatedCwd === 'string' && e.relocatedCwd !== rec.cwd) {
        registry.update(rec.name, { cwd: e.relocatedCwd })
        log(`${rec.name}: session moved to ${e.relocatedCwd}`)
      }
      if (!paused) activity.onEntry(rec.name, e, chatFor)
      const item = paused ? null : classify(e)
      if (item) {
        let target = mainChat(rec)
        if (item.kind === 'prompt') replyChat.delete(rec.name)
        else target = replyChat.get(rec.name) ?? target
        try {
          await postChunked(chat, target, formatOutbound(item.kind, item.text, ownerName ?? 'Owner'))
        } catch (err) {
          log(`${rec.name}: post failed: ${err instanceof Error ? err.message : err}`)
        }
        if (item.kind === 'reply') activity.replied(rec.name)
      }
      if (typeof e.uuid === 'string') last = e.uuid
    }
    if (last) registry.setCursor(rec.name, last)
  }

  /**
   * A turn that never wrote its end entry (interrupted, or the process exited) ends once the session
   * is idle or gone and its transcript has not grown for a while.
   */
  function endIfIdle(rec: SessionRecord): void {
    const turn = activity.current(rec.name)
    if (!turn || headlessRunning.has(rec.name)) return
    const t = now()
    if (t - turn.lastEntryAt < idleEndMs) return
    const proc = live(rec)
    if (!proc || proc.status === 'idle') activity.endTurn(rec.name)
  }

  /** Sessions whose current wait for an approval has already been announced. */
  const waitingNoted = new Set<string>()

  /**
   * A session stopped at a permission prompt (registry status "waiting") does not read Discord. Say so
   * once per wait, in the chat its current turn answers in.
   */
  async function noteWaiting(rec: SessionRecord): Promise<void> {
    const proc = live(rec)
    if (proc?.status !== 'waiting') {
      waitingNoted.delete(rec.name)
      return
    }
    if (waitingNoted.has(rec.name)) return
    waitingNoted.add(rec.name)
    const chatId = activity.current(rec.name)?.chatId ?? replyChat.get(rec.name) ?? mainChat(rec)
    log(`${rec.name}: waiting for ${proc.waitingFor ?? 'an approval'}`)
    await chat.send(chatId, WAITING_NOTICE).catch((err) => log(`${rec.name}: waiting notice: ${err}`))
  }

  let polling = false
  /** Post new transcript items for every linked session. */
  async function poll(): Promise<void> {
    if (polling) return
    polling = true
    pollCount++
    try {
      const config = registry.readConfig()
      if (!config) return
      if (!ownerName) ownerName = await chat.userName(config.ownerId).catch(() => 'Owner')
      const records = registry.list()
      for (const name of [...tailers.keys()]) if (!records.some((r) => r.name === name)) tailers.delete(name)
      for (const rec of records) {
        if (!rec.channelId) continue
        let cur = tailers.get(rec.name)
        if (cur && cur.sessionId !== rec.claudeSessionId) {
          // The record now points at another session (a restart came back under a new id). Finish the old
          // transcript, then read the new one from its start, skipping every entry the old one already had.
          const path = findTranscript(claudeHome, rec.claudeSessionId)
          if (path) {
            await drain(rec, cur.tailer, records)
            const ignore = new Set<string>()
            for (const e of readEntries(cur.tailer.path)) if (typeof e.uuid === 'string') ignore.add(e.uuid)
            log(`${rec.name}: following session ${rec.claudeSessionId} (was ${cur.sessionId})`)
            cur = { tailer: new Tailer(path, { ignore }), sessionId: rec.claudeSessionId, checked: pollCount }
            tailers.set(rec.name, cur)
          }
        }
        if (!cur) {
          const path = findTranscript(claudeHome, rec.claudeSessionId)
          if (!path) continue
          cur = { tailer: new Tailer(path, tailerStart(rec)), sessionId: rec.claudeSessionId, checked: pollCount }
          tailers.set(rec.name, cur)
        } else if (!existsSync(cur.tailer.path) || pollCount - cur.checked >= RESOLVE_EVERY) {
          // A session that changes folder gets its transcript moved to another project folder. Look it up
          // again when the file is gone (and now and then), and carry on after what was already read.
          cur.checked = pollCount
          const path = findTranscript(claudeHome, rec.claudeSessionId)
          if (path && path !== cur.tailer.path) {
            if (existsSync(cur.tailer.path)) await drain(rec, cur.tailer, records)
            log(`${rec.name}: transcript moved to ${path}`)
            cur = { tailer: new Tailer(path, { ignore: cur.tailer.seenUuids }), sessionId: rec.claudeSessionId, checked: pollCount }
            tailers.set(rec.name, cur)
          }
        }
        if (!settled.has(rec.name)) {
          settled.add(rec.name)
          for (const m of activity.settle(rec.name, readEntries(cur.tailer.path), mainChat(rec))) {
            void enqueue(rec.name, () => deliver(rec.name, m.ref.chatId, m.text, m.ref))
          }
        }
        await drain(rec, cur.tailer, records)
        if (isPaused(rec, records)) {
          activity.endTurn(rec.name)
          continue
        }
        await noteWaiting(rec)
        endIfIdle(rec)
        activity.tick(rec.name, config.progressUpdates !== false)
      }
    } finally {
      polling = false
    }
  }

  /**
   * Wait until every queued delivery and every Discord call it started has finished, polling the
   * transcripts meanwhile (held messages wait for turns the poll sees end).
   */
  async function idle(): Promise<void> {
    while (true) {
      const all = [...queues.values()]
      const done = await Promise.race([Promise.all(all).then(() => true), sleep(pollMs * 2).then(() => false)])
      if (!done) {
        await poll()
        continue
      }
      if ([...queues.values()].every((p, i) => p === all[i]) && all.length === queues.size) break
    }
    await activity.flush()
  }

  /**
   * Give a session a claude-discord message (hidden from Discord by its prefix) through the same
   * one-at-a-time queue as Discord messages.
   */
  function tell(name: string, text: string): void {
    const rec = registry.get(name)
    if (!rec) return
    void enqueue(name, () => deliver(name, rec.threadId ?? rec.channelId!, text))
  }

  return { handleMessage, poll, idle, tell, live: (r: SessionRecord) => live(r), turnOpen: (name: string) => !!activity.current(name) }
}

export type Bridge = ReturnType<typeof createBridge>

/** After a restart, store the session id that is actually running if it is not the one on record. */
export function noteSessionId(registry: Registry, name: string, before: string, after: string, log: (line: string) => void): void {
  if (!after || after === before) return
  const rec = registry.get(name)
  if (!rec || rec.claudeSessionId !== before) return
  registry.update(name, { claudeSessionId: after })
  log(`${name}: came back as session ${after} (was ${before}); record updated`)
}

/** Last entry uuid of a session's transcript, used as the starting cursor for a new link or fork. */
export function transcriptEnd(claudeHome: string, sessionId: string): string | null {
  const path = findTranscript(claudeHome, sessionId)
  if (!path) return null
  return lastUuid(readEntries(path))
}
