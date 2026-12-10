import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCli, type CliDeps } from './cli'
import { openRegistry, type SessionRecord } from './registry'
import type { DiscordApi, Member } from './discord-api'
import type { Sessions } from './sessions'

let root: string
let home: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cd-cli-'))
  home = join(root, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.env'), 'DISCORD_BOT_TOKEN=SECRET-TOKEN\n', { mode: 0o600 })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const OWNER = '100000000000000001'
const GUILD = '200000000000000002'

function fakeApi(members: Member[]) {
  const calls: { fn: string; args: unknown[] }[] = []
  const rec = (fn: string, args: unknown[]) => calls.push({ fn, args })
  const api: DiscordApi = {
    async getBotUser() {
      rec('getBotUser', [])
      return { id: 'BOT', username: 'clawd' }
    },
    async listGuilds() {
      rec('listGuilds', [])
      return [{ id: GUILD, name: 'Home' }]
    },
    async createPrivateChannel(opts) {
      rec('createPrivateChannel', [opts])
      return { id: 'CH1', name: opts.name }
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
      return { id: 'MSG' }
    },
  }
  return { api, calls }
}

function fakeSessions() {
  const calls: { fn: string; args: unknown[] }[] = []
  const s: Sessions = {
    start: async (...a) => void calls.push({ fn: 'start', args: a }),
    restart: async (...a) => void calls.push({ fn: 'restart', args: a }),
    fork: async (...a) => void calls.push({ fn: 'fork', args: a }),
    stop: async (...a) => void calls.push({ fn: 'stop', args: a }),
    isRunning: async () => false,
  }
  return { s, calls }
}

function setup(opts: { members?: Member[]; env?: Record<string, string>; cwd?: string } = {}) {
  const { api, calls: apiCalls } = fakeApi(opts.members ?? [])
  const { s, calls: sessionCalls } = fakeSessions()
  const lines: string[] = []
  const deps: CliDeps = {
    home,
    env: { ...(opts.env ?? {}) },
    cwd: opts.cwd ?? '/code/My App',
    out: (l) => lines.push(l),
    makeApi: () => api,
    sessions: s,
    now: () => new Date('2026-03-03T00:00:00Z'),
  }
  const run = (...argv: string[]) => runCli(argv, deps)
  return { run, lines, apiCalls, sessionCalls, reg: openRegistry(home) }
}

const project = (name: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  name,
  kind: 'project',
  cwd: '/code/x',
  members: [],
  paused: false,
  permissionMode: 'auto',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
})

describe('setup', () => {
  test('writes config after checking token and guild', async () => {
    const t = setup()
    expect(await t.run('setup', '--guild', GUILD, '--owner', OWNER)).toBe(0)
    expect(t.reg.readConfig()).toEqual({ guildId: GUILD, ownerId: OWNER })
    expect(t.lines.join('\n')).toContain('Home')
    expect(t.lines.join('\n')).not.toContain('SECRET')
  })

  test('bot not in guild', async () => {
    const t = setup()
    expect(await t.run('setup', '--guild', '999999999999999999', '--owner', OWNER)).toBe(1)
    expect(t.lines.at(-1)).toContain('not in server')
    expect(t.reg.readConfig()).toBeNull()
  })

  test('missing token file is a clear error', async () => {
    rmSync(join(home, '.env'))
    const t = setup()
    expect(await t.run('setup', '--guild', GUILD, '--owner', OWNER)).toBe(1)
    expect(t.lines.at(-1)).toContain('DISCORD_BOT_TOKEN')
    expect(t.lines.at(-1)).toContain('.env')
  })
})

describe('start', () => {
  test('creates a project record named after the folder and starts it', async () => {
    const t = setup()
    expect(await t.run('start', '--model', 'opus', '--effort', 'high', '--mode', 'edits')).toBe(0)
    expect(t.reg.get('my-app')).toEqual({
      name: 'my-app',
      kind: 'project',
      cwd: '/code/My App',
      members: [],
      paused: false,
      model: 'opus',
      effort: 'high',
      permissionMode: 'acceptEdits',
      createdAt: '2026-03-03T00:00:00.000Z',
    })
    expect(t.sessionCalls).toEqual([{ fn: 'start', args: ['my-app', { attach: true }] }])
  })

  test('names are made unique and --detach does not attach', async () => {
    const t = setup()
    t.reg.put(project('my-app'))
    expect(await t.run('start', '--detach')).toBe(0)
    expect(t.reg.get('my-app-2')).not.toBeNull()
    expect(t.sessionCalls[0].args).toEqual(['my-app-2', { attach: false }])
  })

  test('bypass mode is refused', async () => {
    const t = setup()
    expect(await t.run('start', '--mode', 'bypass')).toBe(1)
    expect(t.reg.list()).toEqual([])
  })
})

describe('channel create', () => {
  test('resolved and unresolved handles', async () => {
    const t = setup({
      env: { CLAUDE_DISCORD_SESSION: 'alpha' },
      members: [
        { id: 'U1', username: 'ana', displayName: 'Ana' },
        { id: OWNER, username: 'me', displayName: 'Me' },
      ],
    })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.put(project('alpha'))

    expect(await t.run('channel', 'create', '--invite', '@ana', '--invite', 'bob', '--invite', 'me')).toBe(0)

    const create = t.apiCalls.find((c) => c.fn === 'createPrivateChannel')!.args[0] as any
    expect(create.guildId).toBe(GUILD)
    expect(create.name).toBe('alpha')
    expect(create.botId).toBe('BOT')
    expect(create.memberIds).toEqual([OWNER, 'U1'])

    const rec = t.reg.get('alpha')!
    expect(rec.channelId).toBe('CH1')
    expect(rec.members).toEqual(['U1'])

    const send = t.apiCalls.find((c) => c.fn === 'sendMessage')!
    expect(send.args[0]).toBe('CH1')

    const invites = t.apiCalls.filter((c) => c.fn === 'createInvite')
    expect(invites.length).toBe(1)
    expect(invites[0].args[0]).toBe('CH1')

    const out = t.lines.join('\n')
    expect(out).toContain('https://discord.gg/inv')
    expect(out).toContain('channel invite bob')
    expect(out).not.toContain('SECRET')
  })

  test('--name and --session', async () => {
    const t = setup()
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.put(project('alpha'))
    expect(await t.run('channel', 'create', '--session', 'alpha', '--name', 'Team Room')).toBe(0)
    expect((t.apiCalls.find((c) => c.fn === 'createPrivateChannel')!.args[0] as any).name).toBe('Team Room')
    expect(t.reg.get('alpha')!.members).toEqual([])
  })

  test('refuses without a session, without config, or when a channel exists', async () => {
    let t = setup()
    expect(await t.run('channel', 'create')).toBe(1)
    expect(t.lines.at(-1)).toContain('--session')

    t = setup({ env: { CLAUDE_DISCORD_SESSION: 'alpha' } })
    t.reg.put(project('alpha'))
    expect(await t.run('channel', 'create')).toBe(1)
    expect(t.lines.at(-1)).toContain('setup')

    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.update('alpha', { channelId: 'OLD' })
    expect(await t.run('channel', 'create')).toBe(1)
    expect(t.apiCalls.find((c) => c.fn === 'createPrivateChannel')).toBeUndefined()
  })
})

describe('channel membership and pausing', () => {
  function ready(members: Member[] = []) {
    const t = setup({ env: { CLAUDE_DISCORD_SESSION: 'alpha--fix' }, members })
    t.reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
    t.reg.put(project('alpha', { channelId: 'CH1', members: ['U1'] }))
    t.reg.put(project('alpha--fix', { kind: 'thread', parent: 'alpha', channelId: 'CH1', threadId: 'T1' }))
    t.reg.put(project('beta'))
    return t
  }

  test('invite from a thread session adds to the project', async () => {
    const t = ready([{ id: 'U2', username: 'cem', displayName: 'Cem' }])
    expect(await t.run('channel', 'invite', 'cem')).toBe(0)
    expect(t.apiCalls.find((c) => c.fn === 'addMember')!.args).toEqual(['CH1', 'U2'])
    expect(t.reg.get('alpha')!.members).toEqual(['U1', 'U2'])
  })

  test('invite of a non-member prints an invite link', async () => {
    const t = ready()
    expect(await t.run('channel', 'invite', 'dan')).toBe(0)
    expect(t.lines.join('\n')).toContain('https://discord.gg/inv')
    expect(t.reg.get('alpha')!.members).toEqual(['U1'])
  })

  test('remove', async () => {
    const t = ready([{ id: 'U1', username: 'ana', displayName: 'Ana' }])
    expect(await t.run('channel', 'remove', 'ana')).toBe(0)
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

describe('set, list, attach, stop', () => {
  test('set updates the record and restarts', async () => {
    const t = setup({ env: { CLAUDE_DISCORD_SESSION: 'alpha' } })
    t.reg.put(project('alpha', { model: 'opus' }))
    expect(await t.run('set', 'mode', 'plan')).toBe(0)
    expect(await t.run('set', 'effort', 'max')).toBe(0)
    expect(await t.run('set', 'model', 'default')).toBe(0)
    const r = t.reg.get('alpha')!
    expect(r.permissionMode).toBe('plan')
    expect(r.effort).toBe('max')
    expect(r.model).toBeUndefined()
    expect(t.sessionCalls.map((c) => c.fn)).toEqual(['restart', 'restart', 'restart'])
  })

  test('set mode bypass is refused and nothing restarts', async () => {
    const t = setup({ env: { CLAUDE_DISCORD_SESSION: 'alpha' } })
    t.reg.put(project('alpha'))
    expect(await t.run('set', 'mode', 'bypass')).toBe(1)
    expect(t.reg.get('alpha')!.permissionMode).toBe('auto')
    expect(t.sessionCalls).toEqual([])
  })

  test('list', async () => {
    const t = setup()
    t.reg.put(project('alpha', { channelId: 'CH1' }))
    expect(await t.run('list')).toBe(0)
    expect(t.lines[0]).toContain('NAME')
    expect(t.lines[1]).toContain('alpha')
    expect(t.lines[1]).toContain('CH1')
  })

  test('attach and stop', async () => {
    const t = setup()
    t.reg.put(project('alpha'))
    expect(await t.run('attach', 'alpha')).toBe(0)
    expect(await t.run('stop', 'alpha')).toBe(0)
    expect(await t.run('stop', 'nope')).toBe(1)
    expect(t.sessionCalls).toEqual([
      { fn: 'start', args: ['alpha', { attach: true }] },
      { fn: 'stop', args: ['alpha'] },
    ])
  })

  test('unknown command fails with one line', async () => {
    const t = setup()
    expect(await t.run('frobnicate')).toBe(1)
    expect(t.lines.length).toBe(1)
  })
})
