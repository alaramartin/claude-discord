/** GitHub facts the task engine needs, behind an interface so tests and the e2e can fake them. */
import type { Exec } from './runner'

export type Repo = { owner: string; name: string }
export type PrState = { state: 'OPEN' | 'MERGED' | 'CLOSED'; mergedAt?: string | null }

export type GitHub = {
  /** The GitHub repository behind a folder's `origin` remote, or null. */
  remote(path: string): Promise<Repo | null>
  /** Whether the folder is a git repository with at least one commit. */
  hasCommits(path: string): Promise<boolean>
  prState(url: string): Promise<PrState>
  /** Create a private repository for the folder and push it. */
  createPrivateRepo(path: string, name: string): Promise<Repo>
  /** Recent pull requests of a repository (owner/name), newest first. */
  listPrs(repo: string): Promise<{ url: string; state: PrState['state']; body: string }[]>
  /** Whether a branch exists on the folder's origin remote. */
  branchOnRemote(path: string, branch: string): Promise<boolean>
  /** Pull requests of the repository whose head is this branch of the same repository, newest first. */
  branchPrs(repo: Repo, branch: string): Promise<BranchPr[]>
}

export type BranchPr = { number: number; url: string; state: PrState['state']; /** Full commit id of the pull request's head. */ headOid: string }

/** Time limit for one `gh` call. */
export const GH_TIMEOUT_MS = 30_000

/** owner/name from a GitHub remote URL (https or ssh), or null. */
export function parseRemote(url: string): Repo | null {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? { owner: m[1], name: m[2] } : null
}

/** owner/name/number from a pull request URL, or null. */
export function parsePrUrl(url: string): (Repo & { number: number }) | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/.exec(url.trim())
  return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null
}

export function sameRepo(a: Repo, b: Repo): boolean {
  return a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()
}

export function createGitHub(exec: Exec): GitHub {
  return {
    async remote(path) {
      const r = await exec(['git', '-C', path, 'remote', 'get-url', 'origin'], path, 10_000).catch(() => null)
      return r && r.code === 0 ? parseRemote(r.stdout) : null
    },
    async hasCommits(path) {
      const r = await exec(['git', '-C', path, 'rev-parse', '--verify', 'HEAD'], path, 10_000).catch(() => null)
      return !!r && r.code === 0
    },
    async prState(url) {
      const r = await exec(['gh', 'pr', 'view', url, '--json', 'state,mergedAt'], process.cwd(), 30_000)
      if (r.code !== 0) throw new Error(`gh pr view failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
      return JSON.parse(r.stdout) as PrState
    },
    async listPrs(repo) {
      const r = await exec(['gh', 'api', `repos/${repo}/pulls?state=all&per_page=30&sort=updated&direction=desc`], process.cwd(), 30_000)
      if (r.code !== 0) throw new Error(`gh api pulls failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
      const list = JSON.parse(r.stdout) as { html_url: string; state: string; merged_at: string | null; body: string | null }[]
      return list.map((p) => ({ url: p.html_url, state: p.merged_at ? 'MERGED' : p.state === 'open' ? 'OPEN' : 'CLOSED', body: p.body ?? '' }))
    },
    async branchOnRemote(path, branch) {
      const r = await exec(['git', '-C', path, 'ls-remote', '--exit-code', '--heads', 'origin', branch], path, 30_000).catch(() => null)
      return !!r && r.code === 0
    },
    async branchPrs(repo, branch) {
      const fields = 'number,url,state,headRefName,headRefOid,isCrossRepository'
      const r = await exec(['gh', 'pr', 'list', '--repo', `${repo.owner}/${repo.name}`, '--head', branch, '--state', 'all', '--limit', '30', '--json', fields], process.cwd(), GH_TIMEOUT_MS)
      if (r.code !== 0) throw new Error(`gh pr list failed: ${r.timedOut ? 'timed out' : (r.stderr || r.stdout).trim().split('\n')[0]}`)
      return parseBranchPrs(r.stdout, branch)
    },
    async createPrivateRepo(path, name) {
      const r = await exec(['gh', 'repo', 'create', name, '--private', '--source', path, '--remote', 'origin', '--push'], path, 120_000)
      if (r.code !== 0) throw new Error(`gh repo create failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`)
      const repo = await this.remote(path)
      if (!repo) throw new Error('the new repository is not the folder\'s origin remote')
      return repo
    },
  }
}

/** `gh pr list --json` output to the pull requests whose head is `branch` in the repository itself. */
export function parseBranchPrs(json: string, branch: string): BranchPr[] {
  const list = JSON.parse(json) as { number: number; url: string; state: string; headRefName: string; headRefOid: string; isCrossRepository?: boolean }[]
  return list
    .filter((p) => p.headRefName === branch && !p.isCrossRepository && typeof p.headRefOid === 'string')
    .map((p) => ({ number: p.number, url: p.url, state: p.state === 'MERGED' ? 'MERGED' : p.state === 'OPEN' ? 'OPEN' : 'CLOSED', headOid: p.headRefOid }))
}
