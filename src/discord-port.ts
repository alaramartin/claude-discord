import { Client, GatewayIntentBits, MessageType, type Message } from 'discord.js'
import type { ChatMessage, ChatPort } from './bridge'
import { renderMentions, type MentionNames } from './mentions'

/** Message types people write. Every other type is a notice Discord posts itself. */
const PERSON_TYPES = new Set<MessageType>([MessageType.Default, MessageType.Reply])

/** Whether a message is one of Discord's own notices rather than something a person wrote. */
export function isSystemMessage(m: { system: boolean; type: MessageType }): boolean {
  return m.system || !PERSON_TYPES.has(m.type)
}

/** discord.js gateway connection: the ChatPort the bridge posts through, plus incoming messages. */
export function createDiscordPort(onMessage: (m: ChatMessage) => void, log: (line: string) => void) {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  })
  const names = new Map<string, string>()

  async function sendable(chatId: string) {
    const ch = await client.channels.fetch(chatId)
    if (!ch || !ch.isTextBased() || !('send' in ch)) throw new Error(`channel ${chatId} not found or not sendable`)
    return ch
  }

  const port: ChatPort = {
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
    async react(chatId, messageId, emoji) {
      const ch = await sendable(chatId)
      await ch.messages.react(messageId, emoji)
    },
    async unreact(chatId, messageId, emoji) {
      const ch = await sendable(chatId)
      const msg = ch.messages.cache.get(messageId) ?? (await ch.messages.fetch(messageId))
      await msg.reactions.cache.get(emoji)?.users.remove(client.user!.id)
    },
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
      content: renderMentions(msg.content, mentionNames(msg)),
      attachments: [...msg.attachments.values()].map((a) => ({ name: a.name ?? a.id, type: a.contentType, size: a.size, url: a.url })),
    })
  })
  client.on('channelUpdate', (_old, ch) => {
    if ('name' in ch && ch.name) names.set(ch.id, ch.name)
  })
  client.on('threadUpdate', (_old, th) => names.set(th.id, th.name))
  client.on('error', (err) => log(`discord error: ${err}`))
  client.once('clientReady', (c) => log(`connected to Discord as ${c.user.tag}`))

  return {
    port,
    login: (token: string) => client.login(token),
    destroy: () => client.destroy(),
  }
}
