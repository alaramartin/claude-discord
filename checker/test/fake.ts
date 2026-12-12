/** An in-memory Discord for the checker's tests. */
import type { CoreMessage } from '../../src/cloud-core'
import type { CheckerApi } from '../src/discord'
import type { Kv } from '../src/tick'

const EPOCH = 1420070400000n
let seq = 0n
export const idAt = (ms: number) => (((BigInt(ms) - EPOCH) << 22n) + (seq++ % 4000n)).toString()

export const BOT = '900000000000000001'
export const OWNER = '900000000000000002'
export const MEMBER = '900000000000000003'
export const STRANGER = '900000000000000004'
export const GUILD = '900000000000000010'

type Stored = Omit<CoreMessage, 'reactions'> & { chatId: string }

export function fakeDiscord(clock: { now: number }) {
  const chats = new Map<string, Stored[]>()
  /** "messageId emoji" to the users who reacted. */
  const reactors = new Map<string, string[]>()
  const threads: { id: string; parentId: string }[] = []
  const access = new Map<string, { private: boolean; userIds: string[] }>()
  const calls: string[] = []
  const hooks: { onReact?: (chatId: string, messageId: string, emoji: string) => void } = {}

  const reactionsOf = (id: string) => {
    const out: CoreMessage['reactions'] = []
    for (const [k, users] of reactors) {
      const [mid, emoji] = [k.slice(0, k.indexOf(' ')), k.slice(k.indexOf(' ') + 1)]
      if (mid === id && users.length) out.push({ emoji, me: users.includes(BOT), count: users.length })
    }
    return out
  }
  const view = (m: Stored): CoreMessage => ({ ...m, reactions: reactionsOf(m.id) })
  const find = (id: string) => [...chats.values()].flat().find((m) => m.id === id)

  /** Someone posts; returns the id. `ageMs` back-dates it. */
  function post(chatId: string, authorId: string, content: string, o: { ageMs?: number; bot?: boolean; webhook?: boolean; replyTo?: string; name?: string } = {}): string {
    const id = idAt(clock.now - (o.ageMs ?? 0))
    const list = chats.get(chatId) ?? []
    list.push({ id, chatId, authorId, authorIsBot: o.bot ?? authorId === BOT, content, authorName: o.name ?? authorId, ...(o.webhook ? { isWebhook: true } : {}), ...(o.replyTo ? { replyTo: o.replyTo } : {}) })
    list.sort((a, b) => (a.id.length - b.id.length) || (a.id < b.id ? -1 : 1))
    chats.set(chatId, list)
    return id
  }
  function react(messageId: string, emoji: string, userId: string) {
    const k = `${messageId} ${emoji}`
    reactors.set(k, [...new Set([...(reactors.get(k) ?? []), userId])])
  }
  const botMessages = (chatId: string) => (chats.get(chatId) ?? []).filter((m) => m.authorId === BOT).map((m) => m.content)
  const botReactions = (messageId: string) => reactionsOf(messageId).filter((r) => r.me).map((r) => r.emoji)

  const api: CheckerApi = {
    async listMessages(chatId, limit) {
      calls.push(`list ${chatId}`)
      return (chats.get(chatId) ?? []).slice(-limit).reverse().map(view)
    },
    async getMessage(_chatId, id) {
      calls.push(`get ${id}`)
      const m = find(id)
      if (!m) throw new Error('unknown message')
      return view(m)
    },
    async reactionUsers(_c, id, emoji) {
      calls.push(`users ${id} ${emoji}`)
      return reactors.get(`${id} ${emoji}`) ?? []
    },
    async react(chatId, id, emoji) {
      calls.push(`react ${id} ${emoji}`)
      react(id, emoji, BOT)
      hooks.onReact?.(chatId, id, emoji)
    },
    async unreact(_c, id, emoji) {
      calls.push(`unreact ${id} ${emoji}`)
      reactors.set(`${id} ${emoji}`, (reactors.get(`${id} ${emoji}`) ?? []).filter((u) => u !== BOT))
    },
    async send(chatId, text, o = {}) {
      calls.push(`send ${chatId}`)
      return post(chatId, BOT, text, { replyTo: o.replyTo })
    },
    async edit(_c, id, text) {
      calls.push(`edit ${id}`)
      const m = find(id)
      if (m) m.content = text
    },
    async createThread(channelId, _name, from) {
      calls.push(`thread ${channelId}`)
      const id = from ?? idAt(clock.now)
      threads.push({ id, parentId: channelId })
      return id
    },
    async addThreadMember() {
      calls.push('thread-member')
    },
    async activeThreads() {
      calls.push('threads')
      return threads.map((t) => ({ ...t, lastMessageId: chats.get(t.id)?.at(-1)?.id ?? null }))
    },
    async channels() {
      calls.push('channels')
      return [...chats.keys()].filter((id) => !threads.some((t) => t.id === id)).map((id) => ({ id, lastMessageId: chats.get(id)?.at(-1)?.id ?? null }))
    },
    async access(channelId) {
      calls.push(`access ${channelId}`)
      return access.get(channelId) ?? { private: false, userIds: [] }
    },
  }
  return { api, chats, threads, access, calls, hooks, post, react, botMessages, botReactions, find }
}

export function fakeKv() {
  const data = new Map<string, string>()
  const kv: Kv = {
    async get(k) {
      return data.get(k) ?? null
    },
    async put(k, v) {
      data.set(k, v)
    },
  }
  return { kv, data }
}
