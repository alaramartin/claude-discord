import { describe, expect, test } from 'bun:test'
import {
  parseControl,
  planControl,
  NOT_OWNER,
  BYPASS_REFUSED,
  CUT_OFF_CONFIRMATION,
  RECONNECTED,
  ALREADY_CONNECTED,
  type ControlCommand,
  modelLine,
} from './control'
import type { SessionRecord } from './registry'

const session: SessionRecord = {
  name: 'alpha',
  kind: 'project',
  cwd: '/p/alpha',
  claudeSessionId: 'sid-alpha',
  channelId: 'C1',
  members: ['M1'],
  paused: false,
  permissionMode: 'auto',
  model: 'sonnet',
  effort: 'medium',
  createdAt: '2026-01-01T00:00:00.000Z',
}
const threadSession: SessionRecord = { ...session, name: 'alpha--fix', kind: 'thread', parent: 'alpha', threadId: 'T1' }

describe('model line', () => {
  test('the live model is shown when it differs from the saved setting', () => {
    expect(modelLine('haiku', 'claude-haiku-5-5')).toBe('haiku')
    expect(modelLine('claude-haiku-5-5', 'claude-haiku-5-5')).toBe('claude-haiku-5-5')
    expect(modelLine('haiku', 'claude-sonnet-5-5')).toBe('claude-sonnet-5-5 (saved setting: haiku)')
    expect(modelLine(undefined, 'claude-opus-5-5')).toBe('claude-opus-5-5 (saved setting: default)')
    expect(modelLine(undefined, null)).toBe('default')
    expect(modelLine('opus', null)).toBe('opus')
  })

  test('/status uses it', () => {
    const reply = planControl({ kind: 'status' }, { isOwner: true, session, host: 'desktop', liveModel: 'claude-opus-5-5' }).reply!
    expect(reply).toContain('Model: claude-opus-5-5 (saved setting: sonnet)')
  })
})

describe('parseControl', () => {
  const cases: [string, ControlCommand | null][] = [
    ['/mode auto', { kind: 'mode', mode: 'auto' }],
    ['!mode edits', { kind: 'mode', mode: 'acceptEdits' }],
    ['/MODE Ask', { kind: 'mode', mode: 'manual' }],
    ['  !mode plan  ', { kind: 'mode', mode: 'plan' }],
    ['/mode bypass', { kind: 'mode-bypass' }],
    ['!mode bypassPermissions', { kind: 'mode-bypass' }],
    ['/mode', { kind: 'mode-invalid', raw: '' }],
    ['/mode yolo', { kind: 'mode-invalid', raw: 'yolo' }],
    ['/model opus', { kind: 'model', model: 'opus' }],
    ['!model claude-opus-5-5', { kind: 'model', model: 'claude-opus-5-5' }],
    ['/model', { kind: 'model-missing' }],
    ['/effort high', { kind: 'effort', effort: 'high' }],
    ['!EFFORT XHigh', { kind: 'effort', effort: 'xhigh' }],
    ['/effort max', { kind: 'effort', effort: 'max' }],
    ['/effort huge', { kind: 'effort-invalid', raw: 'huge' }],
    ['/status', { kind: 'status' }],
    ['!Status', { kind: 'status' }],
    ['cut off from claude', { kind: 'cutoff' }],
    ['Cut off from Claude!', { kind: 'cutoff' }],
    ['  CUT OFF FROM CLAUDE.  ', { kind: 'cutoff' }],
    ['/cut off from claude', { kind: 'cutoff' }],
    ['!cut off from claude', { kind: 'cutoff' }],
    ['reconnect to claude', { kind: 'reconnect' }],
    ['  Reconnect to Claude!  ', { kind: 'reconnect' }],
    ['/reconnect', { kind: 'reconnect' }],
    ['!RECONNECT', { kind: 'reconnect' }],
    ['/reconnect now', null],
    ['reconnect', null],
    ['please reconnect to claude', null],
    ['please cut off from claude', null],
    ['cut off from claude now', null],
    ['hello', null],
    ['/help', null],
    ['what does /mode do?', null],
    ['/statusbar', null],
  ]
  for (const [input, expected] of cases) {
    test(JSON.stringify(input), () => expect(parseControl(input)).toEqual(expected))
  }
})

describe('planControl', () => {
  const owner = { isOwner: true, session, host: 'none' as const }
  const member = { isOwner: false, session, host: 'none' as const }

  test('mode for owner: outcome depends on where the session runs', () => {
    const bg = planControl({ kind: 'mode', mode: 'plan' }, { ...owner, host: 'background' })
    expect(bg.patch).toEqual({ name: 'alpha', set: { permissionMode: 'plan' } })
    expect(bg.restart).toBe('alpha')
    expect(bg.reply).toContain('Restarting')

    const none = planControl({ kind: 'mode', mode: 'plan' }, owner)
    expect(none.patch).toEqual({ name: 'alpha', set: { permissionMode: 'plan' } })
    expect(none.restart).toBeUndefined()
    expect(none.reply).toContain('next message')

    for (const host of ['desktop', 'terminal'] as const) {
      const p = planControl({ kind: 'mode', mode: 'plan' }, { ...owner, host })
      expect(p.patch).toEqual({ name: 'alpha', set: { permissionMode: 'plan' } })
      expect(p.restart).toBeUndefined()
      expect(p.reply).toContain('switched there')
      expect(p.reply).toContain(host === 'desktop' ? 'desktop app' : 'terminal')
    }
  })

  test('mode to the current mode does nothing but reply', () => {
    const plan = planControl({ kind: 'mode', mode: 'auto' }, owner)
    expect(plan.patch).toBeUndefined()
    expect(plan.restart).toBeUndefined()
    expect(plan.reply).toContain('Already')
  })

  test('model and effort for owner', () => {
    expect(planControl({ kind: 'model', model: 'opus' }, { ...owner, host: 'background' })).toMatchObject({
      patch: { name: 'alpha', set: { model: 'opus' } },
      restart: 'alpha',
    })
    expect(planControl({ kind: 'effort', effort: 'max' }, { ...owner, host: 'background' })).toMatchObject({
      patch: { name: 'alpha', set: { effort: 'max' } },
      restart: 'alpha',
    })
  })

  test('commands in a thread apply to the thread session', () => {
    const plan = planControl({ kind: 'model', model: 'opus' }, { isOwner: true, session: threadSession, host: 'background' })
    expect(plan.patch?.name).toBe('alpha--fix')
    expect(plan.restart).toBe('alpha--fix')
  })

  test('owner-only commands refused for non-owners, nothing changes', () => {
    const cmds: ControlCommand[] = [
      { kind: 'mode', mode: 'plan' },
      { kind: 'mode-bypass' },
      { kind: 'mode-invalid', raw: 'x' },
      { kind: 'model', model: 'opus' },
      { kind: 'model-missing' },
      { kind: 'effort', effort: 'high' },
      { kind: 'effort-invalid', raw: 'x' },
    ]
    for (const c of cmds) expect(planControl(c, member)).toEqual({ reply: NOT_OWNER })
  })

  test('bypass is always refused, owner included', () => {
    expect(planControl({ kind: 'mode-bypass' }, owner)).toEqual({ reply: BYPASS_REFUSED })
  })

  test('status for anyone', () => {
    for (const ctx of [owner, member]) {
      const reply = planControl({ kind: 'status' }, ctx).reply!
      expect(reply).toContain('alpha')
      expect(reply).toContain('sonnet')
      expect(reply).toContain('medium')
      expect(reply).toContain('auto')
    }
    const t = planControl({ kind: 'status' }, { isOwner: false, session: threadSession, host: 'background' }).reply!
    expect(t).toContain('branch of alpha')
    expect(t).toContain('Running: in the background')
    expect(planControl({ kind: 'status' }, { ...member, host: 'desktop' }).reply).toContain('Running: in the Claude desktop app')
    expect(planControl({ kind: 'status' }, member).reply).toContain('Running: not running')
    expect(planControl({ kind: 'status' }, member).reply).toContain('Paused: no')
  })

  test('status shows defaults', () => {
    const bare: SessionRecord = { ...session, model: undefined, effort: undefined, permissionMode: 'manual' }
    const reply = planControl({ kind: 'status' }, { isOwner: true, session: bare, host: 'none' }).reply!
    expect(reply).toContain('Model: default')
    expect(reply).toContain('Effort: default')
    expect(reply).toContain('ask before acting')
  })

  test('cut-off from owner pauses the project, also from a thread', () => {
    expect(planControl({ kind: 'cutoff' }, owner)).toEqual({ pauseProject: 'alpha', reply: CUT_OFF_CONFIRMATION })
    expect(planControl({ kind: 'cutoff' }, { isOwner: true, session: threadSession, host: 'none' }).pauseProject).toBe('alpha')
    expect(CUT_OFF_CONFIRMATION).toContain('the owner can send "reconnect to claude" here, or run claude-discord channel on')
  })

  test('reconnect: owner unpauses a paused project, even from a thread', () => {
    expect(planControl({ kind: 'reconnect' }, { ...owner, paused: true })).toEqual({ resumeProject: 'alpha', reply: RECONNECTED })
    expect(planControl({ kind: 'reconnect' }, { isOwner: true, session: threadSession, host: 'none', paused: true }).resumeProject).toBe('alpha')
  })

  test('reconnect when not paused, and from a non-owner', () => {
    expect(planControl({ kind: 'reconnect' }, owner)).toEqual({ reply: ALREADY_CONNECTED })
    expect(planControl({ kind: 'reconnect' }, member)).toEqual({ reply: NOT_OWNER })
  })

  test('cut-off from a non-owner does nothing at all', () => {
    expect(planControl({ kind: 'cutoff' }, member)).toEqual({})
  })
})
