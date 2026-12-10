import { beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'path'
import { createBridge, formatInbound, WAITING_NOTICE, type ChatMessage } from './bridge'
import { openRegistry, type Registry } from './registry'
import { entry, fakeChat, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'
import { CUT_OFF_CONFIRMATION, NOT_OWNER } from './control'

const GUILD = 'G'
const OWNER = 'OWNER'
const SID = 'aaaaaaaa-0000-4000-8000-000000000001'
const TSID = 'aaaaaaaa-0000-4000-8000-000000000002'

let reg: Registry
let home: ReturnType<typeof fakeClaudeHome>

beforeEach(() => {
  reg = openRegistry(join(tempDir('cd-bridge-'), 'home'))
  reg.writeConfig({ guildId: GUILD, ownerId: OWNER })
  reg.put(record('proj', { claudeSessionId: SID, channelId: 'C1', members: ['M1'] }))
  reg.put(record('proj--fix', { kind: 'thread', parent: 'proj', claudeSessionId: TSID, channelId: 'C1', threadId: 'T1' }))
  home = fakeClaudeHome()
  home.write(SID, [entry.prompt('earlier'), entry.reply('earlier reply')])
  home.write(TSID, [])
})

const msg = (m: Partial<ChatMessage>): ChatMessage => ({
  id: 'm1',
  chatId: 'C1',
  parentId: null,
  guildId: GUILD,
  authorId: OWNER,
  authorIsBot: false,
  authorName: 'Alara',
  content: 'hello',
  attachments: [],
  ...m,
})

function setup(opts: { live?: boolean; status?: string; kind?: string; entrypoint?: string; confirm?: boolean } = {}) {
  const { chat, posted } = fakeChat({ C1: 'proj', T1: 'fix' })
  const headlessOrder: string[] = []
  const { runner, calls } = fakeRunner({
    headless: async (o) => {
      headlessOrder.push(o.prompt)
      await new Promise((r) => setTimeout(r, 20))
    },
  })
  const injected: string[] = []
  if (opts.live) {
    home.live({
      pid: 4242,
      sessionId: SID,
      cwd: '/work/demo',
      name: 'proj',
      kind: opts.kind ?? 'interactive',
      entrypoint: opts.entrypoint ?? 'claude-desktop',
      status: opts.status ?? 'idle',
      jobId: opts.kind === 'bg' ? 'job12345' : undefined,
      messagingSocketPath: '/tmp/none.sock',
    })
  }
  const bridge = createBridge({
    registry: reg,
    claudeHome: home.root,
    runner,
    chat,
    isAlive: () => true,
    pollMs: 5,
    deliveryTimeoutMs: 200,
    inject: async (_sock, text) => {
      injected.push(text)
      const id = `msg-${injected.length}`
      if (opts.confirm !== false) home.append(SID, [entry.peer(text, id)])
      return id
    },
  })
  return { bridge, posted, calls, injected, headlessOrder }
}

describe('inbound', () => {
  test('format', () => {
    expect(formatInbound({ chatName: 'proj', authorName: 'Ana', role: 'member', content: 'hi', attachments: [] })).toBe('[Discord #proj · Ana (member)] hi')
    expect(
      formatInbound({ chatName: 'proj', authorName: 'Ana', role: 'owner', content: 'see', attachments: [{ name: 'a;b.png', type: 'image/png', size: 2048, url: 'https://cdn/x' }] }),
    ).toBe('[Discord #proj · Ana (owner)] see\nAttachments: a_b.png (image/png, 2KB) https://cdn/x')
  })

  test('live session: injected through the inbox and confirmed', async () => {
    const t = setup({ live: true })
    await t.bridge.handleMessage(msg({ authorId: 'M1', authorName: 'Ana' }))
    await t.bridge.idle()
    expect(t.injected).toEqual(['[Discord #proj · Ana (member)] hello'])
    expect(t.calls).toEqual([])
    expect(t.posted).toEqual([])
  })

  test('live session that never picks the message up: one notice', async () => {
    const t = setup({ live: true, confirm: false })
    await t.bridge.handleMessage(msg({}))
    await t.bridge.idle()
    expect(t.posted.length).toBe(1)
    expect(t.posted[0].text).toContain('did not pick up')
  })

  test('no live process: one headless turn with the record settings', async () => {
    reg.update('proj', { model: 'haiku', effort: 'low', permissionMode: 'plan' })
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'T9', parentId: 'C1' }))
    await t.bridge.idle()
    expect(t.calls).toEqual([
      {
        fn: 'headless',
        opts: { sessionId: SID, cwd: '/work/demo', model: 'haiku', effort: 'low', mode: 'plan', prompt: '[Discord #T9 · Alara (owner)] hello' },
      },
    ])
  })

  test('one delivery at a time, in order, per session', async () => {
    const t = setup()
    for (const c of ['one', 'two', 'three']) await t.bridge.handleMessage(msg({ content: c }))
    await t.bridge.idle()
    expect(t.headlessOrder.map((p) => p.split('] ')[1])).toEqual(['one', 'two', 'three'])
  })

  test('thread messages go to the thread session', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'T1', parentId: 'C1' }))
    await t.bridge.idle()
    expect((t.calls[0].opts as any).sessionId).toBe(TSID)
  })

  test('waiting session: one notice, delivery after it leaves the waiting state', async () => {
    const t = setup({ live: true, status: 'waiting' })
    const done = t.bridge.handleMessage(msg({}))
    await done
    await new Promise((r) => setTimeout(r, 60))
    expect(t.posted.map((p) => p.text)).toEqual([WAITING_NOTICE])
    expect(t.injected).toEqual([])
    home.live({ pid: 4242, sessionId: SID, cwd: '/work/demo', status: 'idle', entrypoint: 'claude-desktop', messagingSocketPath: '/tmp/none.sock' })
    await t.bridge.idle()
    expect(t.injected.length).toBe(1)
    expect(t.posted.length).toBe(1)
  })

  test('strangers, bots and other servers are ignored', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ authorId: 'STRANGER' }))
    await t.bridge.handleMessage(msg({ authorIsBot: true }))
    await t.bridge.handleMessage(msg({ guildId: 'OTHER' }))
    await t.bridge.idle()
    expect(t.calls).toEqual([])
    expect(t.posted).toEqual([])
  })
})

describe('control commands', () => {
  test('cut-off pauses the project and its threads, then nothing is delivered or posted', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ chatId: 'T1', parentId: 'C1', content: 'cut off from Claude!' }))
    expect(reg.get('proj')!.paused).toBe(true)
    expect(reg.get('proj--fix')!.paused).toBe(true)
    expect(t.posted).toEqual([{ chatId: 'T1', text: CUT_OFF_CONFIRMATION }])
    await t.bridge.handleMessage(msg({ content: 'are you there?' }))
    await t.bridge.poll()
    home.append(SID, [entry.prompt('local while paused'), entry.reply('reply while paused')])
    await t.bridge.poll()
    await t.bridge.idle()
    expect(t.calls).toEqual([])
    expect(t.posted.length).toBe(1)
  })

  test('/mode on a background session restarts it with the new settings', async () => {
    const t = setup({ live: true, kind: 'bg', entrypoint: 'cli' })
    await t.bridge.handleMessage(msg({ content: '/mode plan' }))
    expect(reg.get('proj')!.permissionMode).toBe('plan')
    expect(t.posted[0].text).toContain('Restarting')
    expect(t.calls[0].fn).toBe('restart')
    expect(t.calls[0].opts).toMatchObject({ jobId: 'job12345', sessionId: SID, mode: 'plan', name: 'proj' })
  })

  test('/model on a desktop session saves and explains', async () => {
    const t = setup({ live: true })
    await t.bridge.handleMessage(msg({ content: '!model opus' }))
    expect(reg.get('proj')!.model).toBe('opus')
    expect(t.calls).toEqual([])
    expect(t.posted[0].text).toContain('desktop app')
  })

  test('/effort with no live process applies to the next turn', async () => {
    const t = setup()
    await t.bridge.handleMessage(msg({ content: '/effort high' }))
    expect(reg.get('proj')!.effort).toBe('high')
    expect(t.posted[0].text).toContain('next message')
  })

  test('members get /status, not owner commands; bypass is refused', async () => {
    const t = setup({ live: true, kind: 'bg', entrypoint: 'cli' })
    await t.bridge.handleMessage(msg({ authorId: 'M1', content: '/status' }))
    await t.bridge.handleMessage(msg({ authorId: 'M1', content: '/model opus' }))
    await t.bridge.handleMessage(msg({ content: '/mode bypass' }))
    expect(t.posted[0].text).toContain('Session: proj')
    expect(t.posted[0].text).toContain('Running: in the background')
    expect(t.posted[1].text).toBe(NOT_OWNER)
    expect(t.posted[2].text).toContain('only available')
    expect(reg.get('proj')!.model).toBeUndefined()
    expect(t.calls).toEqual([])
  })
})

describe('outbound mirroring', () => {
  test('local prompts and turn-ending replies are posted; nothing from Discord is echoed', async () => {
    const t = setup()
    await t.bridge.poll()
    expect(t.posted).toEqual([])
    home.append(SID, [
      entry.prompt('<system-reminder>x</system-reminder>fix the header'),
      entry.reply('Looking at it now.', 'tool_use'),
      entry.reply('Header fixed.'),
      entry.peer('[Discord #proj · Ana (member)] hi', 'x'),
      entry.headless('[Discord #proj · Ana (member)] hi again'),
      entry.reply('Hi Ana.'),
    ])
    await t.bridge.poll()
    expect(t.posted).toEqual([
      { chatId: 'C1', text: '**Alara (on their computer):** fix the header' },
      { chatId: 'C1', text: 'Header fixed.' },
      { chatId: 'C1', text: 'Hi Ana.' },
    ])
  })

  test('replies follow the chat of the last Discord message; a local prompt resets to the channel', async () => {
    const t = setup()
    await t.bridge.poll()
    await t.bridge.handleMessage(msg({ chatId: 'T9', parentId: 'C1', content: 'q' }))
    await t.bridge.idle()
    home.append(SID, [entry.headless('[Discord #T9 · Alara (owner)] q'), entry.reply('answer in thread')])
    await t.bridge.poll()
    home.append(SID, [entry.prompt('local'), entry.reply('answer in channel')])
    await t.bridge.poll()
    expect(t.posted.map((p) => [p.chatId, p.text])).toEqual([
      ['T9', 'answer in thread'],
      ['C1', '**Alara (on their computer):** local'],
      ['C1', 'answer in channel'],
    ])
  })

  test('a new branch posts its own entries, never the history copied from the parent', async () => {
    const parent = [entry.prompt('earlier'), entry.reply('earlier reply')]
    home.write(SID, parent)
    home.write(TSID, parent.slice(0, 1))
    const t = setup()
    await t.bridge.poll()
    home.append(TSID, [parent[1], entry.headless('[claude-discord] You are a branch'), entry.reply('Branch ready.')])
    await t.bridge.poll()
    expect(t.posted).toEqual([{ chatId: 'T1', text: 'Branch ready.' }])
  })

  test('thread sessions post in their thread', async () => {
    const t = setup()
    await t.bridge.poll()
    home.append(TSID, [entry.reply('branch says hi')])
    await t.bridge.poll()
    expect(t.posted).toEqual([{ chatId: 'T1', text: 'branch says hi' }])
  })

  test('cursor survives a bridge restart without re-posting', async () => {
    const a = setup()
    await a.bridge.poll()
    home.append(SID, [entry.reply('first')])
    await a.bridge.poll()
    const b = setup()
    home.append(SID, [entry.reply('second')])
    await b.bridge.poll()
    expect(a.posted.map((p) => p.text)).toEqual(['first'])
    expect(b.posted.map((p) => p.text)).toEqual(['second'])
  })

  test('long replies are chunked at 2000 characters', async () => {
    const t = setup()
    await t.bridge.poll()
    const para = 'x'.repeat(1500)
    home.append(SID, [entry.reply(`${para}\n\n${para}\n\n${para}`)])
    await t.bridge.poll()
    expect(t.posted.length).toBe(3)
    expect(t.posted.every((p) => p.text.length <= 2000)).toBe(true)
  })

  test('unlinked records stop being tailed', async () => {
    const t = setup()
    await t.bridge.poll()
    reg.remove('proj')
    home.append(SID, [entry.reply('nobody hears this')])
    await t.bridge.poll()
    expect(t.posted).toEqual([])
  })
})
