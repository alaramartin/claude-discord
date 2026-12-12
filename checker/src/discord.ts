/** The few Discord REST calls the checker makes, with a per-tick budget. No retries: the next tick tries again. */
import type { CoreMessage } from '../../src/cloud-core'

export type ThreadInfo = { id: string; parentId: string; lastMessageId: string | null }
export type ChannelInfo = { id: string; lastMessageId: string | null }

export type CheckerApi = {
  listMessages(channelId: string, limit: number): Promise<CoreMessage[]>
  getMessage(channelId: string, messageId: string): Promise<CoreMessage>
  reactionUsers(channelId: string, messageId: string, emoji: string): Promise<string[]>
  react(channelId: string, messageId: string, emoji: string): Promise<void>
  unreact(channelId: string, messageId: string, emoji: string): Promise<void>
  send(channelId: string, text: string, opts?: { replyTo?: string; mention?: string[] }): Promise<string>
  edit(channelId: string, messageId: string, text: string): Promise<void>
  createThread(channelId: string, name: string, fromMessageId?: string): Promise<string>
  addThreadMember(threadId: string, userId: string): Promise<void>
  activeThreads(guildId: string): Promise<ThreadInfo[]>
  channels(guildId: string): Promise<ChannelInfo[]>
  /** Whether @everyone is denied View Channel, and the users given View Channel. */
  access(channelId: string): Promise<{ private: boolean; userIds: string[] }>
}

export class BudgetSpent extends Error {}

export class DiscordError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

const BASE = 'https://discord.com/api/v10'
const VIEW_CHANNEL = 1n << 10n

type RawMessage = {
  id: string
  type?: number
  webhook_id?: string
  author: { id: string; bot?: boolean; username?: string; global_name?: string | null }
  content: string
  reactions?: { emoji: { name: string | null; id: string | null }; me: boolean; count?: number }[]
  message_reference?: { message_id?: string }
}

export function toCore(m: RawMessage): CoreMessage {
  const out: CoreMessage = {
    id: m.id,
    authorId: m.author.id,
    authorIsBot: !!m.author.bot,
    authorName: m.author.global_name || m.author.username || m.author.id,
    content: m.content ?? '',
    reactions: (m.reactions ?? []).map((r) => ({ emoji: r.emoji.id ? `${r.emoji.name}:${r.emoji.id}` : (r.emoji.name ?? ''), me: r.me, count: r.count })),
  }
  if (m.webhook_id) out.isWebhook = true
  if (m.type !== undefined && m.type !== 0 && m.type !== 19) out.isSystem = true
  if (m.message_reference?.message_id) out.replyTo = m.message_reference.message_id
  return out
}

/** A REST client that refuses to make more than `budget` calls. */
export function createCheckerApi(token: string, fetchFn: typeof fetch, budget: { left: number }): CheckerApi {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (budget.left <= 0) throw new BudgetSpent('subrequest budget for this tick is spent')
    budget.left--
    const headers: Record<string, string> = { Authorization: `Bot ${token}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    else if (method === 'PUT') headers['Content-Length'] = '0'
    const res = await fetchFn(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    if (res.status === 204) return undefined as T
    const text = await res.text()
    if (!res.ok) {
      let msg = text.slice(0, 120)
      try {
        msg = (JSON.parse(text) as { message?: string }).message ?? msg
      } catch {}
      throw new DiscordError(`Discord ${method} ${path.split('?')[0]}: ${res.status} ${msg}`, res.status)
    }
    return (text ? JSON.parse(text) : undefined) as T
  }
  const reaction = (channelId: string, messageId: string, emoji: string) => `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`
  return {
    async listMessages(channelId, limit) {
      return (await call<RawMessage[]>('GET', `/channels/${channelId}/messages?limit=${limit}`)).map(toCore)
    },
    async getMessage(channelId, messageId) {
      return toCore(await call<RawMessage>('GET', `/channels/${channelId}/messages/${messageId}`))
    },
    async reactionUsers(channelId, messageId, emoji) {
      return (await call<{ id: string }[]>('GET', `${reaction(channelId, messageId, emoji)}?limit=100`)).map((u) => u.id)
    },
    async react(channelId, messageId, emoji) {
      await call('PUT', `${reaction(channelId, messageId, emoji)}/@me`)
    },
    async unreact(channelId, messageId, emoji) {
      await call('DELETE', `${reaction(channelId, messageId, emoji)}/@me`)
    },
    async send(channelId, text, opts = {}) {
      const body: Record<string, unknown> = { content: text.slice(0, 2000), allowed_mentions: { parse: [], users: opts.mention ?? [] } }
      if (opts.replyTo) body.message_reference = { message_id: opts.replyTo, fail_if_not_exists: false }
      return (await call<{ id: string }>('POST', `/channels/${channelId}/messages`, body)).id
    },
    async edit(channelId, messageId, text) {
      await call('PATCH', `/channels/${channelId}/messages/${messageId}`, { content: text.slice(0, 2000), allowed_mentions: { parse: [] } })
    },
    async createThread(channelId, name, fromMessageId) {
      const title = name.trim().slice(0, 100) || 'cloud task'
      const th = fromMessageId
        ? await call<{ id: string }>('POST', `/channels/${channelId}/messages/${fromMessageId}/threads`, { name: title, auto_archive_duration: 10080 })
        : await call<{ id: string }>('POST', `/channels/${channelId}/threads`, { name: title, type: 11, auto_archive_duration: 10080 })
      return th.id
    },
    async addThreadMember(threadId, userId) {
      await call('PUT', `/channels/${threadId}/thread-members/${userId}`)
    },
    async activeThreads(guildId) {
      const r = await call<{ threads: { id: string; parent_id: string; last_message_id?: string | null }[] }>('GET', `/guilds/${guildId}/threads/active`)
      return r.threads.map((t) => ({ id: t.id, parentId: t.parent_id, lastMessageId: t.last_message_id ?? null }))
    },
    async channels(guildId) {
      const r = await call<{ id: string; last_message_id?: string | null }[]>('GET', `/guilds/${guildId}/channels`)
      return r.map((c) => ({ id: c.id, lastMessageId: c.last_message_id ?? null }))
    },
    async access(channelId) {
      const ch = await call<{ guild_id?: string; permission_overwrites?: { id: string; type: number; allow: string; deny: string }[] }>('GET', `/channels/${channelId}`)
      const ow = ch.permission_overwrites ?? []
      const has = (bits: string) => (BigInt(bits || '0') & VIEW_CHANNEL) !== 0n
      const everyone = ow.find((o) => o.type === 0 && o.id === ch.guild_id)
      return { private: !!everyone && has(everyone.deny), userIds: ow.filter((o) => o.type === 1 && has(o.allow)).map((o) => o.id) }
    },
  }
}
