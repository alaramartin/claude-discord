/**
 * Messages sent to linked chats while the bridge was not connected (laptop closed, asleep, offline).
 * Discord does not replay them, so the bridge keeps, per chat, the id of the last message it handled
 * and reads what came after when it connects again. Recent ones are delivered as if they had just
 * arrived; older ones wait for the owner to say yes or no, until the question about them expires.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomBytes } from 'crypto'
import type { ChatMessage, ChatPort } from './bridge'
import type { DiscordApi, ListedMessage } from './discord-api'
import { formatWhen } from './link'
import { renderMentions } from './mentions'
import { route, isPaused, type Route } from './routing'
import { projectOf, type Config, type Registry, type SessionRecord } from './registry'
import { compareIds } from './tasks'

export const PAUSED_MARK = '⏸️'
export const SKIPPED_MARK = '⏭️'
export const DEFAULT_ASK_AFTER_MINUTES = 5
export const DEFAULT_EXPIRE_AFTER_HOURS = 24
/** How long an expired question is remembered, so a reply to it gets a note. */
const EXPIRED_KEEP_MS = 30 * 24 * 60 * 60_000
const EXPIRY_CHECK_MS = 60_000

/** The id Discord would give a message created at this time (ms). */
export function snowflakeAt(ms: number): string {
  return ((BigInt(Math.max(ms, 1420070400000)) - 1420070400000n) << 22n).toString()
}

/** When Discord created the message with this id (ms), or NaN for an id that is not a snowflake. */
export function snowflakeTime(id: string): number {
  try {
    return Number((BigInt(id) >> 22n) + 1420070400000n)
  } catch {
    return NaN
  }
}

export type BacklogItem = { id: string; ts: number; authorId: string; route: Route }
export type BacklogAction = 'pass' | 'ask' | 'skip-mark' | 'skip-silent'

/**
 * What to do with each missed message of one project, oldest first (all its chats together).
 * - A cut-off from the owner is applied whatever its age. Messages before it get ⏭️; messages after
 *   it are dropped, as they would have been live, until a reconnect from the owner, which is applied
 *   in order too.
 * - Dropped messages (bots, strangers, notices) are skipped silently.
 * - Other control commands run when recent and are skipped with ⏭️ when old.
 * - Ordinary messages are passed on when recent and asked about when old.
 */
export function classifyBacklog(items: BacklogItem[], opts: { now: number; askAfterMs: number }): BacklogAction[] {
  const isCut = (i: BacklogItem) => 'control' in i.route && i.route.control.kind === 'cutoff'
  const isReconnect = (i: BacklogItem) => 'control' in i.route && i.route.control.kind === 'reconnect'
  const firstCut = items.findIndex(isCut)
  let paused = false
  return items.map((i, k) => {
    if (isCut(i)) {
      paused = true
      return 'pass'
    }
    if (paused) {
      if (isReconnect(i)) {
        paused = false
        return 'pass'
      }
      return 'skip-silent'
    }
    if ('drop' in i.route) return 'skip-silent'
    if (firstCut >= 0 && k < firstCut) return 'skip-mark'
    const recent = opts.now - i.ts < opts.askAfterMs
    // /local is handled whatever its age: it brings a chat back from the cloud.
    if ('control' in i.route && i.route.control.kind === 'local') return 'pass'
    if ('control' in i.route) return recent ? 'pass' : 'skip-mark'
    return recent ? 'pass' : 'ask'
  })
}

/** "yes", "no", "yes 2", "no 1,3" (y and n too). Picks are 1-based; null means all. */
export function parseAnswer(text: string): { yes: boolean; picks: number[] | null } | null {
  const m = /^\s*(yes|y|no|n)\b\s*([\d,\s]*?)\s*[.!]?\s*$/i.exec(text)
  if (!m) return null
  const picks = m[2]
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
  return { yes: m[1].toLowerCase().startsWith('y'), picks: picks.length ? picks : null }
}

/** A message waiting for a decision. */
export type Waiting = {
  id: string
  chatId: string
  parentId: string | null
  authorId: string
  authorName: string
  content: string
  attachments: ChatMessage['attachments']
  timestamp: string
  /** The bot's question about it, and its number in that question's list. */
  questionId?: string
  n?: number
  /** Deleted in Discord: an answer covers it, but it is never delivered. Its number stays taken. */
  deleted?: boolean
  /** When the question was asked. Without it, the time in the question's id counts. */
  askedAt?: string
  /**
   * Something was posted in the chat after the question, so it is not the latest message there.
   * Only a Discord reply to the question answers it then.
   */
  passed?: boolean
}

/** A question that expired: its messages were dropped, and the question is edited to say so. */
export type Expired = { questionId: string; chatId: string; at: string; count: number; text: string; edited: boolean }

/** When a waiting message's question was asked (ms). */
function askedAt(w: Waiting): number {
  const t = w.askedAt ? Date.parse(w.askedAt) : NaN
  return Number.isFinite(t) ? t : snowflakeTime(w.questionId ?? '')
}

function duration(ms: number): string {
  const hours = ms / 3_600_000
  if (Number.isInteger(hours)) return hours === 1 ? '1 hour' : `${hours} hours`
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

/** What an expired question is edited to say. */
export function expiredText(items: Waiting[], expireMs: number): string {
  const live = items.filter((w) => !w.deleted)
  const one = live.length <= 1
  const head = `This question expired: nobody answered within ${duration(expireMs)}, so ${one ? 'the message was' : 'these messages were'} not delivered to Claude.`
  const tail = one ? 'Send it again if it still matters.' : 'Send them again if they still matter.'
  if (items.length === 1) return `${head} ${tail}`
  const list = live.map((w) => `${w.n}. > ${(w.content.split('\n')[0] || '(attachment)').slice(0, 80)}`).join('\n')
  return `${head.replace(/\.$/, ':')}\n${list}\n${tail}`
}

/** The bot's reply to an answer given to an expired question. */
export function expiredNote(count: number): string {
  return count === 1
    ? 'That question expired, so the message was not delivered. Send it again if it still matters.'
    : 'That question expired, so its messages were not delivered. Send them again if they still matter.'
}

/** The people a question mentions: each author once, so they know it is waiting, and the owner, who decides. */
export function questionMentions(items: Waiting[], ownerId: string): string[] {
  return [...new Set([...items.map((i) => i.authorId), ownerId])]
}

/** The question the bot posts. Only the owner answers it. */
export function questionText(items: Waiting[], ownerId: string): string {
  const authors = [...new Set(items.map((i) => i.authorId))].filter((id) => id !== ownerId).map((id) => `<@${id}> `).join('')
  if (items.length === 1) {
    return `${authors}The laptop was unreachable when this message arrived; it is reachable now. <@${ownerId}>, should Claude start on it? Answer yes or no.`
  }
  const list = items.map((i, k) => `${k + 1}. > ${(i.content.split('\n')[0] || '(attachment)').slice(0, 80)}`).join('\n')
  return `${authors}The laptop was unreachable when these messages arrived; it is reachable now. <@${ownerId}>, should Claude start on them?\n${list}\nAnswer yes or no for all of them, or pick some: yes 2, no 1,3.`
}

type State = { initialized: boolean; watermarks: Record<string, string>; waiting: Waiting[]; expired: Expired[] }

function openState(home: string) {
  const path = join(home, 'catchup.json')
  return {
    load(): State {
      try {
        const s = JSON.parse(readFileSync(path, 'utf8')) as State
        return { initialized: !!s.initialized, watermarks: s.watermarks ?? {}, waiting: s.waiting ?? [], expired: s.expired ?? [] }
      } catch {
        return { initialized: false, watermarks: {}, waiting: [], expired: [] }
      }
    },
    save(s: State): void {
      mkdirSync(home, { recursive: true, mode: 0o700 })
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, path)
    },
    exists: () => existsSync(path),
  }
}

export type CatchUpDeps = {
  registry: Registry
  api: DiscordApi
  chat: ChatPort
  /** Hands a message to the bridge exactly as if it had just arrived. */
  deliver: (m: ChatMessage) => Promise<void>
  log: (line: string) => void
  now?: () => number
  sweepEveryMs?: number
  /** The bot's cloud markers update records; returns true for such a marker. */
  observe?: (m: ChatMessage) => boolean
  /** Threads without a record that a cloud run works in. */
  isCloudThread?: (threadId: string) => Promise<boolean>
}

type Chat = { chatId: string; parentId: string | null; project: SessionRecord; record?: SessionRecord }

export function createCatchUp(deps: CatchUpDeps) {
  const { registry, api, chat, log } = deps
  const now = deps.now ?? Date.now
  const store = openState(registry.home)
  /** Message ids handled by this process, live or by a sweep. */
  const handled = new Set<string>()
  /**
   * Chats swept since the last (re)connect. Until a chat is swept, live messages there do not move its
   * watermark, so the sweep still reads what came before them.
   */
  const swept = new Set<string>()
  let sweepWanted = true
  let lastSweep = -Infinity
  let sweeping = false
  let lastExpiry = -Infinity
  /** The newest message id seen per chat, live or by a sweep: a question posted before it is passed already. */
  const latest = new Map<string, string>()
  const seen = (chatId: string, id: string) => {
    const cur = latest.get(chatId)
    if (!cur || compareIds(id, cur) > 0) latest.set(chatId, id)
  }
  const expireAfterMs = (config: Config) => (config.catchUpExpireAfterHours ?? DEFAULT_EXPIRE_AFTER_HOURS) * 3_600_000
  const fail = (what: string) => (err: unknown) => log(`catch-up: ${what}: ${err instanceof Error ? err.message : err}`)
  /**
   * Messages deleted in Discord lately, by id, with when. A sweep that read the state before a deletion
   * saves it afterwards; this keeps such a save from bringing a deleted message back.
   */
  const gone = new Map<string, number>()
  const GONE_KEEP_MS = 10 * 60_000
  const GONE_MAX = 5000

  /**
   * Mark deleted waiting messages, then drop a question's messages once all of them are deleted (the
   * question is then closed, and a yes or no in that chat is ordinary chat again). Numbers never shift,
   * so an answer by number cannot reach another message.
   */
  function tidy(s: State): void {
    for (const w of s.waiting) if (gone.has(w.id)) w.deleted = true
    const open = new Set(s.waiting.filter((w) => !w.deleted).map((w) => w.questionId ?? `none ${w.id}`))
    s.waiting = s.waiting.filter((w) => !w.deleted || (w.questionId !== undefined && open.has(w.questionId)))
  }
  const save = (s: State) => {
    tidy(s)
    store.save(s)
  }
  /**
   * Change the saved state: read it, apply the change and write it back with nothing awaited in
   * between, so a sweep and live messages never write over each other's changes.
   */
  function update<T>(change: (s: State) => T): T {
    const s = store.load()
    const out = change(s)
    save(s)
    return out
  }

  /** Linked chats: project channels, threads with records, and given active threads of linked channels. */
  function chats(records: SessionRecord[], active: { id: string; parentId: string }[]): Chat[] {
    const out = new Map<string, Chat>()
    for (const r of records) if (r.kind === 'project' && r.channelId) out.set(r.channelId, { chatId: r.channelId, parentId: null, project: r, record: r })
    for (const r of records) {
      if (r.kind !== 'thread' || !r.threadId || r.closedAt) continue
      const project = records.find((p) => p.kind === 'project' && p.name === projectOf(r)) ?? r
      out.set(r.threadId, { chatId: r.threadId, parentId: r.channelId ?? null, project, record: r })
    }
    for (const t of active) {
      if (out.has(t.id)) continue
      const project = records.find((p) => p.kind === 'project' && p.channelId === t.parentId)
      if (project) out.set(t.id, { chatId: t.id, parentId: t.parentId, project })
    }
    return [...out.values()]
  }

  function chatOf(m: { chatId: string; parentId: string | null }, records: SessionRecord[]): Chat | null {
    const known = chats(records, m.parentId ? [{ id: m.chatId, parentId: m.parentId }] : [])
    return known.find((c) => c.chatId === m.chatId) ?? null
  }

  const advance = (s: State, chatId: string, id: string) => {
    const cur = s.watermarks[chatId]
    if (!cur || compareIds(id, cur) > 0) s.watermarks[chatId] = id
  }

  function toChat(m: ListedMessage, c: Chat, guildId: string): ChatMessage {
    return {
      id: m.id,
      chatId: c.chatId,
      parentId: c.parentId,
      guildId,
      authorId: m.authorId,
      authorIsBot: m.authorIsBot,
      authorName: m.authorName,
      isSystem: !!m.isSystem,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      content: renderMentions(m.content, { user: (id) => m.mentions?.[id] ?? null, channel: () => null, role: () => null }),
      attachments: m.attachments ?? [],
    }
  }

  /**
   * Any message in a linked chat, at the time it was sent. The owner's yes or no answers the bot's
   * question in this chat when it is a Discord reply to the question, or when the question is the
   * latest message in the chat and has not expired. Returns true when the message was such an answer
   * (or an answer to an expired question, which gets a note); anything else is ordinary chat, and every
   * question asked before it stops being the latest message.
   */
  async function take(m: ChatMessage, config: Config, at: number): Promise<boolean> {
    const parsed = m.authorId === config.ownerId && !m.authorIsBot && !m.isSystem ? parseAnswer(m.content) : null
    const expireMs = expireAfterMs(config)
    type Outcome = { picked: Waiting[] } | { expired: number } | null
    const outcome = update((s): Outcome => {
      const open = s.waiting.filter((w) => w.chatId === m.chatId && w.questionId && w.questionId !== m.id)
      const of = (q: string) => open.filter((w) => w.questionId === q)
      const isExpired = (q: string) => at - askedAt(of(q)[0]) >= expireMs
      if (parsed) {
        const old = m.replyTo ? s.expired.find((e) => e.questionId === m.replyTo) : undefined
        if (old) return { expired: old.count }
        const replied = m.replyTo && of(m.replyTo).length ? m.replyTo : null
        if (replied && isExpired(replied)) return { expired: of(replied).filter((w) => !w.deleted).length }
        const newest = open.map((w) => w.questionId!).sort(compareIds).at(-1)
        const q = replied ?? (newest && !of(newest).some((w) => w.passed) && !isExpired(newest) ? newest : null)
        if (q) {
          const asked = of(q).sort((a, b) => (a.n ?? 0) - (b.n ?? 0))
          const picked = asked.filter((w) => !parsed.picks || parsed.picks.includes(w.n ?? 0))
          if (picked.length) {
            s.waiting = s.waiting.filter((w) => !picked.includes(w))
            return { picked }
          }
        }
      }
      for (const w of open) if (compareIds(m.id, w.questionId!) > 0) w.passed = true
      return null
    })
    if (!outcome) return false
    if ('expired' in outcome) {
      await api.sendMessage(m.chatId, expiredNote(outcome.expired), { replyTo: m.id }).catch(fail(`noting an expired question in ${m.chatId}`))
      log(`catch-up: the owner answered an expired question in ${m.chatId}`)
      return true
    }
    const allowed = outcome.picked
    for (const w of allowed) {
      if (w.deleted || gone.has(w.id)) continue
      await chat.unreact(w.chatId, w.id, PAUSED_MARK).catch(fail(`removing ${PAUSED_MARK} from ${w.id}`))
      if (parsed!.yes) {
        const note = `(sent ${formatWhen(w.timestamp)}, while the laptop was unreachable; it may be out of date) `
        await deps.deliver({ id: w.id, chatId: w.chatId, parentId: w.parentId, guildId: config.guildId, authorId: w.authorId, authorIsBot: false, authorName: w.authorName, content: note + w.content, attachments: w.attachments })
      } else {
        await chat.react(w.chatId, w.id, SKIPPED_MARK).catch(fail(`${SKIPPED_MARK} on ${w.id}`))
      }
    }
    const deleted = allowed.filter((w) => w.deleted || gone.has(w.id)).length
    log(`catch-up: the owner answered ${parsed!.yes ? 'yes' : 'no'} for ${allowed.length} message(s) in ${m.chatId}${deleted ? ` (${deleted} deleted, skipped)` : ''}`)
    return true
  }

  /**
   * A message from the gateway. Returns true when it is already handled (a sweep got it first) or is an
   * answer to a catch-up question; the bridge then does nothing more with it.
   */
  async function onLive(m: ChatMessage): Promise<boolean> {
    const config = registry.readConfig()
    if (!config || m.guildId !== config.guildId) return false
    const records = registry.list()
    if (!chatOf(m, records)) return false
    if (handled.has(m.id)) return true
    handled.add(m.id)
    seen(m.chatId, m.id)
    if (swept.has(m.chatId)) update((s) => advance(s, m.chatId, m.id))
    return take(m, config, now())
  }

  async function listAfter(chatId: string, after: string): Promise<ListedMessage[]> {
    const out: ListedMessage[] = []
    let cursor = after
    for (let page = 0; page < 20; page++) {
      const batch = await api.listMessages(chatId, { after: cursor, limit: 100 })
      if (!batch.length) break
      batch.sort((a, b) => compareIds(a.id, b.id))
      out.push(...batch)
      cursor = batch[batch.length - 1].id
      if (batch.length < 100) break
    }
    return out
  }

  /** Read every linked chat from its watermark and handle what was missed. */
  async function sweep(): Promise<void> {
    const config = registry.readConfig()
    if (!config) return
    const records = registry.list()
    const active = await api.activeThreads(config.guildId).catch((err) => (fail('listing threads')(err), [] as { id: string; parentId: string }[]))
    const all: Chat[] = []
    for (const c of chats(records, active)) {
      // A cloud task thread under a linked channel is the cloud's, not the session's.
      if (!c.record && c.parentId && deps.isCloudThread && (await deps.isCloudThread(c.chatId).catch(() => false))) continue
      all.push(c)
    }
    const present = snowflakeAt(now())
    if (!store.load().initialized) {
      // First run: everything before now was handled live already.
      update((s) => {
        for (const c of all) {
          s.watermarks[c.chatId] = present
          swept.add(c.chatId)
        }
        s.initialized = true
      })
      return
    }
    const askAfterMs = (config.catchUpAskAfterMinutes ?? DEFAULT_ASK_AFTER_MINUTES) * 60_000
    const byProject = new Map<string, Chat[]>()
    for (const c of all) byProject.set(c.project.name, [...(byProject.get(c.project.name) ?? []), c])

    for (const [, group] of byProject) {
      const project = group[0].project
      if (isPaused(project, records)) {
        // A cut-off project is not caught up; when it is turned back on, it starts from the present.
        update((s) => {
          for (const c of group) {
            s.watermarks[c.chatId] = present
            swept.add(c.chatId)
          }
        })
        continue
      }
      const backlog: { m: ChatMessage; ts: number }[] = []
      for (const c of group) {
        const start = update((s) => (s.watermarks[c.chatId] ??= c.record ? snowflakeAt(Date.parse(c.record.createdAt) || now()) : present))
        let listed: ListedMessage[]
        try {
          listed = await listAfter(c.chatId, start)
        } catch (err) {
          fail(`reading ${c.chatId}`)(err)
          continue
        }
        for (const m of listed) backlog.push({ m: toChat(m, c, config.guildId), ts: Date.parse(m.timestamp) || now() })
      }
      backlog.sort((a, b) => compareIds(a.m.id, b.m.id))

      // The bot's "Cloud mode on" and "off" markers say which chats moved to the cloud meanwhile. In a
      // chat that is in the cloud now, cloud runs handle what was sent; only the owner's /local is kept.
      let current = records
      if (deps.observe) {
        let changed = false
        for (const b of backlog) if (b.m.authorIsBot && deps.observe(b.m)) changed = true
        if (changed) current = registry.list()
      }
      const cloudNow = (chatId: string) => current.find((r) => (r.kind === 'thread' ? r.threadId === chatId : r.channelId === chatId && r.kind === 'project'))?.cloud
      for (let k = backlog.length - 1; k >= 0; k--) {
        const m = backlog[k].m
        if (!cloudNow(m.chatId)) continue
        const isLocal = m.authorId === config.ownerId && /^[/!]local\s*$/i.test(m.content.trim())
        if (!isLocal) {
          handled.add(m.id)
          update((s) => advance(s, m.chatId, m.id))
          backlog.splice(k, 1)
        }
      }

      // Answers to questions asked before are answers, not new work.
      const fresh: typeof backlog = []
      for (const b of backlog) {
        // Handled live already, maybe while this chat waited for its sweep: the watermark moves past it too.
        update((s) => advance(s, b.m.chatId, b.m.id))
        if (handled.has(b.m.id)) continue
        handled.add(b.m.id)
        seen(b.m.chatId, b.m.id)
        if (await take(b.m, config, b.ts)) continue
        fresh.push(b)
      }
      const actions = classifyBacklog(
        fresh.map((b) => ({ id: b.m.id, ts: b.ts, authorId: b.m.authorId, route: route({ channelId: b.m.chatId, parentId: b.m.parentId, authorId: b.m.authorId, authorIsBot: b.m.authorIsBot, isSystem: b.m.isSystem, content: b.m.content }, current, config) })),
        { now: now(), askAfterMs },
      )
      const asked: Waiting[] = []
      for (let k = 0; k < fresh.length; k++) {
        const m = fresh[k].m
        switch (actions[k]) {
          case 'pass':
            if (gone.has(m.id)) break
            await deps.deliver(m).catch(fail(`delivering ${m.id}`))
            break
          case 'ask':
            if (gone.has(m.id)) break
            asked.push({ id: m.id, chatId: m.chatId, parentId: m.parentId, authorId: m.authorId, authorName: m.authorName, content: m.content, attachments: m.attachments, timestamp: new Date(fresh[k].ts).toISOString() })
            await chat.react(m.chatId, m.id, PAUSED_MARK).catch(fail(`${PAUSED_MARK} on ${m.id}`))
            break
          case 'skip-mark':
            await chat.react(m.chatId, m.id, SKIPPED_MARK).catch(fail(`${SKIPPED_MARK} on ${m.id}`))
            break
        }
      }
      // One question per chat, as a reply to its oldest waiting message.
      for (const chatId of [...new Set(asked.map((w) => w.chatId))]) {
        const items = asked.filter((w) => w.chatId === chatId)
        try {
          const sent = await api.sendMessage(chatId, questionText(items, config.ownerId), { mentionUserIds: questionMentions(items, config.ownerId), replyTo: items[0].id })
          const askedAt = new Date(now()).toISOString()
          // A message that arrived while the question was being sent may already be after it.
          const after = latest.get(chatId)
          const passed = !!after && compareIds(after, sent.id) > 0
          items.forEach((w, k) => Object.assign(w, { questionId: sent.id, n: k + 1, askedAt }, passed ? { passed } : {}))
          log(`catch-up: asked about ${items.length} message(s) in ${chatId}`)
        } catch (err) {
          fail(`asking in ${chatId}`)(err)
        }
        update((s) => s.waiting.push(...items))
      }
      for (const c of group) swept.add(c.chatId)
    }
  }

  /**
   * Drop the messages of questions nobody answered in time, and edit each such question to say so.
   * Only edits: an expired question gets no new message, however many expire at once.
   */
  async function expire(): Promise<void> {
    const config = registry.readConfig()
    if (!config) return
    const expireMs = expireAfterMs(config)
    const t = now()
    const due = update((s) => {
      const questions = new Map<string, Waiting[]>()
      for (const w of s.waiting) if (w.questionId) questions.set(w.questionId, [...(questions.get(w.questionId) ?? []), w])
      for (const [questionId, items] of questions) {
        if (t - askedAt(items[0]) < expireMs) continue
        items.sort((a, b) => (a.n ?? 0) - (b.n ?? 0))
        s.waiting = s.waiting.filter((w) => w.questionId !== questionId)
        const count = Math.max(1, items.filter((w) => !w.deleted).length)
        s.expired.push({ questionId, chatId: items[0].chatId, at: new Date(t).toISOString(), count, text: expiredText(items, expireMs), edited: false })
        log(`catch-up: a question in ${items[0].chatId} expired; ${items.length} message(s) not delivered`)
      }
      s.expired = s.expired.filter((e) => t - Date.parse(e.at) < EXPIRED_KEEP_MS)
      return s.expired.filter((e) => !e.edited)
    })
    for (const e of due) {
      await api.editMessage(e.chatId, e.questionId, e.text).catch(fail(`editing the expired question ${e.questionId}`))
      // Marked even when the edit failed, so a question that cannot be edited is not tried again and again.
      update((s) => s.expired.filter((x) => x.questionId === e.questionId).forEach((x) => (x.edited = true)))
    }
  }

  /** Called often by the bridge loop; sweeps when asked to and every few minutes, then expires old questions. */
  async function tick(): Promise<void> {
    if (sweeping) return
    const sweepDue = sweepWanted || now() - lastSweep >= (deps.sweepEveryMs ?? 5 * 60_000)
    if (!sweepDue && now() - lastExpiry < EXPIRY_CHECK_MS) return
    sweeping = true
    try {
      if (sweepDue) {
        sweepWanted = false
        lastSweep = now()
        await sweep().catch(fail('sweep'))
      }
      // After the sweep, so an answer sent in time while the bridge was away still counts.
      lastExpiry = now()
      await expire().catch(fail('expiring questions'))
    } finally {
      sweeping = false
    }
  }

  /** Messages deleted in Discord: a held one is never delivered by a later yes. */
  function messagesDeleted(refs: { chatId: string; messageId: string }[]): void {
    const t = now()
    for (const r of refs) gone.set(r.messageId, t)
    for (const [id, at] of gone) {
      if (t - at < GONE_KEEP_MS && gone.size <= GONE_MAX) break
      gone.delete(id)
    }
    const s = store.load()
    const hit = s.waiting.filter((w) => gone.has(w.id) && !w.deleted)
    if (!hit.length) return
    save(s)
    log(`catch-up: ${hit.length} held message(s) deleted in Discord; they will not be delivered`)
  }

  return {
    onLive,
    messagesDeleted,
    tick,
    sweep,
    expire,
    /** Read missed messages on the next tick (connected or reconnected). */
    sweepSoon: () => {
      sweepWanted = true
      swept.clear()
    },
    waiting: () => store.load().waiting,
  }
}

export type CatchUp = ReturnType<typeof createCatchUp>
