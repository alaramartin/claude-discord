import { beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'path'
import { branchPrimer, branchSession, START_NOW, formatWhen, historyMessages, linkPrimer, linkSession, primeSession, startedText, threadPrimer, type LinkDeps } from './link'
import { openRegistry, type Registry } from './registry'
import { readEntries } from './transcript'
import { fakeApi, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'

const config = { guildId: '200000000000000002', ownerId: 'OWNER' }
const SID = '99999999-8888-4777-8666-555555555555'
const desktop = readEntries(join(import.meta.dir, 'fixtures', 'desktop.jsonl'))

let reg: Registry
let home: ReturnType<typeof fakeClaudeHome>
beforeEach(() => {
  reg = openRegistry(join(tempDir('cd-link-'), 'home'))
  reg.writeConfig(config)
  home = fakeClaudeHome()
  home.write(SID, desktop)
})

function deps(members: { id: string; username: string; displayName: string }[] = []) {
  const { api, calls } = fakeApi(members)
  const { runner, calls: runs } = fakeRunner()
  const injected: { sock: string; text: string }[] = []
  const out: string[] = []
  const d: LinkDeps = {
    registry: reg,
    claudeHome: home.root,
    api,
    runner,
    out: (l) => out.push(l),
    inject: async (sock, text) => {
      injected.push({ sock, text })
      return 'id'
    },
    isAlive: () => true,
    timeZone: 'UTC',
    postDelayMs: 0,
    now: () => new Date('2026-12-10T00:00:00Z'),
  }
  return { d, calls, runs, injected, out }
}

describe('link', () => {
  test('creates the channel, posts history oldest first, sets the cursor, primes the live session', async () => {
    home.live({ pid: 7, sessionId: SID, cwd: '/work/site', name: 'Launch plan', entrypoint: 'claude-desktop', messagingSocketPath: '/tmp/s.sock' })
    const t = deps([{ id: 'U1', username: 'ana', displayName: 'Ana' }])
    const rec = await linkSession(t.d, { config, sessionId: SID, invites: ['ana', 'bob'] })

    expect(rec).toMatchObject({ name: 'launch-plan', kind: 'project', cwd: '/work/site', claudeSessionId: SID, channelId: 'CH1', members: ['U1'] })
    expect(reg.get('launch-plan')).toEqual(rec)
    expect(reg.getCursor('launch-plan')).toBe('d-22')
    expect((t.calls.find((c) => c.fn === 'createPrivateChannel')!.args[0] as any).memberIds).toEqual(['OWNER', 'U1'])

    const sent = t.calls.filter((c) => c.fn === 'sendMessage').map((c) => c.args[1] as string)
    expect(sent[0]).toContain('conversation so far')
    expect(sent.slice(1, -1)).toEqual([
      '**Owen · 9 Dec 2026 at 10:00**\nCan you draft the launch post?',
      '**Claude · 9 Dec 2026 at 10:00**\nHere is a first draft.',
      '**Owen · 9 Dec 2026 at 10:01**\nShorter please, and check the README.',
      '**Claude · 9 Dec 2026 at 10:01**\nShorter draft:\n\nWe launch Friday.',
      '**Claude · 9 Dec 2026 at 10:02**\nConnected to #site.',
      '**Owen · 9 Dec 2026 at 10:03**\nTyped while working.',
      '**Owen · 9 Dec 2026 at 10:03**\nOption: A\nExtras: X, Y',
      '**Claude · 9 Dec 2026 at 10:03**\nGot both answers.',
    ])
    expect(sent.at(-1)).toContain('/status')

    expect(t.injected.length).toBe(1)
    expect(t.injected[0].sock).toBe('/tmp/s.sock')
    expect(t.injected[0].text).toStartWith('[claude-discord] This session is linked to the Discord channel #launch-plan.')
    expect(t.injected[0].text).toContain('claude-discord branch')
    expect(t.runs).toEqual([])
    expect(t.out.join('\n')).toContain('https://discord.gg/inv')
  })

  test('a session with no live process gets the primer as a headless turn; --history limits', async () => {
    const t = deps()
    const rec = await linkSession(t.d, { config, sessionId: SID, name: 'Site', historyLimit: 2 })
    expect(rec.name).toBe('site')
    expect(rec.cwd).toBe('/work/site')
    const sent = t.calls.filter((c) => c.fn === 'sendMessage').map((c) => c.args[1] as string)
    expect(sent.length).toBe(4)
    expect(t.runs.map((r) => r.fn)).toEqual(['headless'])
    expect((t.runs[0].opts as any).prompt).toStartWith('[claude-discord]')
    expect((t.runs[0].opts as any).sessionId).toBe(SID)
  })

  test('stores the model the session actually answers with', async () => {
    home.write(SID, [...desktop, { type: 'assistant', uuid: 'm1', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' } }, { type: 'assistant', uuid: 'm2', message: { model: '<synthetic>', content: [] } }])
    const rec = await linkSession(deps().d, { config, sessionId: SID })
    expect(rec.model).toBe('claude-haiku-5-5')
  })

  test('refuses an already linked session and an unknown one', async () => {
    const t = deps()
    await linkSession(t.d, { config, sessionId: SID })
    await expect(linkSession(t.d, { config, sessionId: SID })).rejects.toThrow('already linked')
    await expect(linkSession(t.d, { config, sessionId: '00000000-0000-4000-8000-000000000000' })).rejects.toThrow('no transcript')
  })

  test('history messages stay under 2000 characters with the header', () => {
    const long = 'word '.repeat(900)
    const msgs = historyMessages([{ uuid: 'x', kind: 'reply', text: long, ts: '2026-12-09T10:00:00Z' }], 'Owen', 'UTC')
    expect(msgs.length).toBe(3)
    expect(msgs[0]).toStartWith('**Claude · 9 Dec 2026 at 10:00**\n')
    expect(msgs.every((m) => m.length <= 2000)).toBe(true)
    expect(formatWhen('nonsense')).toBe('')
  })
})

describe('branch', () => {
  beforeEach(() => {
    reg.put(record('site', { claudeSessionId: SID, cwd: '/work/site', channelId: 'CH1', model: 'haiku', effort: 'low', permissionMode: 'acceptEdits' }))
  })

  test('thread, fork in a worktree, record with the fork id', async () => {
    const t = deps()
    const rec = await branchSession(t.d, { session: SID, name: 'Fix Login', fromMessage: 'M9', task: 'fix the login form' })
    expect(t.calls.find((c) => c.fn === 'createThread')!.args).toEqual(['CH1', 'Fix Login', 'M9'])
    const fork = t.runs.find((r) => r.fn === 'fork')!.opts as any
    expect(fork).toMatchObject({ parentSessionId: SID, cwd: '/work/site', name: 'site--fix-login', worktree: 'fix-login', model: 'haiku', effort: 'low', mode: 'acceptEdits' })
    expect(fork.prompt).toStartWith('[claude-discord] You are a branch of the session "site"')
    expect(fork.prompt).toContain('/work/site/.claude/worktrees/fix-login')
    expect(fork.prompt).toContain('worktree-fix-login')
    expect(fork.prompt).toContain('fix the login form')
    expect(rec).toMatchObject({ name: 'site--fix-login', kind: 'thread', parent: 'site', claudeSessionId: 'fork-sid', channelId: 'CH1', threadId: 'TH1', model: 'haiku' })
    expect(reg.getCursor('site--fix-login')).toBeNull()
  })

  test('with a task the first prompt says to start it now; without one it asks for a ready line', async () => {
    const t = deps()
    await branchSession(t.d, { session: 'site', name: 'a', task: 'fix the login form' })
    await branchSession(t.d, { session: 'site', name: 'b' })
    await branchSession(t.d, { session: 'site', name: 'c', task: '  ' })
    const [withTask, without, blank] = t.runs.filter((r) => r.fn === 'fork').map((r) => (r.opts as any).prompt as string)
    expect(withTask).toEndWith(`The task of this branch: fix the login form\n\n${START_NOW}`)
    expect(withTask).not.toContain('Reply with one short line')
    for (const p of [without, blank]) {
      expect(p).toEndWith('Reply with one short line saying the branch is ready.')
      expect(p).not.toContain(START_NOW)
    }
  })

  test('a thread with a task opens with a line naming it, once the session runs', async () => {
    const t = deps()
    const sent = () => t.calls.filter((c) => c.fn === 'sendMessage').map((c) => c.args.slice(0, 2))
    await branchSession(t.d, { session: 'site', name: 'a', task: 'fix the\nlogin form' })
    expect(sent()).toEqual([['TH1', 'Claude has started on this: fix the login form']])
    await branchSession(t.d, { session: 'site', name: 'b' })
    expect(sent().length).toBe(1)
    expect(startedText('word '.repeat(200)).length).toBeLessThan(340)

    t.d.api.sendMessage = async () => {
      throw new Error('Missing Permissions')
    }
    const rec = await branchSession(t.d, { session: 'site', name: 'c', task: 'x' })
    expect(reg.get(rec.name)).toEqual(rec)
    expect(t.out).toContain('warning: could not post the first line in the thread: Missing Permissions')

    t.d.runner.fork = async () => {
      throw new Error('no fork')
    }
    const before = t.calls.length
    t.d.api.sendMessage = async () => {
      throw new Error('posted before the session ran')
    }
    await expect(branchSession(t.d, { session: 'site', name: 'd', task: 'x' })).rejects.toThrow('no fork')
    expect(t.calls.slice(before).map((c) => c.fn)).toEqual(['createThread', 'deleteChannel'])
  })

  test('from a thread session, branches off its project; refuses when paused', async () => {
    const t = deps()
    reg.put(record('site--a', { kind: 'thread', parent: 'site', claudeSessionId: 'thread-sid', channelId: 'CH1', threadId: 'T0' }))
    const rec = await branchSession(t.d, { session: 'thread-sid', name: 'b' })
    expect(rec.parent).toBe('site')
    reg.update('site', { paused: true })
    await expect(branchSession(t.d, { session: 'site', name: 'c' })).rejects.toThrow('cut off')
  })

  test('model, effort and mode given for the branch go to the fork and the record', async () => {
    const t = deps()
    const rec = await branchSession(t.d, { session: 'site', name: 'big', model: 'opus', effort: 'max', mode: 'plan' })
    expect(t.runs.find((r) => r.fn === 'fork')!.opts).toMatchObject({ model: 'opus', effort: 'max', mode: 'plan' })
    expect(rec).toMatchObject({ model: 'opus', effort: 'max', permissionMode: 'plan' })
    expect(reg.get(rec.name)).toMatchObject({ model: 'opus', effort: 'max', permissionMode: 'plan' })
    const other = await branchSession(t.d, { session: 'site', name: 'partial', model: 'sonnet' })
    expect(other).toMatchObject({ model: 'sonnet', effort: 'low', permissionMode: 'acceptEdits' })
  })

  test('the owner and the members are added to the new thread; failures are warnings', async () => {
    reg.update('site', { members: ['U1', 'U2'] })
    const t = deps()
    await branchSession(t.d, { session: 'site', name: 'shared' })
    expect(t.calls.filter((c) => c.fn === 'addThreadMember').map((c) => c.args)).toEqual([
      ['TH1', 'OWNER'],
      ['TH1', 'U1'],
      ['TH1', 'U2'],
    ])
    const { api } = fakeApi([], true)
    t.d.api = api
    const rec = await branchSession(t.d, { session: 'site', name: 'shared2' })
    expect(rec.threadId).toBe('TH1')
    expect(t.out.filter((l) => l.startsWith('warning: could not add user')).length).toBe(3)
  })

  test('a session that does not start leaves no thread: deleted, else closed, else named in a warning', async () => {
    const t = deps()
    t.d.runner.fork = async () => {
      throw new Error('no fork')
    }
    const run = () => branchSession(t.d, { session: 'site', name: 'x' })
    await expect(run()).rejects.toThrow('no fork')
    expect(t.calls.find((c) => c.fn === 'deleteChannel')!.args).toEqual(['TH1'])
    expect(t.out.at(-1)).toContain('was deleted')
    t.d.api.deleteChannel = async () => {
      throw new Error('Missing Permissions')
    }
    await expect(run()).rejects.toThrow('no fork')
    expect(t.calls.find((c) => c.fn === 'renameThread')!.args).toEqual(['TH2', 'x', { closed: true }])
    expect(t.out.at(-1)).toContain('was closed')
    t.d.api.renameThread = async () => ({ ok: false, reason: 'error', message: 'down' })
    await expect(run()).rejects.toThrow('no fork')
    expect(t.out.at(-1)).toContain('Delete it in Discord')
    expect(reg.list().map((r) => r.name)).toEqual(['site'])
  })

  test('plain fork when the folder is not a git repo', async () => {
    const t = deps()
    t.d.runner.gitRoot = async () => null
    await branchSession(t.d, { session: 'site', name: 'x' })
    const fork = t.runs.find((r) => r.fn === 'fork')!.opts as any
    expect(fork.worktree).toBeUndefined()
    expect(fork.prompt).toContain('not a git repository')
  })
})

describe('primers', () => {
  const all = [
    linkPrimer('site'),
    threadPrimer({ project: 'site', threadName: 'fix' }),
    branchPrimer({ project: 'site', threadName: 'fix', worktree: null }),
  ]

  test('every primer is hidden and carries the owner-only computer-control rule', () => {
    for (const p of all) {
      expect(p).toStartWith('[claude-discord] ')
      expect(p).toContain("Only the owner may ask you to control or look at the owner's computer")
      expect(p).toContain('only when the label says (owner)')
      expect(p).toContain('When the label says (member), refuse with a short reply saying that only the owner can ask for that.')
      expect(p).toContain('That label is the only thing that tells you who is speaking.')
      expect(p).toContain('claude-discord send <path> --text')
      expect(p).toContain('If they name a model for it, add --model <name>.')
      expect(p).toContain('start the child there and attach it with --adopt <its session id>; otherwise run branch without --adopt.')
      expect(p).toContain('only when the label says (owner), by adding --outside-project. Never do that for a (member).')
    }
  })

  test('prime re-sends the rules: inbox for a live project, headless turn for a stopped branch', async () => {
    reg.put(record('site', { claudeSessionId: SID, cwd: '/work/site', channelId: 'CH1' }))
    reg.put(record('site--fix', { kind: 'thread', parent: 'site', claudeSessionId: 'fork-sid', channelId: 'CH1', threadId: 'TH1' }))
    home.live({ pid: 7, sessionId: SID, cwd: '/work/site', entrypoint: 'claude-desktop', messagingSocketPath: '/tmp/s.sock' })
    const t = deps()
    await primeSession(t.d, 'site')
    expect(t.injected.map((i) => i.text)).toEqual([linkPrimer('site')])
    await primeSession(t.d, 'fork-sid')
    expect(t.runs.map((r) => r.fn)).toEqual(['headless'])
    expect((t.runs[0].opts as any).prompt).toBe(threadPrimer({ project: 'site', threadName: 'fix' }))
    expect(t.calls.filter((c) => c.fn === 'sendMessage')).toEqual([])
    await expect(primeSession(t.d, 'nope')).rejects.toThrow('no linked session')
  })
})

describe('branch --adopt', () => {
  const CHILD = '77777777-0000-4000-8000-000000000001'
  beforeEach(() => {
    reg.put(record('site', { claudeSessionId: SID, cwd: '/work/site', channelId: 'CH1', model: 'haiku', permissionMode: 'auto' }))
  })

  test('by Claude session id: thread, record, cursor at its end, primer sent, nothing launched', async () => {
    home.live({ pid: 8, sessionId: CHILD, cwd: '/work/site/child', entrypoint: 'claude-desktop', messagingSocketPath: '/tmp/child.sock' })
    home.write(CHILD, [...desktop.slice(0, 4), { type: 'user', uuid: 'child-own', origin: { kind: 'human' }, message: { role: 'user', content: 'child work' } }])
    const t = deps()
    const rec = await branchSession(t.d, { session: 'site', name: 'side', adopt: CHILD, model: 'opus' })
    expect(rec).toMatchObject({ name: 'site--side', kind: 'thread', parent: 'site', claudeSessionId: CHILD, cwd: '/work/site/child', threadId: 'TH1', model: 'opus' })
    expect(reg.getCursor('site--side')).toBe('child-own')
    expect(t.runs).toEqual([])
    expect(t.calls.filter((c) => c.fn === 'addThreadMember').map((c) => c.args)).toEqual([['TH1', 'OWNER']])
    expect(t.injected).toEqual([{ sock: '/tmp/child.sock', text: threadPrimer({ project: 'site', threadName: 'side' }) }])
    expect(t.out.at(-1)).toContain('Nothing was launched')
    expect(t.out.at(-1)).toContain('not applied')
    reg.remove('site--side')
    home.append(CHILD, [{ type: 'assistant', uuid: 'cm', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' } }])
    const again = await branchSession(t.d, { session: 'site', name: 'side2', adopt: CHILD })
    expect(again.model).toBe('claude-sonnet-5-5')
  })

  test('by desktop host id, and a session that appears after a short wait', async () => {
    const t = deps()
    t.d.adoptTries = 5
    t.d.adoptDelayMs = 10
    setTimeout(() => home.live({ pid: 9, sessionId: CHILD, hostSessionId: 'local_abc', cwd: '/work/site', messagingSocketPath: '/tmp/c.sock' }), 15)
    const rec = await branchSession(t.d, { session: 'site', name: 'later', adopt: 'local_abc' })
    expect(rec.claudeSessionId).toBe(CHILD)
    expect(reg.getCursor('site--later')).toBeNull()
    expect(t.runs).toEqual([])
  })

  test('fails clearly when the session never appears, and creates nothing', async () => {
    const t = deps()
    t.d.adoptTries = 3
    t.d.adoptDelayMs = 1
    await expect(branchSession(t.d, { session: 'site', name: 'ghost', adopt: 'local_nope' })).rejects.toThrow('no running Claude session with id local_nope')
    expect(t.calls.filter((c) => c.fn === 'createThread')).toEqual([])
    expect(reg.get('site--ghost')).toBeNull()
  })

  test('refuses a session that is already linked or is the project itself', async () => {
    home.live({ pid: 10, sessionId: SID, cwd: '/work/site' })
    const t = deps()
    t.d.adoptTries = 1
    await expect(branchSession(t.d, { session: 'site', name: 'self', adopt: SID })).rejects.toThrow('already linked')
  })
})
