import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createBridge, type ChatMessage } from './bridge'
import { runCli, type CliDeps } from './cli'
import { matchThreads } from './close'
import { NOT_OWNER, parseControl } from './control'
import { openRegistry, type Registry } from './registry'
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
  authorName: 'Alara',
  content: '/close',
  attachments: [],
  ...m,
})

const clean: WorktreeState = { path: TREE, branch: 'worktree-fix', dirty: false, unpushed: 0, removed: true }

function setup(opts: { tree?: (cwd: string, remove: boolean) => WorktreeState | null; closeTimeoutMs?: number; isTask?: (n: string) => boolean } = {}) {
  const { chat, posted, closedThreads, reactions } = fakeChat({ C1: 'proj', T1: 'fix', T2: 'docs pass' })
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
  return { bridge, posted, closedThreads, reactions, calls }
}

describe('parsing', () => {
  test('/close, !close, the phrase, and /close with a name', () => {
    expect(parseControl('/close')).toEqual({ kind: 'close' })
    expect(parseControl('!CLOSE')).toEqual({ kind: 'close' })
    expect(parseControl('close this thread')).toEqual({ kind: 'close' })
    expect(parseControl('Close this thread.')).toEqual({ kind: 'close' })
    expect(parseControl('/close docs pass')).toEqual({ kind: 'close', name: 'docs pass' })
    expect(parseControl('please close this thread when you are done')).toBeNull()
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

  test('task threads are left alone', async () => {
    const t = setup({ isTask: (n) => n === 'proj--fix' })
    await t.bridge.handleMessage(msg({}))
    await t.bridge.idle()
    expect(t.closedThreads).toEqual([])
    expect(t.posted[0].text).toContain('task thread')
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
    expect(c.lines.at(-1)).toContain('not a branch thread')
    expect(await c.run('branch', 'close', 'banana')).toBe(1)
    expect(c.lines.at(-1)).toContain('Open branch threads: proj--docs-pass, proj--fix')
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
