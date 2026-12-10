import { describe, expect, test } from 'bun:test'
import { branchOf, buildClaudeArgs, createSessions } from './sessions'
import type { SessionRecord } from './registry'

const base: SessionRecord = {
  name: 'alpha',
  kind: 'project',
  cwd: '/p',
  members: [],
  paused: false,
  permissionMode: 'auto',
  createdAt: '2026-01-01T00:00:00.000Z',
}

const common = (name: string) => ['-n', name, '--remote-control', name, '--allowedTools', 'mcp__claude-discord__*']

describe('buildClaudeArgs', () => {
  test('minimal record', () => {
    expect(buildClaudeArgs(base)).toEqual(['--permission-mode', 'auto', ...common('alpha')])
  })

  test('model, effort, mode mapping and resume', () => {
    const r = { ...base, model: 'opus', effort: 'xhigh' as const, permissionMode: 'manual' as const, claudeSessionId: 'S1' }
    expect(buildClaudeArgs(r)).toEqual([
      '--model', 'opus', '--effort', 'xhigh', '--permission-mode', 'default', ...common('alpha'), '--resume', 'S1',
    ])
    expect(buildClaudeArgs({ ...base, permissionMode: 'acceptEdits' })[1]).toBe('acceptEdits')
    expect(buildClaudeArgs({ ...base, permissionMode: 'plan' })[1]).toBe('plan')
  })

  test('fork with worktree resumes the parent conversation, not its own', () => {
    const t: SessionRecord = { ...base, name: 'alpha--fix', kind: 'thread', parent: 'alpha', claudeSessionId: 'OWN' }
    expect(buildClaudeArgs(t, { forkFrom: 'PARENT', worktree: 'fix' })).toEqual([
      '--permission-mode', 'auto', ...common('alpha--fix'), '--resume', 'PARENT', '--fork-session', '-w', 'fix',
    ])
    expect(buildClaudeArgs(t, { forkFrom: 'PARENT' })).not.toContain('-w')
  })

  test('worktree without fork is refused', () => {
    expect(() => buildClaudeArgs(base, { worktree: 'x' })).toThrow()
  })

  test('initial prompt goes after --', () => {
    const args = buildClaudeArgs(base, { initialPrompt: '--help me' })
    expect(args.slice(-2)).toEqual(['--', '--help me'])
  })

  test('branchOf', () => {
    expect(branchOf('alpha--fix-login')).toBe('fix-login')
    expect(branchOf('alpha')).toBe('alpha')
  })
})

test('stub sessions throw not implemented', async () => {
  const s = createSessions()
  await expect(s.start('a')).rejects.toThrow('not implemented')
  await expect(s.restart('a')).rejects.toThrow('not implemented')
  await expect(s.fork('a', 'a--b')).rejects.toThrow('not implemented')
  await expect(s.stop('a')).rejects.toThrow('not implemented')
  await expect(s.isRunning('a')).rejects.toThrow('not implemented')
})
