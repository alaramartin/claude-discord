import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  homeDir,
  isValidName,
  loadEnvFile,
  newThreadRecord,
  openRegistry,
  setProjectPaused,
  slugify,
  threadName,
  uniqueName,
  type SessionRecord,
} from './registry'

let home: string
beforeEach(() => {
  home = join(mkdtempSync(join(tmpdir(), 'cd-reg-')), 'home')
})
afterEach(() => rmSync(join(home, '..'), { recursive: true, force: true }))

const rec = (name: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  name,
  kind: 'project',
  cwd: '/p',
  claudeSessionId: 'sid',
  members: [],
  paused: false,
  permissionMode: 'auto',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
})

describe('registry files', () => {
  test('put writes atomically with private modes and get re-reads', () => {
    const reg = openRegistry(home)
    reg.put(rec('alpha'))
    expect(statSync(home).mode & 0o777).toBe(0o700)
    expect(statSync(join(home, 'sessions')).mode & 0o777).toBe(0o700)
    expect(statSync(join(home, 'sessions', 'alpha.json')).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(home, 'sessions'))).toEqual(['alpha.json'])
    expect(reg.get('alpha')).toEqual(rec('alpha'))
  })

  test('changes written by another process are seen on the next read', () => {
    const reg = openRegistry(home)
    reg.put(rec('alpha'))
    const other = openRegistry(home)
    other.update('alpha', { paused: true, channelId: 'C1' })
    expect(reg.get('alpha')?.paused).toBe(true)
    expect(reg.list().map((r) => r.channelId)).toEqual(['C1'])
  })

  test('update with undefined clears a field', () => {
    const reg = openRegistry(home)
    reg.put(rec('alpha', { model: 'opus' }))
    const next = reg.update('alpha', { model: undefined })
    expect('model' in next).toBe(false)
    expect('model' in JSON.parse(readFileSync(join(home, 'sessions', 'alpha.json'), 'utf8'))).toBe(false)
  })

  test('update of a missing record throws', () => {
    expect(() => openRegistry(home).update('nope', {})).toThrow('no session named nope')
  })

  test('list skips junk, temp files and mismatched names', () => {
    const reg = openRegistry(home)
    reg.put(rec('alpha'))
    const dir = join(home, 'sessions')
    writeFileSync(join(dir, 'broken.json'), '{')
    writeFileSync(join(dir, 'alpha.json.123.ab.tmp'), JSON.stringify(rec('alpha')))
    writeFileSync(join(dir, 'other.json'), JSON.stringify(rec('beta')))
    expect(reg.list().map((r) => r.name)).toEqual(['alpha'])
  })

  test('cursor files and remove', () => {
    const reg = openRegistry(home)
    reg.put(rec('alpha'))
    expect(reg.getCursor('alpha')).toBeNull()
    reg.setCursor('alpha', 'u-1')
    expect(openRegistry(home).getCursor('alpha')).toBe('u-1')
    expect(statSync(join(home, 'cursors', 'alpha')).mode & 0o777).toBe(0o600)
    reg.remove('alpha')
    expect(reg.get('alpha')).toBeNull()
    expect(reg.getCursor('alpha')).toBeNull()
  })

  test('records without a Claude session id are ignored', () => {
    const dir = join(home, 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'y.json'), JSON.stringify({ name: 'y', kind: 'project', cwd: '/y' }))
    expect(openRegistry(home).list()).toEqual([])
  })

  test('list normalizes missing fields', () => {
    const dir = join(home, 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'x.json'), JSON.stringify({ name: 'x', kind: 'project', cwd: '/x', claudeSessionId: 's' }))
    const [r] = openRegistry(home).list()
    expect(r.members).toEqual([])
    expect(r.paused).toBe(false)
    expect(r.permissionMode).toBe('auto')
  })

  test('invalid names are refused', () => {
    const reg = openRegistry(home)
    expect(() => reg.put(rec('../evil'))).toThrow('invalid session name')
    expect(reg.get('../evil')).toBeNull()
    expect(isValidName('alpha--fix-2')).toBe(true)
    expect(isValidName('a---b')).toBe(false)
    expect(isValidName('Alpha')).toBe(false)
  })

  test('config round trip', () => {
    const reg = openRegistry(home)
    expect(reg.readConfig()).toBeNull()
    reg.writeConfig({ guildId: '1', ownerId: '2' })
    expect(reg.readConfig()).toEqual({ guildId: '1', ownerId: '2' })
    expect(statSync(join(home, 'config.json')).mode & 0o777).toBe(0o600)
  })

  test('loadEnvFile: file fills gaps, real env wins, file locked to 0600', () => {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, '.env'), 'DISCORD_BOT_TOKEN=abc\nOTHER=1\n', { mode: 0o644 })
    const env: Record<string, string | undefined> = { OTHER: 'real' }
    loadEnvFile(home, env)
    expect(env.DISCORD_BOT_TOKEN).toBe('abc')
    expect(env.OTHER).toBe('real')
    expect(statSync(join(home, '.env')).mode & 0o777).toBe(0o600)
  })

  test('homeDir honours CLAUDE_DISCORD_HOME', () => {
    expect(homeDir({ CLAUDE_DISCORD_HOME: '/x' })).toBe('/x')
    expect(homeDir({})).toEndWith(join('.claude', 'channels', 'claude-discord'))
  })
})

describe('names', () => {
  test('slugify', () => {
    expect(slugify('My Project')).toBe('my-project')
    expect(slugify('a--b')).toBe('a-b')
    expect(slugify('Café Ünal')).toBe('cafe-unal')
    expect(slugify('!!!')).toBe('session')
    expect(slugify('x'.repeat(80)).length).toBe(60)
  })
  test('uniqueName', () => {
    expect(uniqueName('a', [])).toBe('a')
    expect(uniqueName('a', ['a', 'a-2'])).toBe('a-3')
  })
})

describe('pure helpers', () => {
  const records = [
    rec('alpha'),
    rec('alpha--one', { kind: 'thread', parent: 'alpha' }),
    rec('alpha--two', { kind: 'thread', parent: 'alpha', paused: true }),
    rec('beta'),
  ]

  test('setProjectPaused covers the project and its threads only', () => {
    expect(setProjectPaused(records, 'alpha', true).map((r) => r.name)).toEqual(['alpha', 'alpha--one'])
    expect(setProjectPaused(records, 'alpha', true).every((r) => r.paused)).toBe(true)
    expect(setProjectPaused(records, 'alpha', false).map((r) => r.name)).toEqual(['alpha--two'])
  })

  test('newThreadRecord inherits from the parent', () => {
    const parent = rec('alpha', { cwd: '/code/alpha', channelId: 'C1', model: 'opus', effort: 'high', permissionMode: 'plan', members: ['M'] })
    const name = threadName(parent, 'Fix Login', ['alpha'])
    expect(name).toBe('alpha--fix-login')
    const t = newThreadRecord(parent, { name, threadId: 'T1', claudeSessionId: 'FORK', cwd: '/code/alpha/.claude/worktrees/fix-login' }, new Date('2026-02-02T00:00:00Z'))
    expect(t).toEqual({
      name: 'alpha--fix-login',
      kind: 'thread',
      parent: 'alpha',
      cwd: '/code/alpha/.claude/worktrees/fix-login',
      claudeSessionId: 'FORK',
      channelId: 'C1',
      threadId: 'T1',
      members: [],
      paused: false,
      model: 'opus',
      effort: 'high',
      permissionMode: 'plan',
      createdAt: '2026-02-02T00:00:00.000Z',
    })
    expect(threadName(parent, 'fix login', ['alpha--fix-login'])).toBe('alpha--fix-login-2')
  })
})
