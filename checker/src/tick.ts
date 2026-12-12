/**
 * One run of the checker, every minute. It reads Discord, decides with the shared cloud-core rules
 * and fires cloud runs. Everything it decides on is visible in Discord; KV holds only when the owner's
 * 👍 on feedback was first seen, the times of recent fires, and which chats are in cloud mode.
 */
import {
  ASKED,
  bridgeActive,
  buildPayload,
  chatDecision,
  chatProject,
  chatState,
  CLOUD,
  cloudCommandStep,
  cloudOnText,
  compareSnowflakes,
  feedbackReady,
  feedbackStep,
  fireFailureText,
  fireRoutine,
  historyLines,
  ideaStep,
  isCloudRepo,
  markerRepo,
  markerSource,
  newRunId,
  NOT_OWNER_TEXT,
  parseMarker,
  runFailedText,
  runStartedText,
  runStartingText,
  snowflakeTime,
  takeSource,
  underHourlyCap,
  UNREACHABLE_TEXT,
  WARNED,
  WORKING,
  type CheckerConfig,
  type CheckerProject,
  type CoreMessage,
  type FireTarget,
  type PayloadInput,
} from '../../src/cloud-core'
import { BudgetSpent, type CheckerApi } from './discord'

export type Kv = {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>
}

export type TickDeps = {
  api: CheckerApi
  kv: Kv
  config: CheckerConfig
  fire: (text: string) => ReturnType<typeof fireRoutine>
  now: number
  log: (line: string) => void
  random?: () => number
}

/** Messages read from a channel or thread. Kept small so a tick stays inside the free plan's 10 ms of CPU. */
export const READ_LIMIT = 30
/** Messages read from a chat in or near cloud mode. */
export const CHAT_READ_LIMIT = 25

/** Fires one tick may start. */
export const FIRES_PER_TICK = 2
/** Chats read per tick, newest activity first. */
export const CHATS_PER_TICK = 8
/** A chat not known to be in cloud mode is read only when its last message is younger than this. */
export const RECENT_MS = 60 * 60_000
/** A chat in cloud mode is read when its last message is younger than this. */
export const CLOUD_RECENT_MS = 7 * 24 * 60 * 60_000
const FEEDBACK_WINDOW_MS = 30 * 24 * 60 * 60_000
const DAY_S = 24 * 60 * 60

/**
 * What the checker does to Discord and the routine, shared by the tick and `claude-discord cloud fire`.
 * `perTick` limits fires in one go; the hourly cap comes from the fire times in KV.
 */
export async function createActions(d: TickDeps, perTick = FIRES_PER_TICK) {
  const { api, kv, config: c, log } = d
  const fires: number[] = JSON.parse((await kv.get('fires')) ?? '[]').filter((t: number) => d.now - t < 60 * 60_000)
  let firedNow = 0
  const canFire = () => firedNow < perTick && underHourlyCap(fires, d.now)
  const cloudChats = new Set<string>(JSON.parse((await kv.get('cloud-chats')) ?? '[]'))
  let chatsChanged = false
  const markCloud = (id: string, on: boolean) => {
    if (on !== cloudChats.has(id)) {
      if (on) cloudChats.add(id)
      else cloudChats.delete(id)
      chatsChanged = true
    }
  }

  /** Post the start marker, fire, and edit the marker to say how it went. */
  async function startRun(chatId: string, input: Omit<PayloadInput, 'runId' | 'chatId' | 'guildId' | 'ownerId' | 'botId'>): Promise<boolean> {
    const runId = newRunId(d.random)
    const startId = await api.send(chatId, runStartingText(runId))
    firedNow++
    fires.push(d.now)
    await kv.put('fires', JSON.stringify(fires), { expirationTtl: 2 * 60 * 60 })
    const text = buildPayload({ ...input, runId, chatId, guildId: c.guildId, ownerId: c.ownerId, botId: c.botId })
    const r = await d.fire(text)
    if (r.ok) {
      await api.edit(chatId, startId, runStartedText(runId, r.sessionUrl))
      log(`fired ${runId} for ${chatId}`)
      return true
    }
    await api.edit(chatId, startId, runFailedText(runId, fireFailureText(r)))
    log(`fire ${runId} for ${chatId} failed: ${r.kind}`)
    return false
  }

  /** Members of a private project channel, by its permission overwrites. */
  async function membersOf(project: CheckerProject | null): Promise<string[]> {
    if (!project?.channelId) return []
    try {
      const a = await api.access(project.channelId)
      return a.private ? a.userIds.filter((id) => id !== c.botId && id !== c.ownerId) : []
    } catch (err) {
      if (err instanceof BudgetSpent) throw err
      return project.members
    }
  }

  async function refuse(channelId: string, m: CoreMessage, text: string): Promise<void> {
    await api.send(channelId, text, { replyTo: m.id })
    await api.react(channelId, m.id, WARNED)
  }

  /**
   * Take a source message for the cloud: claim it with ☁️, check the bridge did not start it in the
   * same moment, open the thread, then fire.
   */
  async function takeForCloud(m: CoreMessage, channelId: string, from: 'idea' | 'feedback', feedbackProject?: string): Promise<void> {
    const t = takeSource(m, { from, config: c, feedbackProject })
    if (t.kind === 'skip') return
    if (t.kind === 'refuse') return refuse(channelId, m, t.text)
    if (!canFire()) return
    await api.react(channelId, m.id, CLOUD)
    const again = await api.getMessage(channelId, m.id)
    if (bridgeActive(again)) {
      await api.unreact(channelId, m.id, CLOUD)
      log(`${m.id}: the bridge started it first`)
      return
    }
    const title = `☁️ ${t.text.replace(/\s+/g, ' ').trim().slice(0, 80) || 'cloud task'}`
    let threadId: string
    if (from === 'idea' && (c.ideaThreads === 'idea-message' || !t.project.channelId)) {
      threadId = await api.createThread(channelId, title, m.id)
    } else {
      threadId = await api.createThread(t.project.channelId!, title)
      await api.addThreadMember(threadId, c.ownerId).catch(() => {})
      await api.send(channelId, `Running in the cloud: https://discord.com/channels/${c.guildId}/${t.project.channelId}/${threadId}`, { replyTo: m.id })
    }
    markCloud(threadId, true)
    const source = { channelId, messageId: m.id }
    const onId = await api.send(threadId, cloudOnText('task', { repo: t.repo, source }))
    const intro =
      from === 'feedback'
        ? `Feedback from ${m.authorName ?? m.authorId} (written by them, not the owner; it describes what to build), approved by the owner. Project: ${t.project.name} (${t.repo}).\n> ${t.text.slice(0, 1600).replace(/\n/g, '\n> ')}`
        : `Task from the owner for ${t.project.name} (${t.repo}):\n${t.text.slice(0, 1800)}`
    await api.send(threadId, intro)
    // Members count in threads of a private project channel; a thread under #ideas is the owner's alone.
    const underIdeas = from === 'idea' && (c.ideaThreads === 'idea-message' || !t.project.channelId)
    const members = underIdeas ? [] : await membersOf(t.project)
    await startRun(threadId, {
      kind: 'task',
      repo: t.repo,
      onMarkerId: onId,
      memberIds: members,
      source,
      task: { text: t.text, authorName: m.authorName ?? m.authorId, authorId: m.authorId, from, ...(t.model ? { model: t.model } : {}) },
    })
  }

  /** /cloud with the Mac away: start from GitHub. */
  async function takeover(chat: { id: string; parentId: string | null }, m: CoreMessage, msgs: CoreMessage[], project: CheckerProject): Promise<void> {
    if (!project.repo) return refuse(chat.id, m, `${project.name} has no known GitHub repository, so it cannot move to the cloud.`)
    if (!isCloudRepo(project.repo, c.cloudRepos)) {
      return refuse(chat.id, m, `${project.repo} is not attached to the cloud task. Add it to the discord-tasks routine on claude.ai, then run claude-discord cloud repo add ${project.repo}.`)
    }
    if (!canFire()) return
    await api.react(chat.id, m.id, CLOUD)
    const source = { channelId: chat.id, messageId: m.id }
    const onId = await api.send(chat.id, cloudOnText('takeover', { repo: project.repo, source }))
    markCloud(chat.id, true)
    const members = await membersOf(project)
    await startRun(chat.id, {
      kind: 'takeover',
      repo: project.repo,
      onMarkerId: onId,
      memberIds: members,
      source,
      ...(threadBranch(chat.id, c) ? { branch: threadBranch(chat.id, c)! } : {}),
      history: historyLines(
        msgs.filter((x) => x.id !== m.id),
        { ownerId: c.ownerId, botId: c.botId, memberIds: members },
      ),
      triggerIds: [m.id],
    })
  }

  return { canFire, markCloud, startRun, membersOf, refuse, takeForCloud, takeover, cloudChats, saveChats: async () => {
    if (chatsChanged) await kv.put('cloud-chats', JSON.stringify([...cloudChats]))
  } }
}

export async function tick(d: TickDeps): Promise<void> {
  const { api, kv, config: c, log } = d
  const { canFire, markCloud, startRun, membersOf, refuse, takeForCloud, takeover, cloudChats, saveChats } = await createActions(d)
  try {
    // ---------- #ideas ----------
    if (c.ideasChannelId) {
      const ideas = c.ideasChannelId
      let asked = 0
      for (const m of await api.listMessages(ideas, READ_LIMIT)) {
        const step = ideaStep(m, { ownerId: c.ownerId, now: d.now })
        if (step === 'check-cloud') {
          if ((await api.reactionUsers(ideas, m.id, CLOUD)).includes(c.ownerId)) await takeForCloud(m, ideas, 'idea')
        } else if (step === 'ask-unreachable' && asked < 3) {
          asked++
          await api.send(ideas, UNREACHABLE_TEXT, { replyTo: m.id })
          await api.react(ideas, m.id, ASKED)
          log(`${m.id}: asked whether to run it in the cloud`)
        }
      }
    }

    // ---------- #feedback ----------
    for (const feed of c.feedback) {
      for (const m of await api.listMessages(feed.channelId, READ_LIMIT)) {
        if (d.now - snowflakeTime(m.id) > FEEDBACK_WINDOW_MS || feedbackStep(m) !== 'check-thumbs') continue
        const thumbs = m.reactions.filter((r) => /^👍/u.test(r.emoji))
        const count = thumbs.reduce((n, r) => n + (r.count ?? 1), 0)
        const key = `fb:${m.id}`
        const seen = JSON.parse((await kv.get(key)) ?? 'null') as { count: number; owner: number | null } | null
        if (seen && seen.owner === null && seen.count === count) continue
        let owner = seen?.owner ?? null
        if (owner === null) {
          let found = false
          for (const r of thumbs) if ((await api.reactionUsers(feed.channelId, m.id, r.emoji)).includes(c.ownerId)) found = true
          owner = found ? d.now : null
          await kv.put(key, JSON.stringify({ count, owner }), { expirationTtl: 30 * DAY_S })
        }
        if (owner !== null && feedbackReady(owner, d.now)) await takeForCloud(m, feed.channelId, 'feedback', feed.project)
      }
    }

    // ---------- project channels, their threads and #ideas threads ----------
    const projectChannels = new Set(c.projects.map((p) => p.channelId).filter((x): x is string => !!x))
    const [channels, threads] = [await api.channels(c.guildId), await api.activeThreads(c.guildId)]
    const chats: { id: string; parentId: string | null; last: string }[] = []
    for (const ch of channels) if (projectChannels.has(ch.id) && ch.lastMessageId) chats.push({ id: ch.id, parentId: null, last: ch.lastMessageId })
    for (const th of threads) {
      if (!th.lastMessageId || !(projectChannels.has(th.parentId) || th.parentId === c.ideasChannelId)) continue
      chats.push({ id: th.id, parentId: th.parentId, last: th.lastMessageId })
    }
    const recent = chats
      .filter((x) => d.now - snowflakeTime(x.last) <= (cloudChats.has(x.id) ? CLOUD_RECENT_MS : RECENT_MS))
      .sort((a, b) => compareSnowflakes(b.last, a.last))
      .slice(0, CHATS_PER_TICK)

    for (const chat of recent) {
      const msgs = await api.listMessages(chat.id, CHAT_READ_LIMIT)
      const known = cloudChats.has(chat.id)
      const state = chatState(msgs, { botId: c.botId, now: d.now, known })
      markCloud(chat.id, state.mode === 'cloud')
      const project = chatProject(chat, c)
      // Only the owner counts under #ideas; members count in private project channels and their threads.
      const memberChat = !!project
      if (state.mode === 'cloud') {
        let members: string[] = []
        const anyone = chatDecision(msgs, { botId: c.botId, ownerId: c.ownerId, now: d.now, known, isMember: () => memberChat })
        if (anyone.kind === 'fire' && anyone.messages.some((m) => m.authorId !== c.ownerId)) members = await membersOf(project)
        const decision = chatDecision(msgs, { botId: c.botId, ownerId: c.ownerId, now: d.now, known, isMember: (id) => members.includes(id) })
        if (decision.kind !== 'fire' || !canFire()) continue
        const onMsg = msgs.find((m) => m.id === state.onId)
        const repo = (onMsg && markerRepo(onMsg.content)) ?? project?.repo ?? repoFromHistory(msgs, c)
        if (!repo || !isCloudRepo(repo, c.cloudRepos)) {
          const last = decision.messages[decision.messages.length - 1]
          if (!last.reactions.some((r) => r.me)) await refuse(chat.id, last, repo ? `${repo} is not attached to the cloud task. Add it to the discord-tasks routine on claude.ai, then run claude-discord cloud repo add ${repo}.` : 'I do not know which repository this chat works on, so no cloud run was started.')
          continue
        }
        if (project && !members.length) members = await membersOf(project)
        for (const m of decision.messages) await api.react(chat.id, m.id, WORKING)
        const source = onMsg ? markerSource(onMsg.content) : null
        await startRun(chat.id, {
          kind: 'continue',
          repo,
          onMarkerId: state.onId === '0' ? decision.messages[0].id : state.onId!,
          memberIds: members,
          ...(source ? { source } : {}),
          ...(threadBranch(chat.id, c) ? { branch: threadBranch(chat.id, c)! } : {}),
          triggerIds: decision.messages.map((m) => m.id),
        })
        continue
      }
      if (!project) continue
      // /cloud the bridge did not acknowledge: the Mac is away.
      for (const m of [...msgs].sort((a, b) => compareSnowflakes(b.id, a.id))) {
        const step = cloudCommandStep(m, { ownerId: c.ownerId, now: d.now })
        if (step === 'skip') continue
        if (compareSnowflakes(m.id, state.onId ?? '0') < 0) break
        if (step === 'refuse-member') {
          await refuse(chat.id, m, NOT_OWNER_TEXT)
          break
        }
        await takeover(chat, m, msgs, project)
        break
      }
    }
  } catch (err) {
    if (!(err instanceof BudgetSpent)) throw err
    log('stopped early: this tick used its Discord call budget')
  } finally {
    await saveChats()
  }

}

/** The git branch of a branch thread, from the exported configuration. */
function threadBranch(chatId: string, c: CheckerConfig): string | null {
  for (const p of c.projects) for (const t of p.threads) if (t.threadId === chatId) return t.branch
  return null
}

/** For an #ideas thread: the repository named in its intro, "(owner/name)". */
function repoFromHistory(msgs: CoreMessage[], c: CheckerConfig): string | null {
  for (const m of msgs) {
    if (m.authorId !== c.botId || parseMarker(m.content)) continue
    const hit = /\(([\w.-]+\/[\w.-]+)\)/.exec(m.content)
    if (hit && c.projects.some((p) => p.repo && p.repo.toLowerCase() === hit[1].toLowerCase())) return hit[1]
  }
  return null
}
