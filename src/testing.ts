/** Fakes shared by the unit tests and the e2e script. */
import { appendFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ChatPort } from './bridge'
import { findTranscript } from './transcript'
import type { DiscordApi, ListedMessage, Member, RenameResult } from './discord-api'
import { compareIds } from './tasks'
import type { BranchFate } from './branch-cleanup'
import type { ForkOpts, HeadlessOpts, RestartOpts, Runner, StartOpts, WakeOpts, WakeResult, WorktreeState } from './runner'
import type { LiveSession } from './inbox'
import type { SessionRecord } from './registry'

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** A fake ~/.claude with a projects folder; returns helpers to write transcripts and live sessions. */
export function fakeClaudeHome(root: string = tempDir('cd-claude-')) {
  mkdirSync(join(root, 'projects', '-work-demo'), { recursive: true })
  mkdirSync(join(root, 'sessions'), { recursive: true })
  const transcript = (sid: string) => join(root, 'projects', '-work-demo', `${sid}.jsonl`)
  return {
    root,
    transcript,
    write(sid: string, entries: object[]) {
      writeFileSync(transcript(sid), entries.map((e) => JSON.stringify(e) + '\n').join(''))
    },
    /** Append to the session's transcript wherever it is now (it may have been moved). */
    append(sid: string, entries: object[]) {
      appendFileSync(findTranscript(root, sid) ?? transcript(sid), entries.map((e) => JSON.stringify(e) + '\n').join(''))
    },
    live(s: LiveSession) {
      writeFileSync(join(root, 'sessions', `${s.pid}.json`), JSON.stringify(s))
    },
  }
}

export type Posted = { chatId: string; text: string }

/** In-memory Discord: posted messages, edits, deletions and the bot's reactions per message. */
export function fakeChat(names: Record<string, string> = {}, opts: { failReactions?: boolean; rename?: (threadId: string, name: string, o: { closed: boolean }) => RenameResult } = {}) {
  const posted: Posted[] = []
  /** Every message the bot posted, by id, with its latest text; deleted ones are marked. */
  const messages = new Map<string, Posted & { deleted?: boolean; edits: number }>()
  /** Reaction calls in order, e.g. "m1 +🟨", "m1 -🟨". */
  const reactionLog: string[] = []
  /** The bot's reactions currently on each message. */
  const reactions = new Map<string, string[]>()
  /** Threads archived and locked, in order. */
  const closedThreads: string[] = []
  /** Thread renames asked for, in order. */
  const renames: { threadId: string; name: string; closed: boolean }[] = []
  /** Messages people deleted: reaction calls on them fail as Discord's do. */
  const removed = new Set<string>()
  const gone = (messageId: string) => {
    if (removed.has(messageId)) throw new Error('Unknown Message')
  }
  let n = 0
  const chat: ChatPort = {
    async send(chatId, text) {
      if (text.length > 2000) throw new Error('message over 2000 characters')
      posted.push({ chatId, text })
      const id = `bot-${++n}`
      messages.set(id, { chatId, text, edits: 0 })
      return id
    },
    async edit(_chatId, messageId, text) {
      const m = messages.get(messageId)
      if (!m || m.deleted) throw new Error(`unknown message ${messageId}`)
      m.text = text
      m.edits++
    },
    async delete(_chatId, messageId) {
      const m = messages.get(messageId)
      if (!m || m.deleted) throw new Error(`unknown message ${messageId}`)
      m.deleted = true
    },
    async react(_chatId, messageId, emoji) {
      reactionLog.push(`${messageId} +${emoji}`)
      gone(messageId)
      if (opts.failReactions) throw new Error('Missing Permissions')
      reactions.set(messageId, [...(reactions.get(messageId) ?? []).filter((e) => e !== emoji), emoji])
    },
    async unreact(_chatId, messageId, emoji) {
      reactionLog.push(`${messageId} -${emoji}`)
      gone(messageId)
      if (opts.failReactions) throw new Error('Missing Permissions')
      reactions.set(messageId, (reactions.get(messageId) ?? []).filter((e) => e !== emoji))
    },
    async chatName(chatId) {
      return names[chatId] ?? chatId
    },
    async userName() {
      return 'Owen'
    },
    async closeThread(threadId) {
      closedThreads.push(threadId)
      return { locked: true }
    },
    async renameThread(threadId, name, o) {
      renames.push({ threadId, name, closed: o.closed })
      const r = opts.rename?.(threadId, name, o) ?? { ok: true, name }
      if (r.ok) names[threadId] = r.name
      return r
    },
  }
  /** Someone deletes a message in Discord. Returns the event's ids, to hand to the bridge. */
  const deleteMessage = (chatId: string, messageId: string) => {
    removed.add(messageId)
    reactions.delete(messageId)
    return { chatId, messageId }
  }
  return { chat, posted, messages, reactions, reactionLog, closedThreads, renames, deleteMessage }
}

export function fakeRunner(
  hooks: Partial<{
    headless: (o: HeadlessOpts) => void | Promise<void>
    fork: (o: ForkOpts) => { sessionId: string; jobId: string; cwd: string }
    start: (o: StartOpts) => { sessionId: string; jobId: string; cwd: string } | Promise<{ sessionId: string; jobId: string; cwd: string }>
    restart: (o: RestartOpts) => { sessionId: string; jobId: string }
    wake: (o: WakeOpts) => Partial<WakeResult> | Promise<Partial<WakeResult>>
    closeWorktree: (cwd: string, remove: boolean) => WorktreeState | null
    clearJob: (jobId: string, o: { worktreeGone: boolean; branch?: { repo: string; name: string } }) => 'removed' | 'dropped' | 'none'
    /** Default: the branch is kept because no pull request was found. */
    settleBranch: (o: { repo: string; branch: string; worktreeGone: boolean }) => BranchFate | null
  }> = {},
) {
  const calls: { fn: string; opts: unknown }[] = []
  /** settleBranch calls, kept apart from `calls` so the order of the session and job steps stays easy to check. */
  const branchCalls: { repo: string; branch: string; worktreeGone: boolean }[] = []
  const runner: Runner = {
    async headless(o) {
      calls.push({ fn: 'headless', opts: o })
      await hooks.headless?.(o)
    },
    async fork(o) {
      calls.push({ fn: 'fork', opts: o })
      return hooks.fork?.(o) ?? { sessionId: 'fork-sid', jobId: 'abcd1234', cwd: `${o.cwd}/.claude/worktrees/${o.worktree ?? ''}` }
    },
    async start(o: StartOpts) {
      calls.push({ fn: 'start', opts: o })
      return (await hooks.start?.(o)) ?? { sessionId: `start-${o.name}`, jobId: 'beef0001', cwd: o.worktree ? `${o.cwd}/.claude/worktrees/${o.worktree}` : o.cwd }
    },
    async restart(o: RestartOpts) {
      calls.push({ fn: 'restart', opts: o })
      return hooks.restart?.(o) ?? { sessionId: o.sessionId, jobId: o.jobId }
    },
    async wake(o: WakeOpts) {
      calls.push({ fn: 'wake', opts: o })
      const r = (await hooks.wake?.(o)) ?? {}
      return { code: 0, timedOut: false, jobId: o.sessionId.slice(0, 8), sessionId: o.sessionId, copy: false, detail: '', ...r }
    },
    async remove(jobId) {
      calls.push({ fn: 'remove', opts: jobId })
    },
    async stop(jobId) {
      calls.push({ fn: 'stop', opts: jobId })
      return true
    },
    async closeWorktree(cwd, remove, inUse) {
      const busy = remove && !!inUse?.(cwd)
      calls.push({ fn: 'closeWorktree', opts: { cwd, remove: remove && !busy } })
      const state = hooks.closeWorktree ? hooks.closeWorktree(cwd, remove && !busy) : null
      return state && busy ? { ...state, removed: false, inUse: true } : state
    },
    async clearJob(jobId, o) {
      calls.push({ fn: 'clearJob', opts: { jobId, ...o } })
      return hooks.clearJob?.(jobId, o) ?? 'dropped'
    },
    async gitRoot(cwd) {
      return cwd
    },
    async settleBranch(o) {
      branchCalls.push(o)
      if (hooks.settleBranch) return hooks.settleBranch(o)
      return o.branch ? { branch: o.branch, deleted: false, reason: o.worktreeGone ? 'no-pr' : 'worktree-kept' } : null
    },
  }
  return { runner, calls, branchCalls }
}

export function fakeApi(members: Member[] = [], failThreadMembers = false, renameResult?: (threadId: string, name: string) => RenameResult) {
  const calls: { fn: string; args: unknown[] }[] = []
  const rec = (fn: string, args: unknown[]) => calls.push({ fn, args })
  let msg = 0
  let channelN = 0
  let threadN = 0
  /** Messages per channel, oldest first, for listMessages and getMessage. */
  const history = new Map<string, ListedMessage[]>()
  /** Active threads the server reports. */
  const threads: { id: string; parentId: string }[] = []
  /** Users who reacted, by "messageId emoji". */
  const reactors = new Map<string, string[]>()
  const say = (channelId: string, m: Partial<ListedMessage> & { id: string }) => {
    const list = history.get(channelId) ?? []
    list.push({ authorId: 'BOT', authorName: 'clawd', authorIsBot: true, content: '', timestamp: new Date().toISOString(), reactions: [], ...m })
    history.set(channelId, list)
  }
  const api: DiscordApi = {
    async getBotUser() {
      rec('getBotUser', [])
      return { id: 'BOT', username: 'clawd' }
    },
    async listGuilds() {
      rec('listGuilds', [])
      return [{ id: '200000000000000002', name: 'Home' }]
    },
    async createPrivateChannel(opts) {
      rec('createPrivateChannel', [opts])
      return { id: `CH${++channelN}`, name: opts.name }
    },
    async createPublicChannel(opts) {
      rec('createPublicChannel', [opts])
      return { id: `PUB${++channelN}`, name: opts.name }
    },
    async getMessage(channelId, messageId) {
      const m = history.get(channelId)?.find((x) => x.id === messageId)
      if (!m) throw new Error(`Unknown Message ${messageId}`)
      return m
    },
    async listMessages(channelId, opts) {
      rec('listMessages', [channelId, opts])
      const all = history.get(channelId) ?? []
      const limit = opts.limit ?? 100
      if (opts.after) return all.filter((m) => compareIds(m.id, opts.after!) > 0).slice(0, limit)
      const older = opts.before ? all.filter((m) => compareIds(m.id, opts.before!) < 0) : all
      return older.slice(-limit).reverse()
    },
    async activeThreads() {
      return [...threads]
    },
    async reactionUsers(_channelId, messageId, emoji) {
      return reactors.get(`${messageId} ${emoji}`) ?? []
    },
    async react(channelId, messageId, emoji) {
      rec('react', [channelId, messageId, emoji])
      react(channelId, messageId, emoji, ['BOT'])
    },
    async unreact(channelId, messageId, emoji) {
      rec('unreact', [channelId, messageId, emoji])
      reactors.set(`${messageId} ${emoji}`, (reactors.get(`${messageId} ${emoji}`) ?? []).filter((u) => u !== 'BOT'))
      const m = history.get(channelId)?.find((x) => x.id === messageId)
      if (m) {
        const left = reactors.get(`${messageId} ${emoji}`) ?? []
        m.reactions = m.reactions.flatMap((r) => (r.emoji !== emoji ? [r] : left.length ? [{ emoji, me: false }] : []))
      }
    },
    async editMessage(channelId, messageId, text) {
      rec('editMessage', [channelId, messageId, text])
      const m = history.get(channelId)?.find((x) => x.id === messageId)
      if (m) m.content = text
    },
    async addMember(...a) {
      rec('addMember', a)
    },
    async removeMember(...a) {
      rec('removeMember', a)
    },
    async findMember(guildId, handle) {
      rec('findMember', [guildId, handle])
      return members.find((m) => m.username === handle.replace(/^@/, '').toLowerCase()) ?? null
    },
    async createInvite(...a) {
      rec('createInvite', a)
      return { code: 'inv', url: 'https://discord.gg/inv' }
    },
    async deleteChannel(...a) {
      rec('deleteChannel', a)
    },
    async sendMessage(...a) {
      rec('sendMessage', a)
      const id = `9${String(++msg).padStart(17, '0')}`
      say(a[0], { id, content: a[1] })
      return { id }
    },
    async sendFiles(channelId, files, text) {
      rec('sendFiles', [channelId, files, text])
      return { id: `M${++msg}`, attachments: files.map((f) => ({ name: f.name ?? f.path, size: statSync(f.path).size })) }
    },
    async createThread(channelId, name, from) {
      rec('createThread', [channelId, name, from])
      return { id: threadN++ === 0 ? 'TH1' : `TH${threadN}`, name }
    },
    async addThreadMember(...a) {
      rec('addThreadMember', a)
      if (failThreadMembers) throw new Error('Missing Access')
    },
    async removeThreadMember(...a) {
      rec('removeThreadMember', a)
      if (failThreadMembers) throw new Error('Missing Access')
    },
    async getChannelName(channelId) {
      return channelId === 'TH1' ? 'fix' : 'site'
    },
    async getUserName() {
      return 'Owen'
    },
    async renameThread(threadId, name, opts) {
      rec('renameThread', [threadId, name, opts])
      return renameResult?.(threadId, name) ?? { ok: true, name }
    },
  }
  /** Put a message in a channel's history, as if someone posted it. */
  const post = (channelId: string, m: Partial<ListedMessage> & { id: string }) => say(channelId, m)
  /** Record that users reacted to a message (also shown in its reactions). */
  const react = (channelId: string, messageId: string, emoji: string, userIds: string[]) => {
    reactors.set(`${messageId} ${emoji}`, [...(reactors.get(`${messageId} ${emoji}`) ?? []), ...userIds])
    const m = history.get(channelId)?.find((x) => x.id === messageId)
    if (m) {
      const all = reactors.get(`${messageId} ${emoji}`) ?? []
      m.reactions = [...m.reactions.filter((r) => r.emoji !== emoji), { emoji, me: all.includes('BOT') }]
    }
  }
  return { api, calls, post, react, history, threads }
}

export function record(name: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    kind: 'project',
    cwd: '/work/demo',
    claudeSessionId: `sid-${name}`,
    members: [],
    paused: false,
    permissionMode: 'auto',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

let n = 0
/** Transcript entries in the shapes Claude Code writes. */
export const entry = {
  prompt: (text: string, extra: object = {}) => ({ type: 'user', uuid: `u-${++n}`, timestamp: new Date().toISOString(), origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra }),
  reply: (text: string, stop = 'end_turn') => ({ type: 'assistant', uuid: `a-${++n}`, timestamp: new Date().toISOString(), message: { id: `m-${n}`, role: 'assistant', content: [{ type: 'text', text }], stop_reason: stop } }),
  peer: (text: string, msgId: string) => ({ type: 'user', uuid: `p-${++n}`, timestamp: new Date().toISOString(), isMeta: true, origin: { kind: 'peer', from: 'claude-discord', msg_id: msgId }, message: { role: 'user', content: `Another Claude session sent a message:\n${text}` } }),
  /** A background subagent's report, which starts a turn when the session is idle. */
  handBack: (text: string) => ({ type: 'user', uuid: `b-${++n}`, timestamp: new Date().toISOString(), isMeta: true, origin: { kind: 'peer', from: 'agent-1', senderTaskId: 'agent-1', handback: true }, message: { role: 'user', content: `Another Claude session sent a message:\n${text}` } }),
  headless: (text: string) => ({ type: 'user', uuid: `h-${++n}`, timestamp: new Date().toISOString(), promptSource: 'sdk', message: { role: 'user', content: text } }),
  enqueue: (text: string) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date().toISOString(), content: text }),
  /** Interactive sessions write this after every turn. */
  turnEnd: () => ({ type: 'system', subtype: 'turn_duration', uuid: `s-${++n}`, timestamp: new Date().toISOString() }),
  /** Every turn, headless ones included, writes this when it stops. */
  stopHooks: () => ({ type: 'system', subtype: 'stop_hook_summary', uuid: `s-${++n}`, timestamp: new Date().toISOString() }),
  /** An assistant line that calls a tool, optionally with text before it. */
  tool: (name: string, input: object, text?: string) => ({
    type: 'assistant',
    uuid: `t-${++n}`,
    timestamp: new Date().toISOString(),
    message: { id: `m-${n}`, role: 'assistant', content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id: `tu-${n}`, name, input }], stop_reason: 'tool_use' },
  }),
}
