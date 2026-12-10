import { existsSync } from 'fs'
import { dirname, resolve } from 'path'
import type { Effort, PermissionMode } from './registry'

/** Stored permission mode to the value of `claude --permission-mode`. */
export const CLI_PERMISSION_MODE: Record<PermissionMode, string> = {
  auto: 'auto',
  acceptEdits: 'acceptEdits',
  manual: 'default',
  plan: 'plan',
}

export type Settings = { model?: string; effort?: Effort; mode: PermissionMode }

export type HeadlessOpts = Settings & { sessionId: string; cwd: string; prompt: string }
export type ForkOpts = Settings & {
  parentSessionId: string
  cwd: string
  name: string
  /** Git worktree name; omit for a plain fork. */
  worktree?: string
  prompt: string
}
export type RestartOpts = Settings & { jobId: string; sessionId: string; cwd: string; name: string; prompt: string }

/** The `claude` CLI recipes the bridge and CLI use. Tests replace it with a fake. */
export type Runner = {
  /** One turn in a session with no live process. Appends to the same transcript. */
  headless(opts: HeadlessOpts): Promise<void>
  /** Background fork of a session. Returns the fork's ids and working directory. */
  fork(opts: ForkOpts): Promise<{ sessionId: string; jobId: string; cwd: string }>
  /**
   * Relaunch a background session with new settings, same conversation. Returns the session id that
   * is running under the session's name afterwards, which can differ from the one it was given.
   */
  restart(opts: RestartOpts): Promise<{ sessionId: string; jobId: string }>
  /** Stop and remove a background session. */
  remove(jobId: string): Promise<void>
  /** Top folder of the git repository containing cwd, or null. */
  gitRoot(cwd: string): Promise<string | null>
}

function settingsArgs(s: Settings): string[] {
  const args: string[] = []
  if (s.model) args.push('--model', s.model)
  if (s.effort) args.push('--effort', s.effort)
  args.push('--permission-mode', CLI_PERMISSION_MODE[s.mode])
  return args
}

export function headlessArgs(o: HeadlessOpts): string[] {
  return ['-p', '--resume', o.sessionId, ...settingsArgs(o), '--', o.prompt]
}

export function forkArgs(o: ForkOpts): string[] {
  return [
    '--bg',
    '--resume', o.parentSessionId,
    '--fork-session',
    ...(o.worktree ? ['-w', o.worktree] : []),
    '-n', o.name,
    ...settingsArgs(o),
    '--', o.prompt,
  ]
}

export function restartArgs(o: RestartOpts): string[] {
  return ['--bg', '--resume', o.sessionId, '-n', o.name, ...settingsArgs(o), '--', o.prompt]
}

/** The 8-character job id from `claude --bg` output ("backgrounded · <id> · <name>"). */
export function parseJobId(stdout: string): string | null {
  return /backgrounded\s+\S+\s+([0-9a-f]{8})\b/.exec(stdout)?.[1] ?? null
}

/** Session id of the newest background session with this name started at or after `since` (ms). */
export function runningSessionId(agents: Agent[], name: string, since: number): string | null {
  const hits = agents
    .filter((a) => a.name === name && a.sessionId && (a.startedAt ?? 0) >= since - 5000)
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
  return hits[0]?.sessionId ?? null
}

export type Agent = { id?: string; sessionId?: string; name?: string; cwd?: string; state?: string; status?: string; startedAt?: number }

async function run(cmd: string[], cwd: string, timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  const timer = setTimeout(() => proc.kill(), timeoutMs)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { code, stdout, stderr }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type Worktree = { root: string; branch: string }

/** Rebuild a removed worktree at `path` on its branch, starting from the repository's current HEAD. */
export async function restoreWorktree(tree: Worktree, path: string): Promise<void> {
  const add = await run(['git', '-C', tree.root, 'worktree', 'add', '-b', tree.branch, path], tree.root, 30_000)
  if (add.code === 0) return
  const again = await run(['git', '-C', tree.root, 'worktree', 'add', path, tree.branch], tree.root, 30_000)
  if (again.code !== 0) throw new Error(`could not restore the worktree ${path}: ${(again.stderr || add.stderr).trim().split('\n').at(-1) ?? ''}`)
}

/** The repository and branch behind a linked worktree folder, or null when cwd is not one. */
async function worktreeOf(cwd: string): Promise<Worktree | null> {
  try {
    const [common, top, branch] = await Promise.all([
      run(['git', '-C', cwd, 'rev-parse', '--git-common-dir'], cwd, 10_000),
      run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], cwd, 10_000),
      run(['git', '-C', cwd, 'branch', '--show-current'], cwd, 10_000),
    ])
    if (common.code !== 0 || top.code !== 0 || !branch.stdout.trim()) return null
    const commonDir = resolve(cwd, common.stdout.trim())
    if (commonDir === resolve(top.stdout.trim(), '.git')) return null
    return { root: dirname(commonDir), branch: branch.stdout.trim() }
  } catch {
    return null
  }
}

export function createRunner(claude = 'claude', opts: { headlessTimeoutMs?: number } = {}): Runner {
  async function agents(): Promise<Agent[]> {
    const r = await run([claude, 'agents', '--json'], process.cwd(), 30_000)
    try {
      return JSON.parse(r.stdout) as Agent[]
    } catch {
      return []
    }
  }

  async function launchBg(args: string[], cwd: string, name: string, since: number) {
    const r = await run([claude, ...args], cwd, 60_000)
    if (r.code !== 0) throw new Error(`claude --bg failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
    const jobId = parseJobId(r.stdout)
    for (let i = 0; i < 60; i++) {
      const hit = (await agents()).find(
        (a) => (jobId ? a.id === jobId : a.name === name && (a.startedAt ?? 0) >= since - 5000) && a.sessionId,
      )
      if (hit) return { sessionId: hit.sessionId!, jobId: hit.id ?? jobId ?? '', cwd: hit.cwd ?? cwd }
      await sleep(500)
    }
    throw new Error(`started ${name} but could not find its session id in claude agents`)
  }

  return {
    async headless(o) {
      const r = await run([claude, ...headlessArgs(o)], o.cwd, opts.headlessTimeoutMs ?? 30 * 60_000)
      if (r.code !== 0) throw new Error(`claude -p exited ${r.code}: ${(r.stderr || r.stdout).trim().split('\n').at(-1) ?? ''}`)
    },
    async fork(o) {
      return launchBg(forkArgs(o), o.cwd, o.name, Date.now())
    },
    async restart(o) {
      const tree = await worktreeOf(o.cwd)
      await run([claude, 'stop', o.jobId], o.cwd, 30_000)
      await sleep(2000)
      await run([claude, 'rm', o.jobId], o.cwd, 30_000)
      // `claude rm` deletes a clean worktree and its branch; put it back so the session resumes in the same folder.
      if (tree && !existsSync(o.cwd)) await restoreWorktree(tree, o.cwd)
      const since = Date.now()
      const launched = await launchBg(restartArgs(o), o.cwd, o.name, since)
      const running = runningSessionId(await agents(), o.name, since)
      return { sessionId: running ?? launched.sessionId, jobId: launched.jobId }
    },
    async remove(jobId) {
      await run([claude, 'stop', jobId], process.cwd(), 30_000)
      await sleep(2000)
      await run([claude, 'rm', jobId], process.cwd(), 30_000)
    },
    async gitRoot(cwd) {
      try {
        const r = await run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], cwd, 10_000)
        return r.code === 0 ? r.stdout.trim() || null : null
      } catch {
        return null
      }
    },
  }
}
