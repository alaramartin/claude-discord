import { beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { checkSendable, sendToSession, type PathRules } from './send'
import { openRegistry, type Registry } from './registry'
import { classify } from './transcript'
import { fakeApi, record, tempDir } from './testing'

let root: string
let rules: PathRules
let reg: Registry
beforeEach(() => {
  root = tempDir('cd-send-')
  for (const d of ['home', 'project', 'tmp', 'elsewhere']) mkdirSync(join(root, d))
  writeFileSync(join(root, 'home', '.env'), 'DISCORD_BOT_TOKEN=SECRET\n')
  writeFileSync(join(root, 'project', 'shot.png'), 'png')
  writeFileSync(join(root, 'tmp', 'grab.png'), 'png')
  writeFileSync(join(root, 'elsewhere', 'doc.pdf'), 'pdf')
  rules = { home: join(root, 'home'), cwd: join(root, 'project'), temp: [join(root, 'tmp')], outsideProject: false }
  reg = openRegistry(join(root, 'home'))
  reg.put(record('proj', { cwd: join(root, 'project'), channelId: 'CH1' }))
  reg.put(record('proj--fix', { kind: 'thread', parent: 'proj', cwd: join(root, 'project'), channelId: 'CH1', threadId: 'TH1' }))
})

describe('path rules', () => {
  test('files in the session folder and temp folders are allowed; relative paths resolve against the base', () => {
    expect(checkSendable(join(root, 'project', 'shot.png'), rules)).toEndWith('/project/shot.png')
    expect(checkSendable('shot.png', rules)).toEndWith('/project/shot.png')
    expect(checkSendable(join(root, 'tmp', 'grab.png'), rules)).toEndWith('/tmp/grab.png')
  })

  test('anything else needs --outside-project, and the error says so', () => {
    expect(() => checkSendable(join(root, 'elsewhere', 'doc.pdf'), rules)).toThrow('Add --outside-project')
    expect(checkSendable(join(root, 'elsewhere', 'doc.pdf'), { ...rules, outsideProject: true })).toEndWith('/elsewhere/doc.pdf')
  })

  test("the tool's home is always refused, even with --outside-project or through a symlink", () => {
    const all = { ...rules, outsideProject: true }
    expect(() => checkSendable(join(root, 'home', '.env'), all)).toThrow('bot token')
    symlinkSync(join(root, 'home', '.env'), join(root, 'project', 'innocent.png'))
    expect(() => checkSendable(join(root, 'project', 'innocent.png'), rules)).toThrow('bot token')
    expect(() => checkSendable(join(root, 'project', 'innocent.png'), all)).toThrow('bot token')
    symlinkSync(join(root, 'home'), join(root, 'tmp', 'dir'))
    expect(() => checkSendable(join(root, 'tmp', 'dir', '.env'), all)).toThrow('bot token')
  })

  test('a symlink in the project pointing outside it counts as outside', () => {
    symlinkSync(join(root, 'elsewhere', 'doc.pdf'), join(root, 'project', 'link.pdf'))
    expect(() => checkSendable(join(root, 'project', 'link.pdf'), rules)).toThrow('outside the session')
  })

  test('missing files and folders are refused', () => {
    expect(() => checkSendable('nope.png', rules)).toThrow('no such file')
    expect(() => checkSendable(join(root, 'project'), rules)).toThrow('not a file')
  })
})

describe('sendToSession', () => {
  test('a project posts to its channel, a thread session to its thread', async () => {
    const { api, calls } = fakeApi()
    const a = await sendToSession({ registry: reg, api, record: reg.get('proj')!, files: ['shot.png'], text: 'here', temp: [] })
    expect(a.chatId).toBe('CH1')
    const b = await sendToSession({ registry: reg, api, record: reg.get('proj--fix')!, files: ['shot.png'], temp: [] })
    expect(b.chatId).toBe('TH1')
    const sends = calls.filter((c) => c.fn === 'sendFiles')
    expect(sends[0].args[0]).toBe('CH1')
    expect((sends[0].args[1] as any)[0].name).toBe('shot.png')
    expect(sends[0].args[2]).toBe('here')
    expect(sends[1].args[0]).toBe('TH1')
  })

  test('refused when paused (directly or through the project) or without a channel', async () => {
    const { api, calls } = fakeApi()
    reg.update('proj', { paused: true })
    await expect(sendToSession({ registry: reg, api, record: reg.get('proj')!, files: ['shot.png'], temp: [] })).rejects.toThrow('cut off')
    await expect(sendToSession({ registry: reg, api, record: reg.get('proj--fix')!, files: ['shot.png'], temp: [] })).rejects.toThrow('cut off')
    reg.put(record('bare', { cwd: join(root, 'project') }))
    await expect(sendToSession({ registry: reg, api, record: reg.get('bare')!, files: ['shot.png'], temp: [] })).rejects.toThrow('no Discord channel')
    expect(calls.filter((c) => c.fn === 'sendFiles')).toEqual([])
  })

  test('nothing is uploaded when one path is refused, or the text is too long', async () => {
    const { api, calls } = fakeApi()
    const rec = reg.get('proj')!
    await expect(sendToSession({ registry: reg, api, record: rec, files: ['shot.png', join(root, 'elsewhere', 'doc.pdf')], temp: [] })).rejects.toThrow('--outside-project')
    await expect(sendToSession({ registry: reg, api, record: rec, files: ['shot.png'], text: 'x'.repeat(2001), temp: [] })).rejects.toThrow('2000')
    expect(calls.filter((c) => c.fn === 'sendFiles')).toEqual([])
  })
})

test('the transcript of a send call has nothing the tailer would post', () => {
  const toolUse = {
    type: 'assistant', uuid: 'a1', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'claude-discord send shot.png --text "the header"' } }], stop_reason: 'tool_use' },
  }
  const result = { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: "Posted to proj's channel CH1 (message M1): shot.png (1 KB)" }] } }
  expect(classify(toolUse)).toBeNull()
  expect(classify(result)).toBeNull()
})
