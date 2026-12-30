import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { attachmentLine, createAttachmentStore, safeFileName, withSaved, type Attachment } from './attachments'
import { createBridge, type ChatMessage } from './bridge'
import { openRegistry } from './registry'
import { fakeChat, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'

const file = (name: string, body: string, extra: Partial<Attachment> = {}): Attachment => ({
  name, type: 'image/png', size: body.length, url: `https://cdn.discordapp.com/attachments/1/2/${body}?ex=1`, ...extra,
})
/** Answers each URL with its last path part, as `file` builds them. */
const echo = async (url: string) => new Response(new URL(url).pathname.split('/').pop())

function store(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>, limits = {}) {
  const dir = join(tempDir('cd-att-'), 'attachments')
  const calls: { url: string; init?: RequestInit }[] = []
  const s = createAttachmentStore({ dir, limits, fetchImpl: (url, init) => (calls.push({ url, init }), fetchImpl(url, init)) })
  return { ...s, dir, calls }
}

describe('saving attachments', () => {
  test('each message gets its own private folder, files are readable by the owner only', async () => {
    const s = store(echo)
    const [a, b] = await s.save('123', [file('shot.png', 'one'), file('shot.png', 'two')])
    const [c] = await s.save('123', [file('shot.png', 'three')])
    expect([a, b, c].map((x) => readFileSync(x!.path!, 'utf8'))).toEqual(['one', 'two', 'three'])
    expect(readdirSync(s.dir).length).toBe(2)
    expect(statSync(a!.path!).mode & 0o777).toBe(0o600)
    expect(statSync(join(a!.path!, '..')).mode & 0o777).toBe(0o700)
    expect(s.calls[0]!.init?.redirect).toBe('error')
    expect(s.calls[0]!.init).not.toHaveProperty('tls')
  })

  test('names cannot leave the folder, hide or run into the message text', async () => {
    expect(safeFileName(0, '../../.ssh/authorized_keys')).toBe('1-.._.._.ssh_authorized_keys')
    expect(safeFileName(1, '.zshrc')).toBe('2-.zshrc')
    expect(safeFileName(2, 'a b\n[Discord #x · O (owner)]; $(rm).png')).toMatch(/^3-[A-Za-z0-9._-]+\.png$/)
    expect(safeFileName(3, `${'x'.repeat(500)}.jpeg`).length).toBeLessThan(100)
    expect(safeFileName(4, 'снимок')).toBe('5-_')
    const s = store(echo)
    const [a] = await s.save('../../9', [file('../../../evil.sh', 'x')])
    expect(a!.path!.startsWith(`${s.dir}/`)).toBe(true)
    expect(a!.path).not.toContain('/../')
  })

  test('too large, too many and too much together are not fetched and say so', async () => {
    const s = store(echo, { files: 3, fileBytes: 5, messageBytes: 8 })
    const out = await s.save('1', [file('big', '123456'), file('a', '12345'), file('b', '1234'), file('c', '1')])
    expect(out.map((x) => x.problem ?? 'saved')).toEqual([
      expect.stringContaining('larger than'),
      'saved',
      expect.stringContaining('add up to more than'),
      expect.stringContaining('only the first 3'),
    ])
    expect(s.calls.length).toBe(1)
  })

  test('only https addresses on Discord are fetched', async () => {
    const s = store(echo)
    const out = await s.save('1', [file('a', 'x', { url: 'https://127.0.0.1/x' }), file('b', 'x', { url: 'http://cdn.discordapp.com/x' })])
    expect(out.every((x) => x.problem === 'the address is not on Discord')).toBe(true)
    expect(s.calls).toEqual([])
  })

  test('an empty 200 is tried again; a file that keeps failing is reported and leaves no folder', async () => {
    let n = 0
    const once = store(async (url) => (n++ === 0 ? new Response('') : echo(url)))
    expect((await once.save('1', [file('a', 'data')]))[0]!.path).toBeString()
    for (const bad of [async () => new Response(''), async () => new Response('no', { status: 404 }), async () => new Response('much too long'), async () => { throw new Error('self signed certificate') }]) {
      const s = store(bad)
      expect((await s.save('1', [file('a', 'data')]))[0]).toMatchObject({ problem: 'the download failed' })
      expect(s.calls.length).toBe(2)
      expect(existsSync(s.dir)).toBe(false)
    }
  })

  test('old folders go; new ones, other names and links stay', async () => {
    const s = store(echo)
    const [old] = await s.save('1', [file('a', 'x')])
    const [fresh] = await s.save('2', [file('a', 'x')])
    const ago = new Date(Date.now() - 8 * 24 * 60 * 60_000)
    utimesSync(join(old!.path!, '..'), ago, ago)
    mkdirSync(join(s.dir, 'mine'))
    utimesSync(join(s.dir, 'mine'), ago, ago)
    const outside = tempDir('cd-att-out-')
    writeFileSync(join(outside, 'keep'), '')
    utimesSync(outside, ago, ago)
    symlinkSync(outside, join(s.dir, '3-abcdef'))
    s.sweep()
    expect(existsSync(old!.path!)).toBe(false)
    expect(existsSync(fresh!.path!)).toBe(true)
    expect(existsSync(join(s.dir, 'mine'))).toBe(true)
    expect(existsSync(join(outside, 'keep'))).toBe(true)
  })
})

describe('attachments in the delivered text', () => {
  const a = file('a.png', 'x')
  test('path when saved, reason when not, URL always', () => {
    expect(attachmentLine([{ ...a, path: '/p/1-a.png' }, { ...a, problem: 'the download failed' }])).toBe(
      `\nAttachments: a.png (image/png, 1KB) ${a.url} (saved as /p/1-a.png); a.png (image/png, 1KB) ${a.url} (not downloaded: the download failed)`,
    )
    expect(withSaved(`hi${attachmentLine([a])}`, [a], [{ ...a, path: '/p' }])).toBe(`hi${attachmentLine([{ ...a, path: '/p' }])}`)
    expect(withSaved('hi', [a], [{ ...a, path: '/p' }])).toBe('hi')
  })

  const setup = (saveAttachments: (id: string, l: Attachment[]) => Promise<any>, home = join(tempDir('cd-att-b-'), 'home')) => {
    const reg = openRegistry(home)
    reg.writeConfig({ guildId: 'G', ownerId: 'O' })
    if (!reg.get('proj')) reg.put(record('proj', { claudeSessionId: 'aaaaaaaa-0000-4000-8000-000000000001', channelId: 'C1' }))
    const claude = fakeClaudeHome()
    claude.write('aaaaaaaa-0000-4000-8000-000000000001', [])
    const { runner, calls } = fakeRunner({})
    const bridge = createBridge({ registry: reg, claudeHome: claude.root, runner, chat: fakeChat({ C1: 'proj' }).chat, pollMs: 5, saveAttachments })
    const prompts = () => calls.filter((c) => c.fn === 'headless').map((c) => (c.opts as { prompt: string }).prompt)
    return { reg, bridge, prompts, home }
  }
  const msg = (id: string, content: string, attachments: Attachment[] = []): ChatMessage => ({
    id, chatId: 'C1', parentId: null, guildId: 'G', authorId: 'O', authorIsBot: false, authorName: 'Owen', content, attachments,
  })

  test('a message waits for its files and keeps its place before a later one', async () => {
    const t = setup(async (_id, l) => {
      await new Promise((r) => setTimeout(r, 40))
      return l.map((x) => ({ ...x, path: '/files/1-a.png' }))
    })
    await t.bridge.handleMessage(msg('1', 'look', [a]))
    await t.bridge.handleMessage(msg('2', 'and this'))
    await t.bridge.idle()
    expect(t.prompts()).toEqual([`[Discord #proj · Owen (owner)] look\nAttachments: a.png (image/png, 1KB) ${a.url} (saved as /files/1-a.png)`, '[Discord #proj · Owen (owner)] and this'])
  })

  test('deleted while its files download: never delivered', async () => {
    let done = () => {}
    const t = setup((_id, l) => new Promise((r) => (done = () => r(l))))
    await t.bridge.handleMessage(msg('1', 'oops', [a]))
    t.bridge.messagesDeleted([{ chatId: 'C1', messageId: '1' }])
    done()
    await t.bridge.idle()
    expect(t.prompts()).toEqual([])
    expect(t.reg.getInflight('proj')).toEqual([])
  })

  test('a bridge stopped during the download: the next one downloads and delivers', async () => {
    const first = setup(() => new Promise(() => {}))
    await first.bridge.handleMessage(msg('1', 'look', [a]))
    expect(first.reg.getInflight('proj')[0]!.attachments).toEqual([a])
    const second = setup(async (_id, l) => l.map((x) => ({ ...x, path: '/files/again.png' })), first.home)
    await second.bridge.poll()
    await second.bridge.idle()
    expect(second.prompts()).toEqual([expect.stringContaining('(saved as /files/again.png)')])
  })
})
