import { readFileSync, statSync } from 'fs'
import { randomUUID } from 'crypto'
import { basename } from 'path'

const BASE = 'https://discord.com/api/v10'

/** Default per-file upload limit; servers with boosts allow more. docs.discord.com/developers/reference#uploading-files */
export const MAX_FILE_BYTES = 20 * 1024 * 1024
/** Largest whole request when sending a message. docs.discord.com/developers/resources/message#create-message */
export const MAX_REQUEST_BYTES = 25 * 1024 * 1024
/** Attachments per message. */
export const MAX_FILES = 10

export type FileToSend = { path: string; name?: string }

export type ListedMessage = {
  id: string
  authorId: string
  authorName: string
  authorIsBot: boolean
  content: string
  timestamp: string
  reactions: { emoji: string; me: boolean }[]
  /** Set when the message is a Discord reply. */
  replyTo?: string
  /** One of Discord's own notices (thread created, pin, join, ...) rather than a person's message. */
  isSystem?: boolean
  /** Posted by a webhook. */
  isWebhook?: boolean
  attachments?: { name: string; type?: string | null; size: number; url: string }[]
  /** Names of the users the message mentions, by id. */
  mentions?: Record<string, string>
}

type RawMessage = {
  id: string
  type?: number
  webhook_id?: string
  author: { id: string; username: string; global_name?: string | null; bot?: boolean }
  member?: { nick?: string | null }
  content: string
  timestamp: string
  reactions?: { emoji: { name: string | null; id: string | null }; me: boolean }[]
  message_reference?: { message_id?: string }
  attachments?: { filename: string; content_type?: string; size: number; url: string }[]
  mentions?: { id: string; username: string; global_name?: string | null }[]
}

function listed(m: RawMessage): ListedMessage {
  const out: ListedMessage = {
    id: m.id,
    authorId: m.author.id,
    authorName: m.author.global_name || m.author.username,
    authorIsBot: !!m.author.bot,
    content: m.content,
    timestamp: m.timestamp,
    reactions: (m.reactions ?? []).map((r) => ({ emoji: r.emoji.id ? `${r.emoji.name}:${r.emoji.id}` : (r.emoji.name ?? ''), me: r.me })),
  }
  if (m.message_reference?.message_id) out.replyTo = m.message_reference.message_id
  if (m.webhook_id) out.isWebhook = true
  // Types 0 (default) and 19 (reply) are written by people; the rest are notices.
  if (m.type !== undefined && m.type !== 0 && m.type !== 19) out.isSystem = true
  if (m.attachments?.length) out.attachments = m.attachments.map((a) => ({ name: a.filename, type: a.content_type ?? null, size: a.size, url: a.url }))
  if (m.mentions?.length) out.mentions = Object.fromEntries(m.mentions.map((u) => [u.id, u.global_name || u.username]))
  return out
}

export type Member = { id: string; username: string; displayName: string }

export type DiscordApi = {
  getBotUser(): Promise<{ id: string; username: string }>
  listGuilds(): Promise<{ id: string; name: string }[]>
  /** Private text channel: @everyone cannot view it; the bot and each memberId can view, read history, send, send in threads, create public threads, attach files, add reactions. */
  createPrivateChannel(opts: {
    guildId: string
    name: string
    botId: string
    memberIds: string[]
    topic?: string
    categoryId?: string
  }): Promise<{ id: string; name: string }>
  /** Give one user access to an existing private channel (member permission overwrite). */
  addMember(channelId: string, userId: string): Promise<void>
  removeMember(channelId: string, userId: string): Promise<void>
  /** Resolve a handle to a server member. Strips a leading "@", matches username exactly (case-insensitive); returns null when there is no exact match. */
  findMember(guildId: string, handle: string): Promise<Member | null>
  /** Invite link to the server for someone who is not a member yet. Defaults: single use, expires in 7 days, unique. */
  createInvite(
    channelId: string,
    opts?: { maxUses?: number; maxAgeSeconds?: number },
  ): Promise<{ code: string; url: string }>
  deleteChannel(channelId: string): Promise<void>
  /** Post a plain message. Mentions in the text do not ping anyone. */
  sendMessage(channelId: string, text: string, opts?: { mentionUserIds?: string[]; replyTo?: string }): Promise<{ id: string }>
  /** Text channel everyone in the server can view, post and react in. */
  createPublicChannel(opts: { guildId: string; name: string; botId: string; topic?: string }): Promise<{ id: string; name: string }>
  getMessage(channelId: string, messageId: string): Promise<ListedMessage>
  /** Messages newest first: before a message, or after one (then oldest first), at most 100. */
  listMessages(channelId: string, opts: { before?: string; after?: string; limit?: number }): Promise<ListedMessage[]>
  /** Active threads in a server, with their parent channels. */
  activeThreads(guildId: string): Promise<{ id: string; parentId: string }[]>
  /** Add or remove the bot's own reaction. */
  react(channelId: string, messageId: string, emoji: string): Promise<void>
  unreact(channelId: string, messageId: string, emoji: string): Promise<void>
  /** Replace the text of a message the bot posted. */
  editMessage(channelId: string, messageId: string, text: string): Promise<void>
  /** Ids of the users who reacted with this emoji. */
  reactionUsers(channelId: string, messageId: string, emoji: string): Promise<string[]>
  /**
   * Post files, with optional text, as one message. Checks the count and size limits before
   * uploading. Mentions in the text do not ping anyone.
   */
  sendFiles(channelId: string, files: FileToSend[], text?: string): Promise<{ id: string; attachments: { name: string; size: number }[] }>
  /** Public thread in a text channel, started from a message when `fromMessageId` is given. */
  createThread(channelId: string, name: string, fromMessageId?: string): Promise<{ id: string; name: string }>
  /** Make a user a member of a thread, so it shows in their channel list. */
  addThreadMember(threadId: string, userId: string): Promise<void>
  removeThreadMember(threadId: string, userId: string): Promise<void>
  /** Name of a channel or thread. */
  getChannelName(channelId: string): Promise<string>
  /** Display name of a user: global name, else username. */
  getUserName(userId: string): Promise<string>
  /**
   * Rename a thread without waiting out a rate limit. An archived thread is unarchived for the rename
   * and archived again; with `closed`, the thread always ends archived and locked.
   */
  renameThread(threadId: string, name: string, opts: { closed: boolean }): Promise<RenameResult>
}

export type RenameResult =
  | { ok: true; name: string; /** Set when the thread could not be archived again afterwards. */ leftOpen?: boolean }
  | { ok: false; reason: 'rate-limited'; retryAfterMs: number }
  | { ok: false; reason: 'permission'; permission: string }
  | { ok: false; reason: 'error'; message: string }

/** A thread name as Discord takes it: spaces tidied, 1 to 100 characters. Null when it does not fit. */
export function tidyThreadName(raw: string): string | null {
  const name = raw.replace(/\s+/g, ' ').trim()
  return name.length >= 1 && name.length <= 100 ? name : null
}

export class DiscordApiError extends Error {
  status: number
  code?: number
  hint?: string
  /** For a 429: how long Discord asks to wait, ms. */
  retryAfterMs?: number
  constructor(message: string, status: number, code?: number, hint?: string, retryAfterMs?: number) {
    super(message)
    this.name = 'DiscordApiError'
    this.status = status
    this.code = code
    this.hint = hint
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * Discord answered with success but the reply had no usable content (seen through a local proxy). The
 * request took effect; what is missing is the answer, such as the id of what was made.
 */
export class EmptyReplyError extends DiscordApiError {
  constructor(message: string, status: number, hint?: string) {
    super(message, status, undefined, hint)
    this.name = 'EmptyReplyError'
  }
}

/** When a Discord id was made, ms. */
const madeAt = (id: string) => Number((BigInt(id) >> 22n) + 1420070400000n)
/** How far this computer's clock may be off from Discord's when looking for something just made. */
const CLOCK_SLACK_MS = 60_000

// Permission bits, sent to Discord as decimal strings.
const VIEW_CHANNEL = 1n << 10n
const SEND_MESSAGES = 1n << 11n
const READ_MESSAGE_HISTORY = 1n << 16n
const ATTACH_FILES = 1n << 15n
const ADD_REACTIONS = 1n << 6n
const CREATE_PUBLIC_THREADS = 1n << 35n
const SEND_MESSAGES_IN_THREADS = 1n << 38n

export const MEMBER_PERMISSIONS =
  VIEW_CHANNEL |
  SEND_MESSAGES |
  READ_MESSAGE_HISTORY |
  ATTACH_FILES |
  ADD_REACTIONS |
  CREATE_PUBLIC_THREADS |
  SEND_MESSAGES_IN_THREADS

const MAX_RETRIES = 3
const EMPTY_RETRY_MS = 200
const MAX_INVITE_AGE_SECONDS = 604800

/** Discord channel names: lowercase, spaces to hyphens, strip characters Discord rejects, max 100 chars, never empty. */
export function toChannelName(raw: string): string {
  const name = raw
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '')
  return name || 'channel'
}

function hintFor(status: number, code: number | undefined, needs: string): string | undefined {
  if (status === 401) return 'Discord rejected the bot token. Check that the token is correct and has not been reset.'
  switch (code) {
    case 50001:
      return 'Missing Access: the bot cannot see that guild or channel. Make sure the bot is in the server and can view the channel.'
    case 50013:
      return `Missing Permissions: the bot most likely lacks the "${needs}" permission in this server. Grant it to the bot's role, and make sure the bot's role is not blocked by a channel overwrite.`
    case 10003:
      return 'Unknown Channel: that channel does not exist or was deleted.'
    case 10004:
      return 'Unknown Guild: that server does not exist or the bot is not in it.'
    default:
      return undefined
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export function createDiscordApi(token: string, fetchImpl: typeof fetch = fetch): DiscordApi {
  async function request<T>(
    method: string,
    path: string,
    opts: {
      body?: unknown
      form?: () => FormData
      needs: string
      /** A 429 is thrown at once instead of waited out. */
      noRetry?: boolean
      /**
       * What to do when Discord reports success with an empty or cut-off reply.
       * - 'again': send the request again; right for reads, and for requests Discord recognises as repeats.
       * - 'accept': return undefined; the change was made and nothing in the reply is needed.
       * - 'fail': throw EmptyReplyError; the request made something, and sending it again would make another.
       * Defaults: GET 'again', POST 'fail', anything else 'accept'.
       */
      onEmpty?: 'again' | 'accept' | 'fail'
    },
  ): Promise<T> {
    const onEmpty = opts.onEmpty ?? (method === 'GET' ? 'again' : method === 'POST' ? 'fail' : 'accept')
    let empties = 0
    const headers: Record<string, string> = { Authorization: `Bot ${token}` }
    let body: string | undefined
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
    for (let attempt = 0; ; attempt++) {
      // A multipart body is built fresh for each attempt; fetch sets its Content-Type with the boundary.
      const res = await fetchImpl(`${BASE}${path}`, { method, headers, body: opts.form ? opts.form() : body })
      if (res.status === 429 && (attempt < MAX_RETRIES || opts.noRetry)) {
        const data = (await res.json().catch(() => ({}))) as { retry_after?: number; message?: string }
        const seconds = typeof data.retry_after === 'number' ? data.retry_after : 1
        if (opts.noRetry) throw new DiscordApiError(`Discord API 429: ${data.message ?? 'rate limited'}`, 429, undefined, undefined, Math.max(0, seconds) * 1000)
        await sleep(Math.max(0, seconds) * 1000)
        continue
      }
      if (res.ok) {
        if (res.status === 204) return undefined as T
        try {
          return JSON.parse(await res.text()) as T
        } catch {
          // Empty or cut off: handled below.
        }
        if (onEmpty === 'accept') return undefined as T
        if (onEmpty === 'again' && empties++ < MAX_RETRIES) {
          await sleep(EMPTY_RETRY_MS * empties)
          continue
        }
        throw new EmptyReplyError(
          `Discord answered ${res.status} to ${method} ${path.split('?')[0]} with an empty reply`,
          res.status,
          'The network or the proxy lost the reply.',
        )
      }
      const data = (await res.json().catch(() => ({}))) as { code?: number; message?: string }
      const message = data.message ?? res.statusText ?? 'request failed'
      throw new DiscordApiError(
        `Discord API ${res.status}${data.code ? ` (code ${data.code})` : ''}: ${message}`,
        res.status,
        data.code,
        hintFor(res.status, data.code, opts.needs),
      )
    }
  }

  /**
   * Make something, and when Discord's reply is lost, look for what was made instead of asking again.
   * `find` lists the candidates; the newest one made since the request is it.
   */
  async function make<T extends { id: string }>(what: string, create: () => Promise<T>, find: () => Promise<T[]>): Promise<T> {
    const since = Date.now() - CLOCK_SLACK_MS
    try {
      return await create()
    } catch (err) {
      if (!(err instanceof EmptyReplyError)) throw err
      const found = await find().catch(() => [])
      const mine = found.filter((x) => madeAt(x.id) >= since).sort((a, b) => madeAt(b.id) - madeAt(a.id))[0]
      if (mine) return mine
      throw new EmptyReplyError(`${err.message}, and the new ${what} could not be found`, err.status, `The ${what} may exist. Check Discord, and delete it before trying again.`)
    }
  }

  type NewChannel = { id: string; name: string; type?: number; permission_overwrites?: { id: string }[] }
  const createChannel = (guildId: string, botId: string, body: { name: string } & Record<string, unknown>) =>
    make<NewChannel>(
      `channel #${body.name}`,
      () =>
        request('POST', `/guilds/${guildId}/channels`, {
          body,
          needs: 'Manage Channels (and Manage Roles, or every permission being granted, to set overwrites)',
        }),
      async () =>
        (await request<NewChannel[]>('GET', `/guilds/${guildId}/channels`, { needs: 'View Channels' })).filter(
          (c) => c.type === 0 && c.name === body.name && c.permission_overwrites?.some((o) => o.id === botId),
        ),
    )

  /** With a nonce Discord returns the message it already has when the same one is posted again within a few minutes. */
  const once = () => ({ nonce: randomUUID().replace(/-/g, '').slice(0, 25), enforce_nonce: true })

  const memberOverwrite = (id: string) => ({
    id,
    type: 1,
    allow: MEMBER_PERMISSIONS.toString(),
    deny: '0',
  })

  return {
    async getBotUser() {
      const u = await request<{ id: string; username: string }>('GET', '/users/@me', { needs: 'none' })
      return { id: u.id, username: u.username }
    },

    async listGuilds() {
      const guilds = await request<{ id: string; name: string }[]>('GET', '/users/@me/guilds', { needs: 'none' })
      return guilds.map((g) => ({ id: g.id, name: g.name }))
    },

    async createPrivateChannel({ guildId, name, botId, memberIds, topic, categoryId }) {
      const people = [...new Set([botId, ...memberIds])]
      const body: { name: string } & Record<string, unknown> = {
        name: toChannelName(name),
        type: 0,
        permission_overwrites: [
          { id: guildId, type: 0, allow: '0', deny: VIEW_CHANNEL.toString() },
          ...people.map(memberOverwrite),
        ],
      }
      if (topic) body.topic = topic.slice(0, 1024)
      if (categoryId) body.parent_id = categoryId
      const ch = await createChannel(guildId, botId, body)
      return { id: ch.id, name: ch.name }
    },

    async addMember(channelId, userId) {
      await request('PUT', `/channels/${channelId}/permissions/${userId}`, {
        body: { type: 1, allow: MEMBER_PERMISSIONS.toString(), deny: '0' },
        needs: 'Manage Roles',
      })
    },

    async removeMember(channelId, userId) {
      await request('DELETE', `/channels/${channelId}/permissions/${userId}`, { needs: 'Manage Roles' })
    },

    async findMember(guildId, handle) {
      const wanted = handle.trim().replace(/^@/, '').toLowerCase()
      if (!wanted) return null
      const results = await request<
        { user: { id: string; username: string; global_name?: string | null }; nick?: string | null }[]
      >('GET', `/guilds/${guildId}/members/search?query=${encodeURIComponent(wanted)}&limit=100`, {
        needs: 'none',
      })
      const hit = results.find((m) => m.user.username.toLowerCase() === wanted)
      if (!hit) return null
      return {
        id: hit.user.id,
        username: hit.user.username,
        displayName: hit.nick || hit.user.global_name || hit.user.username,
      }
    },

    async createInvite(channelId, opts = {}) {
      const maxAge = Math.min(opts.maxAgeSeconds ?? MAX_INVITE_AGE_SECONDS, MAX_INVITE_AGE_SECONDS)
      const inv = await request<{ code: string }>('POST', `/channels/${channelId}/invites`, {
        body: { max_age: maxAge, max_uses: opts.maxUses ?? 1, unique: true, temporary: false },
        needs: 'Create Invite',
        // An invite whose code was lost is never handed out, and it expires by itself.
        onEmpty: 'again',
      })
      return { code: inv.code, url: `https://discord.gg/${inv.code}` }
    },

    async deleteChannel(channelId) {
      await request('DELETE', `/channels/${channelId}`, { needs: 'Manage Channels' })
    },

    async sendMessage(channelId, text, opts = {}) {
      const body: Record<string, unknown> = {
        content: text.slice(0, 2000),
        // Only the users named here are pinged; everything else in the text stays silent.
        allowed_mentions: { parse: [], users: opts.mentionUserIds ?? [] },
        ...once(),
      }
      if (opts.replyTo) body.message_reference = { message_id: opts.replyTo, fail_if_not_exists: false }
      const msg = await request<{ id: string }>('POST', `/channels/${channelId}/messages`, { body, needs: 'Send Messages', onEmpty: 'again' })
      return { id: msg.id }
    },

    async createPublicChannel({ guildId, name, botId, topic }) {
      const everyone = VIEW_CHANNEL | SEND_MESSAGES | READ_MESSAGE_HISTORY | ADD_REACTIONS
      const body: { name: string } & Record<string, unknown> = {
        name: toChannelName(name),
        type: 0,
        permission_overwrites: [
          { id: guildId, type: 0, allow: everyone.toString(), deny: '0' },
          { id: botId, type: 1, allow: MEMBER_PERMISSIONS.toString(), deny: '0' },
        ],
      }
      if (topic) body.topic = topic.slice(0, 1024)
      const ch = await createChannel(guildId, botId, body)
      return { id: ch.id, name: ch.name }
    },

    async getMessage(channelId, messageId) {
      return listed(await request<RawMessage>('GET', `/channels/${channelId}/messages/${messageId}`, { needs: 'Read Message History' }))
    },

    async listMessages(channelId, opts) {
      const q = new URLSearchParams({ limit: String(Math.min(100, Math.max(1, opts.limit ?? 100))) })
      if (opts.before) q.set('before', opts.before)
      if (opts.after) q.set('after', opts.after)
      const raw = await request<RawMessage[]>('GET', `/channels/${channelId}/messages?${q}`, { needs: 'Read Message History' })
      return raw.map(listed)
    },

    async activeThreads(guildId) {
      const r = await request<{ threads: { id: string; parent_id: string }[] }>('GET', `/guilds/${guildId}/threads/active`, { needs: 'View Channels' })
      return r.threads.map((t) => ({ id: t.id, parentId: t.parent_id }))
    },

    async react(channelId, messageId, emoji) {
      await request('PUT', `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`, { needs: 'Add Reactions' })
    },

    async unreact(channelId, messageId, emoji) {
      await request('DELETE', `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`, { needs: 'Add Reactions' })
    },

    async editMessage(channelId, messageId, text) {
      await request('PATCH', `/channels/${channelId}/messages/${messageId}`, { body: { content: text.slice(0, 2000), allowed_mentions: { parse: [] } }, needs: 'Send Messages' })
    },

    async reactionUsers(channelId, messageId, emoji) {
      const users = await request<{ id: string }[]>(
        'GET',
        `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}?limit=100`,
        { needs: 'Read Message History' },
      )
      return users.map((u) => u.id)
    },

    async sendFiles(channelId, files, text) {
      if (files.length === 0) throw new Error('no files to send')
      if (files.length > MAX_FILES) throw new Error(`Discord allows at most ${MAX_FILES} files per message; got ${files.length}`)
      const parts = files.map((f) => {
        const size = statSync(f.path).size
        const name = (f.name ?? basename(f.path)).replace(/[\r\n"]/g, '_') || 'file'
        if (size > MAX_FILE_BYTES) {
          throw new Error(`${name} is ${(size / 1024 / 1024).toFixed(1)} MiB; Discord takes at most ${MAX_FILE_BYTES / 1024 / 1024} MiB per file`)
        }
        return { name, size, data: readFileSync(f.path) }
      })
      const total = parts.reduce((n, p) => n + p.size, 0) + (text?.length ?? 0)
      if (total > MAX_REQUEST_BYTES) {
        throw new Error(`these files add up to ${(total / 1024 / 1024).toFixed(1)} MiB; one Discord message takes at most ${MAX_REQUEST_BYTES / 1024 / 1024} MiB`)
      }
      const payload: Record<string, unknown> = {
        allowed_mentions: { parse: [] },
        attachments: parts.map((p, i) => ({ id: i, filename: p.name })),
        ...once(),
      }
      if (text) payload.content = text.slice(0, 2000)
      const msg = await request<{ id: string }>('POST', `/channels/${channelId}/messages`, {
        form: () => {
          const form = new FormData()
          form.append('payload_json', JSON.stringify(payload))
          parts.forEach((p, i) => form.append(`files[${i}]`, new Blob([p.data]), p.name))
          return form
        },
        needs: 'Attach Files',
        onEmpty: 'again',
      })
      return { id: msg.id, attachments: parts.map((p) => ({ name: p.name, size: p.size })) }
    },

    async createThread(channelId, name, fromMessageId) {
      const title = name.trim().slice(0, 100) || 'branch'
      const needs = 'Create Public Threads'
      if (fromMessageId) {
        const th = await request<{ id: string; name: string } | undefined>('POST', `/channels/${channelId}/messages/${fromMessageId}/threads`, {
          body: { name: title, auto_archive_duration: 10080 },
          needs,
          onEmpty: 'accept',
        })
        // A thread started from a message has that message's id.
        return { id: th?.id ?? fromMessageId, name: th?.name ?? title }
      }
      type NewThread = { id: string; name: string; parent_id?: string; owner_id?: string }
      const th = await make<NewThread>(
        `thread "${title}"`,
        () => request('POST', `/channels/${channelId}/threads`, { body: { name: title, type: 11, auto_archive_duration: 10080 }, needs }),
        async () => {
          const { guild_id } = await request<{ guild_id: string }>('GET', `/channels/${channelId}`, { needs: 'View Channels' })
          const me = await request<{ id: string }>('GET', '/users/@me', { needs: 'none' })
          const { threads } = await request<{ threads: NewThread[] }>('GET', `/guilds/${guild_id}/threads/active`, { needs: 'View Channels' })
          return threads.filter((t) => t.parent_id === channelId && t.owner_id === me.id && t.name === title)
        },
      )
      return { id: th.id, name: th.name }
    },

    async addThreadMember(threadId, userId) {
      await request('PUT', `/channels/${threadId}/thread-members/${userId}`, { needs: 'Send Messages in Threads' })
    },

    async removeThreadMember(threadId, userId) {
      await request('DELETE', `/channels/${threadId}/thread-members/${userId}`, { needs: 'Manage Threads' })
    },

    async getChannelName(channelId) {
      const ch = await request<{ name?: string }>('GET', `/channels/${channelId}`, { needs: 'View Channels' })
      return ch.name ?? channelId
    },

    async renameThread(threadId, name, opts) {
      const path = `/channels/${threadId}`
      const needs = 'Manage Threads'
      try {
        const ch = await request<{ thread_metadata?: { archived?: boolean; locked?: boolean } }>('GET', path, { needs: 'View Channels' })
        const archived = !!ch.thread_metadata?.archived
        const lock = opts.closed || !!ch.thread_metadata?.locked
        if (archived) await request('PATCH', path, { body: { archived: false }, needs })
        let renamed: { name?: string } | undefined
        let leftOpen = false
        try {
          renamed = await request<{ name?: string } | undefined>('PATCH', path, { body: { name }, needs, noRetry: true })
        } finally {
          if (archived || opts.closed) {
            try {
              await request('PATCH', path, { body: { archived: true, locked: lock }, needs })
            } catch {
              // Without Manage Threads the bot can still archive a thread it created, unlocked.
              await request('PATCH', path, { body: { archived: true }, needs }).catch(() => (leftOpen = true))
            }
          }
        }
        return { ok: true, name: renamed?.name ?? name, ...(leftOpen ? { leftOpen } : {}) }
      } catch (err) {
        if (err instanceof DiscordApiError && err.status === 429) return { ok: false, reason: 'rate-limited', retryAfterMs: err.retryAfterMs ?? 600_000 }
        if (err instanceof DiscordApiError && (err.code === 50013 || err.code === 50001)) return { ok: false, reason: 'permission', permission: needs }
        return { ok: false, reason: 'error', message: err instanceof Error ? err.message : String(err) }
      }
    },

    async getUserName(userId) {
      const u = await request<{ username: string; global_name?: string | null }>('GET', `/users/${userId}`, { needs: 'none' })
      return u.global_name || u.username
    },
  }
}
