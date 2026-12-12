import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createBridge, type ChatMessage } from './bridge'
import { runCli, type CliDeps } from './cli'
import { createDiscordApi } from './discord-api'
import { DONE_ONLY_IN_TASKS, matchThreads } from './close'
import { NOT_OWNER, parseControl } from './control'
import { openRegistry, type Registry } from './registry'
import type { RenameResult } from './discord-api'
import { createRunner, run, type WorktreeState } from './runner'
import { entry, fakeApi, fakeChat, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'

const GUILD = 'G'
const OWNER = 'OWNER'
const SID = 'aaaaaaaa-0000-4000-8000-000000000001'
const TSID = 'aaaaaaaa-0000-4000-8000-000000000002'
const TREE = '/work/demo/.claude/worktrees/fix'

let reg: Registry
let homeDir: string
let home: ReturnType<typeof fakeClaudeHome>

beforeEach(() => {
  homeDir = join(tempDir('cd-close-'), 'home')
  reg = openRegistry(homeDir)
  reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
  reg.put(record('proj', { claudeSessionId: SID, channelId: 'C1', members: ['M1'] }))
  reg.put(record('proj--fix', { kind: 'thread', parent: 'proj', claudeSessionId: TSID, channelId: 'C1', threadId: 'T1', cwd: TREE }))
  reg.put(record('proj--docs-pass', { kind: 'thread', parent: 'proj', claudeSessionId: 'sid-docs', channelId: 'C1', threadId: 'T2', cwd: '/work/demo/.claude/worktrees/docs-pass' }))
  home = fakeClaudeHome()
  home.write(SID, [entry.prompt('earlier'), entry.reply('earlier reply')])
  home.write(TSID, [])
})

const msg = (m: Partial<ChatMessage>): ChatMessage => ({
  id: 'm1',
  chatId: 'T1',
  parentId: 'C1',
  guildId: GUILD,
  authorId: OWNER,
  authorIsBot: false,
  authorName: 'Owen',
  content: '/close',
  attachments: [],
  ...m,
})

const clean: WorktreeState = { path: TREE, branch: 'worktree-fix', dirty: false, unpushed: 0, removed: true }

function setup(
  opts: { tree?: (cwd: string, remove: boolean) => WorktreeState | null; closeTimeoutMs?: number; isTask?: (n: string) => boolean; rename?: (threadId: string, name: string) => RenameResult } = {},
) {
  const { chat, posted, closedThreads, reactions, renames } = fakeChat({ C1: 'proj', T1: 'fix', T2: 'docs pass' }, { rename: opts.rename })
  const { runner, calls } = fakeRunner({ closeWorktree: opts.tree ?? ((_cwd, remove) => ({ ...clean, removed: remove })) })
  home.live({ pid: 5151, sessionId: TSID, cwd: TREE, name: 'proj--fix', kind: 'bg', status: 'idle', jobId: 'feed0001', messagingSocketPath: '/tmp/none.sock' })
  const bridge = createBridge({
    registry: reg,
    claudeHome: home.root,
    runner,
    chat,
    isAlive: () => true,
    pollMs: 5,
    deliveryTimeoutMs: 200,
    settleMs: 0,
    closeTimeoutMs: opts.closeTimeoutMs,
    isTask: opts.isTask,
    inject: async (_sock, text, id) => id,
  })
  return { bridge, posted, closedThreads, reactions, calls, renames }
}

describe('parsing', () => {
  test('/close, !close, the phrase, and /close with a name', () => {
    expect(parseControl('/close')).toEqual({ kind: 'close' })
    expect(parseControl('!CLOSE')).toEqual({ kind: 'close' })
    expect(parseControl('close this thread')).toEqual({ kind: 'close' })
    expect(parseControl('Close this thread.')).toEqual({ kind: 'close' })
    expect(parseControl('/close docs pass')).toEqual({ kind: 'close', name: 'docs pass' })
    expect(parseControl('please close this thread when you are done')).toBeNull()
    expect(parseControl('close the thread')).toEqual({ kind: 'close' })
    expect(parseControl('Close thread!')).toEqual({ kind: 'close' })
    expect(parseControl('close the thread when you can')).toBeNull()
  })

  test('/done, !done with a note, and the done phrases', () => {
    expect(parseControl('/done')).toEqual({ kind: 'done' })
    expect(parseControl('!DONE no PR needed')).toEqual({ kind: 'done', note: 'no PR needed' })
    for (const p of ['mark this done', 'Mark it done.', 'mark as done', 'mark this successful', 'mark it successful!', 'MARK AS SUCCESSFUL']) expect(parseControl(p)).toEqual({ kind: 'done' })
    expect(parseControl('mark this done please')).toBeNull()
    expect(parseControl('can you mark it done')).toBeNull()
    expect(parseControl('/rename fix to closed-fix')).toEqual({ kind: 'rename', arg: 'fix to closed-fix' })
  })

  test('names match loosely, exact names win', () => {
    const a = { rec: record('proj--fix', { kind: 'thread', parent: 'proj' }), label: 'fix' }
    const b = { rec: record('proj--fix-tests', { kind: 'thread', parent: 'proj' }), label: 'fix tests' }
    expect(matchThreads('FIX', [a, b])).toEqual([a])
    expect(matchThreads('tests', [a, b])).toEqual([b])
    expect(matchThreads('fixtests', [a, b])).toEqual([b])
    expect(matchThreads('nothing', [a, b])).toEqual([])
  })
})

describe('closing from Discord', () => {
  test('owner /close in a thread: session stopped, note posted, thread archived and locked, record closed', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({}))
    await t.bridge.idle()
    expect(t.calls.map((c) => c.fn)).toEqual(['stop', 'closeWorktree'])
    expect(t.calls[0].opts).toBe('feed0001')
    expect(t.calls[1].opts).toEqual({ cwd: TREE, remove: true })
    expect(t.posted).toHaveLength(1)
    expect(t.posted[0].chatId).toBe('T1')
    expect(t.posted[0].text).toContain('The branch worktree-fix is kept')
    expect(t.closedThreads).toEqual(['T1'])
    expect(reg.get('proj--fix')!.closedAt).toBeTruthy()
  })

  test('the phrase "close this thread" does the same', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ content: 'close this thread' }))
    await t.bridge.idle()
    expect(t.closedThreads).toEqual(['T1'])
    expect(reg.get('proj--fix')!.closedAt).toBeTruthy()
  })

  test('/close <name> in the project channel closes that thread and says so in the channel', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/close docs' }))
    await t.bridge.idle()
    expect(t.closedThreads).toEqual(['T2'])
    expect(reg.get('proj--docs-pass')!.closedAt).toBeTruthy()
    expect(reg.get('proj--fix')!.closedAt).toBeUndefined()
    expect(t.posted.map((p) => p.chatId)).toEqual(['T2', 'C1'])
    expect(t.posted[1].text).toBe('Closed the thread docs pass.')
  })

  test('a member is refused and nothing is closed', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ authorId: 'M1', authorName: 'Ana' }))
    await t.bridge.handleMessage(msg({ authorId: 'M1', authorName: 'Ana', content: 'close this thread' }))
    await t.bridge.idle()
    expect(t.posted.map((p) => p.text)).toEqual([NOT_OWNER, NOT_OWNER])
    expect(t.calls).toEqual([])
    expect(t.closedThreads).toEqual([])
    expect(reg.get('proj--fix')!.closedAt).toBeUndefined()
  })

  test('no match: the open threads are listed; no name in the channel: usage', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/close banana' }))
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/close' }))
    await t.bridge.idle()
    expect(t.posted[0].text).toBe('No open thread matches "banana". Open threads: docs pass, fix.')
    expect(t.posted[1].text).toContain('/close <thread name>')
    expect(t.closedThreads).toEqual([])
  })

  test('a task thread closes the same way, with the lines the task adds to the note', async () => {
    const settled: string[] = []
    const { chat, posted, closedThreads } = fakeChat({ C1: 'proj', T1: 'fix' })
    const { runner, calls } = fakeRunner({ closeWorktree: (_cwd, remove) => ({ ...clean, removed: remove }) })
    home.live({ pid: 5151, sessionId: TSID, cwd: TREE, name: 'proj--fix', kind: 'bg', status: 'idle', jobId: 'feed0001', messagingSocketPath: '/tmp/none.sock' })
    const bridge = createBridge({
      registry: reg, claudeHome: home.root, runner, chat, isAlive: () => true, pollMs: 5, settleMs: 0,
      isTask: (n) => n === 'proj--fix',
      taskClosing: (n) => (settled.push(n), ['The owner closed this task.']),
    })
    await bridge.handleMessage(msg({}))
    await bridge.idle()
    expect(settled).toEqual(['proj--fix'])
    expect(calls.map((c) => c.fn)).toEqual(['stop', 'closeWorktree'])
    expect(closedThreads).toEqual(['T1'])
    expect(posted[0].text).toEndWith('The owner closed this task.')
  })

  test('/done outside a task thread says where it works; a member is refused', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ content: '/done' }))
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: 'mark it done' }))
    await t.bridge.handleMessage(msg({ authorId: 'M1', authorName: 'Ana', content: '/done' }))
    await t.bridge.idle()
    expect(t.posted.map((p) => p.text)).toEqual([DONE_ONLY_IN_TASKS, DONE_ONLY_IN_TASKS, NOT_OWNER])
    expect(t.closedThreads).toEqual([])
  })

  test('a dirty worktree is kept, and the note says where', async () => {
    const t = setup({ tree: () => ({ path: TREE, branch: 'worktree-fix', dirty: true, unpushed: 0, removed: false }) })
    await t.bridge.handleMessage(msg({}))
    await t.bridge.idle()
    expect(t.posted[0].text).toContain(`Warning: the worktree at ${TREE} has uncommitted changes. It was left in place.`)
    expect(t.calls.map((c) => c.fn)).not.toContain('remove')
  })

  test('after closing, messages in the thread are dropped and nothing more is posted', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({}))
    await t.bridge.idle()
    const before = t.posted.length
    await t.bridge.handleMessage(msg({ id: 'm2', content: 'still there?' }))
    home.append(TSID, [entry.prompt('typed later'), entry.reply('late reply')])
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.posted.length).toBe(before)
    expect(t.reactions.get('m2') ?? []).toEqual([])
  })

  test('held messages lose their square when the thread closes', async () => {
    const t = setup()
    // A turn is running, so the member's message is held.
    home.append(TSID, [entry.prompt('working on it')])
    await t.bridge.poll()
    await t.bridge.handleMessage(msg({ id: 'm3', authorId: 'M1', authorName: 'Ana', content: 'hello' }))
    expect(t.reactions.get('m3')).toEqual(['🟨'])
    await t.bridge.handleMessage(msg({ id: 'm4' }))
    await t.bridge.idle()
    expect(t.reactions.get('m3')).toEqual([])
    expect(t.closedThreads).toEqual(['T1'])
  })
})

describe('closing from the CLI', () => {
  function cli(env: Record<string, string> = {}) {
    const lines: string[] = []
    const { api } = fakeApi()
    const deps: CliDeps = {
      home: homeDir,
      claudeHome: home.root,
      env,
      out: (l) => lines.push(l),
      makeApi: () => api,
      runner: fakeRunner().runner,
      isAlive: () => true,
      now: () => new Date(),
    }
    return { run: (...argv: string[]) => runCli(argv, deps), lines }
  }

  test('inside the branch session: recorded, then closed by the bridge once its turn ends', async () => {
    const t = setup()
    // The session's turn is running when it runs the command.
    home.append(TSID, [entry.prompt('close this please')])
    await t.bridge.poll()
    const c = cli({ CLAUDE_CODE_SESSION_ID: TSID })
    expect(await c.run('branch', 'close')).toBe(0)
    expect(c.lines[0]).toContain('closes when this turn ends')
    expect(reg.get('proj--fix')!.closeRequestedAt).toBeTruthy()
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.closedThreads).toEqual([])
    expect(t.calls).toEqual([])
    // The turn ends with a goodbye, which is posted before the thread closes.
    home.append(TSID, [entry.reply('Closing the thread now.'), entry.turnEnd()])
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.posted.map((p) => p.text).slice(-2)).toEqual(['Closing the thread now.', expect.stringContaining('Closing this thread.')])
    expect(t.calls.map((c) => c.fn)).toEqual(['stop', 'closeWorktree'])
    expect(t.closedThreads).toEqual(['T1'])
    const rec = reg.get('proj--fix')!
    expect(rec.closedAt).toBeTruthy()
    expect(rec.closeRequestedAt).toBeUndefined()
  })

  test('a session that stays busy is closed after the timeout', async () => {
    const t = setup({ closeTimeoutMs: 50 })
    home.append(TSID, [entry.prompt('long job')])
    await t.bridge.poll()
    expect(await cli().run('branch', 'close', 'fix', '--session', 'proj')).toBe(0)
    await t.bridge.poll()
    expect(t.closedThreads).toEqual([])
    await new Promise((r) => setTimeout(r, 60))
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.closedThreads).toEqual(['T1'])
  })

  test('by name from a terminal; project channels and unknown names are refused', async () => {
    const c = cli()
    expect(await c.run('branch', 'close', 'docs')).toBe(0)
    expect(reg.get('proj--docs-pass')!.closeRequestedAt).toBeTruthy()
    expect(await c.run('branch', 'close', 'proj')).toBe(1)
    expect(c.lines.at(-1)).toContain('not a thread')
    expect(await c.run('branch', 'close', 'banana')).toBe(1)
    expect(c.lines.at(-1)).toContain('Threads: proj--docs-pass, proj--fix')
  })
})

describe('the worktree on close (real git)', () => {
  const git = async (cwd: string, ...args: string[]) => {
    const r = await run(['git', ...args], cwd)
    if (r.code !== 0) throw new Error(r.stderr)
    return r.stdout.trim()
  }
  async function repo() {
    const root = tempDir('cd-close-git-')
    const upstream = join(root, 'upstream.git')
    const main = join(root, 'main')
    mkdirSync(main)
    await git(root, 'init', '-q', '--bare', upstream)
    await git(main, 'init', '-q', '-b', 'main')
    await git(main, 'config', 'user.email', 't@example.com')
    await git(main, 'config', 'user.name', 'T')
    writeFileSync(join(main, 'a.txt'), 'a\n')
    await git(main, 'add', '.')
    await git(main, 'commit', '-qm', 'first')
    await git(main, 'remote', 'add', 'origin', upstream)
    await git(main, 'push', '-q', 'origin', 'main')
    const tree = join(main, '.claude', 'worktrees', 'fix')
    await git(main, 'worktree', 'add', '-q', '-b', 'worktree-fix', tree)
    return { main, tree }
  }

  test('a dirty worktree stays; a clean one is removed; the branch always stays', async () => {
    const runner = createRunner('claude')
    const { main, tree } = await repo()
    writeFileSync(join(tree, 'new.txt'), 'work in progress\n')
    const dirty = await runner.closeWorktree(tree, true)
    expect(dirty).toMatchObject({ branch: 'worktree-fix', dirty: true, removed: false })
    expect(existsSync(join(tree, 'new.txt'))).toBe(true)

    await git(tree, 'add', '.')
    await git(tree, 'commit', '-qm', 'wip')
    const unpushed = await runner.closeWorktree(tree, true)
    expect(unpushed).toMatchObject({ dirty: false, unpushed: 1, removed: false })
    expect(existsSync(tree)).toBe(true)

    await git(tree, 'push', '-q', 'origin', 'worktree-fix')
    expect(await runner.closeWorktree(tree, false)).toMatchObject({ dirty: false, unpushed: 0, removed: false })
    expect(await runner.closeWorktree(tree, true)).toMatchObject({ removed: true })
    expect(existsSync(tree)).toBe(false)
    expect(await git(main, 'branch', '--list', 'worktree-fix')).toContain('worktree-fix')
  })

  test('the main checkout is not a worktree to close', async () => {
    const { main } = await repo()
    expect(await createRunner('claude').closeWorktree(main, true)).toBeNull()
  })
})

describe('renaming threads', () => {
  test('owner /rename in a thread renames it on Discord and stores the name', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ content: '/rename  closed-fix ' }))
    await t.bridge.idle()
    expect(t.renames).toEqual([{ threadId: 'T1', name: 'closed-fix', closed: false }])
    expect(reg.get('proj--fix')!.threadName).toBe('closed-fix')
    expect(t.posted.map((p) => p.text)).toEqual(['Renamed this thread to closed-fix.'])
    expect(t.calls).toEqual([])
    expect(reg.get('proj--fix')!.closedAt).toBeUndefined()
  })

  test('/rename <thread> to <new name> in the channel; matching then finds it by its new name', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/rename docs to wrap up notes' }))
    await t.bridge.idle()
    expect(t.renames).toEqual([{ threadId: 'T2', name: 'wrap up notes', closed: false }])
    expect(t.posted.at(-1)).toEqual({ chatId: 'C1', text: 'Renamed the thread to wrap up notes.' })
    // The new name, the branch name and the record name all find it.
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/rename wrap up to final notes' }))
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/rename docs pass to docs' }))
    await t.bridge.idle()
    expect(t.renames.map((r) => r.name)).toEqual(['wrap up notes', 'final notes', 'docs'])
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/close docs' }))
    await t.bridge.idle()
    expect(t.closedThreads).toEqual(['T2'])
  })

  test('a member is refused', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ authorId: 'M1', authorName: 'Ana', content: '/rename mine now' }))
    await t.bridge.idle()
    expect(t.posted.map((p) => p.text)).toEqual([NOT_OWNER])
    expect(t.renames).toEqual([])
  })

  test('no match, no "to", and a bad name get usage and the threads', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/rename banana to apple' }))
    await t.bridge.handleMessage(msg({ chatId: 'C1', parentId: null, content: '/rename fix' }))
    await t.bridge.handleMessage(msg({ content: `/rename ${'x'.repeat(101)}` }))
    await t.bridge.handleMessage(msg({ content: '/rename' }))
    await t.bridge.idle()
    expect(t.posted[0].text).toBe('No thread matches "banana". Open threads: docs pass, fix.')
    expect(t.posted[1].text).toContain('/rename <thread name> to <new name>')
    expect(t.posted[2].text).toStartWith('Thread names are 1 to 100 characters.')
    expect(t.posted[3].text).toStartWith('Thread names are 1 to 100 characters.')
    expect(t.renames).toEqual([])
  })

  test('the rename rate limit gets a short "try again" reply and nothing is stored', async () => {
    const t = setup({ rename: () => ({ ok: false, reason: 'rate-limited', retryAfterMs: 7.5 * 60_000 }) })
    await t.bridge.handleMessage(msg({ content: '/rename closed-fix' }))
    await t.bridge.idle()
    expect(t.posted.map((p) => p.text)).toEqual(['Discord allows two renames per thread every ten minutes. Try again in 8 minutes.'])
    expect(reg.get('proj--fix')!.threadName).toBeUndefined()
  })

  test('a missing permission is named', async () => {
    const t = setup({ rename: () => ({ ok: false, reason: 'permission', permission: 'Manage Threads' }) })
    await t.bridge.handleMessage(msg({ content: '/rename closed-fix' }))
    await t.bridge.idle()
    expect(t.posted[0].text).toBe('Could not rename the thread: the bot needs the Manage Threads permission in this server.')
  })

  test('a closed thread is renamed as closed, the reply goes to the channel, and nothing is delivered', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({}))
    await t.bridge.idle()
    const before = t.posted.length
    await t.bridge.handleMessage(msg({ id: 'm5', content: '/rename closed-fix' }))
    await t.bridge.handleMessage(msg({ id: 'm6', content: 'are you there?' }))
    await t.bridge.handleMessage(msg({ id: 'm7', authorId: 'M1', authorName: 'Ana', content: '/rename hijack' }))
    home.append(TSID, [entry.prompt('typed later'), entry.reply('late reply')])
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.renames).toEqual([{ threadId: 'T1', name: 'closed-fix', closed: true }])
    expect(t.posted.slice(before)).toEqual([{ chatId: 'C1', text: 'Renamed the closed thread to closed-fix.' }])
    expect(t.reactions.get('m6') ?? []).toEqual([])
    const rec = reg.get('proj--fix')!
    expect(rec.closedAt).toBeTruthy()
    expect(rec.threadName).toBe('closed-fix')
  })

  test('the Discord call unarchives, renames and archives a closed thread again, still locked', async () => {
    const requests: { method: string; body?: unknown }[] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      requests.push({ method: init.method!, body: init.body ? JSON.parse(init.body as string) : undefined })
      if (init.method === 'GET') return new Response(JSON.stringify({ id: 'T1', name: 'fix', thread_metadata: { archived: true, locked: true } }))
      const body = JSON.parse(init.body as string)
      return new Response(JSON.stringify({ id: 'T1', name: body.name ?? 'fix' }))
    }) as unknown as typeof fetch
    const r = await createDiscordApi('t', fetchImpl).renameThread('T1', 'closed-fix', { closed: true })
    expect(r).toEqual({ ok: true, name: 'closed-fix' })
    expect(requests).toEqual([
      { method: 'GET', body: undefined },
      { method: 'PATCH', body: { archived: false } },
      { method: 'PATCH', body: { name: 'closed-fix' } },
      { method: 'PATCH', body: { archived: true, locked: true } },
    ])
  })

  test('a 429 on the rename is reported at once, and the thread is archived again', async () => {
    const requests: unknown[] = []
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(init.body as string) : undefined
      requests.push(body)
      if (init.method === 'GET') return new Response(JSON.stringify({ thread_metadata: { archived: true, locked: true } }))
      if (body?.name) return new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 300.5 }), { status: 429 })
      return new Response(JSON.stringify({}))
    }) as unknown as typeof fetch
    const r = await createDiscordApi('t', fetchImpl).renameThread('T1', 'closed-fix', { closed: true })
    expect(r).toEqual({ ok: false, reason: 'rate-limited', retryAfterMs: 300_500 })
    expect(requests.filter((b) => (b as { name?: string })?.name)).toHaveLength(1)
    expect(requests.at(-1)).toEqual({ archived: true, locked: true })
  })

  test('from the CLI: by name, and inside a branch session with only the new name', async () => {
    writeFileSync(join(homeDir, '.env'), 'DISCORD_BOT_TOKEN=TEST\n', { mode: 0o600 })
    const lines: string[] = []
    const { api, calls } = fakeApi([], false, (_id, name) => ({ ok: true, name }))
    const deps = (env: Record<string, string>): CliDeps => ({ home: homeDir, claudeHome: home.root, env, out: (l) => lines.push(l), makeApi: () => api, runner: fakeRunner().runner, isAlive: () => true })
    expect(await runCli(['branch', 'rename', 'docs', 'closed-docs'], deps({}))).toBe(0)
    expect(reg.get('proj--docs-pass')!.threadName).toBe('closed-docs')
    expect(await runCli(['branch', 'rename', 'closed fix'], deps({ CLAUDE_CODE_SESSION_ID: TSID }))).toBe(0)
    expect(reg.get('proj--fix')!.threadName).toBe('closed fix')
    expect(calls.filter((c) => c.fn === 'renameThread').map((c) => c.args)).toEqual([
      ['T2', 'closed-docs', { closed: false }],
      ['T1', 'closed fix', { closed: false }],
    ])
    // Found again by the name it was given.
    expect(await runCli(['branch', 'rename', 'closed-docs', 'docs'], deps({}))).toBe(0)
    expect(await runCli(['branch', 'rename', 'proj', 'x'], deps({}))).toBe(1)
    expect(lines.at(-1)).toContain('not a thread')
  })
})
