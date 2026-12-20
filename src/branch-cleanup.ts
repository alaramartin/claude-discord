/**
 * What happens to a thread's local git branch once its work is over: it is deleted only when its worktree
 * is gone and its tip is shown to be merged, and kept, with the reason, in every other case. The closing
 * of a thread and the task merge clean-up both go through settleBranch.
 */
import type { GitHub } from './github'
import { parseWorktreeList, run, type Exec, type ExecResult } from './runner'

/** Time limit for fetching the default branch from origin. */
export const FETCH_TIMEOUT_MS = 30_000
/** Time limit for asking origin which branch is its default when there is no local origin/HEAD. */
export const LS_REMOTE_TIMEOUT_MS = 15_000

export type BranchFate =
  | { branch: string; deleted: true; because: 'default'; defaultBranch: string }
  | { branch: string; deleted: true; because: 'pr'; pr: number; url: string; forced: boolean }
  | { branch: string; deleted: false; reason: KeepReason; detail?: string; pr?: number; defaultBranch?: string }

export type KeepReason =
  /** Its worktree was left in place. */
  | 'worktree-kept'
  /** A worktree (detail: its path) or the main checkout has it checked out. */
  | 'checked-out'
  | 'main-checkout'
  | 'default-branch'
  | 'no-remote'
  | 'pr-open'
  | 'pr-closed'
  /** Its tip has commits beyond the head of the merged pull request. */
  | 'pr-ahead'
  /** Its tip is not the head of the merged pull request and does not contain it. */
  | 'pr-differs'
  /** No pull request, and the branch is not in the default branch. */
  | 'no-pr'
  /** GitHub could not be asked, and the default branch shows nothing either way or could not be fetched. */
  | 'unreachable'
  /** Git would not delete it (detail: git's last line). */
  | 'git-refused'

export type SettleOpts = {
  /** The repository's main working tree. */
  repo: string
  branch: string
  /** The thread's worktree was removed, or was already absent. */
  worktreeGone: boolean
  exec?: Exec
  github?: Pick<GitHub, 'remote' | 'branchPrs'>
  log?: (line: string) => void
}

const lastLine = (r: ExecResult) => (r.stderr || r.stdout).trim().split('\n').at(-1) ?? ''

/**
 * Delete the local branch when all of these hold, and keep it otherwise:
 * 1. the worktree is gone, no worktree (the main checkout included) has the branch checked out, and it
 *    is not the default branch;
 * 2. its tip is reachable from origin/<default> after fetching that branch, or GitHub has a merged pull
 *    request from this branch whose head commit is exactly the tip;
 * 3. `git branch -d` agrees, or, only with that merged pull request, `git branch -D`.
 * Remote branches are never touched. Null when there is no such local branch.
 */
export async function settleBranch(o: SettleOpts): Promise<BranchFate | null> {
  const exec = o.exec ?? run
  const log = o.log ?? (() => {})
  const { repo, branch } = o
  const git = (args: string[], timeout = 10_000) => exec(['git', '-C', repo, ...args], repo, timeout).catch((err): ExecResult => ({ code: -1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }))
  const keep = (reason: KeepReason, more: { detail?: string; pr?: number; defaultBranch?: string } = {}): BranchFate => ({ branch, deleted: false, reason, ...more })

  if (!branch) return null
  const tipR = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
  const tip = tipR.code === 0 ? tipR.stdout.trim() : ''
  if (!tip) return null
  if (!o.worktreeGone) return keep('worktree-kept')

  const listed = await git(['worktree', 'list', '--porcelain'])
  if (listed.code !== 0) return keep('git-refused', { detail: lastLine(listed) })
  const trees = parseWorktreeList(listed.stdout)
  const holder = trees.findIndex((t) => t.branch === branch)
  if (holder === 0) return keep('main-checkout')
  if (holder > 0) return keep('checked-out', { detail: trees[holder].path })

  const origin = await git(['remote', 'get-url', 'origin'])
  if (origin.code !== 0 || !origin.stdout.trim()) return keep('no-remote')

  const def = await defaultBranch(git)
  if (branch === def || (!def && (branch === 'main' || branch === 'master'))) return keep('default-branch', def ? { defaultBranch: def } : {})

  // Proof 1: the tip is in origin's default branch, fetched by this call.
  let inDefault: boolean | null = null
  if (def) {
    const fetch = await git(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${def}:refs/remotes/origin/${def}`], FETCH_TIMEOUT_MS)
    if (fetch.code === 0) {
      const anc = await git(['merge-base', '--is-ancestor', tip, `refs/remotes/origin/${def}`])
      inDefault = anc.code === 0 ? true : anc.code === 1 ? false : null
    } else log(`branch ${branch}: could not fetch ${def} from origin: ${fetch.timedOut ? 'timed out' : lastLine(fetch)}`)
  }
  let refused = ''
  if (inDefault) {
    const d = await deleteMerged(git, branch, def!)
    if (d === true) return { branch, deleted: true, because: 'default', defaultBranch: def! }
    refused = d
  }

  // Proof 2: a merged pull request from this branch whose head is exactly the tip.
  let prs: Awaited<ReturnType<GitHub['branchPrs']>> | null = null
  if (o.github) {
    try {
      const gh = await o.github.remote(repo)
      if (gh) prs = await o.github.branchPrs(gh, branch)
      else log(`branch ${branch}: origin is not a GitHub repository`)
    } catch (err) {
      log(`branch ${branch}: asking GitHub for its pull requests: ${err instanceof Error ? err.message : err}`)
    }
  }
  const more = def ? { defaultBranch: def } : {}
  if (!prs) {
    if (refused) return keep('git-refused', { detail: refused, ...more })
    return keep('unreachable', { ...more, ...(inDefault === false ? { detail: 'not-in-default' } : {}) })
  }
  const merged = prs.filter((p) => p.state === 'MERGED')
  const match = merged.find((p) => p.headOid === tip)
  if (match) {
    const d = await git(['branch', '-d', branch])
    if (d.code === 0) return { branch, deleted: true, because: 'pr', pr: match.number, url: match.url, forced: false }
    const D = await git(['branch', '-D', branch])
    if (D.code === 0) return { branch, deleted: true, because: 'pr', pr: match.number, url: match.url, forced: true }
    return keep('git-refused', { detail: lastLine(D), pr: match.number, ...more })
  }
  if (refused) return keep('git-refused', { detail: refused, ...more })
  if (merged.length) {
    const m = merged[0]
    const anc = await git(['merge-base', '--is-ancestor', m.headOid, tip])
    return keep(anc.code === 0 ? 'pr-ahead' : 'pr-differs', { pr: m.number, ...more })
  }
  const open = prs.find((p) => p.state === 'OPEN')
  if (open) return keep('pr-open', { pr: open.number, ...more })
  const closed = prs.find((p) => p.state === 'CLOSED')
  if (closed) return keep('pr-closed', { pr: closed.number, ...more })
  return keep('no-pr', { ...more, ...(inDefault === null ? { detail: 'default-unchecked' } : {}) })
}

/** The default branch of origin: from refs/remotes/origin/HEAD, else by asking origin. Null when neither says. */
async function defaultBranch(git: (args: string[], timeout?: number) => Promise<ExecResult>): Promise<string | null> {
  const sym = await git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (sym.code === 0 && sym.stdout.trim().startsWith('origin/')) return sym.stdout.trim().slice('origin/'.length) || null
  const ls = await git(['ls-remote', '--symref', 'origin', 'HEAD'], LS_REMOTE_TIMEOUT_MS)
  const m = ls.code === 0 ? /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(ls.stdout) : null
  return m ? m[1] : null
}

/**
 * `git branch -d` for a branch whose tip is in origin/<def>. Git checks a branch against its upstream,
 * or the checkout's HEAD when it has none, so a branch whose upstream is gone or whose checkout is
 * behind is first pointed at origin/<def> for git's check. Its upstream is put back if git still refuses.
 * True when deleted, else git's last line.
 */
async function deleteMerged(git: (args: string[], timeout?: number) => Promise<ExecResult>, branch: string, def: string): Promise<true | string> {
  const first = await git(['branch', '-d', branch])
  if (first.code === 0) return true
  const remote = await git(['config', '--get', `branch.${branch}.remote`])
  const merge = await git(['config', '--get', `branch.${branch}.merge`])
  const set = await git(['branch', `--set-upstream-to=origin/${def}`, branch])
  if (set.code !== 0) return lastLine(first)
  const again = await git(['branch', '-d', branch])
  if (again.code === 0) return true
  if (remote.code === 0 && merge.code === 0) {
    await git(['config', `branch.${branch}.remote`, remote.stdout.trim()])
    await git(['config', `branch.${branch}.merge`, merge.stdout.trim()])
  } else await git(['branch', '--unset-upstream', branch])
  return lastLine(again)
}

/** The closing note's line about the branch. */
export function branchLine(f: BranchFate): string {
  if (f.deleted) {
    return f.because === 'pr'
      ? `The branch ${f.branch} was deleted because pull request #${f.pr} is merged.`
      : `The branch ${f.branch} was deleted because it is in ${f.defaultBranch}.`
  }
  return `The branch ${f.branch} is kept: ${keptWhy(f)}.`
}

function keptWhy(f: Extract<BranchFate, { deleted: false }>): string {
  const def = f.defaultBranch ?? 'the default branch'
  switch (f.reason) {
    case 'worktree-kept':
      return 'its worktree was kept'
    case 'checked-out':
      return `it is checked out in ${f.detail}`
    case 'main-checkout':
      return "it is checked out in the project's main folder"
    case 'default-branch':
      return "it is the repository's default branch"
    case 'no-remote':
      return 'the repository has no origin remote to check it against'
    case 'pr-open':
      return `pull request #${f.pr} is still open`
    case 'pr-closed':
      return `pull request #${f.pr} was closed without merging`
    case 'pr-ahead':
      return `it has local commits beyond what pull request #${f.pr} merged`
    case 'pr-differs':
      return `its last commit is not the one pull request #${f.pr} merged`
    case 'no-pr':
      return f.detail === 'default-unchecked' ? `no pull request was found for it, and ${def} could not be fetched` : `no pull request was found for it, and it is not in ${def}`
    case 'unreachable':
      return f.detail === 'not-in-default' ? `it is not in ${def}, and GitHub could not be reached to look for a merged pull request` : 'GitHub could not be reached and origin could not be fetched to check that it is merged'
    case 'git-refused':
      return `git would not delete it${f.detail ? ` (${f.detail})` : ''}`
  }
}

/** The log's words for the same outcome. */
export function branchLog(f: BranchFate): string {
  if (!f.deleted) return `branch ${f.branch} kept (${keptWhy(f)})`
  if (f.because === 'default') return `branch ${f.branch} deleted with git branch -d (it is in origin/${f.defaultBranch})`
  return `branch ${f.branch} deleted with git branch ${f.forced ? '-D' : '-d'} (pull request #${f.pr} ${f.url} is merged and its head is the branch's tip)`
}
