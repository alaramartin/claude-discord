import { existsSync, realpathSync, rmSync } from 'fs'
import { dirname, join, resolve } from 'path'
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
export type StartOpts = Settings & {
  cwd: string
  name: string
  /** Git worktree name; omit to work in the folder itself. */
  worktree?: string
  prompt: string
}
export type RestartOpts = Settings & { jobId: string; sessionId: string; cwd: string; name: string; prompt: string }

/** The `claude` CLI recipes the bridge and CLI use. Tests replace it with a fake. */
export type Runner = {
  /** One turn in a session with no live process. Appends to the same transcript. */
  headless(opts: HeadlessOpts): Promise<void>
  /** A new background session (not a fork), in its own worktree when one is named. */
  start(opts: StartOpts): Promise<{ sessionId: string; jobId: string; cwd: string }>
  /** Background fork of a session. Returns the fork's ids and working directory. */
  fork(opts: ForkOpts): Promise<{ sessionId: string; jobId: string; cwd: string }>
  /**
   * Relaunch a background session with new settings, same conversation. Returns the session id that
   * is running under the session's name afterwards, which can differ from the one it was given.
   */
  restart(opts: RestartOpts): Promise<{ sessionId: string; jobId: string }>
  /** Stop and remove a background session. */
  remove(jobId: string): Promise<void>
  /**
   * Stop a background session and drop its job record, leaving its worktree and branch alone. Returns
   * false when the process is still running afterwards.
   */
  stop(jobId: string): Promise<boolean>
  /**
   * What is left in a linked git worktree, and with `remove`, remove it when it has nothing uncommitted
   * (untracked files included) and no commits missing from every remote. The branch is never deleted.
   * Null when cwd is not a linked worktree.
   */
  closeWorktree(cwd: string, remove: boolean): Promise<WorktreeState | null>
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

export function startArgs(o: StartOpts): string[] {
  return ['--bg', ...(o.worktree ? ['-w', o.worktree] : []), '-n', o.name, ...settingsArgs(o), '--', o.prompt]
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

export type ExecResult = { code: number; stdout: string; stderr: string }
export type Exec = (cmd: string[], cwd: string, timeoutMs?: number) => Promise<ExecResult>

/** Run a command and collect its output. */
export async function run(cmd: string[], cwd: string, timeoutMs = 120_000): Promise<ExecResult> {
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

export type WorktreeState = {
  path: string
  branch: string
  /** Uncommitted changes or untracked files. */
  dirty: boolean
  /** Commits on the branch that no remote has. */
  unpushed: number
  removed: boolean
}

/** Rebuild a removed worktree at `path` on its branch, starting from the repository's current HEAD. */
export async function restoreWorktree(tree: Worktree, path: string, exec: Exec = run): Promise<void> {
  const add = await exec(['git', '-C', tree.root, 'worktree', 'add', '-b', tree.branch, path], tree.root, 30_000)
  if (add.code === 0) return
  const again = await exec(['git', '-C', tree.root, 'worktree', 'add', path, tree.branch], tree.root, 30_000)
  if (again.code !== 0) throw new Error(`could not restore the worktree ${path}: ${(again.stderr || add.stderr).trim().split('\n').at(-1) ?? ''}`)
}

/** The repository and branch behind a linked worktree folder, or null when cwd is not one. */
async function worktreeOf(cwd: string, exec: Exec = run): Promise<Worktree | null> {
  try {
    const [common, top, branch] = await Promise.all([
      exec(['git', '-C', cwd, 'rev-parse', '--git-common-dir'], cwd, 10_000),
      exec(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], cwd, 10_000),
      exec(['git', '-C', cwd, 'branch', '--show-current'], cwd, 10_000),
    ])
    if (common.code !== 0 || top.code !== 0 || !branch.stdout.trim()) return null
    const real = (p: string) => {
      try {
        return realpathSync(p)
      } catch {
        return p
      }
    }
    const commonDir = real(resolve(cwd, common.stdout.trim()))
    if (commonDir === real(resolve(top.stdout.trim(), '.git'))) return null
    return { root: dirname(commonDir), branch: branch.stdout.trim() }
  } catch {
    return null
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export type RunnerOpts = {
  headlessTimeoutMs?: number
  /** Claude Code's state folder; background job records live in its jobs/ folder. */
  claudeHome?: string
  exec?: Exec
  sleep?: (ms: number) => Promise<void>
  isAlive?: (pid: number) => boolean
  log?: (line: string) => void
}

export function createRunner(claude = 'claude', opts: RunnerOpts = {}): Runner {
  const exec = opts.exec ?? run
  const wait = opts.sleep ?? sleep
  const alive = opts.isAlive ?? pidAlive
  const log = opts.log ?? (() => {})
  const here = () => process.cwd()

  async function list(all: boolean): Promise<Agent[]> {
    const r = await exec([claude, 'agents', '--json', ...(all ? ['--all'] : [])], here(), 30_000)
    try {
      return JSON.parse(r.stdout) as Agent[]
    } catch {
      return []
    }
  }
  const agents = () => list(false)

  /** Background job record still listed (running or finished). */
  const listed = async (jobId: string) => (await list(true)).find((a) => a.id === jobId) ?? null
  const running = (a: Agent | null) => !!a && typeof (a as { pid?: number }).pid === 'number' && alive((a as { pid: number }).pid)

  /**
   * Remove a finished job's record from Claude Code's job list without touching its worktree. Used
   * when `claude rm` keeps a job because its worktree has work in it.
   */
  function dropJobRecord(jobId: string): void {
    if (!/^[0-9a-f]{8}$/.test(jobId) || !opts.claudeHome) return
    rmSync(join(opts.claudeHome, 'jobs', jobId), { recursive: true, force: true })
  }

  /** `claude stop`, then wait up to 20 seconds for the process to exit. Returns whether it did. */
  async function stopJob(jobId: string): Promise<boolean> {
    await exec([claude, 'stop', jobId], here(), 30_000)
    for (let i = 0; i < 40; i++) {
      if (!running(await listed(jobId))) return true
      await wait(500)
    }
    return !running(await listed(jobId))
  }

  async function launchBg(args: string[], cwd: string, name: string, since: number) {
    const r = await exec([claude, ...args], cwd, 60_000)
    if (r.code !== 0) throw new Error(`claude --bg failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
    const jobId = parseJobId(r.stdout)
    for (let i = 0; i < 60; i++) {
      const hit = (await agents()).find(
        (a) => (jobId ? a.id === jobId : a.name === name && (a.startedAt ?? 0) >= since - 5000) && a.sessionId,
      )
      if (hit) return { sessionId: hit.sessionId!, jobId: hit.id ?? jobId ?? '', cwd: hit.cwd ?? cwd }
      await wait(500)
    }
    throw new Error(`started ${name} but could not find its session id in claude agents`)
  }

  return {
    async headless(o) {
      const r = await exec([claude, ...headlessArgs(o)], o.cwd, opts.headlessTimeoutMs ?? 30 * 60_000)
      if (r.code !== 0) throw new Error(`claude -p exited ${r.code}: ${(r.stderr || r.stdout).trim().split('\n').at(-1) ?? ''}`)
    },
    async fork(o) {
      return launchBg(forkArgs(o), o.cwd, o.name, Date.now())
    },
    async start(o) {
      return launchBg(startArgs(o), o.cwd, o.name, Date.now())
    },
    /*
     * `claude --bg --resume <id>` with flags starts a copy under a new session id whenever a job record
     * for that session still exists. `claude rm` keeps the record when the job's worktree has uncommitted
     * changes or unpushed commits, so the old job must be confirmed gone before relaunching.
     */
    async restart(o) {
      const tree = await worktreeOf(o.cwd, exec)
      await stopJob(o.jobId)
      for (let i = 0; i < 3 && (await listed(o.jobId)); i++) {
        const rm = await exec([claude, 'rm', o.jobId], here(), 30_000)
        if (!(await listed(o.jobId))) break
        // "kept <id>": the worktree has work in it, and asking again will not change that.
        if (/^kept\b/m.test(rm.stdout + rm.stderr)) break
        await wait(2000)
      }
      if (await listed(o.jobId)) {
        log(`${o.name}: claude rm kept job ${o.jobId} (its worktree has work in it); removing the job record and keeping the worktree`)
        dropJobRecord(o.jobId)
      }
      // `claude rm` deletes a clean worktree and its branch; put it back so the session resumes in the same folder.
      if (tree && !existsSync(o.cwd)) await restoreWorktree(tree, o.cwd, exec)
      const since = Date.now()
      const launched = await launchBg(restartArgs(o), o.cwd, o.name, since)
      const current = runningSessionId(await agents(), o.name, since) ?? launched.sessionId
      // A copy can still appear if the old record could not be removed; drop stale stopped jobs of this session.
      for (const a of await list(true)) {
        if (a.id && a.id !== launched.jobId && a.name === o.name && !running(a) && (a.id === o.jobId || a.sessionId === o.sessionId)) {
          log(`${o.name}: removing stale job record ${a.id}`)
          dropJobRecord(a.id)
        }
      }
      return { sessionId: current, jobId: launched.jobId }
    },
    async remove(jobId) {
      await exec([claude, 'stop', jobId], here(), 30_000)
      await wait(2000)
      await exec([claude, 'rm', jobId], here(), 30_000)
    },
    async stop(jobId) {
      // `claude rm` would delete a clean worktree together with its branch, so only the job record goes.
      if (!(await stopJob(jobId))) return false
      dropJobRecord(jobId)
      return true
    },
    async closeWorktree(cwd, remove) {
      const tree = await worktreeOf(cwd, exec)
      if (!tree) return null
      const state: WorktreeState = { path: cwd, branch: tree.branch, dirty: true, unpushed: 0, removed: false }
      const status = await exec(['git', '-C', cwd, 'status', '--porcelain'], cwd, 30_000)
      if (status.code !== 0) return state
      state.dirty = status.stdout.trim() !== ''
      const ahead = await exec(['git', '-C', cwd, 'rev-list', '--count', 'HEAD', '--not', '--remotes'], cwd, 30_000)
      // When git cannot tell, count it as unpushed so the worktree stays.
      state.unpushed = ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 1
      if (!remove || state.dirty || state.unpushed > 0) return state
      // Without --force, git refuses to remove a worktree with changes. The branch stays.
      const rm = await exec(['git', '-C', tree.root, 'worktree', 'remove', cwd], tree.root, 30_000)
      state.removed = rm.code === 0 && !existsSync(cwd)
      if (!state.removed) log(`could not remove the worktree ${cwd}: ${(rm.stderr || rm.stdout).trim().split('\n').at(-1) ?? ''}`)
      return state
    },
    async gitRoot(cwd) {
      try {
        const r = await exec(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], cwd, 10_000)
        return r.code === 0 ? r.stdout.trim() || null : null
      } catch {
        return null
      }
    },
  }
}
