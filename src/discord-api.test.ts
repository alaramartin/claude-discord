import { describe, expect, test } from 'bun:test'
import { mkdtempSync, truncateSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createDiscordApi, DiscordApiError, EmptyReplyError, MAX_FILE_BYTES, toChannelName } from './discord-api'

type Call = { url: string; method: string; headers: Record<string, string>; body: any }

function fake(responses: (Response | (() => Response))[]) {
  const calls: Call[] = []
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body instanceof FormData ? init.body : init.body ? JSON.parse(init.body as string) : undefined,
    })
    const next = responses.shift()!
    return typeof next === 'function' ? next() : next
  }) as unknown as typeof fetch
  return { calls, impl }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const empty = () => new Response(null, { status: 204 })

const BASE = 'https://discord.com/api/v10'
const MEMBER_BITS = String((1 << 10) | (1 << 11) | (1 << 16) | (1 << 15) | (1 << 6)) // before thread bits
const FULL = (BigInt(MEMBER_BITS) | (1n << 35n) | (1n << 38n)).toString()

/** Lets Discord recognise a message posted twice. */
const NONCE = { nonce: expect.stringMatching(/^[0-9a-f]{25}$/), enforce_nonce: true }

describe('requests', () => {
  test('getBotUser and auth header', async () => {
    const f = fake([json({ id: '1', username: 'bot', extra: 1 })])
    const api = createDiscordApi('tok', f.impl)
    expect(await api.getBotUser()).toEqual({ id: '1', username: 'bot' })
    expect(f.calls[0].url).toBe(`${BASE}/users/@me`)
    expect(f.calls[0].method).toBe('GET')
    expect(f.calls[0].headers.Authorization).toBe('Bot tok')
  })

  test('listGuilds', async () => {
    const f = fake([json([{ id: '9', name: 'S', owner: true }])])
    expect(await createDiscordApi('t', f.impl).listGuilds()).toEqual([{ id: '9', name: 'S' }])
    expect(f.calls[0].url).toBe(`${BASE}/users/@me/guilds`)
  })

  test('createPrivateChannel overwrites and bits', async () => {
    const f = fake([json({ id: 'c1', name: 'my-room' })])
    const api = createDiscordApi('t', f.impl)
    const out = await api.createPrivateChannel({
      guildId: 'G',
      name: 'My Room!',
      botId: 'B',
      memberIds: ['U1', 'B', 'U1', 'U2'],
      topic: 'hi',
      categoryId: 'CAT',
    })
    expect(out).toEqual({ id: 'c1', name: 'my-room' })
    const c = f.calls[0]
    expect(c.url).toBe(`${BASE}/guilds/G/channels`)
    expect(c.method).toBe('POST')
    expect(c.body.name).toBe('my-room')
    expect(c.body.type).toBe(0)
    expect(c.body.topic).toBe('hi')
    expect(c.body.parent_id).toBe('CAT')
    expect(FULL).toBe('309237746752')
    expect(c.body.permission_overwrites).toEqual([
      { id: 'G', type: 0, allow: '0', deny: '1024' },
      { id: 'B', type: 1, allow: FULL, deny: '0' },
      { id: 'U1', type: 1, allow: FULL, deny: '0' },
      { id: 'U2', type: 1, allow: FULL, deny: '0' },
    ])
  })

  test('createPrivateChannel omits optional fields', async () => {
    const f = fake([json({ id: 'c', name: 'x' })])
    await createDiscordApi('t', f.impl).createPrivateChannel({ guildId: 'G', name: 'x', botId: 'B', memberIds: [] })
    expect('topic' in f.calls[0].body).toBe(false)
    expect('parent_id' in f.calls[0].body).toBe(false)
  })

  test('addMember', async () => {
    const f = fake([empty()])
    await createDiscordApi('t', f.impl).addMember('C', 'U')
    expect(f.calls[0].url).toBe(`${BASE}/channels/C/permissions/U`)
    expect(f.calls[0].method).toBe('PUT')
    expect(f.calls[0].body).toEqual({ type: 1, allow: FULL, deny: '0' })
  })

  test('removeMember', async () => {
    const f = fake([empty()])
    await createDiscordApi('t', f.impl).removeMember('C', 'U')
    expect(f.calls[0].url).toBe(`${BASE}/channels/C/permissions/U`)
    expect(f.calls[0].method).toBe('DELETE')
    expect(f.calls[0].body).toBeUndefined()
  })

  test('deleteChannel', async () => {
    const f = fake([json({ id: 'C' })])
    await createDiscordApi('t', f.impl).deleteChannel('C')
    expect(f.calls[0].url).toBe(`${BASE}/channels/C`)
    expect(f.calls[0].method).toBe('DELETE')
  })

  test('sendMessage', async () => {
    const f = fake([json({ id: 'm1', content: 'hi' })])
    expect(await createDiscordApi('t', f.impl).sendMessage('C', 'hi')).toEqual({ id: 'm1' })
    expect(f.calls[0].url).toBe(`${BASE}/channels/C/messages`)
    expect(f.calls[0].method).toBe('POST')
    expect(f.calls[0].body).toEqual({ content: 'hi', allowed_mentions: { parse: [], users: [] }, ...NONCE })
  })

  test('sendMessage with a mention of one user and a reply', async () => {
    const f = fake([json({ id: 'm2' })])
    await createDiscordApi('t', f.impl).sendMessage('C', '<@U1> which one?', { mentionUserIds: ['U1'], replyTo: 'M0' })
    expect(f.calls[0].body).toEqual({
      ...NONCE,
      content: '<@U1> which one?',
      allowed_mentions: { parse: [], users: ['U1'] },
      message_reference: { message_id: 'M0', fail_if_not_exists: false },
    })
  })

  test('createPublicChannel lets everyone view, post and react', async () => {
    const f = fake([json({ id: 'P', name: 'feedback' })])
    await createDiscordApi('t', f.impl).createPublicChannel({ guildId: 'G', name: 'Feedback', botId: 'B' })
    const everyone = (1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 6n)
    expect(f.calls[0].body.permission_overwrites[0]).toEqual({ id: 'G', type: 0, allow: everyone.toString(), deny: '0' })
    expect(f.calls[0].body.name).toBe('feedback')
  })

  test('listMessages and reactionUsers', async () => {
    const raw = {
      id: '5',
      author: { id: 'A', username: 'ana', global_name: 'Ana' },
      content: 'hi',
      timestamp: 't',
      reactions: [{ emoji: { name: '👍', id: null }, me: false }, { emoji: { name: 'party', id: '9' }, me: true }],
      message_reference: { message_id: '4' },
    }
    const f = fake([json([raw]), json([{ id: 'OWNER' }])])
    const api = createDiscordApi('t', f.impl)
    expect(await api.listMessages('C', { before: '9', limit: 50 })).toEqual([
      { id: '5', authorId: 'A', authorName: 'Ana', authorIsBot: false, content: 'hi', timestamp: 't', reactions: [{ emoji: '👍', me: false }, { emoji: 'party:9', me: true }], replyTo: '4' },
    ])
    expect(f.calls[0].url).toBe(`${BASE}/channels/C/messages?limit=50&before=9`)
    expect(await api.reactionUsers('C', '5', '👍')).toEqual(['OWNER'])
    expect(f.calls[1].url).toBe(`${BASE}/channels/C/messages/5/reactions/${encodeURIComponent('👍')}?limit=100`)
  })

  test('sendMessage 50013 names Send Messages', async () => {
    const f = fake([json({ code: 50013, message: 'no' }, 403)])
    const e = await createDiscordApi('t', f.impl).sendMessage('C', 'hi').catch((x) => x)
    expect(e.hint).toContain('Send Messages')
  })

  test('createThread standalone and from a message', async () => {
    const f = fake([json({ id: 'T1', name: 'fix' }), json({ id: 'M1', name: 'fix' })])
    const api = createDiscordApi('t', f.impl)
    expect(await api.createThread('C', ' fix ')).toEqual({ id: 'T1', name: 'fix' })
    expect(f.calls[0].url).toBe(`${BASE}/channels/C/threads`)
    expect(f.calls[0].body).toEqual({ name: 'fix', type: 11, auto_archive_duration: 10080 })
    await api.createThread('C', 'fix', 'M1')
    expect(f.calls[1].url).toBe(`${BASE}/channels/C/messages/M1/threads`)
    expect(f.calls[1].body).toEqual({ name: 'fix', auto_archive_duration: 10080 })
  })

  test('thread members', async () => {
    const f = fake([empty(), empty()])
    const api = createDiscordApi('t', f.impl)
    await api.addThreadMember('T', 'U')
    await api.removeThreadMember('T', 'U')
    expect(f.calls.map((c) => [c.method, c.url])).toEqual([
      ['PUT', `${BASE}/channels/T/thread-members/U`],
      ['DELETE', `${BASE}/channels/T/thread-members/U`],
    ])
  })

  test('getChannelName', async () => {
    const f = fake([json({ id: 'C', name: 'site' })])
    expect(await createDiscordApi('t', f.impl).getChannelName('C')).toBe('site')
    expect(f.calls[0].url).toBe(`${BASE}/channels/C`)
  })

  test('getUserName prefers the global name', async () => {
    const f = fake([json({ id: '1', username: 'al', global_name: 'Owen' }), json({ id: '2', username: 'bo', global_name: null })])
    const api = createDiscordApi('t', f.impl)
    expect(await api.getUserName('1')).toBe('Owen')
    expect(await api.getUserName('2')).toBe('bo')
    expect(f.calls[0].url).toBe(`${BASE}/users/1`)
  })

  test('createInvite defaults and overrides', async () => {
    const f = fake([json({ code: 'abc' }), json({ code: 'def' })])
    const api = createDiscordApi('t', f.impl)
    expect(await api.createInvite('C')).toEqual({ code: 'abc', url: 'https://discord.gg/abc' })
    expect(f.calls[0].url).toBe(`${BASE}/channels/C/invites`)
    expect(f.calls[0].method).toBe('POST')
    expect(f.calls[0].body).toEqual({ max_age: 604800, max_uses: 1, unique: true, temporary: false })
    await api.createInvite('C', { maxUses: 5, maxAgeSeconds: 3600 })
    expect(f.calls[1].body.max_uses).toBe(5)
    expect(f.calls[1].body.max_age).toBe(3600)
  })
})

describe('findMember', () => {
  const m = (username: string, id: string, extra: object = {}) => ({ user: { id, username, global_name: null }, ...extra })

  test('exact match, strips @, case-insensitive, prefers nick for displayName', async () => {
    const f = fake([json([m('owenbot', '1'), m('owen', '2', { nick: 'Al' })])])
    const r = await createDiscordApi('t', f.impl).findMember('G', '@Owen')
    expect(r).toEqual({ id: '2', username: 'owen', displayName: 'Al' })
    expect(f.calls[0].url).toBe(`${BASE}/guilds/G/members/search?query=owen&limit=100`)
  })

  test('displayName falls back to global_name then username', async () => {
    const f = fake([
      json([{ user: { id: '1', username: 'a', global_name: 'Aaa' } }]),
      json([m('b', '2')]),
    ])
    const api = createDiscordApi('t', f.impl)
    expect((await api.findMember('G', 'a'))!.displayName).toBe('Aaa')
    expect((await api.findMember('G', 'b'))!.displayName).toBe('b')
  })

  test('no exact match returns null', async () => {
    const f = fake([json([m('owenbot', '1')])])
    expect(await createDiscordApi('t', f.impl).findMember('G', 'owen')).toBeNull()
  })

  test('empty handle returns null without a request', async () => {
    const f = fake([])
    expect(await createDiscordApi('t', f.impl).findMember('G', ' @ ')).toBeNull()
    expect(f.calls.length).toBe(0)
  })
})

describe('toChannelName', () => {
  test('basics', () => {
    expect(toChannelName('Hello World')).toBe('hello-world')
    expect(toChannelName('  a   b  ')).toBe('a-b')
    expect(toChannelName('fix: bug #12 (urgent)!')).toBe('fix-bug-12-urgent')
    expect(toChannelName('snake_case-ok')).toBe('snake_case-ok')
    expect(toChannelName('--x--')).toBe('x')
  })
  test('never empty', () => {
    expect(toChannelName('')).toBe('channel')
    expect(toChannelName('!!!')).toBe('channel')
  })
  test('max 100 chars', () => {
    const n = toChannelName('a'.repeat(150))
    expect(n.length).toBe(100)
    expect(toChannelName('a'.repeat(99) + ' b').endsWith('-')).toBe(false)
  })
  test('keeps unicode letters', () => {
    expect(toChannelName('Çalışma Odası')).toBe('çalışma-odası')
  })
})

describe('retry and errors', () => {
  test('retries on 429 then succeeds', async () => {
    const f = fake([json({ retry_after: 0 }, 429), json({ retry_after: 0 }, 429), json({ id: '1', username: 'b' })])
    const r = await createDiscordApi('t', f.impl).getBotUser()
    expect(r.id).toBe('1')
    expect(f.calls.length).toBe(3)
  })

  test('waits retry_after seconds', async () => {
    const f = fake([json({ retry_after: 0.05 }, 429), json({ id: '1', username: 'b' })])
    const t = Date.now()
    await createDiscordApi('t', f.impl).getBotUser()
    expect(Date.now() - t).toBeGreaterThanOrEqual(45)
  })

  test('gives up after 3 retries', async () => {
    const f = fake([1, 2, 3, 4].map(() => () => json({ retry_after: 0, message: 'slow down' }, 429)))
    const err = await createDiscordApi('t', f.impl).getBotUser().catch((e) => e)
    expect(err).toBeInstanceOf(DiscordApiError)
    expect(err.status).toBe(429)
    expect(f.calls.length).toBe(4)
  })

  async function fail(status: number, code: number | undefined, run: (api: ReturnType<typeof createDiscordApi>) => Promise<unknown>) {
    const f = fake([json({ code, message: 'boom' }, status)])
    return (await run(createDiscordApi('SECRET', f.impl)).catch((e) => e)) as DiscordApiError
  }

  test('50013 names the permission per call', async () => {
    const a = await fail(403, 50013, (api) => api.createPrivateChannel({ guildId: 'G', name: 'x', botId: 'B', memberIds: [] }))
    expect(a.status).toBe(403)
    expect(a.code).toBe(50013)
    expect(a.message).toContain('boom')
    expect(a.hint).toContain('Manage Channels')
    const b = await fail(403, 50013, (api) => api.addMember('C', 'U'))
    expect(b.hint).toContain('Manage Roles')
    const c = await fail(403, 50013, (api) => api.createInvite('C'))
    expect(c.hint).toContain('Create Invite')
    const d = await fail(403, 50013, (api) => api.deleteChannel('C'))
    expect(d.hint).toContain('Manage Channels')
  })

  test('other hints', async () => {
    expect((await fail(403, 50001, (api) => api.deleteChannel('C'))).hint).toContain('Missing Access')
    expect((await fail(404, 10003, (api) => api.deleteChannel('C'))).hint).toContain('Unknown Channel')
    expect((await fail(404, 10004, (api) => api.findMember('G', 'a'))).hint).toContain('Unknown Guild')
    const e = await fail(401, undefined, (api) => api.getBotUser())
    expect(e.hint).toContain('token')
    expect((await fail(500, 0, (api) => api.getBotUser())).hint).toBeUndefined()
  })

  test('token never appears in errors', async () => {
    const e = await fail(403, 50013, (api) => api.deleteChannel('C'))
    expect(JSON.stringify([e.message, e.hint, e.stack])).not.toContain('SECRET')
  })

  test('non-JSON error body still throws DiscordApiError', async () => {
    const f = fake([new Response('<html>', { status: 502, statusText: 'Bad Gateway' })])
    const e = await createDiscordApi('t', f.impl).getBotUser().catch((x) => x)
    expect(e).toBeInstanceOf(DiscordApiError)
    expect(e.status).toBe(502)
  })
})

describe('sendFiles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cd-files-'))
  const file = (name: string, bytes: number | string) => {
    const p = join(dir, name)
    if (typeof bytes === 'string') writeFileSync(p, bytes)
    else {
      writeFileSync(p, '')
      truncateSync(p, bytes)
    }
    return p
  }

  test('multipart body: payload_json with attachments and files[n] parts', async () => {
    const f = fake([json({ id: 'M1' })])
    const a = file('shot.png', 'PNGDATA')
    const b = file('notes.txt', 'hello')
    const out = await createDiscordApi('t', f.impl).sendFiles('C', [{ path: a }, { path: b, name: 'renamed.txt' }], 'look @everyone')
    expect(out).toEqual({ id: 'M1', attachments: [{ name: 'shot.png', size: 7 }, { name: 'renamed.txt', size: 5 }] })
    const c = f.calls[0]
    expect(c.url).toBe(`${BASE}/channels/C/messages`)
    expect(c.method).toBe('POST')
    expect(c.headers['Content-Type']).toBeUndefined()
    const form = c.body as FormData
    expect(JSON.parse(form.get('payload_json') as string)).toEqual({
      ...NONCE,
      allowed_mentions: { parse: [] },
      attachments: [
        { id: 0, filename: 'shot.png' },
        { id: 1, filename: 'renamed.txt' },
      ],
      content: 'look @everyone',
    })
    const f0 = form.get('files[0]') as File
    expect(f0.name).toBe('shot.png')
    expect(await f0.text()).toBe('PNGDATA')
    expect(((form.get('files[1]') as File).name)).toBe('renamed.txt')
  })

  test('no text means no content field; a 429 is retried with a fresh body', async () => {
    const f = fake([json({ retry_after: 0 }, 429), json({ id: 'M2' })])
    await createDiscordApi('t', f.impl).sendFiles('C', [{ path: file('a.txt', 'x') }])
    expect(f.calls.length).toBe(2)
    expect(f.calls[0].body).not.toBe(f.calls[1].body)
    expect('content' in JSON.parse((f.calls[1].body as FormData).get('payload_json') as string)).toBe(false)
  })

  test('limits are checked before uploading', async () => {
    const f = fake([])
    const api = createDiscordApi('t', f.impl)
    const small = file('s.txt', 'x')
    await expect(api.sendFiles('C', Array(11).fill({ path: small }))).rejects.toThrow('at most 10 files')
    await expect(api.sendFiles('C', [{ path: file('big.bin', MAX_FILE_BYTES + 1) }])).rejects.toThrow('at most 20 MiB per file')
    const half = file('half.bin', 13 * 1024 * 1024)
    await expect(api.sendFiles('C', [{ path: half }, { path: half }])).rejects.toThrow('at most 25 MiB')
    await expect(api.sendFiles('C', [])).rejects.toThrow('no files')
    expect(f.calls.length).toBe(0)
  })

  test('errors name the Attach Files permission', async () => {
    const f = fake([json({ code: 50013, message: 'no' }, 403)])
    const e = await createDiscordApi('t', f.impl).sendFiles('C', [{ path: file('p.txt', 'x') }]).catch((x) => x)
    expect(e).toBeInstanceOf(DiscordApiError)
    expect(e.hint).toContain('Attach Files')
  })
})

describe('success with an empty reply', () => {
  const blank = () => new Response('', { status: 200 })
  const idAt = (ms: number) => String((BigInt(ms) - 1420070400000n) << 22n)
  const methods = (f: ReturnType<typeof fake>) => f.calls.map((c) => c.method)

  test('a read is sent again, also when the reply was cut off, and gives up with a clear error', async () => {
    const f = fake([blank, () => new Response('{"id":"1","us'), json({ id: '1', username: 'bot' })])
    expect(await createDiscordApi('t', f.impl).getBotUser()).toEqual({ id: '1', username: 'bot' })
    const g = fake([blank, blank, blank, blank])
    const err = await createDiscordApi('t', g.impl).listMessages('C', { limit: 5 }).catch((e) => e)
    expect(err).toBeInstanceOf(EmptyReplyError)
    expect(err.message).toBe('Discord answered 200 to GET /channels/C/messages with an empty reply')
    expect(g.calls.length).toBe(4)
  })

  test('a message is posted again under the same nonce, so Discord keeps one', async () => {
    const f = fake([blank, json({ id: 'm1' })])
    expect(await createDiscordApi('t', f.impl).sendMessage('C', 'hi')).toEqual({ id: 'm1' })
    expect(f.calls[1]!.body).toEqual(f.calls[0]!.body)
  })

  test('changes that need nothing from the reply count as made, once', async () => {
    const f = fake([blank, blank])
    const api = createDiscordApi('t', f.impl)
    await api.editMessage('C', 'M', 'x')
    await api.deleteChannel('C')
    expect(methods(f)).toEqual(['PATCH', 'DELETE'])
    const g = fake([json({}), blank])
    expect(await createDiscordApi('t', g.impl).renameThread('T', 'new', { closed: false })).toEqual({ ok: true, name: 'new' })
  })

  test('createThread finds the thread it made and never asks for another', async () => {
    const mine = { name: 'fix', parent_id: 'C', owner_id: 'B' }
    const fresh = idAt(Date.now())
    const threads = [
      { ...mine, id: idAt(Date.now() - 3_600_000) },
      { ...mine, id: fresh },
      { ...mine, id: idAt(Date.now() + 1), parent_id: 'OTHER' },
      { ...mine, id: idAt(Date.now() + 1), owner_id: 'U' },
      { ...mine, id: idAt(Date.now() + 1), name: 'fixed' },
    ]
    const f = fake([blank, json({ guild_id: 'G' }), json({ id: 'B', username: 'bot' }), json({ threads })])
    expect(await createDiscordApi('t', f.impl).createThread('C', 'fix')).toEqual({ id: fresh, name: 'fix' })
    expect(methods(f)).toEqual(['POST', 'GET', 'GET', 'GET'])
  })

  test('createThread that cannot find it says the thread may exist', async () => {
    const f = fake([blank, json({ guild_id: 'G' }), json({ id: 'B', username: 'bot' }), json({ threads: [] })])
    const err = await createDiscordApi('t', f.impl).createThread('C', 'fix').catch((e) => e)
    expect(err).toBeInstanceOf(EmptyReplyError)
    expect(err.message).toContain('the new thread "fix" could not be found')
    expect(err.hint).toContain('delete it before trying again')
    expect(methods(f).filter((m) => m === 'POST').length).toBe(1)
  })

  test('a thread started from a message has the id of that message', async () => {
    const f = fake([blank])
    expect(await createDiscordApi('t', f.impl).createThread('C', 'fix', 'M9')).toEqual({ id: 'M9', name: 'fix' })
    expect(f.calls.length).toBe(1)
  })

  test('createPrivateChannel finds the channel it made', async () => {
    const id = idAt(Date.now())
    const f = fake([blank, json([{ id: idAt(Date.now() + 1), type: 0, name: 'room', permission_overwrites: [] }, { id, type: 0, name: 'room', permission_overwrites: [{ id: 'B' }] }])])
    expect(await createDiscordApi('t', f.impl).createPrivateChannel({ guildId: 'G', name: 'Room', botId: 'B', memberIds: [] })).toEqual({ id, name: 'room' })
    expect(methods(f)).toEqual(['POST', 'GET'])
  })
})
