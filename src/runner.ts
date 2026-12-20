import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'fs'
import { join, resolve } from 'path'
import type { Effort, PermissionMode, SessionRecord } from './registry'
import { findTranscript, latestWorktree, readEntries } from './transcript'
import { settleBranch, type BranchFate } from './branch-cleanup'
import type { GitHub } from './github'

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
/** Start a stopped background session again with one prompt. It runs with the options saved in its job record. */
export type WakeOpts = { sessionId: string; cwd: string; prompt: string }
export type WakeResult = {
  /** Exit code of `claude --bg`. */
  code: number
  /** True when `claude --bg` was killed for taking too long; it may have started the session anyway. */
  timedOut: boolean
  /** The job id `claude --bg` printed, when it printed one. */
  jobId: string | null
  /** Session id running under that job id, when `claude agents` showed it. */
  sessionId: string | null
  /** Claude Code said it started a copy under another id instead of continuing the session. */
  copy: boolean
  /** Last line of the output, for the log. */
  detail: string
}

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
  /**
   * Continue a background session that has a job record and no process, with `prompt` as its next
   * turn, in the job's own process. Rejects only when `claude` could not be run at all, so nothing
   * started; every other outcome comes back for the caller to check.
   */
  wake(opts: WakeOpts): Promise<WakeResult>
  /** Stop and remove a background session. */
  remove(jobId: string): Promise<void>
  /**
   * Stop a background session's process, leaving its job record, worktree and branch alone. Returns
   * false when the process is still running afterwards. `clearJob` removes the job record.
   */
  stop(jobId: string): Promise<boolean>
  /**
   * Remove a job record from Claude Code's job list. With `worktreeGone`, `claude rm` does it (it also
   * clears the job from the Claude app); the branch named in `branch`, given only for a branch that is
   * to be kept, is put back at its commit if `claude rm` deleted it. Otherwise, or when `claude rm`
   * leaves the record, the job folder is deleted.
   */
  clearJob(jobId: string, o: { worktreeGone: boolean; branch?: { repo: string; name: string } }): Promise<'removed' | 'dropped' | 'none'>
  /**
   * What is left in the linked git worktree containing `cwd`, and with `remove`, remove it when it has
   * nothing uncommitted (untracked files included), no commits missing from every remote, and `inUse`
   * (given the worktree's top folder) is false. A lock written by a Claude session whose process has
   * exited is lifted first; any other lock keeps the worktree. The branch is left for settleBranch, and
   * the main working tree is never touched. Null when cwd is not inside a linked worktree.
   */
  closeWorktree(cwd: string, remove: boolean, inUse?: (path: string) => boolean): Promise<WorktreeState | null>
  /** Top folder of the git repository containing cwd, or null. */
  gitRoot(cwd: string): Promise<string | null>
  /**
   * Delete a thread's local branch when its worktree is gone and its work is shown to be merged, else
   * keep it; see settleBranch in branch-cleanup.ts. Null when the branch does not exist.
   */
  settleBranch(o: { repo: string; branch: string; worktreeGone: boolean }, github?: Pick<GitHub, 'remote' | 'branchPrs'>): Promise<BranchFate | null>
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

/**
 * `claude --bg --resume <id> -- <prompt>` with no other flags. Claude Code then continues the job under
 * the same session id and job record, with the options saved in it. Any flag makes it start a copy.
 */
export function wakeArgs(o: WakeOpts): string[] {
  return ['--bg', '--resume', o.sessionId, '--', o.prompt]
}

/** Flags a job record may have saved for the bridge to start it again: the ones the bridge itself passes. */
const WAKE_FLAGS = new Set(['-n', '--name', '--model', '--effort', '--permission-mode'])

/**
 * Whether starting this job again with its saved options gives the record's settings: the same
 * permission mode, and the record's model and effort wherever the record names one. False when the job
 * saved no options, or any option other than name, model, effort and permission mode.
 */
export function savedOptionsFit(flags: unknown, s: Settings): boolean {
  if (!Array.isArray(flags) || flags.length % 2 !== 0) return false
  const saved = new Map<string, string>()
  for (let i = 0; i < flags.length; i += 2) {
    const [k, v] = [flags[i], flags[i + 1]]
    if (typeof k !== 'string' || typeof v !== 'string' || !WAKE_FLAGS.has(k)) return false
    saved.set(k, v)
  }
  if (saved.get('--permission-mode') !== CLI_PERMISSION_MODE[s.mode]) return false
  if (s.model && saved.get('--model') !== s.model) return false
  if (s.effort && saved.get('--effort') !== s.effort) return false
  return true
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

export type ExecResult = { code: number; stdout: string; stderr: string; /** Killed for running past its time limit. */ timedOut?: boolean }
export type Exec = (cmd: string[], cwd: string, timeoutMs?: number) => Promise<ExecResult>

/** Run a command and collect its output. */
export async function run(cmd: string[], cwd: string, timeoutMs = 120_000): Promise<ExecResult> {
  const proc = Bun.spawn(cmd, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  let timedOut = false
  const timer = setTimeout(() => ((timedOut = true), proc.kill()), timeoutMs)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { code, stdout, stderr, ...(timedOut ? { timedOut } : {}) }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type Worktree = {
  /** The repository's main working tree. */
  root: string
  /** The linked worktree's top folder. */
  path?: string
  /** Empty on a detached HEAD. */
  branch: string
  /** Short commit id of HEAD. */
  head?: string
  /** Lock reason, empty when locked without one; absent when not locked. */
  locked?: string
}

export type WorktreeState = {
  path: string
  /** The repository's main working tree. */
  root?: string
  /** Empty on a detached HEAD; `head` then names the commit. */
  branch: string
  head?: string
  /** Uncommitted changes or untracked files. */
  dirty: boolean
  /** Commits on the branch that no remote has. */
  unpushed: number
  removed: boolean
  /** Kept because another session works in it. */
  inUse?: boolean
  /** Kept because it is locked: the lock's reason, possibly empty. */
  locked?: string
  /** Kept because `git worktree remove` failed: git's last line. */
  refused?: string
}

/** Rebuild a removed worktree at `path` on its branch, starting from the repository's current HEAD. */
export async function restoreWorktree(tree: Worktree, path: string, exec: Exec = run): Promise<void> {
  const add = await exec(['git', '-C', tree.root, 'worktree', 'add', '-b', tree.branch, path], tree.root, 30_000)
  if (add.code === 0) return
  const again = await exec(['git', '-C', tree.root, 'worktree', 'add', path, tree.branch], tree.root, 30_000)
  if (again.code !== 0) throw new Error(`could not restore the worktree ${path}: ${(again.stderr || add.stderr).trim().split('\n').at(-1) ?? ''}`)
}

const real = (p: string) => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** One entry of `git worktree list --porcelain`. The first entry is always the main working tree. */
type ListedWorktree = { path: string; head?: string; branch?: string; locked?: string }

export function parseWorktreeList(text: string): ListedWorktree[] {
  const out: ListedWorktree[] = []
  for (const block of text.split(/\n\s*\n/)) {
    let cur: ListedWorktree | null = null
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) cur = { path: line.slice('worktree '.length) }
      else if (!cur) continue
      else if (line.startsWith('HEAD ')) cur.head = line.slice(5)
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
      else if (line === 'locked' || line.startsWith('locked ')) cur.locked = line.slice(7)
    }
    if (cur) out.push(cur)
  }
  return out
}

/**
 * The linked worktree that contains `cwd`, or null when cwd is not inside one. Git's own data decides:
 * the folder's git dir must differ from the repository's common dir, and its top folder must be listed
 * by `git worktree list` as a linked worktree, not the main working tree. Works on a detached HEAD.
 */
export async function worktreeOf(cwd: string, exec: Exec = run): Promise<Worktree | null> {
  try {
    if (!existsSync(cwd)) return null
    const r = await exec(['git', '-C', cwd, 'rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'], cwd, 10_000)
    if (r.code !== 0) return null
    const [gitDir, common, top] = r.stdout.split('\n').map((l) => l.trim())
    if (!gitDir || !common || !top) return null
    if (real(resolve(cwd, gitDir)) === real(resolve(cwd, common))) return null
    const listed = await exec(['git', '-C', top, 'worktree', 'list', '--porcelain'], top, 10_000)
    if (listed.code !== 0) return null
    const trees = parseWorktreeList(listed.stdout)
    const main = trees[0]
    if (!main || real(main.path) === real(top)) return null
    const hit = trees.slice(1).find((t) => real(t.path) === real(top))
    if (!hit) return null
    return {
      root: main.path,
      path: top,
      branch: hit.branch ?? '',
      head: hit.head ? hit.head.slice(0, 7) : '',
      ...(hit.locked !== undefined ? { locked: hit.locked } : {}),
    }
  } catch {
    return null
  }
}

/** What a background job's `<claudeHome>/jobs/<id>/state.json` says about it. */
export type JobRecord = {
  id: string
  sessionId?: string
  resumeSessionId?: string
  cwd?: string
  worktreePath?: string
  worktreeBranch?: string
  state?: string
  /** The options Claude Code starts the job with again, as saved in the record. */
  respawnFlags?: unknown
}

/** The background job records whose session id (or the session they resume) is one of `sessionIds`. */
export function jobsOfSession(claudeHome: string, sessionIds: string[]): JobRecord[] {
  const dir = join(claudeHome, 'jobs')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const ids = new Set(sessionIds.filter(Boolean))
  const out: JobRecord[] = []
  for (const id of names) {
    if (!/^[0-9a-f]{8}$/.test(id)) continue
    try {
      const d = JSON.parse(readFileSync(join(dir, id, 'state.json'), 'utf8')) as Record<string, unknown>
      const str = (k: string) => (typeof d[k] === 'string' && d[k] ? (d[k] as string) : undefined)
      const job: JobRecord = { id, sessionId: str('sessionId'), resumeSessionId: str('resumeSessionId'), cwd: str('cwd'), worktreePath: str('worktreePath'), worktreeBranch: str('worktreeBranch'), state: str('state'), respawnFlags: d.respawnFlags }
      if ((job.sessionId && ids.has(job.sessionId)) || (job.resumeSessionId && ids.has(job.resumeSessionId))) out.push(job)
    } catch {}
  }
  return out
}

/**
 * The folder to look for a thread's worktree in: the record's worktree, else the one its transcript's
 * worktree-state entries named, else the one a job record of its session names, else the record's own
 * folder. Git decides with worktreeOf whether it is a linked worktree.
 */
export function worktreeOfRecord(
  claudeHome: string,
  rec: SessionRecord,
  jobs: JobRecord[] = jobsOfSession(claudeHome, [rec.claudeSessionId]),
  log: (line: string) => void = () => {},
): string {
  if (rec.worktree) return rec.worktree
  try {
    const path = findTranscript(claudeHome, rec.claudeSessionId)
    const found = path ? latestWorktree(readEntries(path), rec.claudeSessionId) : undefined
    if (found) return found
  } catch (err) {
    log(`${rec.name}: reading the transcript for its worktree: ${err instanceof Error ? err.message : err}`)
  }
  return jobs.find((j) => j.worktreePath)?.worktreePath ?? rec.cwd
}

/**
 * The git branch a thread's session works on: its linked worktree's branch, or the folder's own branch
 * when it has no worktree. Null on a detached HEAD, outside git, or when the worktree it names is not
 * a linked worktree git knows, since a leftover folder inside the main checkout would read as that.
 */
export async function threadBranch(claudeHome: string, rec: SessionRecord, exec: Exec = run): Promise<string | null> {
  const path = worktreeOfRecord(claudeHome, rec)
  const tree = await worktreeOf(path, exec)
  if (tree) return tree.branch || null
  if (path !== rec.cwd) return null
  const r = await exec(['git', '-C', rec.cwd, 'branch', '--show-current'], rec.cwd, 10_000).catch(() => null)
  return r && r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null
}

/** Pid of the Claude Code session that wrote this lock reason ("claude session <name> (pid <n> start …)"), else null. */
export function claudeLockPid(reason: string): number | null {
  const m = /^claude session \S.* \(pid (\d+)(?: start [^)]*)?\)$/.exec(reason.trim())
  return m ? Number(m[1]) : null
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
    const dir = jobDir(jobId)
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  function jobDir(jobId: string): string | null {
    return /^[0-9a-f]{8}$/.test(jobId) && opts.claudeHome ? join(opts.claudeHome, 'jobs', jobId) : null
  }
  const lastLine = (r: ExecResult) => (r.stderr || r.stdout).trim().split('\n').at(-1) ?? ''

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
      if (tree?.branch && !existsSync(o.cwd)) await restoreWorktree(tree, o.cwd, exec)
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
    async wake(o) {
      const r = await exec([claude, ...wakeArgs(o)], o.cwd, 60_000)
      const out = `${r.stdout}\n${r.stderr}`
      const jobId = parseJobId(out)
      let sessionId: string | null = null
      for (let i = 0; jobId && !r.timedOut && r.code === 0 && i < 20 && !sessionId; i++) {
        sessionId = (await agents()).find((a) => a.id === jobId && a.sessionId)?.sessionId ?? null
        if (!sessionId) await wait(500)
      }
      return { code: r.code, timedOut: !!r.timedOut, jobId, sessionId, copy: /started a copy/i.test(out), detail: lastLine(r) }
    },
    async remove(jobId) {
      await exec([claude, 'stop', jobId], here(), 30_000)
      await wait(2000)
      const rm = await exec([claude, 'rm', jobId], here(), 30_000)
      if (jobDir(jobId) && existsSync(jobDir(jobId)!)) {
        log(`job ${jobId}: claude rm left the job record (${lastLine(rm)}); deleting it`)
        dropJobRecord(jobId)
      }
    },
    async stop(jobId) {
      return stopJob(jobId)
    },
    async clearJob(jobId, o) {
      const dir = jobDir(jobId)
      if (!dir || !existsSync(dir)) return 'none'
      if (o.worktreeGone) {
        const commitOf = async (b: { repo: string; name: string }) => {
          const r = await exec(['git', '-C', b.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${b.name}^{commit}`], b.repo, 10_000).catch(() => null)
          return r && r.code === 0 ? r.stdout.trim() || null : null
        }
        const b = o.branch && existsSync(o.branch.repo) ? o.branch : undefined
        const commit = b ? await commitOf(b) : null
        const rm = await exec([claude, 'rm', jobId], here(), 30_000)
        // `claude rm` deletes a job's branch together with a clean worktree; a branch that is to be kept is put back.
        if (b && commit && !(await commitOf(b))) {
          const back = await exec(['git', '-C', b.repo, 'branch', b.name, commit], b.repo, 10_000)
          log(back.code === 0 ? `job ${jobId}: claude rm deleted the branch ${b.name}; recreated it at ${commit}` : `job ${jobId}: could not recreate the branch ${b.name} at ${commit}: ${lastLine(back)}`)
        }
        if (rm.code === 0 && !existsSync(dir)) return 'removed'
        log(`job ${jobId}: claude rm did not remove the job record (${lastLine(rm)}); deleting its folder`)
      }
      dropJobRecord(jobId)
      return 'dropped'
    },
    async closeWorktree(cwd, remove, inUse) {
      const tree = await worktreeOf(cwd, exec)
      if (!tree?.path) return null
      const path = tree.path
      // Never act on the main working tree, whatever the recorded path said.
      if (real(path) === real(tree.root)) return null
      const state: WorktreeState = { path, root: tree.root, branch: tree.branch, ...(tree.head ? { head: tree.head } : {}), dirty: true, unpushed: 0, removed: false }
      const status = await exec(['git', '-C', path, 'status', '--porcelain'], path, 30_000)
      if (status.code !== 0) return state
      state.dirty = status.stdout.trim() !== ''
      const ahead = await exec(['git', '-C', path, 'rev-list', '--count', 'HEAD', '--not', '--remotes'], path, 30_000)
      // When git cannot tell, count it as unpushed so the worktree stays.
      state.unpushed = ahead.code === 0 && /^\d+$/.test(ahead.stdout.trim()) ? Number(ahead.stdout.trim()) : 1
      if (!remove || state.dirty || state.unpushed > 0) return state
      if (inUse?.(path)) {
        state.inUse = true
        return state
      }
      let unlocked = false
      if (tree.locked !== undefined) {
        // Claude Code locks a worktree for its session. Lift only a lock whose process has exited.
        const pid = claudeLockPid(tree.locked)
        if (pid === null || alive(pid)) {
          state.locked = tree.locked
          return state
        }
        const un = await exec(['git', '-C', tree.root, 'worktree', 'unlock', path], tree.root, 30_000)
        if (un.code !== 0) {
          state.locked = tree.locked
          return state
        }
        unlocked = true
      }
      // Without --force, git refuses to remove a worktree with changes. The branch stays.
      const rm = await exec(['git', '-C', tree.root, 'worktree', 'remove', path], tree.root, 30_000)
      state.removed = rm.code === 0 && !existsSync(path)
      if (!state.removed) {
        state.refused = (rm.stderr || rm.stdout).trim().split('\n').at(-1) ?? ''
        log(`could not remove the worktree ${path}: ${state.refused}`)
        // Put the lock back as it was.
        if (unlocked && existsSync(path)) await exec(['git', '-C', tree.root, 'worktree', 'lock', '--reason', tree.locked!, path], tree.root, 30_000)
      }
      return state
    },
    async settleBranch(o, github) {
      return settleBranch({ ...o, exec, ...(github ? { github } : {}), log })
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
