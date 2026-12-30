import { existsSync, realpathSync, statSync } from 'fs'
import { randomUUID } from 'crypto'
import { attachmentLine, withSaved, type Attachment, type SavedAttachment } from './attachments'
import { createActivity, SQUARE, type Leftover, type MessageRef } from './activity'
import { turnSignal } from './turns'
import { findLive, hostOf, inject as injectSocket, liveSessions, type LiveSession } from './inbox'
import { NOT_OWNER, planControl, type ControlCommand } from './control'
import { branchSlug, CLOSE_TIMEOUT_MS, CLOSE_USAGE, closingNote, DONE_ONLY_IN_TASKS, matchThreads, openThreads, RENAME_USAGE, renameFailure, threadList, type ThreadChoice } from './close'
import { cleanName, neutralise } from './label'
import { chunk, MAX_CHUNK_LIMIT } from './format'
import { route, isPaused, projectRecord } from './routing'
import { setProjectPaused, type Registry, type SessionRecord } from './registry'
import { branchLog, type BranchFate } from './branch-cleanup'
import type { GitHub } from './github'
import { jobsOfSession, savedOptionsFit, worktreeOfRecord, type JobRecord, type Runner, type WakeResult, type WorktreeState } from './runner'
import { tidyThreadName, type RenameResult } from './discord-api'
import {
  classify,
  findTranscript,
  lastUuid,
  readEntries,
  sawDelivery,
  sawFold,
  worktreeFromEntry,
  latestModel,
  readTail,
  Tailer,
  DISCORD_PREFIX,
  TOOL_PREFIX,
  type Entry,
  type TailerOpts,
} from './transcript'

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
  /** Archive and lock a thread. Without the Manage Threads permission the thread is only archived (`locked` false). */
  closeThread(threadId: string): Promise<{ locked: boolean }>
  /** Rename a thread; see DiscordApi.renameThread. */
  renameThread(threadId: string, name: string, opts: { closed: boolean }): Promise<RenameResult>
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
  /**
   * How long to look for signs that a failed `claude --bg` start of a stopped session started it
   * anyway, before the message goes as a headless turn instead.
   */
  wakeGraceMs?: number
  /** Downloads a message's attachments and says where each one is. Without it, sessions get only the URLs. */
  saveAttachments?: (messageId: string, list: Attachment[]) => Promise<SavedAttachment[]>
  /** Whether a record belongs to a task from #ideas or #feedback. */
  isTask?: (name: string) => boolean
  /** A task thread is closing: settle the task's state and return lines for the closing note. */
  taskClosing?: (name: string) => string[]
  /** How long a requested close waits for the session to be free before it closes anyway. */
  closeTimeoutMs?: number
  /** Asked for a merged pull request when a closing thread's branch may be deleted. Without it, only the default branch counts as proof. */
  github?: Pick<GitHub, 'remote' | 'branchPrs'>
  /** /cloud and /local, and threads that run in the cloud without a record. */
  cloud?: {
    command(msg: ChatMessage, kind: 'cloud' | 'local', rec: SessionRecord, ownerId: string): Promise<void>
    isCloudThread(threadId: string): Promise<boolean>
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const NOT_PICKED_UP = 'Claude did not pick up that message. It may be stuck; the owner can check on their computer.'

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
  return `${DISCORD_PREFIX}#${cleanName(m.chatName)} · ${cleanName(m.authorName)} (${m.role})] ${neutralise(m.content)}${attachmentLine(m.attachments)}`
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
    closeThread: (threadId) => wrap('archive', threadId, () => chat.closeThread(threadId), (r) => (r.locked ? 'locked' : 'not locked')),
    renameThread: (threadId, name, opts) => wrap('rename', threadId, () => chat.renameThread(threadId, name, opts), (r) => (r.ok ? 'renamed' : `not renamed (${r.reason})`)),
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
  const wakeGraceMs = deps.wakeGraceMs ?? 10_000

  const now = deps.now ?? Date.now
  const idleEndMs = deps.idleEndMs ?? 5000
  const activity = createActivity({ chat, registry, log, now, onTurnEnd: (s) => deps.onTurnEnd?.(s) })
  /**
   * Sessions running a turn the bridge started without the inbox right now: a headless `claude -p`
   * turn, or a stopped background session started again with the message as its prompt.
   */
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

  /**
   * Discord messages this process has taken in for delivery, or picked up from the in-flight record of
   * a previous one, by message id. The same message read again from Discord (the catch-up sweep after
   * a restart) is not delivered a second time.
   */
  const taken = new Set<string>()
  const TAKEN_MAX = 5000
  function take(messageId: string): void {
    taken.delete(messageId)
    taken.add(messageId)
    if (taken.size > TAKEN_MAX) taken.delete(taken.values().next().value!)
  }

  /** Discord messages with a delivery in a queue, by message id, with how many deliveries each has. */
  const queued = new Map<string, number>()
  /** Queued messages that were deleted in Discord. Each id goes when its delivery finishes. */
  const cancelled = new Set<string>()
  /** Deletions of messages not queued yet (still being read), kept for a short while. */
  const recentlyDeleted = new Map<string, number>()
  const RECENT_DELETE_MS = 60_000
  const RECENT_DELETE_MAX = 1000

  /**
   * Queue a Discord message for its session. A deletion before it is handed to Claude cancels it.
   * Attachments download at once, while the message keeps its place in the queue, and their paths go
   * into the text before it is delivered.
   */
  function queueMessage(name: string, chatId: string, text: string, ref: MessageRef, attachments: Attachment[] = []): void {
    const saving = attachments.length ? saveAttachments(ref.messageId, attachments) : null
    take(ref.messageId)
    queued.set(ref.messageId, (queued.get(ref.messageId) ?? 0) + 1)
    void enqueue(name, async () => {
      try {
        let body = text
        if (saving) {
          body = withSaved(text, attachments, await saving)
          if (!cancelled.has(ref.messageId)) activity.hold(name, ref, body)
        }
        await deliver(name, chatId, body, ref)
      } finally {
        const left = (queued.get(ref.messageId) ?? 1) - 1
        if (left > 0) queued.set(ref.messageId, left)
        else {
          queued.delete(ref.messageId)
          cancelled.delete(ref.messageId)
        }
      }
    })
  }

  async function saveAttachments(messageId: string, list: Attachment[]): Promise<SavedAttachment[]> {
    if (!deps.saveAttachments) return list
    try {
      return await deps.saveAttachments(messageId, list)
    } catch (err) {
      log(`message ${messageId}: saving attachments: ${err instanceof Error ? err.message : err}`)
      return list.map((a) => ({ ...a, problem: 'the download failed' }))
    }
  }

  /**
   * Discord messages were deleted (by anyone). One still waiting for its turn is dropped before it
   * reaches Claude; one Claude already has carries on.
   */
  function messagesDeleted(refs: MessageRef[]): void {
    const t = now()
    for (const ref of refs) {
      if (queued.has(ref.messageId)) {
        cancelled.add(ref.messageId)
        continue
      }
      recentlyDeleted.set(ref.messageId, t)
    }
    for (const [id, at] of recentlyDeleted) {
      if (t - at < RECENT_DELETE_MS && recentlyDeleted.size <= RECENT_DELETE_MAX) break
      recentlyDeleted.delete(id)
    }
  }

  /** Whether a message was deleted in the last moment, before it reached a queue. */
  function justDeleted(messageId: string): boolean {
    const at = recentlyDeleted.get(messageId)
    if (at === undefined) return false
    recentlyDeleted.delete(messageId)
    return now() - at < RECENT_DELETE_MS
  }

  /** A waiting message that was deleted in Discord: forget it without a word or a reaction. */
  function dropIfDeleted(name: string, ref: MessageRef | undefined): boolean {
    if (!ref || !cancelled.has(ref.messageId)) return false
    activity.drop(name, ref)
    log(`${name}: message ${ref.messageId} was deleted in Discord before its turn; dropped`)
    return true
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
      if (!rec || rec.closedAt || isPaused(rec, registry.list())) {
        if (ref) activity.mark(name, ref, null)
        return
      }
      if (dropIfDeleted(name, ref)) return
      let proc = live(rec)
      while (!free(rec, proc)) {
        await sleep(pollMs * 5)
        if (dropIfDeleted(name, ref)) return
        rec = registry.get(name)
        if (!rec || rec.closedAt || isPaused(rec, registry.list())) {
          if (ref) activity.mark(name, ref, null)
          return
        }
        proc = live(rec)
      }
      // Nothing waits between this check and the hand-over below.
      if (dropIfDeleted(name, ref)) return
      replyChat.set(name, chatId)

      const job = proc ? null : wakeableJob(rec)
      if (job && (await wakeTurn(rec, job, body, ref))) return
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
      await chat.send(chatId, NOT_PICKED_UP)
      return
    }
  }

  /**
   * The background job record of a session with no process, when starting the job again with its
   * saved options gives the record's settings. Null otherwise, and the message goes as a headless turn.
   */
  function wakeableJob(rec: SessionRecord): JobRecord | null {
    const job = jobsOfSession(claudeHome, [rec.claudeSessionId]).find((j) => j.sessionId === rec.claudeSessionId)
    if (!job) return null
    if (savedOptionsFit(job.respawnFlags, { model: rec.model, effort: rec.effort, mode: rec.permissionMode })) return job
    log(`${rec.name}: job ${job.id} was saved with other options than the record's; running a headless turn so the record's apply`)
    return null
  }

  /** The user entry a turn for this prompt starts with, and whether that turn has ended. */
  function promptTurn(entries: Entry[], text: string): { started: boolean; ended: boolean } {
    const at = entries.findIndex((e) => {
      const sig = turnSignal(e)
      return !!sig && 'start' in sig && sig.start === 'headless' && typeof e.message?.content === 'string' && e.message.content === text
    })
    if (at < 0) return { started: false, ended: false }
    for (let k = at + 1; k < entries.length; k++) if (turnSignal(entries[k])) return { started: true, ended: true }
    return { started: true, ended: false }
  }

  /**
   * Give a message to a background session that has a job record and no process by starting the job
   * again with the message as its prompt (`claude --bg --resume <id> -- <message>`). The turn runs in
   * the job's own process, so Claude Code updates the job's state when it ends and the Claude app stops
   * showing an old question as waiting for input. Later messages reach that process through its inbox.
   *
   * The message is given at most once. Returns false only when nothing started: `claude` could not be
   * run, or it failed and no process or transcript entry for the message showed up within
   * `wakeGraceMs`; the caller then runs a headless turn. Once anything may have started, this returns
   * true and never hands the message over a second time; a message that never shows up is marked failed.
   * The delivery waits until the turn ends, the process exits or the record is closed.
   */
  async function wakeTurn(rec: SessionRecord, job: JobRecord, body: string, ref?: MessageRef): Promise<boolean> {
    const name = rec.name
    const before = rec.claudeSessionId
    let path = findTranscript(claudeHome, before)
    let from = 0
    try {
      if (path) from = statSync(path).size
    } catch {}
    log(`${name}: no live process; starting background job ${job.id} again with the message as its prompt`)
    if (ref) activity.mark(name, ref, SQUARE.working, { stage: 'working', text: body })
    headlessRunning.add(name)
    try {
      let r: WakeResult
      try {
        r = await runner.wake({ sessionId: before, cwd: job.cwd ?? rec.cwd, prompt: body })
      } catch (err) {
        log(`${name}: could not run claude to start job ${job.id}: ${err instanceof Error ? err.message : err}`)
        if (ref) activity.mark(name, ref, SQUARE.waiting, { stage: 'held', text: body })
        return false
      }
      // Exit 0 or a timeout: the job may be running, so the message is never handed over again.
      const mayHaveStarted = r.timedOut || r.code === 0
      let sessionId = before
      if (r.code === 0 && r.jobId && r.jobId !== job.id) {
        // Claude Code started a copy: it runs under another session id with its own job record.
        log(`${name}: claude started job ${r.jobId}${r.copy ? ' as a copy' : ''} instead of continuing job ${job.id}`)
        if (r.sessionId) {
          noteSessionId(registry, name, before, r.sessionId, log)
          if (registry.get(name)?.claudeSessionId === r.sessionId) {
            sessionId = r.sessionId
            path = findTranscript(claudeHome, sessionId)
            from = 0
          }
        }
        // One sidebar row per thread: the old job's record goes once nothing runs it.
        if (sessionId !== before && !findLive(claudeHome, before, deps.isAlive)) {
          const cleared = await runner.clearJob(job.id, { worktreeGone: false }).catch((err) => (log(`${name}: job ${job.id}: ${err instanceof Error ? err.message : err}`), 'none' as const))
          if (cleared !== 'none') log(`${name}: job ${job.id} record deleted; the session goes on as job ${r.jobId}`)
        }
      } else if (r.code !== 0 || r.timedOut) {
        log(`${name}: claude --bg ${r.timedOut ? 'timed out' : `exited ${r.code}`} starting job ${job.id}: ${r.detail}`)
      }

      // Watch the transcript for the message's own turn and its end.
      let t: Tailer | null = path ? new Tailer(path, { startOffset: from }) : null
      const seen: Entry[] = []
      const read = () => {
        if (!t || !existsSync(t.path)) {
          // Not written yet, or moved: read the file the session id names now, from its start.
          const found = findTranscript(claudeHome, sessionId)
          if (found && found !== t?.path) t = new Tailer(found, { startOffset: found === path ? from : 0 })
        }
        if (t) seen.push(...t.poll())
        return promptTurn(seen, body)
      }
      const watchStart = Date.now()
      let gotLive = false
      for (;;) {
        let turn = read()
        const cur = registry.get(name)
        if (turn.ended || !cur || cur.closedAt) {
          if (ref) activity.mark(name, ref, turn.ended ? SQUARE.done : null)
          return true
        }
        const proc = findLive(claudeHome, sessionId, deps.isAlive)
        if (proc) gotLive = true
        const waited = Date.now() - watchStart
        if (turn.started && !proc && (gotLive || waited > deliveryTimeoutMs)) {
          // The process is gone. Read once more in case the turn's end was written as it exited.
          turn = read()
          if (!turn.ended) log(`${name}: the session's process exited before the turn for the message ended`)
          if (ref) activity.mark(name, ref, turn.ended ? SQUARE.done : SQUARE.failed)
          return true
        }
        if (!turn.started && !mayHaveStarted && !gotLive && waited > wakeGraceMs) {
          // claude failed and nothing showed up: the caller runs a headless turn.
          log(`${name}: nothing started for job ${job.id}; running a headless turn instead`)
          if (ref) activity.mark(name, ref, SQUARE.waiting, { stage: 'held', text: body })
          return false
        }
        if (!turn.started && (mayHaveStarted || gotLive) && waited > Math.max(deliveryTimeoutMs, wakeGraceMs)) {
          log(`${name}: the message did not show up in the transcript of job ${r.jobId ?? job.id}`)
          if (ref) activity.mark(name, ref, SQUARE.failed)
          await chat.send(replyChat.get(name) ?? mainChat(rec), NOT_PICKED_UP).catch(() => {})
          return true
        }
        await sleep(pollMs)
      }
    } finally {
      headlessRunning.delete(name)
    }
  }

  /**
   * A message a previous bridge process handed over whose turn had not started when this one began.
   * Held in the session's queue, so nothing else is delivered meanwhile, until its turn starts (the
   * poll follows it from there). It is never handed over again, except when the transcript shows it
   * was shown to a running turn without its own turn. One that went through the inbox fails when the
   * session's process goes; one given to a process as its prompt fails when the prompt does not show
   * up in time.
   */
  async function followLeftover(name: string, item: Leftover, path: string, from: number): Promise<void> {
    const t = new Tailer(path, { startOffset: from })
    const seen: Entry[] = [...(item.after ?? [])]
    const began = Date.now()
    for (;;) {
      const rec = registry.get(name)
      if (!rec || rec.closedAt) return
      if (!activity.awaiting(item.ref.messageId)) return
      if (existsSync(t.path)) seen.push(...t.poll())
      if (item.msgId && sawFold(seen, item.text)) {
        activity.unawait(item.ref.messageId)
        log(`${name}: message ${item.msgId} was shown to a running turn; sending it again once the session is free`)
        const body = item.text.endsWith(RESENT_NOTE) ? item.text : item.text + RESENT_NOTE
        activity.hold(name, item.ref, body)
        await deliver(name, item.ref.chatId, body, item.ref)
        return
      }
      const lost = item.msgId ? !live(rec) : Date.now() - began > Math.max(deliveryTimeoutMs, wakeGraceMs)
      if (lost) {
        activity.unawait(item.ref.messageId)
        log(`${name}: message ${item.ref.messageId}, handed over by the previous bridge, ${item.msgId ? 'was still in the inbox when the session stopped' : 'never showed up in the transcript'}`)
        activity.mark(name, item.ref, SQUARE.failed)
        await chat.send(item.ref.chatId, NOT_PICKED_UP).catch(() => {})
        return
      }
      await sleep(pollMs)
    }
  }

  async function control(msg: ChatMessage, cmd: ControlCommand, name: string, ownerId: string): Promise<void> {
    const session = registry.get(name)
    if (!session) return
    if (cmd.kind === 'close') return closeCommand(msg, cmd.name, session, ownerId)
    if (cmd.kind === 'done') {
      // The task engine handles the owner's /done in task threads before it gets here.
      await chat.send(msg.chatId, msg.authorId === ownerId ? DONE_ONLY_IN_TASKS : NOT_OWNER)
      return
    }
    if (cmd.kind === 'rename') return renameCommand(msg, cmd.arg, session, ownerId)
    if (cmd.kind === 'cloud' || cmd.kind === 'local') {
      if (deps.cloud) return deps.cloud.command(msg, cmd.kind, session, ownerId)
      await chat.send(msg.chatId, 'Cloud runs are not available in this bridge.')
      return
    }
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

  const isTask = deps.isTask ?? (() => false)
  const closeTimeoutMs = deps.closeTimeoutMs ?? CLOSE_TIMEOUT_MS
  /** Threads being closed right now, and the closes started by the poll. */
  const closing = new Set<string>()
  const closes = new Set<Promise<unknown>>()

  /** `/close` or "close this thread" from Discord. */
  async function closeCommand(msg: ChatMessage, name: string | undefined, session: SessionRecord, ownerId: string): Promise<void> {
    if (msg.authorId !== ownerId) {
      await chat.send(msg.chatId, NOT_OWNER)
      return
    }
    const records = registry.list()
    const project = projectRecord(session, records)
    const choices = async (): Promise<ThreadChoice[]> =>
      project
        ? Promise.all(openThreads(project.name, records).map(async (rec) => ({ rec, label: await threadLabel(rec) })))
        : []
    if (!name) {
      if (session.kind === 'thread' && session.threadId === msg.chatId) {
        await closeThread(session.name)
        return
      }
      if (msg.parentId) {
        await chat.send(msg.chatId, 'Only branch threads and task threads can be closed.')
        return
      }
      await chat.send(msg.chatId, `${CLOSE_USAGE} ${threadList(await choices())}`)
      return
    }
    const all = await choices()
    const hits = matchThreads(name, all)
    if (hits.length === 0) {
      await chat.send(msg.chatId, `No open thread matches "${name}". ${threadList(all)}`)
      return
    }
    if (hits.length > 1) {
      await chat.send(msg.chatId, `"${name}" fits more than one thread; use the full name. ${threadList(hits)}`)
      return
    }
    const hit = hits[0]
    const closed = await closeThread(hit.rec.name)
    if (closed && msg.chatId !== hit.rec.threadId) await chat.send(msg.chatId, `Closed the thread ${hit.label}.`)
  }

  /** A thread's name as people see it: the one it was renamed to, else Discord's. */
  async function threadLabel(rec: SessionRecord): Promise<string> {
    return rec.threadName ?? (await chat.chatName(rec.threadId!).catch(() => branchSlug(rec)))
  }

  /**
   * `/rename <new name>` in a thread, or `/rename <thread name> to <new name>` in the project channel.
   * Only the Discord name changes. A closed thread is renamed and stays archived, locked and quiet.
   */
  async function renameCommand(msg: ChatMessage, arg: string, session: SessionRecord, ownerId: string): Promise<void> {
    if (msg.authorId !== ownerId) {
      await chat.send(msg.chatId, NOT_OWNER)
      return
    }
    const records = registry.list()
    const project = projectRecord(session, records)
    const choices = async (): Promise<ThreadChoice[]> =>
      project
        ? Promise.all(
            records
              .filter((r) => r.kind === 'thread' && r.parent === project.name && r.threadId)
              .map(async (rec) => ({ rec, label: await threadLabel(rec) })),
          )
        : []
    const usage = async () => `${RENAME_USAGE} ${threadList(await choices())}`
    let target: SessionRecord
    let wanted: string
    if (session.kind === 'thread' && session.threadId === msg.chatId) {
      target = session
      wanted = arg
    } else if (msg.parentId) {
      await chat.send(msg.chatId, 'Only threads that belong to a session can be renamed.')
      return
    } else {
      const m = /^(.+?)\s+to\s+(.+)$/is.exec(arg)
      if (!m) {
        await chat.send(msg.chatId, await usage())
        return
      }
      const all = await choices()
      const hits = matchThreads(m[1], all)
      if (hits.length !== 1) {
        await chat.send(msg.chatId, hits.length ? `"${m[1]}" fits more than one thread; use the full name. ${threadList(hits)}` : `No thread matches "${m[1]}". ${threadList(all)}`)
        return
      }
      target = hits[0].rec
      wanted = m[2]
    }
    // Replies about a closed thread go to the project channel; posting in the thread would reopen it.
    const replyTo = target.closedAt && msg.chatId === target.threadId ? (target.channelId ?? msg.chatId) : msg.chatId
    const name = tidyThreadName(wanted)
    if (!name) {
      await chat.send(replyTo, `Thread names are 1 to 100 characters. ${await usage()}`)
      return
    }
    const r = await chat.renameThread(target.threadId!, name, { closed: !!target.closedAt }).catch((err): RenameResult => ({ ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) }))
    if (!r.ok) {
      await chat.send(replyTo, renameFailure(r))
      return
    }
    registry.update(target.name, { threadName: r.name })
    log(`${target.name}: thread renamed`)
    const what = target.closedAt ? 'the closed thread' : msg.chatId === target.threadId ? 'this thread' : 'the thread'
    await chat.send(replyTo, `Renamed ${what} to ${r.name}.${r.leftOpen ? ' It could not be archived again; the owner can archive it in Discord.' : ''}`)
  }

  const realPath = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  const within = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`)

  /**
   * Close a branch or task thread: post what it leaves behind, stop its background session, remove its
   * worktree only when nothing would be lost, delete its branch only when its work is shown to be
   * merged (settleBranch), archive and lock the thread, and mark
   * the record closed so nothing more is delivered or posted for it. A task thread also settles its
   * task. Returns false when there was nothing to close.
   */
  async function closeThread(name: string): Promise<boolean> {
    if (closing.has(name)) return false
    closing.add(name)
    try {
      const rec = registry.get(name)
      if (!rec || rec.kind !== 'thread' || !rec.threadId || rec.closedAt) return false
      // Post what the session already wrote before it goes quiet.
      const cur = tailers.get(name)
      if (cur && existsSync(cur.tailer.path)) await drain(rec, cur.tailer, registry.list())
      registry.update(name, { closedAt: new Date(now()).toISOString(), closeRequestedAt: undefined })
      let extra: string[] = []
      if (isTask(name)) {
        try {
          extra = deps.taskClosing?.(name) ?? []
        } catch (err) {
          log(`${name}: settling the task: ${err instanceof Error ? err.message : err}`)
        }
      }
      activity.forget(name)
      tailers.delete(name)
      replyChat.delete(name)
      waitingNoted.delete(name)
      lastGrowth.delete(name)

      const proc = live(rec)
      const host = hostOf(proc)
      // Job records of this session, read before anything is stopped or removed.
      const jobs = jobsOfSession(claudeHome, [rec.claudeSessionId])
      let stopped = host === 'none'
      let stopFailed = false
      if (host === 'background') {
        stopped = proc?.jobId ? await runner.stop(proc.jobId).catch((err) => (log(`${name}: stopping: ${err instanceof Error ? err.message : err}`), false)) : false
        stopFailed = !stopped
      }
      // A worktree that another linked session or a running Claude process works in stays.
      const inUse = (top: string) => {
        const inside = (path: string) => within(path, top) || within(realPath(path), top)
        return (
          headlessRunning.has(name) ||
          registry.list().some((r) => r.name !== name && !r.closedAt && (inside(r.cwd) || (!!r.worktree && inside(r.worktree)))) ||
          liveSessions(claudeHome, deps.isAlive).some((s) => !!s.cwd && inside(s.cwd) && !(stopped && s.pid === proc?.pid))
        )
      }
      const tree = await runner.closeWorktree(worktreeOfRecord(claudeHome, rec, jobs, log), stopped, inUse).catch((err) => (log(`${name}: worktree: ${err instanceof Error ? err.message : err}`), null))
      const fate = await settleThreadBranch(rec, jobs, tree)
      await clearJobs(rec, jobs, { proc, stopped, tree, keepBranch: !fate?.deleted })
      await chat.send(rec.threadId, closingNote({ rec, tree, host, stopFailed, extra, branch: fate })).catch(() => {})
      await chat.closeThread(rec.threadId).catch(() => {})
      const branchWords = fate ? branchLog(fate) : tree?.branch ? `branch ${tree.branch} kept` : ''
      log(`${name}: thread closed (session ${stopped ? 'stopped or not running' : `left in ${host}`}${tree ? `, worktree ${tree.removed ? 'removed' : 'kept'}` : ''}${branchWords ? `, ${branchWords}` : ''})`)
      return true
    } finally {
      closing.delete(name)
    }
  }

  /**
   * The closing thread's branch, deleted or kept by settleBranch. It is the worktree's branch, or when
   * no worktree was found, the branch a job record of the session names. Null when there is none.
   */
  async function settleThreadBranch(rec: SessionRecord, jobs: JobRecord[], tree: WorktreeState | null): Promise<BranchFate | null> {
    const job = jobs.find((j) => j.worktreeBranch && j.cwd)
    const target =
      tree?.branch && tree.root
        ? { repo: tree.root, branch: tree.branch, worktreeGone: tree.removed }
        : !tree && job
          ? { repo: job.cwd!, branch: job.worktreeBranch!, worktreeGone: !(job.worktreePath && existsSync(job.worktreePath)) }
          : tree?.branch && job
            ? { repo: job.cwd!, branch: tree.branch, worktreeGone: tree.removed }
            : null
    if (!target) return null
    return runner.settleBranch(target, deps.github).catch((err) => (log(`${rec.name}: branch ${target.branch}: ${err instanceof Error ? err.message : err}`), null))
  }

  /**
   * Remove a closing thread's background job records, so none stays in Claude Code's job list or the
   * Claude app. A job a live process still uses (a session left open elsewhere) stays. `claude rm` is
   * used only once the worktree is gone, since it removes a job's worktree too. A branch it deletes is
   * put back only when `keepBranch` says the branch is to be kept.
   */
  async function clearJobs(rec: SessionRecord, jobs: JobRecord[], o: { proc: LiveSession | null; stopped: boolean; tree: WorktreeState | null; keepBranch: boolean }): Promise<void> {
    const others = liveSessions(claudeHome, deps.isAlive).filter((s) => !(o.stopped && s.pid === o.proc?.pid))
    for (const job of jobs) {
      const used = others.some((s) => s.jobId === job.id || s.sessionId === rec.claudeSessionId || s.hostSessionId === rec.claudeSessionId)
      if (used) {
        log(`${rec.name}: job ${job.id} is still used by a running session; its record stays`)
        continue
      }
      const worktreeGone = o.tree ? o.tree.removed : !(job.worktreePath && existsSync(job.worktreePath))
      const branch = !o.keepBranch
        ? undefined
        : o.tree?.branch && o.tree.root
          ? { repo: o.tree.root, name: o.tree.branch }
          : job.worktreeBranch && job.cwd
            ? { repo: job.cwd, name: job.worktreeBranch }
            : undefined
      const r = await runner.clearJob(job.id, { worktreeGone, ...(branch ? { branch } : {}) }).catch((err) => (log(`${rec.name}: job ${job.id}: ${err instanceof Error ? err.message : err}`), 'none' as const))
      if (r !== 'none') log(`${rec.name}: job ${job.id} ${r === 'removed' ? 'removed with claude rm' : 'record deleted'}`)
    }
  }

  /** A close asked for with `branch close` happens once the session is free, or after the timeout. */
  function closeWhenFree(rec: SessionRecord): boolean {
    if (rec.kind !== 'thread' || !rec.closeRequestedAt) return false
    if (closing.has(rec.name)) return true
    const asked = Date.parse(rec.closeRequestedAt) || 0
    const overdue = now() - asked >= closeTimeoutMs
    if (!overdue && !free(rec, live(rec))) return false
    if (overdue) log(`${rec.name}: closing after waiting ${Math.round(closeTimeoutMs / 60_000)} minutes for the session to be free`)
    const p = closeThread(rec.name).catch((err) => log(`${rec.name}: closing: ${err instanceof Error ? err.message : err}`))
    closes.add(p)
    void p.finally(() => closes.delete(p))
    return true
  }

  /** Handle one Discord message. Resolves once it is queued (deliveries) or handled (control). */
  async function handleMessage(msg: ChatMessage): Promise<void> {
    const config = registry.readConfig()
    if (!config || msg.guildId !== config.guildId) return
    const records = registry.list()
    // A thread a cloud run works in, under a linked channel: the cloud handles it.
    if (msg.parentId && deps.cloud && !records.some((x) => x.threadId === msg.chatId) && (await deps.cloud.isCloudThread(msg.chatId))) return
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
    if (justDeleted(msg.id)) {
      log(`${r.deliverTo}: message ${msg.id} was deleted in Discord before its turn; dropped`)
      return
    }
    // Read again from Discord: already taken in here, or left in flight by the previous bridge, whose
    // record the first poll settles.
    if (taken.has(msg.id) || registry.getInflight(r.deliverTo).some((i) => i.messageId === msg.id)) {
      log(`${r.deliverTo}: message ${msg.id} was already taken in; not delivered again`)
      return
    }
    const ref = { chatId: msg.chatId, messageId: msg.id }
    activity.hold(r.deliverTo, ref, text, msg.attachments)
    queueMessage(r.deliverTo, msg.chatId, text, ref, msg.attachments)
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
      const tree = rec.kind === 'thread' ? worktreeFromEntry(e, rec.claudeSessionId) : undefined
      if (tree !== undefined && (tree ?? undefined) !== registry.get(rec.name)?.worktree) {
        registry.update(rec.name, { worktree: tree ?? undefined })
        log(tree ? `${rec.name}: session works in the worktree ${tree}` : `${rec.name}: session left its worktree`)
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
      for (const name of [...tailers.keys()]) if (!records.some((r) => r.name === name && !r.closedAt)) tailers.delete(name)
      for (const rec of records) {
        if (!rec.channelId || rec.closedAt || closing.has(rec.name)) continue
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
          let from = 0
          try {
            from = statSync(cur.tailer.path).size
          } catch {}
          for (const i of registry.getInflight(rec.name)) take(i.messageId)
          for (const m of activity.settle(rec.name, readEntries(cur.tailer.path), mainChat(rec))) {
            if (m.how === 'follow') {
              const path = cur.tailer.path
              void enqueue(rec.name, () => followLeftover(rec.name, m, path, from))
            } else queueMessage(rec.name, m.ref.chatId, m.how === 'resend' && !m.text.endsWith(RESENT_NOTE) ? m.text + RESENT_NOTE : m.text, m.ref, m.attachments)
          }
        }
        await drain(rec, cur.tailer, records)
        if (closeWhenFree(rec)) continue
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
      const all = [...queues.values(), ...closes]
      const done = await Promise.race([Promise.all(all).then(() => true), sleep(pollMs * 2).then(() => false)])
      if (!done) {
        await poll()
        continue
      }
      const after = [...queues.values(), ...closes]
      if (after.length === all.length && after.every((p, i) => p === all[i])) break
    }
    await activity.flush()
  }

  /**
   * Give a session a claude-discord message (hidden from Discord by its prefix) through the same
   * one-at-a-time queue as Discord messages.
   */
  function tell(name: string, text: string): void {
    const rec = registry.get(name)
    if (!rec || rec.closedAt) return
    void enqueue(name, () => deliver(name, rec.threadId ?? rec.channelId!, text))
  }

  return { handleMessage, messagesDeleted, poll, idle, tell, closeThread, live: (r: SessionRecord) => live(r), turnOpen: (name: string) => !!activity.current(name) }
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
