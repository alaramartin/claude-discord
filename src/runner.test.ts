import { expect, test } from 'bun:test'
import { describe } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRunner, forkArgs, headlessArgs, parseJobId, restartArgs, runningSessionId, type Exec } from './runner'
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

describe('restart against a fake claude', () => {
  type Job = { id: string; sessionId: string; name: string; pid?: number; dirty?: boolean; startedAt?: number }

  function fakeClaude(jobs: Job[], opts: { copyOnResume?: boolean; stopTakes?: number } = {}) {
    const home = mkdtempSync(join(tmpdir(), 'cd-runner-'))
    for (const j of jobs) mkdirSync(join(home, 'jobs', j.id), { recursive: true })
    const log: string[] = []
    let pollsUntilStopped = opts.stopTakes ?? 0
    const alivePids = new Set(jobs.map((j) => j.pid).filter((p): p is number => !!p))
    const present = () => jobs.filter((j) => existsSync(join(home, 'jobs', j.id)))
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
    const exec: Exec = async (cmd) => {
      const [bin, sub, ...rest] = cmd
      if (bin === 'git') return { code: 1, stdout: '', stderr: 'not a git repo' }
      log.push(cmd.slice(1).join(' '))
      if (sub === 'agents') {
        if (pollsUntilStopped > 0 && --pollsUntilStopped === 0) alivePids.clear()
        return ok(JSON.stringify(present().map((j) => ({ id: j.id, sessionId: j.sessionId, name: j.name, startedAt: j.startedAt ?? 0, ...(j.pid && alivePids.has(j.pid) ? { pid: j.pid } : {}) }))))
      }
      if (sub === 'stop') {
        if (!opts.stopTakes) alivePids.clear()
        return ok(`stopped ${rest[0]}`)
      }
      if (sub === 'rm') {
        const j = present().find((x) => x.id === rest[0])
        if (j?.dirty) return { code: 1, stdout: `kept ${j.id} — its worktree is still at "/w"\n`, stderr: '' }
        rmSync(join(home, 'jobs', rest[0]), { recursive: true, force: true })
        return ok(`removed ${rest[0]}`)
      }
      if (sub === '--bg') {
        const sid = cmd[cmd.indexOf('--resume') + 1]
        const name = cmd[cmd.indexOf('-n') + 1]
        const copy = opts.copyOnResume || present().some((j) => j.sessionId === sid)
        const id = copy ? 'c0ffee00' : sid.slice(0, 8)
        const job = { id, sessionId: copy ? `${id}-copy` : sid, name, pid: 999, startedAt: Date.now() }
        const at = jobs.findIndex((j) => j.id === id)
        if (at >= 0) jobs.splice(at, 1)
        jobs.push(job)
        alivePids.add(999)
        mkdirSync(join(home, 'jobs', id), { recursive: true })
        return ok(`backgrounded · ${id} · ${name}\n`)
      }
      return ok()
    }
    const notes: string[] = []
    const runner = createRunner('claude', { claudeHome: home, exec, sleep: async () => {}, isAlive: (p) => alivePids.has(p), log: (l) => notes.push(l) })
    return { runner, log, notes, home, present }
  }

  const opts = { jobId: 'aaaa1111', sessionId: 'aaaa1111-0000-4000-8000-000000000000', cwd: '/w', name: 'proj--b', model: 'haiku', effort: 'low' as const, mode: 'plan' as const, prompt: 'p' }

  test('waits for the old job to exit, removes it, and resumes the same session id with every setting', async () => {
    const f = fakeClaude([{ id: 'aaaa1111', sessionId: opts.sessionId, name: 'proj--b', pid: 5 }], { stopTakes: 3 })
    const out = await f.runner.restart(opts)
    expect(out).toEqual({ sessionId: opts.sessionId, jobId: 'aaaa1111' })
    const rmAt = f.log.indexOf('rm aaaa1111')
    expect(f.log.slice(0, rmAt).filter((l) => l.startsWith('agents')).length).toBeGreaterThanOrEqual(3)
    expect(f.log.find((l) => l.startsWith('--bg'))).toBe(
      `--bg --resume ${opts.sessionId} -n proj--b --model haiku --effort low --permission-mode plan -- p`,
    )
  })

  test('a job kept because of work in its worktree: record dropped, worktree untouched, no copy', async () => {
    const f = fakeClaude([{ id: 'aaaa1111', sessionId: opts.sessionId, name: 'proj--b', dirty: true }])
    const out = await f.runner.restart(opts)
    expect(out.sessionId).toBe(opts.sessionId)
    expect(f.log.filter((l) => l.startsWith('rm')).length).toBe(1)
    expect(f.notes.join('\n')).toContain('removing the job record and keeping the worktree')
    expect(f.present().map((j) => j.id)).toEqual(['aaaa1111'])
    expect(f.present()[0].pid).toBe(999)
  })

  test('if a copy still starts, stale stopped records of this session are removed and others kept', async () => {
    const f = fakeClaude(
      [
        { id: 'aaaa1111', sessionId: opts.sessionId, name: 'proj--b' },
        { id: 'dddd4444', sessionId: opts.sessionId, name: 'proj--b' },
        { id: 'bbbb2222', sessionId: 'other', name: 'other' },
      ],
      { copyOnResume: true },
    )
    const out = await f.runner.restart(opts)
    expect(out).toEqual({ sessionId: 'c0ffee00-copy', jobId: 'c0ffee00' })
    expect(f.present().map((j) => j.id).sort()).toEqual(['bbbb2222', 'c0ffee00'])
    expect(f.notes.join('\n')).toContain('removing stale job record dddd4444')
  })
})

test('worktree list and Claude lock reasons', async () => {
  const { parseWorktreeList, claudeLockPid } = await import('./runner')
  const text = 'worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /r/.claude/worktrees/x\nHEAD bbb\ndetached\nlocked claude session x (pid 8443 start Fri Dec 18 01:01:25 2026)\n\nworktree /r/w\nHEAD ccc\nbranch refs/heads/w\nlocked\n'
  expect(parseWorktreeList(text)).toEqual([
    { path: '/r', head: 'aaa', branch: 'main' },
    { path: '/r/.claude/worktrees/x', head: 'bbb', locked: 'claude session x (pid 8443 start Fri Dec 18 01:01:25 2026)' },
    { path: '/r/w', head: 'ccc', branch: 'w', locked: '' },
  ])
  expect(claudeLockPid('claude session dining-menus (pid 8443 start Fri Dec 18 01:01:25 2026)')).toBe(8443)
  expect(claudeLockPid('')).toBeNull()
  expect(claudeLockPid('on a USB disk (pid 1)')).toBeNull()
})
