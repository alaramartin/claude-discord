import { Client, GatewayIntentBits, MessageType, type Message } from 'discord.js'
import type { ChatMessage, ChatPort } from './bridge'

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
      await ch.send({ content: text, allowedMentions: { parse: [] } })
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

  client.on('messageCreate', (msg: Message) => {
    // First message of a thread started from a message: a system pointer with no text of its own.
    if (msg.type === MessageType.ThreadStarterMessage) return
    onMessage({
      id: msg.id,
      chatId: msg.channelId,
      parentId: msg.channel.isThread() ? msg.channel.parentId : null,
      guildId: msg.guildId,
      authorId: msg.author.id,
      authorIsBot: msg.author.bot,
      authorName: msg.member?.displayName ?? msg.author.globalName ?? msg.author.username,
      content: msg.content,
      attachments: [...msg.attachments.values()].map((a) => ({ name: a.name ?? a.id, type: a.contentType, size: a.size, url: a.url })),
    })
  })
  client.on('channelUpdate', (_old, ch) => {
    if ('name' in ch && ch.name) names.set(ch.id, ch.name)
  })
  client.on('threadUpdate', (_old, th) => names.set(th.id, th.name))
  client.on('error', (err) => log(`discord error: ${err}`))
  client.once('ready', (c) => log(`connected to Discord as ${c.user.tag}`))

  return {
    port,
    login: (token: string) => client.login(token),
    destroy: () => client.destroy(),
  }
}
