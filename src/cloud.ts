/**
 * Cloud runs on the Mac side: /cloud and /local from Discord, the matching CLI steps, the bridge
 * learning from the bot's markers that a chat moved, and the checker's configuration.
 */
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import type { ChatMessage, ChatPort } from './bridge'
import {
  BRIDGE_CLOUD_COMMAND_MAX_AGE_MS,
  buildPayload,
  chatState,
  CLOUD,
  CLOUD_OFF_TEXT,
  cloudOnText,
  DONE,
  fireFailureText,
  historyLines,
  isCloudRepo,
  markerRepo,
  newRunId,
  NOT_OWNER_TEXT,
  parseMarker,
  runFailedText,
  runStartedText,
  runStartingText,
  snowflakeTime,
  WARNED,
  type CheckerConfig,
  type CheckerProject,
  type FireResult,
  type FireTarget,
} from './cloud-core'
import type { DiscordApi } from './discord-api'
import type { CheckerApi } from '../checker/src/discord'
import type { Kv } from '../checker/src/tick'
import type { GitHub } from './github'
import { basename } from 'path'
import type { CloudMode, Config, Registry, SessionRecord } from './registry'
import { projectOf } from './registry'
import type { TaskStore } from './tasks'
import { threadBranch } from './runner'
import { TOOL_PREFIX } from './transcript'

export const ROUTINE_URL_FILE = 'cloud-routine.url'
export const ROUTINE_TOKEN_FILE = 'cloud-routine.token'

/** The routine's fire URL and token, from the two files in the state folder. Never printed. */
export function cloudTarget(home: string): { target: FireTarget } | { missing: string[] } {
  const read = (name: string) => {
    try {
      const v = readFileSync(join(home, name), 'utf8').trim()
      return v || null
    } catch {
      return null
    }
  }
  const url = read(ROUTINE_URL_FILE)
  const token = read(ROUTINE_TOKEN_FILE)
  const missing = [...(url ? [] : [join(home, ROUTINE_URL_FILE)]), ...(token ? [] : [join(home, ROUTINE_TOKEN_FILE)])]
  return url && token ? { target: { url, token } } : { missing }
}

/** The chat a record answers in. */
export const chatOf = (rec: SessionRecord) => rec.threadId ?? rec.channelId!

/** owner/name of a folder's GitHub remote. */
export async function repoOf(github: GitHub, path: string): Promise<string | null> {
  const r = await github.remote(path)
  return r ? `${r.owner}/${r.name}` : null
}

/** What a session is asked to do when its chat moves to the cloud. */
export function handoffPrompt(cli: string): string {
  return `${TOOL_PREFIX} The owner moved this chat to the cloud. Commit all your work, including work in progress, on a branch that is not the default branch (create one if you are on the default branch), and push it to origin. Then run: ${cli} cloud move --branch <branch> --summary "<hand-off>". The hand-off is for the cloud run that carries on: what the work is, what is done, what is left, decisions made and open questions, in at most 3000 characters. If there was nothing to commit, use the branch you are on. Then end your turn with one short line.`
}

export type MoveDeps = {
  registry: Registry
  api: DiscordApi
  github: GitHub
  home: string
  fire: (target: FireTarget, text: string) => Promise<FireResult>
  botId: string
  tasks?: TaskStore
  now?: () => number
}

export type MoveResult = { ok: true; runId: string; sessionUrl: string } | { ok: false; error: string }

/**
 * Turn cloud mode on for a record's chat and fire the run that carries on: the session already
 * pushed `branch` and wrote `summary`. Used by `cloud move`, after /cloud or when the owner asks the
 * session directly.
 */
export async function moveToCloud(d: MoveDeps, rec: SessionRecord, o: { branch: string; summary: string }): Promise<MoveResult> {
  const config = d.registry.readConfig()
  if (!config) return { ok: false, error: 'not set up yet' }
  if (rec.cloud?.state === 'cloud') return { ok: false, error: 'this chat already runs in the cloud' }
  const problem = await cloudProblem(d, rec, config, d.tasks)
  if (problem) return { ok: false, error: problem.text }
  const target = cloudTarget(d.home)
  if ('missing' in target) return { ok: false, error: `missing ${target.missing.join(' and ')}` }
  const repo = (await repoOf(d.github, rec.cwd))!
  if (!(await d.github.branchOnRemote(rec.cwd, o.branch))) return { ok: false, error: `the branch ${o.branch} is not on origin yet; push it first` }
  const chat = chatOf(rec)
  const commandId = rec.cloud?.commandId
  const onId = (await d.api.sendMessage(chat, cloudOnText('move', { repo, ...(commandId ? { source: { channelId: chat, messageId: commandId } } : {}) }))).id
  const project = d.registry.get(projectOf(rec))
  const now = d.now?.() ?? Date.now()
  const mode: CloudMode = { state: 'cloud', since: new Date(now).toISOString(), via: 'bridge', repo, branch: o.branch, markerId: onId, ...(commandId ? { commandId } : {}) }
  d.registry.update(rec.name, { cloud: mode })
  const runId = newRunId()
  const startId = (await d.api.sendMessage(chat, runStartingText(runId))).id
  const text = buildPayload({
    runId,
    kind: 'move',
    repo,
    guildId: config.guildId,
    chatId: chat,
    // Messages sent while the session handed over came after /cloud; the run reads from there.
    onMarkerId: commandId ?? onId,
    ownerId: config.ownerId,
    memberIds: project?.members ?? [],
    botId: d.botId,
    branch: o.branch,
    handoff: o.summary.slice(0, 6000),
    source: { channelId: chat, messageId: commandId ?? onId },
  })
  const r = await d.fire(target.target, text)
  if (r.ok) {
    await d.api.editMessage(chat, startId, runStartedText(runId, r.sessionUrl))
    return { ok: true, runId, sessionUrl: r.sessionUrl }
  }
  await d.api.editMessage(chat, startId, runFailedText(runId, fireFailureText(r)))
  return { ok: false, error: `the cloud run did not start: ${fireFailureText(r)} The chat stays in cloud mode; a message there starts a run once the cloud checker runs, or send /local.` }
}

/** Why a record's chat cannot run in the cloud, or null. */
export async function cloudProblem(d: { github: GitHub; home: string; registry: Registry }, rec: SessionRecord, config: Config, tasks?: TaskStore): Promise<{ text: string } | null> {
  if (tasks?.list().some((t) => t.record === rec.name)) return { text: 'This is a task thread from #ideas or #feedback; it cannot move to the cloud.' }
  const target = cloudTarget(d.home)
  if ('missing' in target) return { text: `Cloud runs are not set up on the Mac: ${target.missing.map((p) => basename(p)).join(' and ')} missing from the claude-discord folder.` }
  const repo = await repoOf(d.github, rec.cwd)
  if (!repo) return { text: `${rec.cwd} has no GitHub remote, so it cannot run in the cloud.` }
  if (!isCloudRepo(repo, config.cloud?.repos ?? [])) {
    return { text: `${repo} is not attached to the cloud task. Add it to the cloud routine on claude.ai, then run claude-discord cloud repo add ${repo}.` }
  }
  return null
}

/** Turn cloud mode off for a record's chat. Returns what was said there while it was on, for the local session. */
export async function backToLocal(d: { registry: Registry; api: DiscordApi; botId: string }, rec: SessionRecord, ownerId: string): Promise<{ history: string; branch?: string; runActive: boolean }> {
  const chat = chatOf(rec)
  const mode = rec.cloud
  let history = ''
  let runActive = false
  if (mode?.markerId) {
    const msgs = await d.api.listMessages(chat, { after: mode.markerId, limit: 100 }).catch(() => [])
    const project = d.registry.get(projectOf(rec))
    history = historyLines(msgs, { ownerId, botId: d.botId, memberIds: project?.members ?? [] })
    const marker = { id: mode.markerId, authorId: d.botId, authorIsBot: true, content: '☁️ Cloud mode on.', reactions: [] }
    runActive = chatState([marker, ...msgs], { botId: d.botId, now: Date.now() }).run.status === 'active'
  }
  if (mode?.state === 'cloud') await d.api.sendMessage(chat, CLOUD_OFF_TEXT)
  d.registry.update(rec.name, { cloud: undefined })
  if (history.length > 12_000) history = '(older lines left out)\n' + history.slice(-12_000)
  return { history, ...(mode?.branch ? { branch: mode.branch } : {}), runActive }
}

export function backPrompt(o: { history: string; branch?: string; runActive: boolean }): string {
  const branch = o.branch ? `Run git fetch origin, then check out the branch ${o.branch} and pull it. Cloud runs may also have pushed to a branch named cloud/… that the chat names.` : 'Run git fetch origin; the chat below names the branch the cloud runs pushed to.'
  const active = o.runActive ? ' A cloud run may still be working and pushing; check the chat before you change the same files.' : ''
  return `${TOOL_PREFIX} The owner brought this chat back from the cloud. ${branch}${active} This is what was said in the chat while it ran in the cloud:\n${o.history || '(nothing)'}\nRead it, then reply with one short line saying where things stand.`
}

export type CloudBridgeDeps = {
  registry: Registry
  api: DiscordApi
  chat: ChatPort
  github: GitHub
  tasks: TaskStore
  home: string
  /** Give a session a claude-discord message through its delivery queue. */
  tell: (name: string, text: string) => void
  botId: () => string | null
  log: (line: string) => void
  now?: () => number
  cli?: string
}

/** The bridge's side of cloud mode. */
export function createCloudBridge(d: CloudBridgeDeps) {
  const now = d.now ?? Date.now
  const cli = d.cli ?? 'claude-discord'
  /** Threads without a record: whether the bot turned cloud mode on in them. */
  const threadCache = new Map<string, boolean>()

  /** /cloud or /local from Discord. */
  async function command(msg: ChatMessage, kind: 'cloud' | 'local', rec: SessionRecord, ownerId: string): Promise<void> {
    if (msg.authorId !== ownerId) {
      await d.chat.send(msg.chatId, NOT_OWNER_TEXT)
      await d.chat.react(msg.chatId, msg.id, WARNED).catch(() => {})
      return
    }
    if (kind === 'local') return local(msg, rec, ownerId)
    // An old /cloud (the Mac was away) is the cloud checker's.
    if (now() - snowflakeTime(msg.id) > BRIDGE_CLOUD_COMMAND_MAX_AGE_MS && snowflakeTime(msg.id) > 0) {
      d.log(`${rec.name}: /cloud ${msg.id} is older than the bridge takes; left to the cloud checker`)
      return
    }
    const refuse = async (text: string) => {
      await d.chat.react(msg.chatId, msg.id, WARNED).catch(() => {})
      await d.chat.send(msg.chatId, text)
    }
    if (rec.cloud) return refuse(rec.cloud.state === 'moving' ? 'This chat is already moving to the cloud. Send /local to cancel.' : 'This chat already runs in the cloud. Send /local to bring it back.')
    const config = d.registry.readConfig()!
    const problem = await cloudProblem(d, rec, config, d.tasks)
    if (problem) return refuse(problem.text)
    await d.chat.react(msg.chatId, msg.id, CLOUD).catch(() => {})
    d.registry.update(rec.name, { cloud: { state: 'moving', since: new Date(now()).toISOString(), via: 'bridge', repo: (await repoOf(d.github, rec.cwd))!, commandId: msg.id } })
    d.tell(rec.name, handoffPrompt(cli))
    await d.chat.send(msg.chatId, 'Moving this to the cloud. The session on the Mac is pushing its branch and writing a hand-off; the cloud run starts after that. Send /local to cancel.')
    d.log(`${rec.name}: moving to the cloud`)
  }

  async function local(msg: ChatMessage, rec: SessionRecord, ownerId: string): Promise<void> {
    if (!rec.cloud) {
      await d.chat.send(msg.chatId, 'This chat is not in the cloud.')
      return
    }
    const wasMoving = rec.cloud.state === 'moving'
    const back = await backToLocal({ registry: d.registry, api: d.api, botId: d.botId() ?? '' }, rec, ownerId)
    await d.chat.react(msg.chatId, msg.id, DONE).catch(() => {})
    if (wasMoving) {
      await d.chat.send(msg.chatId, 'Cancelled. Nothing was sent to the cloud; messages here go to the session on the Mac again.')
      d.tell(rec.name, `${TOOL_PREFIX} The owner cancelled the move to the cloud. Do not run ${cli} cloud move. Carry on here; reply with one short line.`)
    } else {
      d.tell(rec.name, backPrompt(back))
    }
    d.log(`${rec.name}: back from the cloud`)
  }

  const ownBot = (m: { authorId: string; authorIsBot: boolean }) => {
    const id = d.botId()
    return id ? m.authorId === id : m.authorIsBot
  }

  /**
   * A message from the bot itself: a "Cloud mode on" or "off" marker in a linked chat updates the
   * record, so the bridge stops (or starts) delivering there. Covers the cloud checker turning cloud
   * mode on while the Mac was away.
   */
  function observe(m: { id: string; chatId: string; parentId: string | null; authorId: string; authorIsBot: boolean; content: string }): boolean {
    if (!ownBot(m)) return false
    const marker = parseMarker(m.content)
    if (marker?.kind !== 'on' && marker?.kind !== 'off') return false
    const records = d.registry.list()
    const rec = m.parentId ? records.find((r) => r.kind === 'thread' && r.threadId === m.chatId && !r.closedAt) : records.find((r) => r.kind === 'project' && r.channelId === m.chatId)
    if (!rec) {
      if (m.parentId) threadCache.set(m.chatId, marker.kind === 'on')
      return true
    }
    if (marker.kind === 'on') {
      if (rec.cloud?.state === 'cloud' && rec.cloud.markerId === m.id) return true
      const repo = markerRepo(m.content)
      d.registry.update(rec.name, {
        cloud: { ...(rec.cloud ?? {}), state: 'cloud', since: rec.cloud?.since ?? new Date(now()).toISOString(), via: rec.cloud?.via ?? 'checker', markerId: m.id, ...(repo ? { repo } : {}) },
      })
      d.log(`${rec.name}: in the cloud (marker ${m.id})`)
    } else if (rec.cloud) {
      d.registry.update(rec.name, { cloud: undefined })
      d.log(`${rec.name}: back from the cloud (marker ${m.id})`)
    }
    return true
  }

  /** A thread with no record whose first messages include the bot's "Cloud mode on": a cloud task thread. */
  async function isCloudThread(threadId: string): Promise<boolean> {
    const known = threadCache.get(threadId)
    if (known !== undefined) return known
    const first = await d.api.listMessages(threadId, { after: '0', limit: 5 }).catch(() => null)
    if (!first) return false
    const yes = first.some((m) => ownBot(m) && parseMarker(m.content)?.kind === 'on')
    threadCache.set(threadId, yes)
    return yes
  }

  return { command, observe, isCloudThread }
}

export type CloudBridge = ReturnType<typeof createCloudBridge>

/**
 * The cloud checker's configuration from the Mac's: the server, the owner, the channels, the
 * projects with their tags, repositories, channels, members and branch threads, and the repositories
 * attached to the routine. Nothing secret.
 */
export async function checkerConfig(o: { registry: Registry; github: GitHub; botId: string; claudeHome: string }): Promise<CheckerConfig> {
  const c = o.registry.readConfig()
  if (!c) throw new Error('not set up yet; run claude-discord setup first')
  const records = o.registry.list()
  const byPath = new Map<string, CheckerProject>()
  const project = (path: string, name: string): CheckerProject => {
    let p = byPath.get(path)
    if (!p) {
      p = { name, path, repo: null, channelId: null, aliases: [], members: [], threads: [] }
      byPath.set(path, p)
    }
    return p
  }
  for (const r of records.filter((x) => x.kind === 'project')) {
    const p = project(r.cwd, r.name)
    p.name = r.name
    p.channelId = r.channelId ?? p.channelId
    p.members = [...r.members]
  }
  for (const [path, channelId] of Object.entries(c.projectChannels ?? {})) {
    const p = project(path, basename(path))
    if (!p.channelId) p.channelId = channelId
  }
  for (const [alias, path] of Object.entries(c.aliases ?? {})) project(path, basename(path)).aliases.push(alias)
  for (const p of byPath.values()) p.repo = await repoOf(o.github, p.path)
  for (const r of records.filter((x) => x.kind === 'thread' && x.threadId && !x.closedAt)) {
    const parent = records.find((x) => x.kind === 'project' && x.name === r.parent)
    if (!parent) continue
    project(parent.cwd, parent.name).threads.push({ threadId: r.threadId!, branch: await threadBranch(o.claudeHome, r) })
  }
  return {
    version: 1,
    guildId: c.guildId,
    ownerId: c.ownerId,
    botId: o.botId,
    ideasChannelId: c.ideas?.channelId ?? null,
    ideaThreads: c.ideaThreads ?? 'project-channel',
    feedback: (c.feedback ?? []).map((f) => ({ channelId: f.channelId, project: f.project })),
    projects: [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name)),
    cloudRepos: [...(c.cloud?.repos ?? [])],
  }
}

/** Whether the checker configuration file holds this configuration. */
export function configInSync(path: string, want: CheckerConfig): boolean {
  if (!existsSync(path)) return false
  try {
    return JSON.stringify(JSON.parse(readFileSync(path, 'utf8'))) === JSON.stringify(want)
  } catch {
    return false
  }
}

/** The checker's Discord calls through the CLI's client, for firing by hand. */
export function checkerApiOf(api: DiscordApi): CheckerApi {
  return {
    listMessages: (ch, limit) => api.listMessages(ch, { limit }),
    getMessage: (ch, id) => api.getMessage(ch, id),
    reactionUsers: (ch, id, e) => api.reactionUsers(ch, id, e),
    react: (ch, id, e) => api.react(ch, id, e),
    unreact: (ch, id, e) => api.unreact(ch, id, e),
    send: async (ch, text, o = {}) => (await api.sendMessage(ch, text, { ...(o.replyTo ? { replyTo: o.replyTo } : {}), ...(o.mention ? { mentionUserIds: o.mention } : {}) })).id,
    edit: (ch, id, text) => api.editMessage(ch, id, text),
    createThread: async (ch, name, from) => (await api.createThread(ch, name, from)).id,
    addThreadMember: (th, user) => api.addThreadMember(th, user),
    activeThreads: async (g) => (await api.activeThreads(g)).map((t) => ({ ...t, lastMessageId: null })),
    channels: async () => [],
    access: async () => {
      throw new Error('channel access is read from the configuration here')
    },
  }
}

/** A KV store that lives only as long as the process. */
export function memoryKv(): Kv {
  const data = new Map<string, string>()
  return {
    async get(k) {
      return data.get(k) ?? null
    },
    async put(k, v) {
      data.set(k, v)
    },
  }
}
