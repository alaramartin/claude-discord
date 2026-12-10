import { createBridge, type ChatPort } from './bridge'
import { realDeps, runCli } from './cli'
import { createDiscordPort } from './discord-port'
import { homeDir, openRegistry } from './registry'
import { createRunner } from './runner'
import { claudeHome } from './transcript'

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`)

/** Connect to Discord and run the bridge until the process is stopped. */
async function runBridge(token: string): Promise<void> {
  let port: ChatPort | null = null
  const ready = (): ChatPort => {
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
  }
  const bridge = createBridge({
    registry: openRegistry(homeDir()),
    claudeHome: claudeHome(),
    runner: createRunner('claude', { claudeHome: claudeHome(), log }),
    chat,
    log,
  })
  const discord = createDiscordPort((m) => {
    bridge.handleMessage(m).catch((err) => log(`message ${m.id}: ${err}`))
  }, log)
  port = discord.port
  await discord.login(token)

  const timer = setInterval(() => {
    bridge.poll().catch((err) => log(`poll: ${err}`))
  }, 250)
  const stop = () => {
    clearInterval(timer)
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
