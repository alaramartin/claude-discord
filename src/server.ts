#!/usr/bin/env bun
/**
 * claude-discord channel server: one instance per Claude Code session.
 *
 * Every instance logs in with the same bot token and sees every Discord message. routing.ts decides
 * which session owns a message; an instance acts only on messages for its own session
 * (env CLAUDE_DISCORD_SESSION). Records and config are re-read on every message.
 *
 * Derived from the Discord channel plugin in claude-plugins-official (Apache-2.0); see NOTICE.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  Client,
  GatewayIntentBits,
  Partials,
  ChannelType,
  MessageType,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  type Message,
  type Attachment,
  type Emoji,
  type Interaction,
} from 'discord.js'
import { writeFileSync, mkdirSync, statSync, realpathSync } from 'fs'
import { join, sep } from 'path'
import { homeDir, loadEnvFile, openRegistry, newThreadRecord, setProjectPaused } from './registry'
import { route, chatOwner, isPaused } from './routing'
import { planControl, parsePermissionReply, type ControlCommand } from './control'
import { chunk, safeAttName, oneLine, MAX_CHUNK_LIMIT } from './format'
import { buildInstructions } from './instructions'
import { createSessions, MCP_SERVER_NAME } from './sessions'

const SESSION = process.env.CLAUDE_DISCORD_SESSION
// Not launched by claude-discord: exit quietly without touching Discord.
if (!SESSION) process.exit(0)
const ME: string = SESSION

const HOME = homeDir()
const INBOX_DIR = join(HOME, 'inbox')
loadEnvFile(HOME)
const registry = openRegistry(HOME)
const sessions = createSessions()

const TOKEN = process.env.DISCORD_BOT_TOKEN
if (!TOKEN) {
  process.stderr.write(`claude-discord: DISCORD_BOT_TOKEN required, set it in ${join(HOME, '.env')}\n`)
  process.exit(1)
}

const log = (s: string) => process.stderr.write(`claude-discord[${ME}]: ${s}\n`)
process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err}`))
process.on('uncaughtException', (err) => log(`uncaught exception: ${err}`))

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const MAX_EMOJIS_LISTED = 200

const client = new Client({
  intents: [
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  // DMs arrive as partial channels; messageCreate never fires for them without this.
  partials: [Partials.Channel],
})

// reply's files param takes any path. The server's own state (token, records) is the one thing
// Claude never has a reason to send; downloaded attachments in inbox/ are fine.
function assertSendable(f: string): void {
  let real: string, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(HOME)
  } catch {
    return
  }
  const inbox = join(stateReal, 'inbox')
  if (real.startsWith(stateReal + sep) && !real.startsWith(inbox + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

async function fetchTextChannel(id: string) {
  const ch = await client.channels.fetch(id)
  if (!ch || !ch.isTextBased()) throw new Error(`channel ${id} not found or not text-based`)
  return ch
}

// Outbound gate: a session may only read and post in chats it owns, by the same rule as inbound
// routing, and not at all while cut off.
async function fetchAllowedChannel(id: string) {
  const ch = await fetchTextChannel(id)
  if (ch.type === ChannelType.DM) throw new Error('direct messages are not available to Claude')
  const records = registry.list()
  const owner = chatOwner({ channelId: ch.id, parentId: ch.isThread() ? ch.parentId : null }, records)
  if (!owner || owner.name !== ME) throw new Error(`chat ${id} does not belong to this session`)
  if (isPaused(owner, records)) throw new Error('this chat is cut off from Claude')
  return ch
}

async function downloadAttachment(att: Attachment): Promise<string> {
  if (att.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large: ${(att.size / 1024 / 1024).toFixed(1)}MB, max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB`)
  }
  const res = await fetch(att.url)
  const buf = Buffer.from(await res.arrayBuffer())
  const name = att.name ?? `${att.id}`
  const rawExt = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : 'bin'
  const ext = rawExt.replace(/[^a-zA-Z0-9]/g, '') || 'bin'
  const path = join(INBOX_DIR, `${Date.now()}-${att.id}.${ext}`)
  mkdirSync(INBOX_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(path, buf)
  return path
}

const attName = (att: Attachment) => safeAttName(att.name ?? att.id)

const mcp = new Server(
  { name: MCP_SERVER_NAME, version: '0.1.0' },
  {
    capabilities: {
      tools: {},
      experimental: {
        'claude/channel': {},
        // Permission relay. Prompts go only to the owner's DM and only the owner's answers count,
        // so the replier is authenticated.
        'claude/channel/permission': {},
      },
    },
    instructions: buildInstructions(registry.get(ME)),
  },
)

// Permission requests this instance holds, keyed by request id. Other instances see the same DM
// traffic, so anything not in here is ignored without a reply.
const pendingPermissions = new Map<string, { tool_name: string; description: string; input_preview: string }>()

const permButtons = (requestId: string, withMore: boolean) => {
  const row = new ActionRowBuilder<ButtonBuilder>()
  if (withMore) {
    row.addComponents(new ButtonBuilder().setCustomId(`perm:more:${requestId}`).setLabel('See more').setStyle(ButtonStyle.Secondary))
  }
  row.addComponents(
    new ButtonBuilder().setCustomId(`perm:allow:${requestId}`).setLabel('Allow').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`perm:deny:${requestId}`).setLabel('Deny').setEmoji('❌').setStyle(ButtonStyle.Danger),
  )
  return row
}

mcp.setNotificationHandler(
  z.object({
    method: z.literal('notifications/claude/channel/permission_request'),
    params: z.object({
      request_id: z.string(),
      tool_name: z.string(),
      description: z.string(),
      input_preview: z.string(),
    }),
  }),
  async ({ params }) => {
    const { request_id, tool_name, description, input_preview } = params
    pendingPermissions.set(request_id, { tool_name, description, input_preview })
    const config = registry.readConfig()
    if (!config) {
      log('permission request with no config.json; cannot reach the owner')
      return
    }
    try {
      const user = await client.users.fetch(config.ownerId)
      await user.send({
        content: `🔐 ${ME} wants to use ${tool_name}. Reply "yes ${request_id}" or "no ${request_id}", or use the buttons.`,
        components: [permButtons(request_id, true)],
      })
    } catch (e) {
      log(`permission request DM failed: ${e}`)
    }
  },
)

function answerPermission(requestId: string, behavior: 'allow' | 'deny'): void {
  pendingPermissions.delete(requestId)
  void mcp.notification({ method: 'notifications/claude/channel/permission', params: { request_id: requestId, behavior } })
}

const chatIdProp = { type: 'string', description: 'chat_id from the inbound message.' }

mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  const rec = registry.get(ME)
  const tools: object[] = [
    {
      name: 'reply',
      description:
        'Reply on Discord. Pass chat_id from the inbound message. Optionally pass reply_to (message_id) to quote an earlier message, and files (absolute paths) to attach images or other files.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: chatIdProp,
          text: { type: 'string' },
          reply_to: { type: 'string', description: 'Message ID to reply to. Use message_id from the inbound <channel> block, or an id from fetch_messages.' },
          files: { type: 'array', items: { type: 'string' }, description: 'Absolute file paths to attach (images, logs, etc). Max 10 files, 25MB each.' },
        },
        required: ['chat_id', 'text'],
      },
    },
    {
      name: 'react',
      description: 'Add an emoji reaction to a Discord message. Unicode emoji work directly; custom emoji need the <:name:id> form from list_emojis.',
      inputSchema: {
        type: 'object',
        properties: { chat_id: chatIdProp, message_id: { type: 'string' }, emoji: { type: 'string' } },
        required: ['chat_id', 'message_id', 'emoji'],
      },
    },
    {
      name: 'list_emojis',
      description:
        "List the custom emoji the bot can use in a chat, ready to paste into react or reply (<:name:id>, or <a:name:id> when animated): the server's emoji plus the bot application's own. Unicode emoji aren't listed.",
      inputSchema: {
        type: 'object',
        properties: { chat_id: chatIdProp, query: { type: 'string', description: 'Only emoji whose name contains this text (case-insensitive).' } },
        required: ['chat_id'],
      },
    },
    {
      name: 'edit_message',
      description: "Edit a message the bot previously sent. Useful for progress updates. Edits don't trigger push notifications, so send a new reply when a long task completes.",
      inputSchema: {
        type: 'object',
        properties: { chat_id: chatIdProp, message_id: { type: 'string' }, text: { type: 'string' } },
        required: ['chat_id', 'message_id', 'text'],
      },
    },
    {
      name: 'download_attachment',
      description: 'Download the attachments of a Discord message to the local inbox. Returns file paths ready to Read.',
      inputSchema: {
        type: 'object',
        properties: { chat_id: chatIdProp, message_id: { type: 'string' } },
        required: ['chat_id', 'message_id'],
      },
    },
    {
      name: 'fetch_messages',
      description: "Fetch recent messages from one of this session's chats, oldest first, with message IDs. Bots cannot search Discord, so this is the only way to look back.",
      inputSchema: {
        type: 'object',
        properties: { channel: { type: 'string' }, limit: { type: 'number', description: 'Max messages (default 20, Discord caps at 100).' } },
        required: ['channel'],
      },
    },
  ]
  if (rec?.kind === 'project') {
    tools.push({
      name: 'branch',
      description:
        'Start a branch: a public thread in the project channel with its own Claude session, forked from this conversation and working in its own git worktree. Use when someone asks to branch off or work on something separately. The branch session answers in the thread; you cannot post there.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short branch name, used for the thread title and the session name.' },
          message_id: { type: 'string', description: 'Message in the project channel to start the thread from, usually the request to branch.' },
        },
        required: ['name'],
      },
    })
  }
  return { tools }
})

async function branch(args: Record<string, unknown>): Promise<string> {
  const name = String(args.name ?? '').trim()
  const messageId = args.message_id as string | undefined
  if (!name) throw new Error('name is required')
  const records = registry.list()
  const me = records.find((r) => r.name === ME)
  if (!me || me.kind !== 'project') throw new Error('only a project session can branch')
  if (me.paused) throw new Error('this project is cut off from Claude')
  if (!me.channelId) throw new Error('this project has no Discord channel yet')

  const ch = await fetchTextChannel(me.channelId)
  if (ch.type !== ChannelType.GuildText) throw new Error('the project channel is not a server text channel')
  let threadId: string
  try {
    const thread = await ch.threads.create({ name: name.slice(0, 100), startMessage: messageId })
    threadId = thread.id
  } catch (err) {
    const code = (err as { code?: unknown }).code
    // 50001 Missing Access, 50013 Missing Permissions.
    if (code === 50001 || code === 50013) {
      throw new Error(`${(err as Error).message}; the bot needs Create Public Threads, View Channel and Read Message History in this channel`)
    }
    // 10008 Unknown Message.
    if (code === 10008) throw new Error(`no message ${messageId} in the project channel`)
    // 160004: the message already has a thread, which shares the message's id.
    if (code !== 160004 || !messageId) throw err
    threadId = messageId
    const existing = records.find((r) => r.kind === 'thread' && r.threadId === threadId)
    if (existing) throw new Error(`that message already has a branch: ${existing.name}`)
  }

  const rec = newThreadRecord(me, name, threadId, records.map((r) => r.name))
  registry.put(rec)
  try {
    await sessions.fork(ME, rec.name)
  } catch (err) {
    return `thread created (id: ${threadId}) and recorded as session ${rec.name}, but starting it failed: ${(err as Error).message}. The owner can start it from their computer.`
  }
  return `thread created (id: ${threadId}). Branch session ${rec.name} is starting and will answer in the thread.`
}

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  const text = (t: string) => ({ content: [{ type: 'text', text: t }] })
  try {
    switch (req.params.name) {
      case 'reply': {
        const body = args.text as string
        const reply_to = args.reply_to as string | undefined
        const files = (args.files as string[] | undefined) ?? []
        const ch = await fetchAllowedChannel(args.chat_id as string)
        if (!('send' in ch)) throw new Error('channel is not sendable')
        for (const f of files) {
          assertSendable(f)
          const st = statSync(f)
          if (st.size > MAX_ATTACHMENT_BYTES) throw new Error(`file too large: ${f} (${(st.size / 1024 / 1024).toFixed(1)}MB, max 25MB)`)
        }
        if (files.length > 10) throw new Error('Discord allows max 10 attachments per message')

        const chunks = chunk(body, MAX_CHUNK_LIMIT, 'newline')
        const sentIds: string[] = []
        try {
          for (let i = 0; i < chunks.length; i++) {
            const sent = await ch.send({
              content: chunks[i],
              ...(i === 0 && files.length > 0 ? { files } : {}),
              ...(i === 0 && reply_to ? { reply: { messageReference: reply_to, failIfNotExists: false } } : {}),
            })
            sentIds.push(sent.id)
          }
        } catch (err) {
          throw new Error(`reply failed after ${sentIds.length} of ${chunks.length} chunk(s) sent: ${(err as Error).message ?? err}`)
        }
        return text(sentIds.length === 1 ? `sent (id: ${sentIds[0]})` : `sent ${sentIds.length} parts (ids: ${sentIds.join(', ')})`)
      }
      case 'fetch_messages': {
        const ch = await fetchAllowedChannel(args.channel as string)
        const limit = Math.min((args.limit as number) ?? 20, 100)
        const msgs = await ch.messages.fetch({ limit })
        const me = client.user?.id
        const arr = [...msgs.values()].reverse()
        const out =
          arr.length === 0
            ? '(no messages)'
            : arr
                .map((m) => {
                  const who = m.author.id === me ? 'me' : m.author.username
                  const atts = m.attachments.size > 0 ? ` +${m.attachments.size}att` : ''
                  return `[${m.createdAt.toISOString()}] ${who}: ${oneLine(m.content)}  (id: ${m.id}${atts})`
                })
                .join('\n')
        return text(out)
      }
      case 'react': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        await msg.react(args.emoji as string)
        return text('reacted')
      }
      case 'list_emojis': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const guild = 'guild' in ch ? ch.guild : null
        const emojis: Emoji[] = []
        const failed: string[] = []
        if (guild) {
          try {
            const myRoles = guild.members.me?.roles.cache
            for (const e of (await guild.emojis.fetch()).values()) {
              // Skip emoji the server lost with its boosts, and ones limited to roles the bot lacks.
              if (e.available === false) continue
              if (e.roles.cache.size > 0 && !e.roles.cache.some((r) => myRoles?.has(r.id) ?? false)) continue
              emojis.push(e)
            }
          } catch (err) {
            failed.push(`server ${guild.id} (${(err as Error).message})`)
          }
        }
        try {
          if (!client.application) throw new Error('bot not connected yet')
          emojis.push(...(await client.application.emojis.fetch()).values())
        } catch (err) {
          failed.push(`the application (${(err as Error).message})`)
        }
        if (failed.length === (guild ? 2 : 1)) throw new Error(`could not fetch emoji of ${failed.join(', ')}`)
        const query = ((args.query as string | undefined) ?? '').replaceAll(':', '').toLowerCase()
        const matches = emojis.filter((e) => e.name?.toLowerCase().includes(query))
        const lines = matches.slice(0, MAX_EMOJIS_LISTED).map((e) => `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`)
        if (matches.length === 0) lines.push(query ? `(no custom emoji match "${query}")` : '(no custom emoji found)')
        if (matches.length > MAX_EMOJIS_LISTED) lines.push(`(showing ${MAX_EMOJIS_LISTED} of ${matches.length}; pass query to narrow)`)
        if (failed.length > 0) lines.push(`(partial list; could not fetch emoji of ${failed.join(', ')})`)
        return text(lines.join('\n'))
      }
      case 'edit_message': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        const edited = await msg.edit(args.text as string)
        return text(`edited (id: ${edited.id})`)
      }
      case 'download_attachment': {
        const ch = await fetchAllowedChannel(args.chat_id as string)
        const msg = await ch.messages.fetch(args.message_id as string)
        if (msg.attachments.size === 0) return text('message has no attachments')
        const lines: string[] = []
        for (const att of msg.attachments.values()) {
          const path = await downloadAttachment(att)
          lines.push(`  ${path}  (${attName(att)}, ${att.contentType ?? 'unknown'}, ${(att.size / 1024).toFixed(0)}KB)`)
        }
        return text(`downloaded ${lines.length} attachment(s):\n${lines.join('\n')}`)
      }
      case 'branch':
        return text(await branch(args))
      default:
        return { ...text(`unknown tool: ${req.params.name}`), isError: true }
    }
  } catch (err) {
    return { ...text(`${req.params.name} failed: ${err instanceof Error ? err.message : String(err)}`), isError: true }
  }
})

await mcp.connect(new StdioServerTransport())

// When Claude Code closes the MCP connection, stdin gets EOF. Exit so the gateway connection
// does not linger.
let shuttingDown = false
function shutdown(): void {
  if (shuttingDown) return
  shuttingDown = true
  log('shutting down')
  setTimeout(() => process.exit(0), 2000)
  void Promise.resolve(client.destroy()).finally(() => process.exit(0))
}
process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

client.on('error', (err) => log(`client error: ${err}`))

// Permission buttons: customId is perm:allow:<id>, perm:deny:<id> or perm:more:<id>.
client.on('interactionCreate', async (interaction: Interaction) => {
  if (!interaction.isButton()) return
  const m = /^perm:(allow|deny|more):([a-km-z]{5})$/.exec(interaction.customId)
  if (!m) return
  const [, behavior, requestId] = m
  const details = pendingPermissions.get(requestId)
  // Another instance's request: stay silent so that instance can answer the interaction.
  if (!details) return
  if (interaction.user.id !== registry.readConfig()?.ownerId) {
    await interaction.reply({ content: 'Only the server owner can answer this.', ephemeral: true }).catch(() => {})
    return
  }

  if (behavior === 'more') {
    const { tool_name, description, input_preview } = details
    let prettyInput: string
    try {
      prettyInput = JSON.stringify(JSON.parse(input_preview), null, 2)
    } catch {
      prettyInput = input_preview
    }
    const expanded = `🔐 ${ME} wants to use ${tool_name}\n\ndescription: ${description}\ninput_preview:\n${prettyInput}`
    await interaction.update({ content: expanded.slice(0, 2000), components: [permButtons(requestId, false)] }).catch(() => {})
    return
  }

  answerPermission(requestId, behavior as 'allow' | 'deny')
  const label = behavior === 'allow' ? '✅ Allowed' : '❌ Denied'
  // Replace the buttons with the outcome so the request can't be answered twice.
  await interaction.update({ content: `${interaction.message.content}\n\n${label}`, components: [] }).catch(() => {})
})

client.on('messageCreate', (msg) => {
  if (msg.author.bot) return
  // First message of a thread started from a message: a system pointer with no text of its own.
  if (msg.type === MessageType.ThreadStarterMessage) return
  handleInbound(msg).catch((e) => log(`handleInbound failed: ${e}`))
})

function handleDirectMessage(msg: Message): void {
  const reply = parsePermissionReply(msg.content)
  if (!reply || !pendingPermissions.has(reply.requestId)) return
  if (msg.author.id !== registry.readConfig()?.ownerId) return
  answerPermission(reply.requestId, reply.behavior)
  void msg.react(reply.behavior === 'allow' ? '✅' : '❌').catch(() => {})
}

async function handleInbound(msg: Message): Promise<void> {
  if (msg.channel.type === ChannelType.DM) return handleDirectMessage(msg)

  const config = registry.readConfig()
  if (!config || msg.guildId !== config.guildId) return
  const records = registry.list()
  const decision = route(
    {
      channelId: msg.channelId,
      parentId: msg.channel.isThread() ? msg.channel.parentId : null,
      authorId: msg.author.id,
      authorIsBot: msg.author.bot,
      content: msg.content,
    },
    records,
    config,
  )
  if ('drop' in decision) return
  if ('control' in decision) {
    if (decision.session === ME) await handleControl(msg, decision.control, config.ownerId)
    return
  }
  if (decision.deliverTo !== ME) return

  if ('sendTyping' in msg.channel) void msg.channel.sendTyping().catch(() => {})

  // Attachments are listed in meta (not in content, where any sender could forge the annotation)
  // and downloaded only when Claude asks.
  const atts: string[] = []
  for (const att of msg.attachments.values()) {
    atts.push(`${attName(att)} (${att.contentType ?? 'unknown'}, ${(att.size / 1024).toFixed(0)}KB)`)
  }
  const content = msg.content || (atts.length > 0 ? '(attachment)' : '')

  mcp
    .notification({
      method: 'notifications/claude/channel',
      params: {
        content,
        meta: {
          chat_id: msg.channelId,
          message_id: msg.id,
          user: msg.author.username,
          user_id: msg.author.id,
          ts: msg.createdAt.toISOString(),
          role: msg.author.id === config.ownerId ? 'owner' : 'member',
          ...(msg.channel.isThread() ? { thread: 'true' } : {}),
          ...(atts.length > 0 ? { attachment_count: String(atts.length), attachments: atts.join('; ') } : {}),
        },
      },
    })
    .catch((err) => log(`failed to deliver inbound to Claude: ${err}`))
}

async function handleControl(msg: Message, cmd: ControlCommand, ownerId: string): Promise<void> {
  const session = registry.get(ME)
  if (!session) return
  const plan = planControl(cmd, { isOwner: msg.author.id === ownerId, session })

  if (plan.pauseProject) {
    for (const r of setProjectPaused(registry.list(), plan.pauseProject, true)) registry.put(r)
  }
  if (plan.patch) registry.update(plan.patch.name, plan.patch.set)
  if (plan.reply) await msg.reply({ content: plan.reply, allowedMentions: { parse: [], repliedUser: false } }).catch((e) => log(`control reply failed: ${e}`))
  if (plan.restart) {
    // restart() hands off to a detached process, because it ends this one.
    sessions.restart(plan.restart).catch(async (err) => {
      log(`restart failed: ${err}`)
      await msg.reply({ content: `Saved, but the restart failed (${(err as Error).message}). The change applies next time the session starts.`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {})
    })
  }
}

client.once('ready', (c) => log(`gateway connected as ${c.user.tag}`))

client.login(TOKEN).catch((err) => {
  log(`login failed: ${err}`)
  process.exit(1)
})
