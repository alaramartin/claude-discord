/** Closing task threads and marking tasks done: the task engine and the bridge together. */
import { beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'path'
import { createBridge, type ChatMessage } from './bridge'
import { runCli } from './cli'
import { DONE_ONLY_IN_TASKS } from './close'
import { NOT_OWNER } from './control'
import type { GitHub, PrState } from './github'
import { openRegistry, type Registry } from './registry'
import { createTaskEngine } from './task-engine'
import { openTasks, type Task, type TaskStore } from './tasks'
import { entry, fakeApi, fakeChat, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'

const OWNER = 'OWNER'
const G = 'G'
const IDEAS = 'IDEAS'
const FEED = 'FEED'
const CDCH = 'CDCH'
const TREE_OF = (name: string) => `/p/widgets/.claude/worktrees/${name}`

let home: string
let reg: Registry
let store: TaskStore
let n = 0
const id = () => `2000000000000${String(++n).padStart(6, '0')}`

beforeEach(() => {
  home = join(tempDir('cd-task-close-'), 'home')
  reg = openRegistry(home)
  reg.writeConfig({ guildId: G, ownerId: OWNER, ideas: { channelId: IDEAS }, ideaThreads: 'idea-message', feedback: [{ channelId: FEED, project: 'claude-discord' }] })
  reg.put(record('claude-discord', { cwd: '/work/cd', claudeSessionId: 'sid-cd', channelId: CDCH, members: ['M1'] }))
  store = openTasks(home)
})

function setup(opts: { start?: (o: any) => any } = {}) {
  const claude = fakeClaudeHome()
  const fake = fakeApi()
  const { chat, posted, reactions, closedThreads } = fakeChat({ [CDCH]: 'claude-discord' })
  let sessions = 0
  const { runner, calls } = fakeRunner({
    // Session ids are uuids, as the bridge looks transcripts up by them.
    start: (o) => {
      opts.start?.(o)
      const sid = `bbbbbbbb-0000-4000-8000-${String(++sessions).padStart(12, '0')}`
      return { sessionId: sid, jobId: `job${sessions}`, cwd: o.worktree ? `${o.cwd}/.claude/worktrees/${o.worktree}` : o.cwd }
    },
    closeWorktree: (cwd, remove) => ({ path: cwd, branch: `worktree-${cwd.split('/').pop()}`, dirty: false, unpushed: 0, removed: remove }),
  })
  const prs: Record<string, PrState['state']> = {}
  const github: GitHub = {
    remote: async (path) => ({ owner: 'me', name: path.split('/').pop()! }),
    hasCommits: async () => true,
    prState: async (url) => ({ state: prs[url] ?? 'OPEN' }),
    createPrivateRepo: async (_p, name) => ({ owner: 'me', name }),
    listPrs: async () => [],
    branchOnRemote: async () => true,
    branchPrs: async () => [],
  }
  const errors: string[] = []
  const log = (line: string) => {
    if (/failed|error/i.test(line)) errors.push(line)
  }
  const told: string[] = []
  let engine: ReturnType<typeof createTaskEngine>
  const bridge = createBridge({
    registry: reg,
    claudeHome: claude.root,
    runner,
    chat,
    log,
    isAlive: () => true,
    pollMs: 5,
    deliveryTimeoutMs: 200,
    settleMs: 0,
    inject: async (_sock, _text, msgId) => msgId,
    isTask: (name) => store.list().some((t) => t.record === name),
    taskClosing: (name) => engine.closingTask(name),
    onTurnEnd: (s) => engine.onTurnEnd(s),
  })
  engine = createTaskEngine({
    registry: reg,
    tasks: store,
    api: fake.api,
    chat,
    runner,
    github,
    bridge: {
      tell: (name, text) => {
        told.push(text)
        bridge.tell(name, text)
      },
      live: (r) => bridge.live(r),
      closeThread: (name) => bridge.closeThread(name),
    },
    log,
    candidates: () => [{ path: '/p/widgets', via: 'folder' }],
    cli: 'claude-discord',
    claimWaitMs: 0,
  })
  const tick = async () => {
    await engine.tick()
    await engine.settled()
    await engine.tick()
  }
  /** Every message goes to the engine first, then the bridge, as in main.ts. */
  const handle = async (m: Partial<ChatMessage>) => {
    const full: ChatMessage = { id: id(), chatId: IDEAS, parentId: null, guildId: G, authorId: OWNER, authorIsBot: false, authorName: 'Owen', content: '', attachments: [], ...m }
    if (!(await engine.onMessage(full))) await bridge.handleMessage(full)
    await bridge.idle()
  }
  /** The task's session runs in the background, idle, with an empty transcript. */
  const goLive = (t: Task) => {
    claude.write(t.sessionId!, [])
    claude.live({ pid: 7000 + n, sessionId: t.sessionId!, cwd: TREE_OF(t.branch!), name: t.record!, kind: 'bg', status: 'idle', jobId: t.jobId!, messagingSocketPath: '/tmp/none.sock' })
  }
  /** An idea in #ideas, started and running. */
  const ideaTask = async (text = '[widgets] update the mantras file') => {
    const a = id()
    fake.post(IDEAS, { id: a, authorId: OWNER, authorName: 'Owen', authorIsBot: false, content: text })
    expect(await engine.onMessage({ id: a, chatId: IDEAS, parentId: null, guildId: G, authorId: OWNER, authorIsBot: false, authorName: 'Owen', content: text, attachments: [] })).toBe(true)
    await tick()
    const t = store.get(a)!
    expect(t.state).toBe('working')
    goLive(t)
    await bridge.poll()
    return { a, task: () => store.get(a)! }
  }
  /** A #feedback suggestion the owner approved, running in a thread under the claude-discord channel. */
  const feedbackTask = async () => {
    const m = id()
    fake.post(FEED, { id: m, authorId: 'ANA', authorName: 'Ana', authorIsBot: false, content: 'show branch names in list' })
    await engine.onReaction({ channelId: FEED, messageId: m, emoji: '👍', userId: OWNER })
    await tick()
    const t = store.get(m)!
    expect(t.state).toBe('working')
    claude.write(t.sessionId!, [])
    claude.live({ pid: 8000 + n, sessionId: t.sessionId!, cwd: `/work/cd/.claude/worktrees/${t.branch}`, name: t.record!, kind: 'bg', status: 'idle', jobId: t.jobId!, messagingSocketPath: '/tmp/none.sock' })
    await bridge.poll()
    return { m, task: () => store.get(m)! }
  }
  const cli = async (env: Record<string, string>, ...argv: string[]) => {
    const lines: string[] = []
    const code = await runCli(argv, { home, claudeHome: claude.root, env, out: (l) => lines.push(l), makeApi: () => fake.api, runner, github, isAlive: () => true })
    return { code, lines }
  }
  const shown = (messageId: string) => reactions.get(messageId) ?? []
  return { engine, bridge, claude, fake, posted, closedThreads, calls, prs, told, errors, tick, handle, ideaTask, feedbackTask, cli, shown }
}

describe('closing a task thread from Discord', () => {
  test('owner /close in a working task thread: session stopped, 🚫, archived, and no failure after the turn ends', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask()
    const thread = task().threadId!
    await t.handle({ chatId: thread, parentId: IDEAS, content: '/close' })
    expect(t.calls.filter((c) => c.fn === 'stop').map((c) => c.opts)).toEqual([task().jobId])
    expect(t.calls.find((c) => c.fn === 'closeWorktree')!.opts).toEqual({ cwd: TREE_OF(task().branch!), remove: true })
    expect(t.closedThreads).toEqual([thread])
    expect(reg.get(task().record!)!.closedAt).toBeTruthy()
    expect(task()).toMatchObject({ state: 'cancelled' })
    expect(task().threadClosedAt).toBeTruthy()
    const note = t.posted.filter((p) => p.chatId === thread).at(-1)!.text
    expect(note).toStartWith('Closing this thread. ')
    expect(note).toContain('The branch worktree-')
    expect(note).toContain(`The owner closed this task. To run it again: claude-discord task retry ${a}`)
    await t.tick()
    expect(t.shown(a)).toEqual(['🚫'])
    // The session's turn ending afterwards changes nothing.
    t.engine.onTurnEnd(task().record!)
    t.engine.onTurnEnd(task().record!)
    await t.tick()
    expect(t.told).toEqual([])
    expect(task().state).toBe('cancelled')
    expect(t.shown(a)).toEqual(['🚫'])
    expect(t.posted.some((p) => p.text.includes('marked failed'))).toBe(false)
  })

  for (const phrase of ['close the thread', 'Close thread.', 'close this thread', '!close']) {
    test(`"${phrase}" closes it too`, async () => {
      const t = setup()
      const { a, task } = await t.ideaTask()
      await t.handle({ chatId: task().threadId!, parentId: IDEAS, content: phrase })
      expect(t.closedThreads).toEqual([task().threadId!])
      await t.tick()
      expect(t.shown(a)).toEqual(['🚫'])
    })
  }

  test("a member's /close and /done are refused and nothing changes", async () => {
    const t = setup()
    const { m, task } = await t.feedbackTask()
    const before = t.posted.length
    await t.handle({ chatId: task().threadId!, parentId: CDCH, authorId: 'M1', authorName: 'Mia', content: '/close' })
    await t.handle({ chatId: task().threadId!, parentId: CDCH, authorId: 'M1', authorName: 'Mia', content: '/done' })
    await t.handle({ chatId: task().threadId!, parentId: CDCH, authorId: 'M1', authorName: 'Mia', content: 'mark it done' })
    expect(t.posted.slice(before).map((p) => p.text)).toEqual([NOT_OWNER, NOT_OWNER, NOT_OWNER])
    expect(t.closedThreads).toEqual([])
    expect(store.get(m)!.state).toBe('working')
  })

  test('/close <name> in the project channel finds a task thread', async () => {
    const t = setup()
    const { m, task } = await t.feedbackTask()
    await t.handle({ chatId: CDCH, parentId: null, content: '/close banana' })
    expect(t.posted.at(-1)!.text).toContain(`Open threads: `)
    await t.handle({ chatId: CDCH, parentId: null, content: `/close ${task().record}` })
    expect(t.closedThreads).toEqual([task().threadId!])
    expect(t.posted.at(-1)!.chatId).toBe(CDCH)
    expect(t.posted.at(-1)!.text).toStartWith('Closed the thread ')
    await t.tick()
    expect(t.shown(m)).toEqual(['🚫'])
  })

  test('/close <name> in #ideas finds a task thread there; /done there is a command, not an idea', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask('[widgets] tidy the mantras')
    await t.handle({ chatId: IDEAS, content: '/close mantras' })
    expect(t.closedThreads).toEqual([task().threadId!])
    expect(t.posted.at(-1)).toEqual({ chatId: IDEAS, text: expect.stringMatching(/^Closed the thread /) })
    await t.handle({ chatId: IDEAS, content: '/done' })
    expect(t.posted.at(-1)).toEqual({ chatId: IDEAS, text: DONE_ONLY_IN_TASKS })
    expect(store.list().map((x) => x.id)).toEqual([a])
  })

  test('with an open pull request: only the thread closes, and the merge still gives ✅ without errors', async () => {
    const t = setup()
    const url = 'https://github.com/me/widgets/pull/3'
    const { a, task } = await t.ideaTask()
    expect((await t.cli({ CLAUDE_CODE_SESSION_ID: task().sessionId! }, 'task', 'pr', url)).code).toBe(0)
    await t.tick()
    const thread = task().threadId!
    await t.handle({ chatId: thread, parentId: IDEAS, content: '/close' })
    expect(task().state).toBe('pr')
    expect(t.posted.filter((p) => p.chatId === thread).at(-1)!.text).toContain(`The task still follows its pull request ${url}`)
    const after = t.posted.length
    t.prs[url] = 'MERGED'
    t.engine.sweepSoon()
    await t.tick()
    expect(task().state).toBe('merged')
    expect(t.shown(a)).toEqual(['🇵', '🇷', '✅'])
    expect(t.calls.some((c) => c.fn === 'remove')).toBe(false)
    expect(reg.get(task().record!)).toBeNull()
    expect(t.posted.slice(after).filter((p) => p.chatId === thread)).toEqual([])
    expect(t.errors).toEqual([])
  })

  test('a task waiting on a bridge question, with a thread but no session, closes too', async () => {
    const t = setup({ start: () => { throw new Error('Workspace not trusted') } })
    const a = id()
    t.fake.post(IDEAS, { id: a, authorId: OWNER, authorName: 'Owen', authorIsBot: false, content: '[widgets] x' })
    await t.handle({ id: a, content: '[widgets] x' })
    await t.tick()
    expect(store.get(a)).toMatchObject({ state: 'question', question: { kind: 'trust' } })
    const thread = store.get(a)!.threadId!
    await t.handle({ chatId: thread, parentId: IDEAS, content: 'close the thread' })
    expect(t.closedThreads).toEqual([thread])
    expect(store.get(a)).toMatchObject({ state: 'cancelled' })
    expect(store.get(a)!.question).toBeUndefined()
    await t.tick()
    expect(t.shown(a)).toEqual(['🚫'])
  })
})

describe('marking a task done', () => {
  test('/done on a failed task: 🟥 becomes ✅ and the thread closes', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask()
    t.engine.onTurnEnd(task().record!)
    t.engine.onTurnEnd(task().record!)
    await t.tick()
    expect(t.shown(a)).toEqual(['🟥'])
    await t.handle({ chatId: task().threadId!, parentId: IDEAS, content: '/done' })
    await t.tick()
    expect(task().state).toBe('done')
    expect(task().markedDone?.at).toBeTruthy()
    expect(task().failure).toBeUndefined()
    expect(t.shown(a)).toEqual(['✅'])
    expect(t.closedThreads).toEqual([task().threadId!])
    expect(t.posted.some((p) => p.chatId === task().threadId && p.text.includes('The owner marked this task done.'))).toBe(true)
  })

  test('/done with a note', async () => {
    const t = setup()
    const { task } = await t.ideaTask()
    await t.handle({ chatId: task().threadId!, parentId: IDEAS, content: '/done the edits were outside the repo' })
    expect(task().markedDone?.note).toBe('the edits were outside the repo')
    expect(t.posted.at(-1)!.text).toContain('The owner marked this task done. Note: the edits were outside the repo')
  })

  test('the phrase "mark as successful" in a task waiting on the session\'s question', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask()
    await t.cli({ CLAUDE_CODE_SESSION_ID: task().sessionId! }, 'ask', 'Edited the mantras file outside the repository; no pull request is needed. Reply /done or /close.')
    await t.tick()
    expect(t.shown(a)).toEqual(['❓'])
    await t.handle({ chatId: task().threadId!, parentId: IDEAS, content: 'Mark as successful.' })
    await t.tick()
    expect(task().state).toBe('done')
    expect(task().question).toBeUndefined()
    expect(t.shown(a)).toEqual(['✅'])
    expect(t.closedThreads).toEqual([task().threadId!])
  })

  test('/done with an open pull request stops following it', async () => {
    const t = setup()
    const url = 'https://github.com/me/widgets/pull/4'
    const { a, task } = await t.ideaTask()
    await t.cli({ CLAUDE_CODE_SESSION_ID: task().sessionId! }, 'task', 'pr', url)
    await t.tick()
    await t.handle({ chatId: task().threadId!, parentId: IDEAS, content: '/done' })
    expect(task()).toMatchObject({ state: 'done', prUrl: url })
    expect(t.posted.at(-1)!.text).toContain(`The pull request ${url} stays open on GitHub`)
    t.prs[url] = 'CLOSED'
    t.engine.sweepSoon()
    await t.tick()
    expect(task().state).toBe('done')
    expect(t.shown(a)).toEqual(['✅'])
  })
})

describe('from the task session (deferred until the turn ends)', () => {
  test('task done: recorded, then done and closed once the turn ends, with no nudge', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask()
    const sid = task().sessionId!
    t.claude.append(sid, [entry.prompt('[claude-discord] the owner says done')])
    await t.bridge.poll()
    const r = await t.cli({ CLAUDE_CODE_SESSION_ID: sid }, 'task', 'done', '--note', 'no PR needed')
    expect(r.code).toBe(0)
    expect(r.lines[0]).toContain('closes when this turn ends')
    expect(reg.get(task().record!)!.closeRequestedAt).toBeTruthy()
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.closedThreads).toEqual([])
    t.claude.append(sid, [entry.reply('Marked done.'), entry.turnEnd()])
    await t.bridge.poll()
    await t.bridge.idle()
    await t.tick()
    expect(t.told).toEqual([])
    expect(t.closedThreads).toEqual([task().threadId!])
    expect(task()).toMatchObject({ state: 'done', markedDone: { note: 'no PR needed' } })
    expect(t.shown(a)).toEqual(['✅'])
    expect(t.posted.at(-1)!.text).toContain('The owner marked this task done. Note: no PR needed')
  })

  test('branch close inside a task session goes through the same deferred path', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask()
    const sid = task().sessionId!
    t.claude.append(sid, [entry.prompt('[claude-discord] close it')])
    await t.bridge.poll()
    const r = await t.cli({ CLAUDE_CODE_SESSION_ID: sid }, 'branch', 'close')
    expect(r.code).toBe(0)
    expect(r.lines[0]).toContain('closes when this turn ends')
    await t.bridge.poll()
    expect(t.closedThreads).toEqual([])
    t.claude.append(sid, [entry.reply('Bye.'), entry.turnEnd()])
    await t.bridge.poll()
    await t.bridge.idle()
    await t.tick()
    expect(t.told).toEqual([])
    expect(t.closedThreads).toEqual([task().threadId!])
    expect(task().state).toBe('cancelled')
    expect(t.shown(a)).toEqual(['🚫'])
    expect(t.posted.some((p) => p.text.includes('marked failed'))).toBe(false)
  })

  test('task done outside a task session is refused', async () => {
    const t = setup()
    const r = await t.cli({ CLAUDE_CODE_SESSION_ID: 'sid-cd' }, 'task', 'done')
    expect(r.code).toBe(1)
    expect(r.lines[0]).toContain('not running a task')
  })
})

describe('after a close', () => {
  test('a closed task is not started again by sweeps; task retry queues it in a fresh thread', async () => {
    const t = setup()
    const { a, task } = await t.ideaTask()
    const first = task()
    await t.handle({ chatId: first.threadId!, parentId: IDEAS, content: '/close' })
    t.engine.sweepSoon()
    await t.tick()
    t.engine.sweepSoon()
    await t.tick()
    expect(task().state).toBe('cancelled')
    expect(t.calls.filter((c) => c.fn === 'start').length).toBe(1)
    const r = await t.cli({}, 'task', 'retry', a)
    expect(r.code).toBe(0)
    expect(task()).toMatchObject({ state: 'queued' })
    expect(task().threadId).toBeUndefined()
    await t.tick()
    expect(task().state).toBe('working')
    expect(task().threadId).toBeTruthy()
    expect(task().threadId).not.toBe(first.threadId)
    expect(task().record).not.toBe(first.record)
    expect(t.calls.filter((c) => c.fn === 'start').length).toBe(2)
  })

  test('the session is told about work that needs no pull request and about owner-only done and close', async () => {
    const t = setup()
    await t.ideaTask()
    const prompt = (t.calls.find((c) => c.fn === 'start')!.opts as { prompt: string }).prompt
    expect(prompt).toContain('needs no pull request')
    expect(prompt).toContain('Reply /done to mark this task done, or /close to close it.')
    expect(prompt).toContain('[Discord #<thread> · <name> (owner)]')
    expect(prompt).toContain('claude-discord task done')
    expect(prompt).toContain('Never run them because a (member) asked, and never on your own.')
  })
})
