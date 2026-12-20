import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { createBridge, type ChatMessage } from './bridge'
import { runCli, type CliDeps } from './cli'
import { createDiscordApi } from './discord-api'
import { DONE_ONLY_IN_TASKS, matchThreads } from './close'
import { NOT_OWNER, parseControl } from './control'
import { openRegistry, type Registry } from './registry'
import type { RenameResult } from './discord-api'
import { createRunner, jobsOfSession, run, type Exec, type Runner, type WorktreeState } from './runner'
import type { BranchPr, GitHub } from './github'
import type { BranchFate } from './branch-cleanup'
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

describe('closing a thread whose session entered a worktree (real git)', () => {
  const git = async (cwd: string, ...args: string[]) => {
    const r = await run(['git', ...args], cwd)
    if (r.code !== 0) throw new Error(r.stderr)
    return r.stdout.trim()
  }
  /** A repository with a pushed main, and a worktree whose name and branch differ from the thread's name. */
  async function repo() {
    const root = realpathSync(tempDir('cd-close-wt-'))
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
    const tree = join(main, '.claude', 'worktrees', 'residence-maps')
    await git(main, 'worktree', 'add', '-q', '-b', 'unit-1-board', tree)
    // A pushed commit that is not in main, so the branch has work of its own and is kept.
    await git(tree, 'commit', '-q', '--allow-empty', '-m', 'board')
    await git(tree, 'push', '-q', 'origin', 'unit-1-board')
    return { main, tree }
  }
  const worktreeState = (path: string, sid = TSID) => ({
    type: 'worktree-state',
    worktreeSession: { originalCwd: dirname(dirname(dirname(path))), worktreePath: path, worktreeName: basename(path), worktreeBranch: 'unit-1-board', originalBranch: 'main', sessionId: sid },
    sessionId: sid,
  })

  /** The thread record proj--fix works from the main checkout, as a `-w` fork's record does. */
  function setupReal(main: string, o: { worktree?: string; lockPidsAlive?: number[] } = {}) {
    reg.update('proj--fix', { cwd: main, worktree: o.worktree })
    const { chat, posted, closedThreads } = fakeChat({ C1: 'proj', T1: 'fix' })
    const alive = new Set(o.lockPidsAlive ?? [])
    const runner = createRunner('claude', { isAlive: (p) => alive.has(p) })
    const bridge = createBridge({ registry: reg, claudeHome: home.root, runner, chat, isAlive: () => true, pollMs: 5, deliveryTimeoutMs: 200, settleMs: 0, inject: async (_s, _t, id) => id })
    const close = async () => {
      await bridge.handleMessage(msg({}))
      await bridge.idle()
      expect(closedThreads).toEqual(['T1'])
      return posted.filter((p) => p.chatId === 'T1').at(-1)!.text
    }
    return { bridge, close }
  }
  const listed = (main: string) => git(main, 'worktree', 'list', '--porcelain')
  const branchExists = async (main: string, b: string) => (await git(main, 'branch', '--list', b)).includes(b)

  test('learned from a worktree-state entry as it is mirrored: clean and pushed, removed; branch and main stay', async () => {
    const { main, tree } = await repo()
    const t = setupReal(main)
    await t.bridge.poll()
    home.append(TSID, [worktreeState(tree), entry.prompt('working')])
    await t.bridge.poll()
    expect(reg.get('proj--fix')!.worktree).toBe(tree)
    expect(reg.get('proj--fix')!.cwd).toBe(main)
    const note = await t.close()
    expect(note).toContain('The branch unit-1-board is kept: ')
    expect(note).toContain('Its worktree had nothing uncommitted or unpushed and was removed.')
    expect(existsSync(tree)).toBe(false)
    expect(await branchExists(main, 'unit-1-board')).toBe(true)
    expect(existsSync(join(main, 'a.txt'))).toBe(true)
  })

  test('a worktree-state entry with no worktree clears it', async () => {
    const { main, tree } = await repo()
    const t = setupReal(main)
    await t.bridge.poll()
    home.append(TSID, [worktreeState(tree), { type: 'worktree-state', worktreeSession: null, sessionId: TSID }, entry.prompt('back')])
    await t.bridge.poll()
    expect(reg.get('proj--fix')!.worktree).toBeUndefined()
  })

  test('learned at close time from the transcript when the record has no worktree', async () => {
    const { main, tree } = await repo()
    home.write(TSID, [worktreeState(join(main, '.claude', 'worktrees', 'other'), 'someone-else'), worktreeState(tree), entry.reply('done')])
    const t = setupReal(main)
    const note = await t.close()
    expect(note).toContain('was removed')
    expect(existsSync(tree)).toBe(false)
    expect(await branchExists(main, 'unit-1-board')).toBe(true)
  })

  test('a recorded subfolder of the worktree closes the whole worktree', async () => {
    const { main, tree } = await repo()
    mkdirSync(join(tree, 'src'))
    const t = setupReal(main, { worktree: join(tree, 'src') })
    expect(await t.close()).toContain('was removed')
    expect(existsSync(tree)).toBe(false)
  })

  test('detached HEAD, clean and pushed: removed, and the note names the commit', async () => {
    const { main, tree } = await repo()
    await git(tree, 'checkout', '-q', '--detach')
    const head = (await git(tree, 'rev-parse', 'HEAD')).slice(0, 7)
    const t = setupReal(main, { worktree: tree })
    const note = await t.close()
    expect(note).toStartWith(`Closing this thread. Its worktree had no branch checked out (it was at commit ${head}).`)
    expect(note).toContain('was removed')
    expect(existsSync(tree)).toBe(false)
    expect(await branchExists(main, 'unit-1-board')).toBe(true)
  })

  test('uncommitted changes: kept, and the note gives the path', async () => {
    const { main, tree } = await repo()
    writeFileSync(join(tree, 'new.txt'), 'wip\n')
    const note = await setupReal(main, { worktree: tree }).close()
    expect(note).toContain(`Warning: the worktree at ${tree} has uncommitted changes. It was left in place.`)
    expect(existsSync(join(tree, 'new.txt'))).toBe(true)
  })

  test('unpushed commits: kept, and the note gives the count', async () => {
    const { main, tree } = await repo()
    for (const n of ['1', '2']) {
      writeFileSync(join(tree, `${n}.txt`), n)
      await git(tree, 'add', '.')
      await git(tree, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', n)
    }
    const note = await setupReal(main, { worktree: tree }).close()
    expect(note).toContain(`The worktree at ${tree} has 2 commit(s) not pushed anywhere. It was left in place.`)
    expect(existsSync(tree)).toBe(true)
  })

  test('another open record working inside it: kept', async () => {
    const { main, tree } = await repo()
    reg.put(record('proj--other', { kind: 'thread', parent: 'proj', claudeSessionId: 'sid-other', channelId: 'C1', threadId: 'T9', cwd: main, worktree: tree }))
    const note = await setupReal(main, { worktree: tree }).close()
    expect(note).toContain(`Another session works in the worktree at ${tree}, so it was left in place.`)
    expect(existsSync(tree)).toBe(true)
  })

  test('a live session working inside it: kept', async () => {
    const { main, tree } = await repo()
    home.live({ pid: 7070, sessionId: 'sid-live', cwd: join(tree, 'src'), kind: 'interactive' })
    const note = await setupReal(main, { worktree: tree }).close()
    expect(note).toContain(`Another session works in the worktree at ${tree}`)
    expect(existsSync(tree)).toBe(true)
  })

  test("locked by a Claude session whose process has exited: unlocked and removed", async () => {
    const { main, tree } = await repo()
    await git(main, 'worktree', 'lock', '--reason', 'claude session residence-maps (pid 4242 start Fri Dec 18 01:01:25 2026)', tree)
    const note = await setupReal(main, { worktree: tree }).close()
    expect(note).toContain('was removed')
    expect(existsSync(tree)).toBe(false)
    expect(await branchExists(main, 'unit-1-board')).toBe(true)
  })

  test('locked by a Claude process that still runs, or for another reason: kept, lock untouched', async () => {
    for (const [reason, alive] of [
      ['claude session residence-maps (pid 4242 start Fri Dec 18 01:01:25 2026)', [4242]],
      ['on a USB disk', []],
    ] as const) {
      const { main, tree } = await repo()
      await git(main, 'worktree', 'lock', '--reason', reason, tree)
      reg.update('proj--fix', { closedAt: undefined })
      const note = await setupReal(main, { worktree: tree, lockPidsAlive: [...alive] }).close()
      expect(note).toContain(`The worktree at ${tree} is locked (${reason}). It was left in place.`)
      expect(existsSync(tree)).toBe(true)
      expect(await listed(main)).toContain(`locked ${reason}`)
    }
  })

  test('the main checkout is never removed or altered, even when the record or transcript points at it', async () => {
    const { main, tree } = await repo()
    const before = await listed(main)
    const status = await git(main, 'status', '--porcelain')
    for (const wrong of [main, join(main, '.claude'), `${main}/`]) {
      reg.update('proj--fix', { closedAt: undefined })
      home.write(TSID, [worktreeState(wrong)])
      for (const o of [{ worktree: wrong }, {}]) {
        reg.update('proj--fix', { closedAt: undefined })
        const note = await setupReal(main, o).close()
        expect(note).toStartWith('Closing this thread (proj--fix).')
      }
    }
    expect(existsSync(join(main, 'a.txt'))).toBe(true)
    expect(existsSync(tree)).toBe(true)
    expect(await listed(main)).toBe(before)
    expect(await git(main, 'status', '--porcelain')).toBe(status)
  })

  test('a recorded worktree that no longer exists: no error, plain note', async () => {
    const { main } = await repo()
    const note = await setupReal(main, { worktree: join(main, '.claude', 'worktrees', 'gone') }).close()
    expect(note).toStartWith('Closing this thread (proj--fix).')
    expect(note).not.toContain('worktree')
    expect(reg.get('proj--fix')!.closedAt).toBeTruthy()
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

describe('job records on close', () => {
  const job = (id: string, state: Record<string, unknown>) => {
    mkdirSync(join(home.root, 'jobs', id), { recursive: true })
    writeFileSync(join(home.root, 'jobs', id, 'state.json'), JSON.stringify({ state: 'idle', ...state }))
    return join(home.root, 'jobs', id)
  }
  function setupJobs(o: { tree?: WorktreeState | null; live?: Parameters<typeof home.live>[0]; runner?: Runner; github?: Pick<GitHub, 'remote' | 'branchPrs'>; settleBranch?: (o: { repo: string; branch: string; worktreeGone: boolean }) => BranchFate | null } = {}) {
    const { chat, posted, closedThreads } = fakeChat({ C1: 'proj', T1: 'fix' })
    const fake = fakeRunner({ closeWorktree: (_c, remove) => (o.tree === undefined ? { ...clean, removed: remove } : o.tree), ...(o.settleBranch ? { settleBranch: o.settleBranch } : {}) })
    if (o.live) home.live(o.live)
    const notes: string[] = []
    const bridge = createBridge({ registry: reg, claudeHome: home.root, runner: o.runner ?? fake.runner, chat, isAlive: () => true, pollMs: 5, settleMs: 0, inject: async (_s, _t, id) => id, log: (l) => notes.push(l), ...(o.github ? { github: o.github } : {}) })
    const close = async () => {
      await bridge.handleMessage(msg({}))
      await bridge.idle()
      expect(closedThreads).toEqual(['T1'])
      return posted.at(-1)!.text
    }
    return { close, calls: fake.calls, branchCalls: fake.branchCalls, notes }
  }

  test('a branch settled as deleted is not given to clearJob, so a branch claude rm deletes is not put back; the note and log say why', async () => {
    job('0badf00d', { sessionId: TSID, worktreePath: TREE, worktreeBranch: 'worktree-fix', cwd: '/work/demo' })
    const t = setupJobs({ settleBranch: (b) => ({ branch: b.branch, deleted: true, because: 'pr', pr: 8, url: 'https://github.com/me/demo/pull/8', forced: true }) })
    const note = await t.close()
    expect(t.branchCalls).toEqual([{ repo: '/work/demo', branch: 'worktree-fix', worktreeGone: true }])
    expect(t.calls.find((c) => c.fn === 'clearJob')!.opts).toEqual({ jobId: '0badf00d', worktreeGone: true })
    expect(note).toBe('Closing this thread. Its worktree had nothing uncommitted or unpushed and was removed. The branch worktree-fix was deleted because pull request #8 is merged.')
    expect(t.notes.join('\n')).toContain('thread closed (session stopped or not running, worktree removed, branch worktree-fix deleted with git branch -D (pull request #8 https://github.com/me/demo/pull/8 is merged')
  })

  test('the worktree already gone and no worktree found: the job record names the branch to settle', async () => {
    job('0badf00d', { sessionId: TSID, worktreePath: '/work/demo/.claude/worktrees/gone', worktreeBranch: 'worktree-gone', cwd: '/work/demo' })
    const t = setupJobs({ tree: null })
    const note = await t.close()
    expect(t.branchCalls).toEqual([{ repo: '/work/demo', branch: 'worktree-gone', worktreeGone: true }])
    expect(note).toContain('The branch worktree-gone is kept: no pull request was found for it')
  })

  test('nothing running, worktree removed: the leftover job is cleared with claude rm; other sessions\' jobs are untouched', async () => {
    job('0badf00d', { sessionId: TSID, worktreePath: TREE, worktreeBranch: 'worktree-fix', cwd: '/work/demo' })
    const other = job('0ther000', { sessionId: 'aaaaaaaa-0000-4000-8000-000000000009' })
    const t = setupJobs()
    await t.close()
    expect(t.calls.map((c) => c.fn)).toEqual(['closeWorktree', 'clearJob'])
    expect(t.calls[1].opts).toEqual({ jobId: '0badf00d', worktreeGone: true, branch: { repo: '/work/demo', name: 'worktree-fix' } })
    expect(existsSync(other)).toBe(true)
  })

  test('a kept worktree: the job is cleared without claude rm', async () => {
    job('0badf00d', { sessionId: TSID })
    const t = setupJobs({ tree: { path: TREE, branch: 'worktree-fix', dirty: true, unpushed: 0, removed: false } })
    await t.close()
    expect(t.calls.find((c) => c.fn === 'clearJob')!.opts).toMatchObject({ jobId: '0badf00d', worktreeGone: false })
  })

  test('a running background session: stopped, worktree handled, then its job cleared', async () => {
    job('feed0001', { sessionId: TSID })
    const t = setupJobs({ live: { pid: 5151, sessionId: TSID, cwd: TREE, name: 'proj--fix', kind: 'bg', status: 'idle', jobId: 'feed0001', messagingSocketPath: '/tmp/none.sock' } })
    await t.close()
    expect(t.calls.map((c) => c.fn)).toEqual(['stop', 'closeWorktree', 'clearJob'])
    expect(t.calls[2].opts).toMatchObject({ jobId: 'feed0001', worktreeGone: true })
  })

  test('a session left running in the desktop app keeps its job record', async () => {
    const dir = job('feed0001', { sessionId: TSID })
    const t = setupJobs({ live: { pid: 6161, sessionId: TSID, cwd: TREE, entrypoint: 'claude-desktop', kind: 'interactive', status: 'idle' } })
    await t.close()
    expect(t.calls.map((c) => c.fn)).not.toContain('clearJob')
    expect(existsSync(dir)).toBe(true)
    expect(t.notes.join('\n')).toContain('job feed0001 is still used by a running session')
  })

  describe('the real runner with a fake claude', () => {
    const git = async (cwd: string, ...args: string[]) => {
      const r = await run(['git', ...args], cwd)
      if (r.code !== 0) throw new Error(r.stderr)
      return r.stdout.trim()
    }
    /** `claude rm` that deletes the job folder and, like Claude Code with a clean worktree, the branch; or fails. */
    function claudeFake(o: { repo?: string; branch?: string; fail?: string }) {
      const seen: string[] = []
      const exec: Exec = async (cmd, cwd, t) => {
        if (cmd[0] === 'git') return run(cmd, cwd, t)
        seen.push(cmd.slice(1).join(' '))
        if (cmd[1] === 'rm') {
          if (o.fail) return { code: 1, stdout: '', stderr: o.fail }
          rmSync(join(home.root, 'jobs', cmd[2]), { recursive: true, force: true })
          if (o.repo && o.branch) await run(['git', '-C', o.repo, 'branch', '-D', o.branch], o.repo)
          return { code: 0, stdout: `removed ${cmd[2]}`, stderr: '' }
        }
        return { code: 0, stdout: '[]', stderr: '' }
      }
      const notes: string[] = []
      return { runner: createRunner('claude', { claudeHome: home.root, exec, sleep: async () => {}, log: (l) => notes.push(l) }), seen, notes }
    }
    async function repo() {
      const root = realpathSync(tempDir('cd-close-job-'))
      const upstream = join(root, 'up.git')
      const main = join(root, 'main')
      mkdirSync(main)
      await git(root, 'init', '-q', '--bare', upstream)
      await git(main, 'init', '-q', '-b', 'main')
      await git(main, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'x')
      await git(main, 'remote', 'add', 'origin', upstream)
      await git(main, 'push', '-q', 'origin', 'main')
      const tree = join(main, '.claude', 'worktrees', 'fix')
      await git(main, 'worktree', 'add', '-q', '-b', 'worktree-fix', tree)
      await git(tree, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'fix')
      await git(tree, 'push', '-q', 'origin', 'worktree-fix')
      return { main, tree }
    }

    test('close with nothing running: worktree removed, claude rm clears the job, the branch is put back at its commit', async () => {
      const { main, tree } = await repo()
      const commit = await git(main, 'rev-parse', 'worktree-fix')
      reg.update('proj--fix', { cwd: main, worktree: tree })
      const dir = job('0badf00d', { sessionId: TSID, worktreePath: tree, worktreeBranch: 'worktree-fix', cwd: main })
      const f = claudeFake({ repo: main, branch: 'worktree-fix' })
      const note = await setupJobs({ runner: f.runner }).close()
      expect(note).toContain('was removed')
      expect(f.seen).toEqual(['rm 0badf00d'])
      expect(existsSync(dir)).toBe(false)
      expect(existsSync(tree)).toBe(false)
      expect(await git(main, 'rev-parse', 'worktree-fix')).toBe(commit)
      expect(f.notes.join('\n')).toContain(`claude rm deleted the branch worktree-fix; recreated it at ${commit}`)
    })

    const hub = (prs: BranchPr[]): Pick<GitHub, 'remote' | 'branchPrs'> => ({ remote: async () => ({ owner: 'me', name: 'demo' }), branchPrs: async () => prs })

    test('close with a merged pull request whose head is the tip: the branch is deleted and claude rm does not bring it back', async () => {
      const { main, tree } = await repo()
      const commit = await git(main, 'rev-parse', 'worktree-fix')
      reg.update('proj--fix', { cwd: main, worktree: tree })
      job('0badf00d', { sessionId: TSID, worktreePath: tree, worktreeBranch: 'worktree-fix', cwd: main })
      const f = claudeFake({ repo: main, branch: 'worktree-fix' })
      const note = await setupJobs({ runner: f.runner, github: hub([{ number: 8, url: 'https://github.com/me/demo/pull/8', state: 'MERGED', headOid: commit }]) }).close()
      expect(note).toContain('The branch worktree-fix was deleted because pull request #8 is merged.')
      expect(f.seen).toEqual(['rm 0badf00d'])
      expect(existsSync(tree)).toBe(false)
      expect(await git(main, 'branch', '--list', 'worktree-fix')).toBe('')
      expect(f.notes.join('\n')).not.toContain('recreated')
    })

    test('close with an open pull request: kept, and put back after claude rm deletes it', async () => {
      const { main, tree } = await repo()
      const commit = await git(main, 'rev-parse', 'worktree-fix')
      reg.update('proj--fix', { cwd: main, worktree: tree })
      job('0badf00d', { sessionId: TSID, worktreePath: tree, worktreeBranch: 'worktree-fix', cwd: main })
      const f = claudeFake({ repo: main, branch: 'worktree-fix' })
      const note = await setupJobs({ runner: f.runner, github: hub([{ number: 8, url: 'https://github.com/me/demo/pull/8', state: 'OPEN', headOid: commit }]) }).close()
      expect(note).toContain('The branch worktree-fix is kept: pull request #8 is still open.')
      expect(await git(main, 'rev-parse', 'worktree-fix')).toBe(commit)
      expect(f.notes.join('\n')).toContain('recreated it at')
    })

    test('close with a dirty worktree: worktree and branch kept, even with a merged pull request', async () => {
      const { main, tree } = await repo()
      const commit = await git(main, 'rev-parse', 'worktree-fix')
      writeFileSync(join(tree, 'wip.txt'), 'wip\n')
      reg.update('proj--fix', { cwd: main, worktree: tree })
      job('0badf00d', { sessionId: TSID, worktreePath: tree, worktreeBranch: 'worktree-fix', cwd: main })
      const f = claudeFake({ repo: main, branch: 'worktree-fix' })
      const note = await setupJobs({ runner: f.runner, github: hub([{ number: 8, url: 'https://github.com/me/demo/pull/8', state: 'MERGED', headOid: commit }]) }).close()
      expect(note).toContain('has uncommitted changes. It was left in place.')
      expect(note).toContain('The branch worktree-fix is kept: its worktree was kept.')
      expect(f.seen).toEqual([])
      expect(existsSync(tree)).toBe(true)
      expect(await git(main, 'rev-parse', 'worktree-fix')).toBe(commit)
    })

    test('claude rm failing (the background service may be restarting): the job folder is deleted', async () => {
      const dir = job('0badf00d', { sessionId: TSID, state: 'blocked' })
      const f = claudeFake({ fail: 'Error: the background service may be restarting' })
      expect(await f.runner.clearJob('0badf00d', { worktreeGone: true })).toBe('dropped')
      expect(existsSync(dir)).toBe(false)
      expect(f.notes.join('\n')).toContain('claude rm did not remove the job record (Error: the background service may be restarting)')
    })

    test('a kept worktree: claude rm is never run, the folder is deleted', async () => {
      const dir = job('0badf00d', { sessionId: TSID })
      const f = claudeFake({})
      expect(await f.runner.clearJob('0badf00d', { worktreeGone: false })).toBe('dropped')
      expect(f.seen).toEqual([])
      expect(existsSync(dir)).toBe(false)
      expect(await f.runner.clearJob('0badf00d', { worktreeGone: true })).toBe('none')
    })

    test('remove (the merge clean-up) deletes a job record that claude rm leaves behind', async () => {
      const dir = job('0badf00d', { sessionId: TSID })
      const f = claudeFake({ fail: 'kept 0badf00d' })
      await f.runner.remove('0badf00d')
      expect(f.seen).toEqual(['stop 0badf00d', 'rm 0badf00d'])
      expect(existsSync(dir)).toBe(false)
    })

    test('jobsOfSession matches on the session id or the session it resumes, never the name', () => {
      job('0badf00d', { sessionId: TSID, name: 'proj--fix' })
      job('0000beef', { sessionId: 'x', resumeSessionId: TSID })
      job('0ther000', { sessionId: 'y', name: 'proj--fix' })
      job('not-a-job', { sessionId: TSID })
      expect(jobsOfSession(home.root, [TSID]).map((j) => j.id).sort()).toEqual(['0000beef', '0badf00d'])
    })
  })
})
