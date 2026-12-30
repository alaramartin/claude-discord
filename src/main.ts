import { join } from 'path'
import { createAttachmentStore } from './attachments'
import { createBridge, loggedChat, type ChatMessage, type ChatPort } from './bridge'
import { createCatchUp } from './catchup'
import { realDeps, runCli } from './cli'
import { createDiscordPort } from './discord-port'
import { homeDir, openRegistry } from './registry'
import { createRunner, run } from './runner'
import { createDiscordApi } from './discord-api'
import { createGitHub } from './github'
import { openTasks } from './tasks'
import { createTaskEngine, type TaskEngine } from './task-engine'
import { claudeHome } from './transcript'
import { createCloudBridge, type CloudBridge } from './cloud'

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)

/** Connect to Discord and run the bridge until the process is stopped. */
async function runBridge(token: string): Promise<void> {
  let port: Omit<ChatPort, 'renameThread'> | null = null
  /** Renames go through plain REST, which reports a rate limit at once instead of waiting it out. */
  const restApi = createDiscordApi(token)
  const ready = (): Omit<ChatPort, 'renameThread'> => {
    if (!port) throw new Error('not connected to Discord yet')
    return port
  }
  const chat: ChatPort = {
    send: (chatId, text) => ready().send(chatId, text),
    edit: (chatId, messageId, text) => ready().edit(chatId, messageId, text),
    delete: (chatId, messageId) => ready().delete(chatId, messageId),
    react: (chatId, messageId, emoji) => ready().react(chatId, messageId, emoji),
    unreact: (chatId, messageId, emoji) => ready().unreact(chatId, messageId, emoji),
    chatName: (chatId) => ready().chatName(chatId),
    userName: (userId) => ready().userName(userId),
    closeThread: (threadId) => ready().closeThread(threadId),
    renameThread: (threadId, name, opts) => restApi.renameThread(threadId, name, opts),
  }
  const registry = openRegistry(homeDir())
  const runner = createRunner('claude', { claudeHome: claudeHome(), log })
  let engine: TaskEngine | null = null
  const tasks = openTasks(homeDir())
  let botId: string | null = null
  void restApi
    .getBotUser()
    .then((u) => (botId = u.id))
    .catch((err) => log(`bot user: ${err}`))
  let cloud: CloudBridge | null = null
  const github = createGitHub(run)
  const attachments = createAttachmentStore({ dir: join(homeDir(), 'attachments'), log })
  const bridge = createBridge({
    registry,
    claudeHome: claudeHome(),
    runner,
    chat,
    log,
    github,
    saveAttachments: attachments.save,
    onTurnEnd: (s) => engine?.onTurnEnd(s),
    isTask: (name) => tasks.list().some((t) => t.record === name),
    taskClosing: (name) => engine?.closingTask(name) ?? [],
    cloud: {
      command: (msg, kind, rec, ownerId) => cloud!.command(msg, kind, rec, ownerId),
      isCloudThread: (id) => cloud!.isCloudThread(id),
    },
  })
  cloud = createCloudBridge({
    registry,
    api: restApi,
    chat: loggedChat(chat, log, () => 'cloud'),
    github,
    tasks,
    home: homeDir(),
    tell: (name, text) => bridge.tell(name, text),
    botId: () => botId,
    log,
  })
  engine = createTaskEngine({
    registry,
    tasks,
    api: createDiscordApi(token),
    chat: loggedChat(chat, log, () => 'task'),
    runner,
    github,
    bridge,
    log,
  })
  /** The bot's cloud markers, then #ideas, #feedback and task questions; everything else is routed to sessions. */
  const handle = async (m: ChatMessage) => {
    if (cloud!.observe(m)) return
    if (await engine!.onMessage(m)) return
    await bridge.handleMessage(m)
  }
  const catchUp = createCatchUp({
    registry,
    api: createDiscordApi(token),
    chat: loggedChat(chat, log, () => 'catch-up'),
    deliver: handle,
    log,
    observe: (m) => cloud!.observe(m),
    isCloudThread: (id) => cloud!.isCloudThread(id),
  })
  const discord = createDiscordPort(
    (m) => {
      void (async () => {
        // Messages a catch-up sweep already handled, and answers to its questions, stop here.
        if (await catchUp.onLive(m)) return
        await handle(m)
      })().catch((err) => log(`message ${m.id}: ${err}`))
    },
    log,
    {
      onReaction: (r) => void engine!.onReaction(r).catch((err) => log(`reaction on ${r.messageId}: ${err}`)),
      onDelete: (deleted) => {
        const refs = deleted.map((d) => ({ chatId: d.channelId, messageId: d.messageId }))
        for (const [what, f] of [
          ['bridge', () => bridge.messagesDeleted(refs)],
          ['catch-up', () => catchUp.messagesDeleted(refs)],
          ['tasks', () => engine!.messagesDeleted(refs)],
        ] as const) {
          try {
            f()
          } catch (err) {
            log(`deleted messages (${what}): ${err}`)
          }
        }
      },
      onConnected: () => {
        engine!.sweepSoon()
        catchUp.sweepSoon()
      },
    },
  )
  port = discord.port
  await discord.login(token)

  const timer = setInterval(() => {
    bridge.poll().catch((err) => log(`poll: ${err}`))
  }, 250)
  const tasksTimer = setInterval(() => {
    engine!.tick().catch((err) => log(`tasks: ${err}`))
    catchUp.tick().catch((err) => log(`catch-up: ${err}`))
  }, 2000)
  attachments.sweep()
  const sweepTimer = setInterval(attachments.sweep, 60 * 60_000)
  const stop = () => {
    clearInterval(sweepTimer)
    clearInterval(timer)
    clearInterval(tasksTimer)
    log('stopping')
    void Promise.resolve(discord.destroy()).finally(() => process.exit(0))
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  log('bridge running')
  await new Promise(() => {})
}

export async function main(argv: string[]): Promise<number> {
  return runCli(argv, realDeps(homeDir(), claudeHome(), createRunner('claude', { claudeHome: claudeHome() }), runBridge))
}
