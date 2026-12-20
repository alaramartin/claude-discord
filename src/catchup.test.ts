import { beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'path'
import { writeFileSync } from 'fs'
import { classifyBacklog, createCatchUp, expiredText, parseAnswer, PAUSED_MARK, questionMentions, questionText, SKIPPED_MARK, snowflakeAt, type BacklogItem } from './catchup'
import { openRegistry, type Registry } from './registry'
import type { ChatMessage } from './bridge'
import { fakeApi, fakeChat, record, tempDir } from './testing'

const OWNER = 'OWNER'
const G = 'G'
const MIN = 60_000

describe('pure decisions', () => {
  const now = 100 * MIN
  const item = (ts: number, route: BacklogItem['route'], authorId = 'A'): BacklogItem => ({ id: String(ts), ts, authorId, route })
  const deliver = { deliverTo: 'p' }
  const cut = { control: { kind: 'cutoff' as const }, session: 'p' }
  const reconnect = { control: { kind: 'reconnect' as const }, session: 'p' }
  const status = { control: { kind: 'status' as const }, session: 'p' }

  test('young messages pass, old ones are asked about; old control commands are skipped', () => {
    expect(classifyBacklog([], { now, askAfterMs: 5 * MIN })).toEqual([])
    expect(classifyBacklog([item(now - MIN, deliver), item(now - 10 * MIN, deliver), item(now - MIN, status), item(now - 10 * MIN, status), item(now - 50 * MIN, { drop: 'not a member' })], { now, askAfterMs: 5 * MIN })).toEqual([
      'pass', 'ask', 'pass', 'skip-mark', 'skip-silent',
    ])
  })

  test('a cut-off in the backlog: applied whatever its age; earlier skipped, later dropped until a reconnect', () => {
    const items = [item(now - 90 * MIN, deliver), item(now - 80 * MIN, cut), item(now - 70 * MIN, deliver), item(now - 60 * MIN, status), item(now - 50 * MIN, reconnect), item(now - 40 * MIN, deliver), item(now - MIN, deliver)]
    expect(classifyBacklog(items, { now, askAfterMs: 5 * MIN })).toEqual(['skip-mark', 'pass', 'skip-silent', 'skip-silent', 'pass', 'ask', 'pass'])
  })

  test('answers', () => {
    expect(parseAnswer('yes')).toEqual({ yes: true, picks: null })
    expect(parseAnswer(' No. ')).toEqual({ yes: false, picks: null })
    expect(parseAnswer('yes 2')).toEqual({ yes: true, picks: [2] })
    expect(parseAnswer('no 1,3')).toEqual({ yes: false, picks: [1, 3] })
    expect(parseAnswer('n 1, 3')).toEqual({ yes: false, picks: [1, 3] })
    for (const t of ['yes please do it', 'yesterday', 'not now', 'maybe']) expect(parseAnswer(t)).toBeNull()
  })

  test('question text', () => {
    const w = (id: string, authorId: string, content: string) => ({ id, chatId: 'C', parentId: null, authorId, authorName: authorId, content, attachments: [], timestamp: '' })
    expect(questionText([w('1', 'A', 'fix it')], 'O')).toBe(
      '<@A> The laptop was unreachable when this message arrived; it is reachable now. <@O>, should Claude start on it? Answer yes or no.',
    )
    expect(questionText([w('1', 'O', 'mine')], 'O')).toBe(
      'The laptop was unreachable when this message arrived; it is reachable now. <@O>, should Claude start on it? Answer yes or no.',
    )
    expect(questionText([w('1', 'A', 'fix the header\nand more'), w('2', 'B', 'run the tests'), w('3', 'A', '')], 'O')).toBe(
      '<@A> <@B> The laptop was unreachable when these messages arrived; it is reachable now. <@O>, should Claude start on them?\n1. > fix the header\n2. > run the tests\n3. > (attachment)\nAnswer yes or no for all of them, or pick some: yes 2, no 1,3.',
    )
    expect(questionMentions([w('1', 'A', ''), w('2', 'A', '')], 'O')).toEqual(['A', 'O'])
  })
})

describe('catch-up', () => {
  let reg: Registry
  let clock: number
  beforeEach(() => {
    reg = openRegistry(join(tempDir('cd-catch-'), 'home'))
    reg.writeConfig({ guildId: G, ownerId: OWNER })
    clock = Date.parse('2026-12-10T10:00:00Z')
    reg.put(record('proj', { channelId: 'C1', members: ['ANA', 'BEN'], createdAt: new Date(clock - 24 * 60 * MIN).toISOString() }))
    reg.put(record('proj--fix', { kind: 'thread', parent: 'proj', channelId: 'C1', threadId: 'T1' }))
  })

  let seq = 0
  function setup() {
    const fake = fakeApi()
    // Questions get ids from the clock, as Discord's do, so they sort among the other messages.
    const send = fake.api.sendMessage.bind(fake.api)
    fake.api.sendMessage = async (chatId, text, opts) => {
      const id = (BigInt(snowflakeAt(clock)) + BigInt(++seq)).toString()
      await send(chatId, text, opts)
      const list = fake.history.get(chatId)!
      list[list.length - 1].id = id
      return { id }
    }
    const { chat, reactions } = fakeChat()
    const delivered: ChatMessage[] = []
    const make = () =>
      createCatchUp({ registry: reg, api: fake.api, chat, deliver: async (m) => void delivered.push(m), log: () => {}, now: () => clock })
    const say = (chatId: string, authorId: string, content: string, minutesAgo: number, extra: object = {}) => {
      const ts = clock - minutesAgo * MIN
      const id = (BigInt(snowflakeAt(ts)) + BigInt(++seq)).toString()
      fake.post(chatId, { id, authorId, authorName: authorId, authorIsBot: authorId === 'BOT', content, timestamp: new Date(ts).toISOString(), ...extra })
      return id
    }
    const live = (chatId: string, authorId: string, content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id: (BigInt(snowflakeAt(clock)) + BigInt(++seq)).toString(), chatId, parentId: chatId === 'T1' ? 'C1' : null, guildId: G, authorId, authorIsBot: false, authorName: authorId, content, attachments: [], ...extra,
    })
    const questions = () => fake.calls.filter((c) => c.fn === 'sendMessage')
    return { ...fake, chat, reactions, delivered, make, say, live, questions }
  }

  /** A catch-up that has already run once (watermarks at "now"), then time passes. */
  async function started(t: ReturnType<typeof setup>) {
    const c = t.make()
    await c.sweep()
    clock += 60 * MIN
    return c
  }

  test('the first run only sets watermarks; nothing missed means nothing happens', async () => {
    const t = setup()
    t.say('C1', 'ANA', 'old message from before', 30)
    const c = t.make()
    await c.sweep()
    await c.sweep()
    expect(t.delivered).toEqual([])
    expect(t.questions()).toEqual([])
  })

  test('a young message is delivered as if it had just arrived; an old one is asked about once', async () => {
    const t = setup()
    const c = await started(t)
    const old = t.say('C1', 'ANA', 'please check the build', 40)
    const young = t.say('C1', 'BEN', 'and the tests', 2)
    await c.sweep()
    expect(t.delivered.map((m) => m.id)).toEqual([young])
    expect(t.reactions.get(old)).toEqual([PAUSED_MARK])
    const q = t.questions()
    expect(q.length).toBe(1)
    expect(q[0].args).toEqual([
      'C1',
      '<@ANA> The laptop was unreachable when this message arrived; it is reachable now. <@OWNER>, should Claude start on it? Answer yes or no.',
      { mentionUserIds: ['ANA', OWNER], replyTo: old },
    ])
    await c.sweep()
    expect(t.questions().length).toBe(1)
    // A restarted bridge does not ask again either.
    await t.make().sweep()
    expect(t.questions().length).toBe(1)
  })

  test("the owner's yes delivers in order with a note; the answer itself is not delivered; the author cannot answer", async () => {
    const t = setup()
    const c = await started(t)
    const a = t.say('C1', 'ANA', 'first thing', 50)
    const b = t.say('C1', 'ANA', 'second thing', 40)
    await c.sweep()
    expect(await c.onLive(t.live('C1', 'ANA', 'yes'))).toBe(false)
    expect(t.delivered).toEqual([])
    // The author's message came after the question, so the owner answers with a reply to it.
    expect(await c.onLive(t.live('C1', OWNER, 'yes', { replyTo: c.waiting()[0].questionId }))).toBe(true)
    expect(t.delivered.map((m) => m.id)).toEqual([a, b])
    expect(t.delivered[0].content).toStartWith('(sent ')
    expect(t.delivered[0].content).toContain('while the laptop was unreachable; it may be out of date) first thing')
    expect(t.reactions.get(a)).toEqual([])
    expect(c.waiting()).toEqual([])
  })

  test('subsets from the owner; anyone else is ordinary chat', async () => {
    const t = setup()
    const c = await started(t)
    const a = t.say('C1', 'ANA', 'one', 50)
    const b = t.say('C1', 'BEN', 'two', 45)
    const d = t.say('C1', 'ANA', 'three', 40)
    await c.sweep()
    expect(String(t.questions()[0].args[1])).toStartWith('<@ANA> <@BEN> ')
    expect(await c.onLive(t.live('C1', 'BEN', 'no 1'))).toBe(false)
    expect(await c.onLive(t.live('C1', 'ANA', 'yes 3'))).toBe(false)
    expect(await c.onLive(t.live('C1', 'CAT', 'yes'))).toBe(false)
    const qid = c.waiting()[0].questionId!
    expect(await c.onLive(t.live('C1', OWNER, 'yes 3', { replyTo: qid }))).toBe(true)
    expect(t.delivered.map((m) => m.id)).toEqual([d])
    // The owner says no to the rest, as a reply to the question.
    expect(await c.onLive(t.live('C1', OWNER, 'no', { replyTo: qid }))).toBe(true)
    expect(t.reactions.get(a)).toEqual([SKIPPED_MARK])
    expect(t.reactions.get(b)).toEqual([SKIPPED_MARK])
    expect(c.waiting()).toEqual([])
    // A plain "yes" with no question open is ordinary chat.
    expect(await c.onLive(t.live('C1', OWNER, 'yes'))).toBe(false)
  })

  test('an answer after a bridge restart, and one sent while the laptop was away again', async () => {
    const t = setup()
    const c = await started(t)
    const a = t.say('C1', 'ANA', 'do this', 50)
    await c.sweep()
    const again = t.make()
    again.sweepSoon()
    clock += 20 * MIN
    t.say('C1', OWNER, 'yes', 10)
    await again.sweep()
    expect(t.delivered.map((m) => m.id)).toEqual([a])
    expect(t.questions().length).toBe(1)
  })

  test('an ordinary message while a question is open is delivered normally', async () => {
    const t = setup()
    const c = await started(t)
    t.say('C1', 'ANA', 'old', 50)
    await c.sweep()
    expect(await c.onLive(t.live('C1', 'ANA', 'also, what is the status?'))).toBe(false)
    expect(c.waiting().length).toBe(1)
  })

  test('a cut-off in the backlog is applied and nothing around it is asked about', async () => {
    const t = setup()
    const c = await started(t)
    const before = t.say('C1', 'ANA', 'old request', 50)
    const cut = t.say('T1', OWNER, 'cut off from claude', 45)
    t.say('C1', 'ANA', 'after the cut', 40)
    await c.sweep()
    expect(t.delivered.map((m) => m.id)).toEqual([cut])
    expect(t.reactions.get(before)).toEqual([SKIPPED_MARK])
    expect(t.questions()).toEqual([])
  })

  test('thread backlog goes to the thread, with its parent channel', async () => {
    const t = setup()
    const c = await started(t)
    const m = t.say('T1', 'ANA', 'in the branch', 1)
    t.threads.push({ id: 'T9', parentId: 'C1' })
    const loose = t.say('T9', 'ANA', 'in a thread without a session', 1)
    await c.sweep()
    expect(t.delivered.map((x) => [x.id, x.chatId, x.parentId])).toEqual([[m, 'T1', 'C1']])
    // A thread first seen now starts from the present.
    void loose
  })

  test('no double handling between the sweep and live events', async () => {
    const t = setup()
    const c = await started(t)
    const m = t.say('C1', 'ANA', 'hello', 1)
    await c.sweep()
    expect(await c.onLive({ ...t.live('C1', 'ANA', 'hello'), id: m })).toBe(true)
    // Live before the sweep after a reconnect: the sweep skips it, and still reads what came before it.
    c.sweepSoon()
    const missed = t.say('C1', 'BEN', 'sent while disconnected', 1)
    const liveId = t.say('C1', 'ANA', 'sent just after reconnecting', 0)
    expect(await c.onLive({ ...t.live('C1', 'ANA', 'sent just after reconnecting'), id: liveId })).toBe(false)
    await c.sweep()
    expect(t.delivered.map((x) => x.id)).toEqual([m, missed])
  })

  test('a live message that arrives during a sweep is not caught up again by the next bridge process', async () => {
    const t = setup()
    const c = await started(t)
    let liveId = ''
    const list = t.api.listMessages.bind(t.api)
    t.api.listMessages = async (chatId, opts) => {
      // While the sweep reads the thread, a message arrives live in the channel it already read.
      if (chatId === 'T1' && !liveId) {
        liveId = t.say('C1', 'ANA', 'yeah', 0)
        expect(await c.onLive({ ...t.live('C1', 'ANA', 'yeah'), id: liveId })).toBe(false)
      }
      return list(chatId, opts)
    }
    await c.sweep()
    expect(liveId).not.toBe('')
    expect(t.delivered).toEqual([])
    // The bridge restarts: the new process sweeps from the saved watermarks.
    await t.make().sweep()
    expect(t.delivered).toEqual([])
  })

  test('a message handled live before its chat was swept moves the watermark when the sweep reads it', async () => {
    const t = setup()
    const c = await started(t)
    c.sweepSoon()
    const id = t.say('C1', 'ANA', 'sent just after reconnecting', 0)
    expect(await c.onLive({ ...t.live('C1', 'ANA', 'sent just after reconnecting'), id })).toBe(false)
    await c.sweep()
    expect(t.delivered).toEqual([])
    await t.make().sweep()
    expect(t.delivered).toEqual([])
  })

  test('a paused project is not caught up, and starts from the present when turned back on', async () => {
    const t = setup()
    const c = await started(t)
    reg.update('proj', { paused: true })
    t.say('C1', 'ANA', 'while paused', 30)
    await c.sweep()
    reg.update('proj', { paused: false })
    await c.sweep()
    expect(t.delivered).toEqual([])
    expect(t.questions()).toEqual([])
  })

  test('a held message deleted in Discord is left out of yes; the numbers stay as the question showed them', async () => {
    const t = setup()
    const c = await started(t)
    const a = t.say('C1', 'ANA', 'one', 50)
    const b = t.say('C1', 'BEN', 'two', 45)
    const d = t.say('C1', 'ANA', 'three', 40)
    await c.sweep()
    c.messagesDeleted([{ chatId: 'C1', messageId: b }])
    expect(c.waiting().map((w) => [w.n, !!w.deleted])).toEqual([[1, false], [2, true], [3, false]])
    // "yes 2" names the deleted one: it is answered, and nothing is delivered.
    expect(await c.onLive(t.live('C1', OWNER, 'yes 2'))).toBe(true)
    expect(t.delivered).toEqual([])
    expect(await c.onLive(t.live('C1', OWNER, 'yes 3'))).toBe(true)
    expect(t.delivered.map((m) => m.id)).toEqual([d])
    // A sweep that saves afterwards does not bring the deleted one back.
    c.messagesDeleted([{ chatId: 'C1', messageId: a }])
    expect(c.waiting()).toEqual([])
    await c.sweep()
    expect(c.waiting()).toEqual([])
    // Every message the question asked about is gone, so a yes is ordinary chat again.
    expect(await c.onLive(t.live('C1', OWNER, 'yes'))).toBe(false)
    expect(t.delivered.map((m) => m.id)).toEqual([d])
  })

  test('a deletion while a sweep runs is not undone by the sweep saving', async () => {
    const t = setup()
    const c = await started(t)
    const a = t.say('C1', 'ANA', 'one', 50)
    const b = t.say('C1', 'ANA', 'two', 45)
    await c.sweep()
    t.say('C1', 'BEN', 'more', 40)
    // The deletion arrives while the sweep reads the channel, after it loaded the state.
    const list = t.api.listMessages
    t.api.listMessages = async (...args) => {
      c.messagesDeleted([{ chatId: 'C1', messageId: a }])
      return list(...args)
    }
    await c.sweep()
    expect(c.waiting().find((w) => w.id === a)?.deleted).toBe(true)
    expect(await c.onLive(t.live('C1', OWNER, 'yes', { replyTo: c.waiting().find((w) => w.id === b)!.questionId }))).toBe(true)
    expect(t.delivered.map((m) => m.id)).toEqual([b])
  })

  test('a channel linked after the first run starts at its link time', async () => {
    const t = setup()
    const c = await started(t)
    reg.put(record('late', { channelId: 'C2', createdAt: new Date(clock - 10 * MIN).toISOString() }))
    t.say('C2', 'BOT', 'history posted by link', 12)
    t.say('C2', OWNER, 'before the link', 11)
    const after = t.say('C2', OWNER, 'right after linking', 3)
    await c.sweep()
    expect(t.delivered.map((x) => x.id)).toEqual([after])
  })

  describe('which yes or no answers a question', () => {
    const edits = (t: ReturnType<typeof setup>) => t.calls.filter((c) => c.fn === 'editMessage').map((c) => c.args)

    test('a plain yes after the session posted something goes to the session; the question stays open', async () => {
      const t = setup()
      const c = await started(t)
      const old = t.say('C1', 'ANA', 'a test message from long ago', 50)
      await c.sweep()
      expect(c.waiting().length).toBe(1)
      // The session asks the owner something of its own, and the owner says yes to that.
      expect(await c.onLive(t.live('C1', 'BOT', 'Should I restart the bridge now, or not yet?', { authorIsBot: true }))).toBe(false)
      expect(await c.onLive(t.live('C1', OWNER, 'yes'))).toBe(false)
      expect(t.delivered).toEqual([])
      expect(c.waiting().map((w) => w.id)).toEqual([old])
      expect(t.reactions.get(old)).toEqual([PAUSED_MARK])
      // A bridge restarted later still knows something came after the question.
      expect(await t.make().onLive(t.live('C1', OWNER, 'no'))).toBe(false)
      expect(c.waiting().length).toBe(1)
    })

    test('a message posted while the bridge was away also means a plain yes is ordinary chat', async () => {
      const t = setup()
      const c = await started(t)
      t.say('C1', 'ANA', 'old', 50)
      await c.sweep()
      clock += 10 * MIN
      const chatter = t.say('C1', 'BEN', 'unrelated chatter', 2)
      const again = t.make()
      await again.sweep()
      expect(t.delivered.map((m) => m.id)).toEqual([chatter])
      expect(await again.onLive(t.live('C1', OWNER, 'yes'))).toBe(false)
      expect(t.delivered.map((m) => m.id)).toEqual([chatter])
      expect(again.waiting().length).toBe(1)
    })

    test('a plain yes straight after the question answers it, in a restarted bridge too', async () => {
      const t = setup()
      const c = await started(t)
      const a = t.say('C1', 'ANA', 'do this', 50)
      await c.sweep()
      // The question's own echo from the gateway does not count as something after it.
      const qid = c.waiting()[0].questionId!
      expect(await c.onLive({ ...t.live('C1', 'BOT', 'question', { authorIsBot: true }), id: qid })).toBe(false)
      expect(await t.make().onLive(t.live('C1', OWNER, 'yes'))).toBe(true)
      expect(t.delivered.map((m) => m.id)).toEqual([a])
      expect(c.waiting()).toEqual([])
    })

    test('a Discord reply to the question answers it whatever came after it', async () => {
      const t = setup()
      const c = await started(t)
      const a = t.say('C1', 'ANA', 'one', 50)
      const b = t.say('C1', 'ANA', 'two', 45)
      await c.sweep()
      const qid = c.waiting()[0].questionId!
      await c.onLive(t.live('C1', 'BOT', 'a reply from the session', { authorIsBot: true }))
      await c.onLive(t.live('C1', 'BEN', 'something else'))
      expect(await c.onLive(t.live('C1', OWNER, 'no 2', { replyTo: qid }))).toBe(true)
      expect(t.reactions.get(b)).toEqual([SKIPPED_MARK])
      expect(await c.onLive(t.live('C1', OWNER, 'yes', { replyTo: qid }))).toBe(true)
      expect(t.delivered.map((m) => m.id)).toEqual([a])
    })

    test("only the owner answers, as a reply or straight after the question", async () => {
      const t = setup()
      const c = await started(t)
      t.say('C1', 'ANA', 'one', 50)
      await c.sweep()
      const qid = c.waiting()[0].questionId!
      expect(await c.onLive(t.live('C1', 'ANA', 'yes', { replyTo: qid }))).toBe(false)
      expect(await c.onLive(t.live('C1', 'CAT', 'yes', { replyTo: qid }))).toBe(false)
      expect(await c.onLive(t.live('C1', 'BOT', 'yes', { authorIsBot: true, replyTo: qid }))).toBe(false)
      expect(t.delivered).toEqual([])
      expect(c.waiting().length).toBe(1)
    })

    test('an expired question is edited and its messages dropped; a plain yes then goes to the session', async () => {
      const t = setup()
      const c = await started(t)
      const a = t.say('C1', 'ANA', 'one', 50)
      const b = t.say('C1', 'BEN', 'two', 45)
      await c.sweep()
      const qid = c.waiting()[0].questionId!
      clock += 23 * 60 * MIN
      await c.tick()
      expect(edits(t)).toEqual([])
      clock += 61 * MIN
      await c.tick()
      expect(c.waiting()).toEqual([])
      expect(edits(t)).toEqual([[
        'C1',
        qid,
        'This question expired: nobody answered within 24 hours, so these messages were not delivered to Claude:\n1. > one\n2. > two\nSend them again if they still matter.',
      ]])
      // Expiry edits the question and posts nothing.
      expect(t.questions().length).toBe(1)
      expect(await c.onLive(t.live('C1', OWNER, 'yes'))).toBe(false)
      expect(t.delivered).toEqual([])
      // A direct reply to it gets a short note, and nothing is delivered; anyone else's reply is ordinary chat.
      expect(await c.onLive(t.live('C1', 'ANA', 'yes', { replyTo: qid }))).toBe(false)
      const answer = t.live('C1', OWNER, 'yes', { replyTo: qid })
      expect(await c.onLive(answer)).toBe(true)
      expect(t.questions().at(-1)!.args).toEqual(['C1', 'That question expired, so its messages were not delivered. Send them again if they still matter.', { replyTo: answer.id }])
      expect(t.delivered).toEqual([])
      void a, b
      // Edited once only.
      clock += 10 * MIN
      await c.tick()
      expect(edits(t).length).toBe(1)
    })

    test('an answer that comes after the time is up is not taken, even before the question is edited', async () => {
      const t = setup()
      reg.writeConfig({ guildId: G, ownerId: OWNER, catchUpExpireAfterHours: 2 })
      const c = await started(t)
      t.say('C1', 'ANA', 'one', 50)
      await c.sweep()
      clock += 121 * MIN
      expect(await c.onLive(t.live('C1', OWNER, 'yes'))).toBe(false)
      expect(t.delivered).toEqual([])
      await c.expire()
      expect(String(edits(t)[0][2])).toBe('This question expired: nobody answered within 2 hours, so the message was not delivered to Claude. Send it again if it still matters.')
    })

    test('a question already open when the bridge starts expires by the time in its id, with one edit and no new message', async () => {
      const t = setup()
      const asked = clock - 8 * 24 * 60 * MIN
      const qid = (BigInt(snowflakeAt(asked)) + 7n).toString()
      const held = (BigInt(snowflakeAt(asked - 30 * MIN)) + 3n).toString()
      const waiting = { id: held, chatId: 'T1', parentId: 'C1', authorId: OWNER, authorName: OWNER, content: 'a test from last week', attachments: [], timestamp: new Date(asked - 30 * MIN).toISOString(), questionId: qid, n: 1 }
      writeFileSync(join(reg.home, 'catchup.json'), JSON.stringify({ initialized: true, watermarks: { C1: snowflakeAt(clock - MIN), T1: snowflakeAt(clock - MIN) }, waiting: [waiting] }))
      const c = t.make()
      await c.tick()
      expect(c.waiting()).toEqual([])
      expect(edits(t)).toEqual([['T1', qid, expiredText([waiting], 24 * 60 * MIN)]])
      expect(t.questions()).toEqual([])
      expect(t.delivered).toEqual([])
      expect(await c.onLive(t.live('T1', OWNER, 'yes'))).toBe(false)
    })
  })
})
