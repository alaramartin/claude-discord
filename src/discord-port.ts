import { Client, GatewayIntentBits, MessageType, Partials, RESTJSONErrorCodes, Routes, type Message, type REST } from 'discord.js'
import type { ChatMessage, ChatPort } from './bridge'
import { renderMentions, type MentionNames } from './mentions'

/** Message types people write. Every other type is a notice Discord posts itself. */
const PERSON_TYPES = new Set<MessageType>([MessageType.Default, MessageType.Reply])

/** Whether a message is one of Discord's own notices rather than something a person wrote. */
export function isSystemMessage(m: { system: boolean; type: MessageType }): boolean {
  return m.system || !PERSON_TYPES.has(m.type)
}

/**
 * The bot's own reactions through REST, so neither call needs a cached or fetched message
 * (the client has no reactions intent, and the cache is empty for older messages).
 */
export function ownReactions(rest: Pick<REST, 'put' | 'delete'>) {
  const route = (chatId: string, messageId: string, emoji: string) =>
    Routes.channelMessageOwnReaction(chatId, messageId, encodeURIComponent(emoji))
  return {
    async react(chatId: string, messageId: string, emoji: string): Promise<void> {
      await rest.put(route(chatId, messageId, emoji))
    },
    /** A message or reaction that is already gone counts as removed. */
    async unreact(chatId: string, messageId: string, emoji: string): Promise<void> {
      try {
        await rest.delete(route(chatId, messageId, emoji))
      } catch (err) {
        const code = (err as { code?: number } | null)?.code
        if (code === RESTJSONErrorCodes.UnknownMessage || code === RESTJSONErrorCodes.UnknownEmoji) return
        throw err
      }
    },
  }
}

export type ReactionEvent = { channelId: string; messageId: string; emoji: string; userId: string }
export type DeletedMessage = { channelId: string; messageId: string }

/**
 * discord.js gateway connection: the ChatPort the bridge posts through, plus incoming messages and
 * reactions. `onConnected` runs on every ready and resume, so missed messages can be read.
 */
export function createDiscordPort(
  onMessage: (m: ChatMessage) => void,
  log: (line: string) => void,
  events: { onReaction?: (r: ReactionEvent) => void; onDelete?: (deleted: DeletedMessage[]) => void; onConnected?: () => void } = {},
) {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions],
    // Reactions on, and deletions of, messages from before the bot started arrive as partials.
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
  })
  const names = new Map<string, string>()
  const reactions = ownReactions(client.rest)

  async function sendable(chatId: string) {
    const ch = await client.channels.fetch(chatId)
    if (!ch || !ch.isTextBased() || !('send' in ch)) throw new Error(`channel ${chatId} not found or not sendable`)
    return ch
  }

  /** Renames go through DiscordApi instead, which reports a rate limit at once. */
  const port: Omit<ChatPort, 'renameThread'> = {
    async send(chatId, text) {
      const ch = await sendable(chatId)
      const sent = await ch.send({ content: text, allowedMentions: { parse: [] } })
      return sent.id
    },
    async edit(chatId, messageId, text) {
      const ch = await sendable(chatId)
      await ch.messages.edit(messageId, { content: text, allowedMentions: { parse: [] } })
    },
    async delete(chatId, messageId) {
      const ch = await sendable(chatId)
      await ch.messages.delete(messageId)
    },
    react: (chatId, messageId, emoji) => reactions.react(chatId, messageId, emoji),
    unreact: (chatId, messageId, emoji) => reactions.unreact(chatId, messageId, emoji),
    async chatName(chatId) {
      const cached = names.get(chatId)
      if (cached) return cached
      const ch = await client.channels.fetch(chatId)
      const name = ch && 'name' in ch && ch.name ? ch.name : chatId
      names.set(chatId, name)
      return name
    },
    async userName(userId) {
      const u = await client.users.fetch(userId)
      return u.globalName ?? u.username
    },
    async closeThread(threadId) {
      try {
        await client.rest.patch(Routes.channel(threadId), { body: { archived: true, locked: true } })
        return { locked: true }
      } catch (err) {
        // Locking needs Manage Threads; the bot can still archive a thread it created.
        log(`locking thread ${threadId} failed (${err instanceof Error ? err.message : err}); archiving it only`)
        await client.rest.patch(Routes.channel(threadId), { body: { archived: true } })
        return { locked: false }
      }
    },
  }

  /** Names for a message's mentions, from what discord.js already has cached. */
  const mentionNames = (msg: Message): MentionNames => ({
    user: (id) => {
      const member = msg.mentions.members?.get(id) ?? msg.guild?.members.cache.get(id)
      const user = msg.mentions.users.get(id) ?? client.users.cache.get(id)
      return member?.displayName ?? user?.globalName ?? user?.username ?? null
    },
    channel: (id) => {
      const ch = msg.mentions.channels.get(id) ?? client.channels.cache.get(id)
      return ch && 'name' in ch && ch.name ? ch.name : null
    },
    role: (id) => (msg.mentions.roles.get(id) ?? msg.guild?.roles.cache.get(id))?.name ?? null,
  })

  client.on('messageCreate', (msg: Message) => {
    onMessage({
      id: msg.id,
      chatId: msg.channelId,
      parentId: msg.channel.isThread() ? msg.channel.parentId : null,
      guildId: msg.guildId,
      authorId: msg.author.id,
      authorIsBot: msg.author.bot,
      authorName: msg.member?.displayName ?? msg.author.globalName ?? msg.author.username,
      isSystem: isSystemMessage(msg),
      ...(msg.reference?.messageId ? { replyTo: msg.reference.messageId } : {}),
      content: renderMentions(msg.content, mentionNames(msg)),
      attachments: [...msg.attachments.values()].map((a) => ({ name: a.name ?? a.id, type: a.contentType, size: a.size, url: a.url })),
    })
  })
  client.on('channelUpdate', (_old, ch) => {
    if ('name' in ch && ch.name) names.set(ch.id, ch.name)
  })
  client.on('threadUpdate', (_old, th) => names.set(th.id, th.name))
  client.on('error', (err) => log(`discord error: ${err}`))
  client.on('messageReactionAdd', (reaction, user) => {
    const emoji = reaction.emoji.id ? `${reaction.emoji.name}:${reaction.emoji.id}` : (reaction.emoji.name ?? '')
    events.onReaction?.({ channelId: reaction.message.channelId, messageId: reaction.message.id, emoji, userId: user.id })
  })
  // Only the ids are used: a deleted message that was never cached arrives as a partial.
  client.on('messageDelete', (msg) => events.onDelete?.([{ channelId: msg.channelId, messageId: msg.id }]))
  client.on('messageDeleteBulk', (messages, channel) => events.onDelete?.([...messages.keys()].map((id) => ({ channelId: channel.id, messageId: id }))))
  client.on('clientReady', (c) => {
    log(`connected to Discord as ${c.user.tag}`)
    events.onConnected?.()
  })
  client.on('shardResume', () => {
    log('Discord connection resumed')
    events.onConnected?.()
  })

  return {
    port,
    login: (token: string) => client.login(token),
    destroy: () => client.destroy(),
  }
}
