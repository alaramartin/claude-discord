import { describe, expect, test } from 'bun:test'
import { route, chatOwner, type InboundMessage } from './routing'
import type { SessionRecord } from './registry'

const config = { guildId: 'G', ownerId: 'OWNER' }

const project = (name: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  name,
  kind: 'project',
  cwd: `/p/${name}`,
  claudeSessionId: `sid-${name}`,
  members: ['M1'],
  paused: false,
  permissionMode: 'auto',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
})

const thread = (name: string, parent: string, threadId: string, channelId: string, extra: Partial<SessionRecord> = {}): SessionRecord => ({
  name,
  kind: 'thread',
  parent,
  cwd: `/p/${parent}`,
  claudeSessionId: `sid-${name}`,
  channelId,
  threadId,
  members: [],
  paused: false,
  permissionMode: 'auto',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
})

const records: SessionRecord[] = [
  project('alpha', { channelId: 'C1' }),
  project('beta', { channelId: 'C2', members: ['M2'] }),
  project('gamma'), // no channel yet
  thread('alpha--fix', 'alpha', 'T1', 'C1'),
]

const msg = (m: Partial<InboundMessage>): InboundMessage => ({
  channelId: 'C1',
  parentId: null,
  authorId: 'OWNER',
  authorIsBot: false,
  content: 'hello',
  ...m,
})

describe('route', () => {
  test('channel message goes to the project', () => {
    expect(route(msg({}), records, config)).toEqual({ deliverTo: 'alpha' })
    expect(route(msg({ channelId: 'C2', authorId: 'M2' }), records, config)).toEqual({ deliverTo: 'beta' })
  })

  test('a message that starts with /aside reaches nobody', () => {
    for (const content of ['/aside lunch?', '!aside', '  /ASIDE\nsecond line', '/aside cut off from claude']) {
      expect(route(msg({ content }), records, config)).toEqual({ drop: 'aside' })
    }
    expect(route(msg({ content: '/asides are fun' }), records, config)).toEqual({ deliverTo: 'alpha' })
    expect(route(msg({ content: 'put it /aside' }), records, config)).toEqual({ deliverTo: 'alpha' })
  })

  test('unclaimed thread goes to the parent project', () => {
    expect(route(msg({ channelId: 'T9', parentId: 'C1' }), records, config)).toEqual({ deliverTo: 'alpha' })
  })

  test('claimed thread goes to the thread session', () => {
    expect(route(msg({ channelId: 'T1', parentId: 'C1' }), records, config)).toEqual({ deliverTo: 'alpha--fix' })
  })

  test('thread session uses the parent member list', () => {
    expect(route(msg({ channelId: 'T1', parentId: 'C1', authorId: 'M1' }), records, config)).toEqual({ deliverTo: 'alpha--fix' })
    expect('drop' in route(msg({ channelId: 'T1', parentId: 'C1', authorId: 'M2' }), records, config)).toBe(true)
  })

  test('unknown channel or thread is dropped', () => {
    expect('drop' in route(msg({ channelId: 'C9' }), records, config)).toBe(true)
    expect('drop' in route(msg({ channelId: 'T9', parentId: 'C9' }), records, config)).toBe(true)
  })

  test('a thread record never claims a plain channel message by channelId', () => {
    const only = [thread('alpha--fix', 'alpha', 'T1', 'C1')]
    expect('drop' in route(msg({ channelId: 'C1' }), only, config)).toBe(true)
  })

  test('non-member is dropped silently', () => {
    expect(route(msg({ authorId: 'STRANGER' }), records, config)).toEqual({ drop: 'not a member' })
    expect(route(msg({ authorId: 'M2' }), records, config)).toEqual({ drop: 'not a member' })
  })

  test('system messages are dropped, even from the owner in a linked chat', () => {
    expect(route(msg({ isSystem: true, content: 'my-thread' }), records, config)).toEqual({ drop: 'system message' })
    expect(route(msg({ isSystem: true, channelId: 'T1', parentId: 'C1', content: 'reconnect to claude' }), records, config)).toEqual({ drop: 'system message' })
    expect(route(msg({ isSystem: false }), records, config)).toEqual({ deliverTo: 'alpha' })
  })

  test('bot authors are dropped', () => {
    expect(route(msg({ authorIsBot: true }), records, config)).toEqual({ drop: 'bot author' })
  })

  test('DMs are never delivered', () => {
    expect('drop' in route(msg({ isDM: true, channelId: 'DM1' }), records, config)).toBe(true)
  })

  test('paused drops everything, owner and commands included', () => {
    const paused = records.map((r) => (r.name === 'alpha' ? { ...r, paused: true } : r))
    expect(route(msg({}), paused, config)).toEqual({ drop: 'paused' })
    expect(route(msg({ content: '/status' }), paused, config)).toEqual({ drop: 'paused' })
    expect(route(msg({ content: '/mode plan' }), paused, config)).toEqual({ drop: 'paused' })
    // A thread under a paused project is cut off too.
    expect(route(msg({ channelId: 'T1', parentId: 'C1' }), paused, config)).toEqual({ drop: 'paused' })
    const threadPaused = records.map((r) => (r.name === 'alpha--fix' ? { ...r, paused: true } : r))
    expect(route(msg({ channelId: 'T1', parentId: 'C1' }), threadPaused, config)).toEqual({ drop: 'paused' })
    expect(route(msg({}), threadPaused, config)).toEqual({ deliverTo: 'alpha' })
  })

  test('while paused only the owner reconnect is heard', () => {
    const paused = records.map((r) => (r.name === 'alpha' ? { ...r, paused: true } : r))
    for (const content of ['reconnect to claude', 'Reconnect to Claude.', '/reconnect', '!reconnect']) {
      expect(route(msg({ content }), paused, config)).toEqual({ control: { kind: 'reconnect' }, session: 'alpha' })
    }
    // In a thread with its own session, and in a thread without one.
    expect(route(msg({ channelId: 'T1', parentId: 'C1', content: '/reconnect' }), paused, config)).toEqual({ control: { kind: 'reconnect' }, session: 'alpha--fix' })
    expect(route(msg({ channelId: 'T9', parentId: 'C1', content: '/reconnect' }), paused, config)).toEqual({ control: { kind: 'reconnect' }, session: 'alpha' })
    expect(route(msg({ authorId: 'M1', content: 'reconnect to claude' }), paused, config)).toEqual({ drop: 'paused' })
    expect(route(msg({ content: 'hello' }), paused, config)).toEqual({ drop: 'paused' })
    expect(route(msg({ content: '/status' }), paused, config)).toEqual({ drop: 'paused' })
    expect(route(msg({ authorId: 'STRANGER', content: '/reconnect' }), paused, config)).toEqual({ drop: 'not a member' })
  })

  test('reconnect when not paused is still a control command', () => {
    expect(route(msg({ content: '/reconnect' }), records, config)).toEqual({ control: { kind: 'reconnect' }, session: 'alpha' })
    expect(route(msg({ authorId: 'M1', content: '/reconnect' }), records, config)).toEqual({ control: { kind: 'reconnect' }, session: 'alpha' })
  })

  test('control commands go to the session that owns the chat', () => {
    expect(route(msg({ content: '/mode plan' }), records, config)).toEqual({
      control: { kind: 'mode', mode: 'plan' },
      session: 'alpha',
    })
    expect(route(msg({ content: '!effort high', channelId: 'T1', parentId: 'C1' }), records, config)).toEqual({
      control: { kind: 'effort', effort: 'high' },
      session: 'alpha--fix',
    })
    // Non-owner gets the control route; planControl refuses it.
    expect(route(msg({ content: '/model opus', authorId: 'M1' }), records, config)).toEqual({
      control: { kind: 'model', model: 'opus' },
      session: 'alpha',
    })
  })

  test('cut-off phrase from a non-owner is dropped, never delivered', () => {
    expect('drop' in route(msg({ content: 'cut off from claude', authorId: 'M1' }), records, config)).toBe(true)
    expect(route(msg({ content: 'cut off from claude' }), records, config)).toEqual({
      control: { kind: 'cutoff' },
      session: 'alpha',
    })
  })

  test('non-member command is dropped before parsing', () => {
    expect(route(msg({ content: '/status', authorId: 'STRANGER' }), records, config)).toEqual({ drop: 'not a member' })
  })
})

describe('chatOwner', () => {
  test('matches route targets', () => {
    expect(chatOwner({ channelId: 'C1' }, records)?.name).toBe('alpha')
    expect(chatOwner({ channelId: 'T1', parentId: 'C1' }, records)?.name).toBe('alpha--fix')
    expect(chatOwner({ channelId: 'T2', parentId: 'C1' }, records)?.name).toBe('alpha')
    expect(chatOwner({ channelId: 'X' }, records)).toBeNull()
  })
})
