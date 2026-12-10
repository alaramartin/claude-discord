import { statSync } from 'fs'
import { randomUUID } from 'crypto'
import { createActivity, SQUARE, type MessageRef } from './activity'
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
  /** How long to wait for a delivered message to show up in the transcript. */
  deliveryTimeoutMs?: number
  /** Poll interval while waiting for a session to leave the "waiting" state, or for delivery. */
  pollMs?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const WAITING_NOTICE =
  "Claude is waiting for an approval on the owner's computer. Your message goes through once that is answered."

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

export async function postChunked(chat: ChatPort, chatId: string, text: string): Promise<void> {
  for (const part of chunk(text, MAX_CHUNK_LIMIT, 'newline')) await chat.send(chatId, part)
}

export function createBridge(deps: BridgeDeps) {
  const { registry, claudeHome, runner, chat } = deps
  const log = deps.log ?? (() => {})
  const inject = deps.inject ?? injectSocket
  const pollMs = deps.pollMs ?? 200
  const deliveryTimeoutMs = deps.deliveryTimeoutMs ?? 20_000

  const now = deps.now ?? Date.now
  const idleEndMs = deps.idleEndMs ?? 5000
  const activity = createActivity({ chat, registry, log, now })
  /** Sessions with a headless `claude -p` turn running right now. */
  const headlessRunning = new Set<string>()
  /** Records whose in-flight reactions from an earlier bridge process have been settled. */
  const settled = new Set<string>()

  const queues = new Map<string, Promise<void>>()
  /** One tailer per record, with the session id whose transcript it reads. */
  const tailers = new Map<string, { tailer: Tailer; sessionId: string }>()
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

  async function waitForDelivery(path: string | null, from: number, msgId: string, text: string): Promise<boolean> {
    if (!path) return false
    const t = new Tailer(path, { startOffset: from })
    const seen: Entry[] = []
    const end = Date.now() + deliveryTimeoutMs
    while (Date.now() < end) {
      seen.push(...t.poll())
      if (sawDelivery(seen, msgId, text)) return true
      await sleep(pollMs)
    }
    return false
  }

  async function deliver(name: string, chatId: string, text: string, ref: MessageRef): Promise<void> {
    let rec = registry.get(name)
    if (!rec || isPaused(rec, registry.list())) {
      activity.mark(name, ref, null)
      return
    }
    replyChat.set(name, chatId)

    let proc = live(rec)
    if (proc?.status === 'waiting') {
      await chat.send(chatId, WAITING_NOTICE)
      while (proc?.status === 'waiting') {
        await sleep(pollMs * 5)
        proc = live(rec)
      }
      rec = registry.get(name)
      if (!rec || isPaused(rec, registry.list())) {
        activity.mark(name, ref, null)
        return
      }
    }

    if (!proc) {
      log(`${name}: no live process, running one headless turn`)
      activity.mark(name, ref, SQUARE.working, { delivered: true })
      headlessRunning.add(name)
      try {
        await runner.headless({
          sessionId: rec.claudeSessionId,
          cwd: rec.cwd,
          model: rec.model,
          effort: rec.effort,
          mode: rec.permissionMode,
          prompt: text,
        })
        activity.mark(name, ref, SQUARE.done)
      } catch (err) {
        activity.mark(name, ref, SQUARE.failed)
        throw err
      } finally {
        // The turn's transcript entries (and its end) are picked up by the next poll.
        headlessRunning.delete(name)
      }
      return
    }
    if (!proc.messagingSocketPath) {
      activity.mark(name, ref, SQUARE.failed)
      await chat.send(chatId, 'Could not reach Claude: the session has no inbox. Try again after it restarts.')
      return
    }
    const path = findTranscript(claudeHome, rec.claudeSessionId)
    let from = 0
    try {
      if (path) from = statSync(path).size
    } catch {}
    const msgId = randomUUID()
    activity.expectPeer(msgId, name, ref)
    await inject(proc.messagingSocketPath, text, msgId)
    if (!(await waitForDelivery(path, from, msgId, text))) {
      log(`${name}: message ${msgId} not seen in the transcript`)
      activity.forgetPeer(msgId)
      activity.mark(name, ref, SQUARE.failed)
      await chat.send(chatId, 'Claude did not pick up that message. It may be stuck; the owner can check on their computer.')
    }
  }

  async function control(msg: ChatMessage, cmd: ControlCommand, name: string, ownerId: string): Promise<void> {
    const session = registry.get(name)
    if (!session) return
    const proc = live(session)
    const host = hostOf(proc)
    const plan = planControl(cmd, { isOwner: msg.authorId === ownerId, session, host, paused: isPaused(session, registry.list()) })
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
      await enqueue(r.session, () => control(msg, r.control, r.session, config.ownerId))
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
    activity.mark(r.deliverTo, ref, SQUARE.waiting)
    void enqueue(r.deliverTo, () => deliver(r.deliverTo, msg.chatId, text, ref))
  }

  /**
   * Where mirroring starts for a record: after its saved cursor. A branch with no cursor yet is
   * read from the start, skipping the history its fork copied from the parent.
   */
  function tailerStart(rec: SessionRecord): TailerOpts {
    const cursor = registry.getCursor(rec.name)
    if (cursor || rec.kind !== 'thread' || !rec.parent) return { cursor }
    const parent = registry.get(rec.parent)
    const parentPath = parent && findTranscript(claudeHome, parent.claudeSessionId)
    const ignore = new Set<string>()
    if (parentPath) for (const e of readEntries(parentPath)) if (typeof e.uuid === 'string') ignore.add(e.uuid)
    return { ignore }
  }

  /** Post what a tailer has new for a record, then move the record's cursor past it. */
  async function drain(rec: SessionRecord, t: Tailer, records: SessionRecord[]): Promise<void> {
    const entries = t.poll()
    if (entries.length === 0) return
    const paused = isPaused(rec, records)
    const chatFor = (origin: 'local' | 'discord') => (origin === 'local' ? mainChat(rec) : (replyChat.get(rec.name) ?? mainChat(rec)))
    let last: string | null = null
    for (const e of entries) {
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

  let polling = false
  /** Post new transcript items for every linked session. */
  async function poll(): Promise<void> {
    if (polling) return
    polling = true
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
            cur = { tailer: new Tailer(path, { ignore }), sessionId: rec.claudeSessionId }
            tailers.set(rec.name, cur)
          }
        }
        if (!cur) {
          const path = findTranscript(claudeHome, rec.claudeSessionId)
          if (!path) continue
          cur = { tailer: new Tailer(path, tailerStart(rec)), sessionId: rec.claudeSessionId }
          tailers.set(rec.name, cur)
        }
        if (!settled.has(rec.name)) {
          settled.add(rec.name)
          activity.settle(rec.name)
        }
        await drain(rec, cur.tailer, records)
        if (isPaused(rec, records)) {
          activity.endTurn(rec.name)
          continue
        }
        endIfIdle(rec)
        activity.tick(rec.name, config.progressUpdates !== false)
      }
    } finally {
      polling = false
    }
  }

  /** Wait until every queued delivery and every Discord call it started has finished. */
  async function idle(): Promise<void> {
    while (true) {
      const all = [...queues.values()]
      await Promise.all(all)
      if ([...queues.values()].every((p, i) => p === all[i]) && all.length === queues.size) break
    }
    await activity.flush()
  }

  return { handleMessage, poll, idle }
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
