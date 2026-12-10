import { expect, test } from 'bun:test'
import { forkArgs, headlessArgs, parseJobId, restartArgs, runningSessionId } from './runner'
import { plistText } from './launchd'

test('headless turn', () => {
  expect(headlessArgs({ sessionId: 'S', cwd: '/w', mode: 'manual', model: 'opus', effort: 'high', prompt: '-x' })).toEqual([
    '-p', '--resume', 'S', '--model', 'opus', '--effort', 'high', '--permission-mode', 'default', '--', '-x',
  ])
  expect(headlessArgs({ sessionId: 'S', cwd: '/w', mode: 'auto', prompt: 'hi' })).toEqual(['-p', '--resume', 'S', '--permission-mode', 'auto', '--', 'hi'])
})

test('fork with and without a worktree', () => {
  const base = { parentSessionId: 'P', cwd: '/w', name: 'proj--fix', mode: 'acceptEdits' as const, prompt: 'go' }
  expect(forkArgs({ ...base, worktree: 'fix', model: 'haiku', effort: 'low' })).toEqual([
    '--bg', '--resume', 'P', '--fork-session', '-w', 'fix', '-n', 'proj--fix', '--model', 'haiku', '--effort', 'low', '--permission-mode', 'acceptEdits', '--', 'go',
  ])
  expect(forkArgs(base)).not.toContain('-w')
})

test('restart resumes the same session id', () => {
  expect(restartArgs({ jobId: 'j', sessionId: 'S', cwd: '/w', name: 'n', mode: 'plan', prompt: 'p' })).toEqual([
    '--bg', '--resume', 'S', '-n', 'n', '--permission-mode', 'plan', '--', 'p',
  ])
})

test('parseJobId', () => {
  expect(parseJobId('Starting background service…\nbackgrounded · fe76d390 · cdtest-fx\n')).toBe('fe76d390')
  expect(parseJobId('nothing')).toBeNull()
})

test('LaunchAgent plist', () => {
  const text = plistText({
    program: ['/opt/bun', '/code/claude-discord/bin/claude-discord', 'bridge'],
    env: { PATH: '/usr/bin:/opt/bin', HOME: '/Users/me', CLAUDE_DISCORD_HOME: '/a&b' },
    log: '/Users/me/Library/Logs/claude-discord/bridge.log',
    workingDirectory: '/Users/me',
  })
  expect(text).toStartWith('<?xml version="1.0" encoding="UTF-8"?>')
  expect(text).toContain('<string>com.claude-discord.bridge</string>')
  expect(text).toContain('    <string>/opt/bun</string>\n    <string>/code/claude-discord/bin/claude-discord</string>\n    <string>bridge</string>')
  expect(text).toContain('<key>PATH</key>\n    <string>/usr/bin:/opt/bin</string>')
  expect(text).toContain('<string>/a&amp;b</string>')
  expect(text).toContain('<key>RunAtLoad</key>\n  <true/>')
  expect(text).toContain('<key>KeepAlive</key>\n  <true/>')
  expect(text).toContain('<key>StandardOutPath</key>\n  <string>/Users/me/Library/Logs/claude-discord/bridge.log</string>')
  expect(text.trimEnd()).toEndWith('</plist>')
})

test('restoreWorktree rebuilds a removed worktree on its branch', async () => {
  const { mkdtempSync, existsSync, realpathSync } = await import('fs')
  const { tmpdir } = await import('os')
  const { join } = await import('path')
  const { restoreWorktree } = await import('./runner')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cd-wt-')))
  const git = (...a: string[]) => Bun.spawnSync(['git', '-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a])
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'x')
  const path = join(root, '.claude', 'worktrees', 'w')
  await restoreWorktree({ root, branch: 'worktree-w' }, path)
  expect(existsSync(path)).toBe(true)
  expect(Bun.spawnSync(['git', '-C', path, 'branch', '--show-current']).stdout.toString().trim()).toBe('worktree-w')
  Bun.spawnSync(['git', '-C', root, 'worktree', 'remove', path])
  await restoreWorktree({ root, branch: 'worktree-w' }, path)
  expect(existsSync(path)).toBe(true)
})

test('runningSessionId takes the newest session with that name started since the restart', () => {
  const agents = [
    { id: 'a', name: 'proj', sessionId: 'OLD', startedAt: 1_000 },
    { id: 'b', name: 'proj', sessionId: 'NEW', startedAt: 100_000 },
    { id: 'c', name: 'other', sessionId: 'X', startedAt: 200_000 },
  ]
  expect(runningSessionId(agents, 'proj', 99_000)).toBe('NEW')
  expect(runningSessionId(agents, 'proj', 500_000)).toBeNull()
  expect(runningSessionId([{ name: 'proj', startedAt: 100_000 }], 'proj', 99_000)).toBeNull()
})
