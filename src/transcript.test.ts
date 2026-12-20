import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  classify,
  findTranscript,
  history,
  lastUuid,
  readEntries,
  readTail,
  sawDelivery,
  stripReminders,
  Tailer,
  transcriptInfo,
} from './transcript'
import { fakeClaudeHome, tempDir } from './testing'

const cli = readEntries(join(import.meta.dir, 'fixtures', 'transcript.jsonl'))
const desktop = readEntries(join(import.meta.dir, 'fixtures', 'desktop.jsonl'))

describe('classify against real CLI lines', () => {
  const items = cli.map(classify).filter(Boolean)

  test('typed prompts and turn-ending text only', () => {
    expect(items.map((i) => [i!.kind, i!.text])).toEqual([
      ['prompt', "Reply with exactly: hello fixture. Then run the shell command 'echo tool-ok' and finish with one short sentence."],
      ['reply', 'The shell command printed `tool-ok`.'],
      ['reply', '2 + 2 is 4.'],
      ['reply', 'Blue.'],
      ['prompt', 'Say: restarted.'],
      ['reply', 'restarted'],
    ])
  })

  test('text before a tool call is not posted', () => {
    const early = cli.find((e) => e.type === 'assistant' && e.message.content[0]?.text === 'hello fixture')!
    expect(early.message.stop_reason).toBe('tool_use')
    expect(classify(early)).toBeNull()
  })

  test('peer entries, headless turns and tool results are never items', () => {
    const peer = cli.find((e) => e.origin?.kind === 'peer')!
    expect(peer.isMeta).toBe(true)
    expect(classify(peer)).toBeNull()
    const headless = cli.find((e) => e.type === 'user' && !e.origin && typeof e.message?.content === 'string')!
    expect(headless.message.content.startsWith('[Discord ')).toBe(true)
    expect(classify(headless)).toBeNull()
    const toolResult = cli.find((e) => e.type === 'user' && Array.isArray(e.message?.content) && e.message.content[0]?.type === 'tool_result')!
    expect(classify(toolResult)).toBeNull()
  })

  test('skipped types', () => {
    for (const t of ['attachment', 'queue-operation', 'system', 'custom-title', 'last-prompt']) {
      for (const e of cli.filter((x) => x.type === t)) expect(classify(e)).toBeNull()
    }
  })
})

describe('classify desktop shapes', () => {
  test('history: reminders stripped, deduped, meta and notifications skipped, prefixes skipped', () => {
    expect(history(desktop).map((i) => [i.kind, i.text])).toEqual([
      ['prompt', 'Can you draft the launch post?'],
      ['reply', 'Here is a first draft.'],
      ['prompt', 'Shorter please, and check the README.'],
      ['reply', 'Shorter draft:\n\nWe launch Friday.'],
      ['reply', 'Connected to #site.'],
      ['prompt', 'Typed while working.'],
      ['prompt', 'Option: A\nExtras: X, Y'],
      ['reply', 'Got both answers.'],
    ])
  })

  test('a message typed mid-turn is an attachment entry with a human origin', () => {
    const typed = desktop.find((e) => e.uuid === 'd-15')!
    expect(typed.type).toBe('attachment')
    expect(classify(typed)).toEqual({ uuid: 'd-15', kind: 'prompt', text: 'Typed while working.', ts: '2026-12-09T10:03:20.000Z' })
  })

  test('queued peer messages, task notifications, other attachments and peer user entries are not items', () => {
    for (const u of ['d-16', 'd-17', 'd-18', 'd-19']) expect(classify(desktop.find((e) => e.uuid === u)!)).toBeNull()
  })

  test('question dialog answers: chosen options and typed text, not skipped slots or errors', () => {
    expect(classify(desktop.find((e) => e.uuid === 'd-14')!)?.text).toBe('Option: A\nExtras: X, Y')
    expect(classify(desktop.find((e) => e.uuid === 'd-20')!)).toBeNull()
    expect(classify(desktop.find((e) => e.uuid === 'd-21')!)).toBeNull()
  })

  test('history is ordered by time even when the file is not', () => {
    const ids = history(desktop).map((i) => i.uuid)
    expect(ids.indexOf('d-15')).toBeLessThan(ids.indexOf('d-14'))
  })

  test('history stops at a uuid', () => {
    expect(history(desktop, 'd-03').map((i) => i.uuid)).toEqual(['d-01', 'd-03'])
  })

  test('pasted text keeps its content but loses the wrapper tags', () => {
    const e = {
      type: 'user',
      uuid: 'p1',
      origin: { kind: 'human' },
      message: { role: 'user', content: 'Look at this error:\n<pasted_content id="a1b2">TypeError: x is undefined\n  at foo</pasted_content id="a1b2">\nwhat broke?' },
    }
    expect(classify(e)!.text).toBe('Look at this error:\nTypeError: x is undefined\n  at foo\nwhat broke?')
  })

  test('stripReminders', () => {
    expect(stripReminders('<system-reminder>a\nb</system-reminder>\nhi <system-reminder>x</system-reminder>')).toBe('hi')
  })

  test('info: title and cwd', () => {
    expect(transcriptInfo(desktop)).toEqual({ title: 'Planning the launch', cwd: '/work/site' })
    expect(transcriptInfo(cli).title).toBe('cdtest-fx')
  })

  test('lastUuid', () => {
    expect(lastUuid(desktop)).toBe('d-22')
  })
})

describe('Tailer', () => {
  const line = (o: object) => JSON.stringify(o) + '\n'

  test('no cursor starts at the end; later lines come through once', () => {
    const path = join(tempDir('cd-tail-'), 't.jsonl')
    writeFileSync(path, line({ uuid: 'a' }) + line({ uuid: 'b' }))
    const t = new Tailer(path)
    expect(t.poll()).toEqual([])
    appendFileSync(path, line({ uuid: 'c' }))
    expect(t.poll().map((e) => e.uuid)).toEqual(['c'])
    expect(t.poll()).toEqual([])
  })

  test('cursor resumes after that uuid', () => {
    const path = join(tempDir('cd-tail-'), 't.jsonl')
    writeFileSync(path, ['a', 'b', 'c', 'd'].map((u) => line({ uuid: u })).join(''))
    expect(new Tailer(path, { cursor: 'b' }).poll().map((e) => e.uuid)).toEqual(['c', 'd'])
    expect(new Tailer(path, { cursor: 'missing' }).poll()).toEqual([])
  })

  test('partial lines wait for their newline', () => {
    const path = join(tempDir('cd-tail-'), 't.jsonl')
    writeFileSync(path, '')
    const t = new Tailer(path)
    t.poll()
    appendFileSync(path, '{"uuid":"x"')
    expect(t.poll()).toEqual([])
    appendFileSync(path, ',"n":1}\n')
    expect(t.poll()).toEqual([{ uuid: 'x', n: 1 }])
  })

  test('duplicate uuids are dropped', () => {
    const path = join(tempDir('cd-tail-'), 't.jsonl')
    writeFileSync(path, '')
    const t = new Tailer(path)
    t.poll()
    appendFileSync(path, line({ uuid: 'x' }) + line({ uuid: 'x' }) + line({ type: 'queue-operation' }))
    expect(t.poll()).toEqual([{ uuid: 'x' }, { type: 'queue-operation' }])
  })

  test('start offset reads everything after it', () => {
    const path = join(tempDir('cd-tail-'), 't.jsonl')
    writeFileSync(path, line({ uuid: 'a' }))
    const t = new Tailer(path, { startOffset: 0 })
    expect(t.poll().map((e) => e.uuid)).toEqual(['a'])
  })
})

test('ignore set: read from the start, skipping copied uuids, even when the copy arrives late', () => {
  const path = join(tempDir('cd-tail-'), 't.jsonl')
  const line = (o: object) => JSON.stringify(o) + '\n'
  writeFileSync(path, line({ uuid: 'p1' }))
  const t = new Tailer(path, { ignore: new Set(['p1', 'p2']) })
  expect(t.poll()).toEqual([])
  appendFileSync(path, line({ uuid: 'p2' }) + line({ uuid: 'own' }))
  expect(t.poll().map((e) => e.uuid)).toEqual(['own'])
})

test('sawDelivery matches the peer msg_id or the enqueue text', () => {
  const peer = cli.find((e) => e.origin?.kind === 'peer')!
  expect(sawDelivery([peer], 'ada5889e-8cdc-4518-beec-0ae1c854eef9', 'x')).toBe(true)
  expect(sawDelivery([peer], 'other', 'x')).toBe(false)
  const enq = cli.find((e) => e.type === 'queue-operation' && e.operation === 'enqueue')!
  expect(sawDelivery([enq], 'other', enq.content)).toBe(true)
})

test('findTranscript searches every project folder; readTail parses the end', () => {
  const home = fakeClaudeHome()
  const sid = '11111111-2222-4333-8444-555555555555'
  home.write(sid, cli)
  expect(findTranscript(home.root, sid)).toBe(home.transcript(sid))
  expect(findTranscript(home.root, '00000000-0000-4000-8000-000000000000')).toBeNull()
  expect(findTranscript(home.root, '../etc')).toBeNull()
  const other = join(home.root, 'projects', '-other-folder')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, `${sid}.jsonl`), '')
  utimesSync(home.transcript(sid), new Date(1000), new Date(1000))
  expect(findTranscript(home.root, sid)).toBe(join(other, `${sid}.jsonl`))
  expect(readTail(home.transcript(sid), 400).length).toBeGreaterThan(0)
})

test('worktree-state entries: the path for this session, null when it left, undefined otherwise', async () => {
  const { worktreeFromEntry, latestWorktree } = await import('./transcript')
  const at = (path: string, sid = 'S') => ({ type: 'worktree-state', worktreeSession: { worktreePath: path, sessionId: sid }, sessionId: sid })
  expect(worktreeFromEntry(at('/r/.claude/worktrees/a'), 'S')).toBe('/r/.claude/worktrees/a')
  expect(worktreeFromEntry(at('/r/.claude/worktrees/a', 'P'), 'S')).toBeUndefined()
  expect(worktreeFromEntry({ type: 'worktree-state', worktreeSession: null, sessionId: 'S' }, 'S')).toBeNull()
  expect(worktreeFromEntry({ type: 'user', cwd: '/r' }, 'S')).toBeUndefined()
  expect(latestWorktree([at('/a'), at('/b'), at('/c', 'P')], 'S')).toBe('/b')
  expect(latestWorktree([], 'S')).toBeUndefined()
})
