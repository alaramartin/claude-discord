import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { runCli, type CliDeps } from './cli'
import { openRegistry } from './registry'
import type { Member } from './discord-api'
import { entry, fakeApi, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'

let root: string
let home: string
let claude: ReturnType<typeof fakeClaudeHome>
beforeEach(() => {
  root = tempDir('cd-cli-')
  home = join(root, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.env'), 'DISCORD_BOT_TOKEN=SECRET-TOKEN\n', { mode: 0o600 })
  claude = fakeClaudeHome(join(root, 'claude'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const OWNER = '100000000000000001'
const GUILD = '200000000000000002'
const SID = 'bbbbbbbb-0000-4000-8000-000000000001'

function setup(opts: { members?: Member[]; env?: Record<string, string> } = {}) {
  const { api, calls: apiCalls } = fakeApi(opts.members ?? [])
  const { runner, calls: runs } = fakeRunner()
  const lines: string[] = []
  const deps: CliDeps = {
    home,
    claudeHome: claude.root,
    env: { ...(opts.env ?? {}) },
    out: (l) => lines.push(l),
    makeApi: () => api,
    runner,
    isAlive: () => true,
    inject: async () => 'id',
    now: () => new Date('2026-03-03T00:00:00Z'),
    timeZone: 'UTC',
    postDelayMs: 0,
  }
  const run = (...argv: string[]) => runCli(argv, deps)
  return { run, lines, apiCalls, runs, reg: openRegistry(home) }
}

describe('setup', () => {
  test('writes config after checking token and guild', async () => {
    const t = setup()
    expect(await t.run('setup', '--guild', GUILD, '--owner', OWNER)).toBe(0)
    expect(t.reg.readConfig()).toEqual({ guildId: GUILD, ownerId: OWNER })
    expect(t.lines.join('\n')).not.toContain('SECRET')
  })

  test('bot not in guild', async () => {
    const t = setup()
    expect(await t.run('setup', '--guild', '999999999999999999', '--owner', OWNER)).toBe(1)
    expect(t.lines.at(-1)).toContain('not in server')
  })

  test('missing token file is a clear error', async () => {
    rmSync(join(home, '.env'))
    const t = setup()
    expect(await t.run('setup', '--guild', GUILD, '--owner', OWNER)).toBe(1)
    expect(t.lines.at(-1)).toContain('DISCORD_BOT_TOKEN')
  })
})

describe('link, sessions, unlink', () => {
  beforeEach(() => {
    claude.write(SID, [{ type: 'custom-title', customTitle: 'Docs pass' }, { ...entry.prompt('hi'), cwd: '/work/docs' }, entry.reply('hello')])
  })

  test('link defaults to the session it runs in', async () => {
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID }, members: [{ id: 'U1', username: 'ana', displayName: 'Ana' }] })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    expect(await t.run('link', '--invite', 'ana', '--invite', 'bob')).toBe(0)
    const rec = t.reg.get('docs-pass')!
    expect(rec).toMatchObject({ claudeSessionId: SID, cwd: '/work/docs', channelId: 'CH1', members: ['U1'] })
    expect(t.lines.join('\n')).toContain('channel invite bob')
    expect(t.runs.map((r) => r.fn)).toEqual(['headless'])
    expect(t.lines.join('\n')).not.toContain('SECRET')
  })

  test('link needs a session and setup', async () => {
    let t = setup()
    expect(await t.run('link')).toBe(1)
    expect(t.lines.at(-1)).toContain('--session')
    t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    expect(await t.run('link')).toBe(1)
    expect(t.lines.at(-1)).toContain('setup')
  })

  test('sessions lists live and recent sessions with their link', async () => {
    const t = setup()
    claude.live({ pid: 1, sessionId: 'cccccccc-0000-4000-8000-000000000001', cwd: '/work/live', name: 'Live one', entrypoint: 'claude-desktop', status: 'idle' })
    t.reg.put(record('docs', { claudeSessionId: SID }))
    expect(await t.run('sessions')).toBe(0)
    const out = t.lines.join('\n')
    expect(out).toContain('desktop (idle)')
    expect(out).toContain('Live one')
    expect(out).toMatch(new RegExp(`${SID}\\s+not running\\s+docs\\s+Docs pass\\s+/work/docs`))
  })

  test('unlink removes the project and its threads', async () => {
    const t = setup()
    t.reg.put(record('docs', { claudeSessionId: SID }))
    t.reg.put(record('docs--a', { kind: 'thread', parent: 'docs' }))
    t.reg.put(record('other'))
    expect(await t.run('unlink', 'docs')).toBe(0)
    expect(t.reg.list().map((r) => r.name)).toEqual(['other'])
  })
})

describe('task channels', () => {
  test('feedback create makes a public channel tied to a linked project; ideas create a private one', async () => {
    const t = setup()
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    expect(await t.run('feedback', 'create')).toBe(1)
    expect(t.lines.at(-1)).toContain('no linked project named claude-discord')
    t.reg.put(record('claude-discord', { channelId: 'CDCH' }))
    expect(await t.run('feedback', 'create')).toBe(0)
    const pub = t.apiCalls.find((c) => c.fn === 'createPublicChannel')!.args[0] as any
    expect(pub).toMatchObject({ guildId: GUILD, name: 'feedback', botId: 'BOT' })
    expect(t.reg.readConfig()!.feedback).toEqual([{ channelId: 'PUB1', project: 'claude-discord' }])
    expect(await t.run('ideas', 'create')).toBe(0)
    expect((t.apiCalls.find((c) => c.fn === 'createPrivateChannel')!.args[0] as any).memberIds).toEqual([OWNER])
    expect(t.reg.readConfig()!.ideas).toEqual({ channelId: 'CH2' })
    expect(await t.run('ideas', 'create')).toBe(1)
    expect(await t.run('feedback', 'list')).toBe(0)
    expect(t.lines.at(-1)).toBe('PUB1  project claude-discord')
    expect(await t.run('feedback', 'remove', 'PUB1')).toBe(0)
    expect(t.reg.readConfig()!.feedback).toEqual([])
  })

  test('project aliases', async () => {
    const t = setup()
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    expect(await t.run('project', 'add', 'Notes', root)).toBe(0)
    expect(t.reg.readConfig()!.aliases).toEqual({ notes: root })
    expect(await t.run('project', 'add', 'x', join(root, 'nope'))).toBe(1)
    expect(await t.run('project', 'list')).toBe(0)
    expect(t.lines.at(-1)).toBe(`notes  ${root}`)
    expect(await t.run('project', 'remove', 'notes')).toBe(0)
    expect(t.reg.readConfig()!.aliases).toEqual({})
  })

  test('link attaches to an existing channel: --channel, or the one #ideas made for the folder', async () => {
    claude.write(SID, [{ ...entry.prompt('hi'), cwd: '/work/docs' }, entry.reply('hello')])
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER, projectChannels: { '/work/docs': 'OLD' } })
    expect(await t.run('link')).toBe(0)
    expect(t.apiCalls.some((c) => c.fn === 'createPrivateChannel')).toBe(false)
    const rec = t.reg.list().find((r) => r.claudeSessionId === SID)!
    expect(rec.channelId).toBe('OLD')
    expect(await t.run('unlink', rec.name)).toBe(0)
    expect(await t.run('link', '--channel', 'OTHER')).toBe(0)
    expect(t.reg.list().find((r) => r.claudeSessionId === SID)!.channelId).toBe('OTHER')
  })
})

describe('branch', () => {
  test('runs from inside the project session', async () => {
    claude.write(SID, [entry.reply('x')])
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.put(record('docs', { claudeSessionId: SID, channelId: 'CH1' }))
    expect(await t.run('branch', 'try-it', '--task', 'an experiment')).toBe(0)
    expect(t.reg.get('docs--try-it')).toMatchObject({ kind: 'thread', threadId: 'TH1', claudeSessionId: 'fork-sid' })
  })
})

describe('branch settings', () => {
  function ready() {
    claude.write(SID, [entry.reply('x')])
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.put(record('docs', { claudeSessionId: SID, channelId: 'CH1', model: 'haiku', effort: 'low' }))
    return t
  }

  test('--model, --effort and --mode reach the fork and the thread record', async () => {
    const t = ready()
    expect(await t.run('branch', 'big', '--model', 'opus', '--effort', 'high', '--mode', 'edits')).toBe(0)
    expect(t.runs.find((r) => r.fn === 'fork')!.opts).toMatchObject({ model: 'opus', effort: 'high', mode: 'acceptEdits' })
    expect(t.reg.get('docs--big')).toMatchObject({ model: 'opus', effort: 'high', permissionMode: 'acceptEdits' })
  })

  test('defaults come from the parent', async () => {
    const t = ready()
    expect(await t.run('branch', 'small')).toBe(0)
    expect(t.reg.get('docs--small')).toMatchObject({ model: 'haiku', effort: 'low', permissionMode: 'auto' })
  })

  test('bad values and bypass are refused before anything is created', async () => {
    const t = ready()
    expect(await t.run('branch', 'x', '--mode', 'bypass')).toBe(1)
    expect(await t.run('branch', 'x', '--effort', 'huge')).toBe(1)
    expect(t.lines.at(-1)).toContain('unknown effort')
    expect(t.runs).toEqual([])
    expect(t.apiCalls.filter((c) => c.fn === 'createThread')).toEqual([])
  })
})

describe('channel membership and pausing', () => {
  function ready(members: Member[] = []) {
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: 'sid-alpha--fix' }, members })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.put(record('alpha', { channelId: 'CH1', members: ['U1'] }))
    t.reg.put(record('alpha--fix', { kind: 'thread', parent: 'alpha', channelId: 'CH1', threadId: 'T1' }))
    t.reg.put(record('beta'))
    return t
  }

  test('invite from a thread session adds to the project', async () => {
    const t = ready([{ id: 'U2', username: 'cem', displayName: 'Cem' }])
    expect(await t.run('channel', 'invite', 'cem')).toBe(0)
    expect(t.apiCalls.find((c) => c.fn === 'addMember')!.args).toEqual(['CH1', 'U2'])
    expect(t.reg.get('alpha')!.members).toEqual(['U1', 'U2'])
  })

  test('invite and remove also cover the branch threads', async () => {
    const t = ready([{ id: 'U2', username: 'cem', displayName: 'Cem' }])
    t.reg.put(record('alpha--two', { kind: 'thread', parent: 'alpha', channelId: 'CH1', threadId: 'T2' }))
    expect(await t.run('channel', 'invite', 'cem')).toBe(0)
    expect(t.apiCalls.filter((c) => c.fn === 'addThreadMember').map((c) => c.args)).toEqual([
      ['T1', 'U2'],
      ['T2', 'U2'],
    ])
    expect(t.lines.at(-1)).toBe('Added to 2 branch thread(s).')
    expect(await t.run('channel', 'remove', 'cem')).toBe(0)
    expect(t.apiCalls.filter((c) => c.fn === 'removeThreadMember').map((c) => c.args)).toEqual([
      ['T1', 'U2'],
      ['T2', 'U2'],
    ])
  })

  test('invite of a non-member prints an invite link', async () => {
    const t = ready()
    expect(await t.run('channel', 'invite', 'dan')).toBe(0)
    expect(t.lines.join('\n')).toContain('https://discord.gg/inv')
  })

  test('remove', async () => {
    const t = ready([{ id: 'U1', username: 'ana', displayName: 'Ana' }])
    expect(await t.run('channel', 'remove', 'ana', '--session', 'alpha')).toBe(0)
    expect(t.apiCalls.find((c) => c.fn === 'removeMember')!.args).toEqual(['CH1', 'U1'])
    expect(t.reg.get('alpha')!.members).toEqual([])
  })

  test('off and on cover the project and its threads only', async () => {
    const t = ready()
    expect(await t.run('channel', 'off')).toBe(0)
    expect(t.reg.list().map((r) => [r.name, r.paused])).toEqual([
      ['alpha', true],
      ['alpha--fix', true],
      ['beta', false],
    ])
    expect(await t.run('channel', 'on', '--session', 'alpha')).toBe(0)
    expect(t.reg.list().every((r) => !r.paused)).toBe(true)
  })
})

describe('set and list', () => {
  test('set on a background session restarts it', async () => {
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.put(record('docs', { claudeSessionId: SID }))
    claude.live({ pid: 9, sessionId: SID, kind: 'bg', jobId: 'job00001', cwd: '/work/docs', name: 'docs' })
    expect(await t.run('set', 'mode', 'plan')).toBe(0)
    expect(t.reg.get('docs')!.permissionMode).toBe('plan')
    expect(t.runs[0]).toMatchObject({ fn: 'restart', opts: { jobId: 'job00001', sessionId: SID, mode: 'plan' } })
  })

  test('set: a restart under a new session id is written to the record', async () => {
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.put(record('docs', { claudeSessionId: SID }))
    claude.live({ pid: 9, sessionId: SID, kind: 'bg', jobId: 'job00001', cwd: '/work/docs', name: 'docs' })
    const { runner } = fakeRunner({ restart: () => ({ sessionId: 'NEW-SID', jobId: 'job00002' }) })
    const lines: string[] = []
    const code = await runCli(['set', 'effort', 'high'], {
      home, claudeHome: claude.root, env: { CLAUDE_CODE_SESSION_ID: SID }, out: (l) => lines.push(l), makeApi: () => fakeApi().api, runner, isAlive: () => true,
    })
    expect(code).toBe(0)
    expect(t.reg.get('docs')!.claudeSessionId).toBe('NEW-SID')
    expect(lines.join('\n')).toContain('came back as session NEW-SID')
  })

  test('send posts files from the session folder and prints what was posted', async () => {
    const dir = join(root, 'work')
    mkdirSync(dir)
    writeFileSync(join(dir, 'shot.png'), 'png')
    const { api, calls } = fakeApi()
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.put(record('docs', { claudeSessionId: SID, cwd: dir, channelId: 'CH1' }))
    const lines: string[] = []
    const run = (...argv: string[]) =>
      runCli(argv, { home, claudeHome: claude.root, env: { CLAUDE_CODE_SESSION_ID: SID }, out: (l) => lines.push(l), makeApi: () => api, runner: fakeRunner().runner, cwd: dir, tempDirs: [] })
    expect(await run('send', 'shot.png', '--text', 'the header')).toBe(0)
    expect(calls.find((c) => c.fn === 'sendFiles')!.args.slice(0, 1)).toEqual(['CH1'])
    expect(lines.at(-1)).toContain("Posted to docs's channel CH1")
    expect(lines.at(-1)).toContain('shot.png')
    expect(await run('send', join(home, '.env'), '--outside-project')).toBe(1)
    expect(lines.at(-1)).toContain('bot token')
    expect(await run('send')).toBe(1)
    expect(calls.filter((c) => c.fn === 'sendFiles').length).toBe(1)
  })

  test('prime sends the rules to the session it runs in', async () => {
    claude.write(SID, [entry.reply('x')])
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.put(record('docs', { claudeSessionId: SID, channelId: 'CH1' }))
    expect(await t.run('prime')).toBe(0)
    expect(t.runs.map((r) => r.fn)).toEqual(['headless'])
    expect((t.runs[0].opts as any).prompt).toContain('only the owner can ask for that')
    expect(t.lines.at(-1)).toContain('Sent the current rules to docs')
  })

  test('set on a desktop or stopped session only saves', async () => {
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.put(record('docs', { claudeSessionId: SID }))
    expect(await t.run('set', 'effort', 'max')).toBe(0)
    expect(t.lines.at(-1)).toContain('next Discord message')
    claude.live({ pid: 9, sessionId: SID, entrypoint: 'claude-desktop' })
    expect(await t.run('set', 'model', 'opus')).toBe(0)
    expect(t.lines.at(-1)).toContain('desktop app')
    expect(t.runs).toEqual([])
    expect(t.reg.get('docs')).toMatchObject({ effort: 'max', model: 'opus' })
  })

  test('set mode bypass is refused', async () => {
    const t = setup({ env: { CLAUDE_CODE_SESSION_ID: SID } })
    t.reg.put(record('docs', { claudeSessionId: SID }))
    expect(await t.run('set', 'mode', 'bypass')).toBe(1)
    expect(t.reg.get('docs')!.permissionMode).toBe('auto')
  })

  test('list', async () => {
    const t = setup()
    t.reg.put(record('alpha', { channelId: 'CH1' }))
    expect(await t.run('list')).toBe(0)
    expect(t.lines[0]).toContain('NAME')
    expect(t.lines[1]).toContain('alpha')
    expect(t.lines[1]).toContain('CH1')
  })

  test('unknown command fails with one line', async () => {
    const t = setup()
    expect(await t.run('start')).toBe(1)
    expect(t.lines.length).toBe(1)
  })
})
