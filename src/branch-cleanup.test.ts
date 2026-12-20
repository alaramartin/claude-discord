import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'fs'
import { join } from 'path'
import { branchLine, branchLog, settleBranch, type BranchFate } from './branch-cleanup'
import { parseBranchPrs, type BranchPr, type GitHub } from './github'
import { run } from './runner'
import { tempDir } from './testing'

const git = async (cwd: string, ...args: string[]) => {
  const r = await run(['git', '-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], cwd)
  if (r.code !== 0) throw new Error(r.stderr)
  return r.stdout.trim()
}

/** A main checkout on main pushed to a bare origin, and a worktree on `worktree-fix` with one pushed commit. */
async function repo() {
  const root = realpathSync(tempDir('cd-branch-'))
  const upstream = join(root, 'up.git')
  const main = join(root, 'main')
  mkdirSync(main)
  await git(root, 'init', '-q', '--bare', '-b', 'main', upstream)
  await git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'a.txt'), 'a\n')
  await git(main, 'add', '.')
  await git(main, 'commit', '-qm', 'first')
  await git(main, 'remote', 'add', 'origin', upstream)
  await git(main, 'push', '-q', 'origin', 'main')
  const tree = join(main, '.claude', 'worktrees', 'fix')
  await git(main, 'worktree', 'add', '-q', '-b', 'worktree-fix', tree)
  writeFileSync(join(tree, 'b.txt'), 'b\n')
  await git(tree, 'add', '.')
  await git(tree, 'commit', '-qm', 'fix')
  await git(tree, 'push', '-q', '-u', 'origin', 'worktree-fix')
  const tip = await git(tree, 'rev-parse', 'HEAD')
  return { root, upstream, main, tree, tip }
}

const exists = async (main: string, b: string) => (await git(main, 'branch', '--list', b)).includes(b)

function gh(prs: BranchPr[] | Error): Pick<GitHub, 'remote' | 'branchPrs'> & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    async remote() {
      return { owner: 'me', name: 'demo' }
    },
    async branchPrs(_repo, branch) {
      asked.push(branch)
      if (prs instanceof Error) throw prs
      return prs
    },
  }
}
const pr = (state: BranchPr['state'], headOid: string, number = 12): BranchPr => ({ number, url: `https://github.com/me/demo/pull/${number}`, state, headOid })

async function settle(main: string, o: { github?: Pick<GitHub, 'remote' | 'branchPrs'>; worktreeGone?: boolean; branch?: string } = {}) {
  const logs: string[] = []
  const fate = await settleBranch({ repo: main, branch: o.branch ?? 'worktree-fix', worktreeGone: o.worktreeGone ?? true, ...(o.github ? { github: o.github } : {}), log: (l) => logs.push(l) })
  return { fate: fate!, logs }
}

describe('settling a thread branch (real git)', () => {
  test('tip in the default branch on origin: deleted with git branch -d, GitHub not asked, remote branch untouched', async () => {
    const { main, tree, upstream, tip } = await repo()
    // Merged on origin from elsewhere; the main checkout's own main stays behind.
    await git(tree, 'push', '-q', 'origin', 'worktree-fix:main')
    await git(main, 'worktree', 'remove', tree)
    const hub = gh([])
    const { fate } = await settle(main, { github: hub })
    expect(fate).toEqual({ branch: 'worktree-fix', deleted: true, because: 'default', defaultBranch: 'main' })
    expect(branchLog(fate)).toContain('git branch -d')
    expect(branchLine(fate)).toBe('The branch worktree-fix was deleted because it is in main.')
    expect(hub.asked).toEqual([])
    expect(await exists(main, 'worktree-fix')).toBe(false)
    expect(await git(upstream, 'rev-parse', 'refs/heads/worktree-fix')).toBe(tip)
  })

  test('tip in the default branch, its upstream deleted and pruned: git branch -d still agrees against origin/main', async () => {
    const { main, tree } = await repo()
    await git(tree, 'push', '-q', 'origin', 'worktree-fix:main')
    await git(main, 'worktree', 'remove', tree)
    await git(main, 'push', '-q', 'origin', '--delete', 'worktree-fix')
    await git(main, 'fetch', '-q', '--prune', 'origin')
    const { fate } = await settle(main)
    expect(fate).toMatchObject({ deleted: true, because: 'default' })
    expect(await exists(main, 'worktree-fix')).toBe(false)
  })

  test('squash-merged pull request whose head is the tip, upstream still known: deleted with -d', async () => {
    const { main, tree, tip } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const { fate } = await settle(main, { github: gh([pr('MERGED', tip, 31)]) })
    expect(fate).toMatchObject({ deleted: true, because: 'pr', pr: 31, forced: false })
    expect(await exists(main, 'worktree-fix')).toBe(false)
  })

  test('squash-merged pull request whose head is the tip, GitHub branch deleted and pruned: deleted with -D, and the PR is named', async () => {
    const { main, tree, tip } = await repo()
    await git(main, 'worktree', 'remove', tree)
    await git(main, 'push', '-q', 'origin', '--delete', 'worktree-fix')
    await git(main, 'fetch', '-q', '--prune', 'origin')
    const { fate } = await settle(main, { github: gh([pr('MERGED', tip, 31)]) })
    expect(fate).toMatchObject({ deleted: true, because: 'pr', pr: 31, forced: true })
    expect(branchLine(fate)).toBe('The branch worktree-fix was deleted because pull request #31 is merged.')
    expect(branchLog(fate)).toBe('branch worktree-fix deleted with git branch -D (pull request #31 https://github.com/me/demo/pull/31 is merged and its head is the branch\'s tip)')
    expect(await exists(main, 'worktree-fix')).toBe(false)
  })

  test('merged pull request, but the local branch has a commit beyond its head: kept', async () => {
    const { main, tree, tip } = await repo()
    await git(tree, 'commit', '-q', '--allow-empty', '-m', 'more')
    await git(tree, 'push', '-q', 'origin', 'worktree-fix')
    await git(main, 'worktree', 'remove', tree)
    const { fate } = await settle(main, { github: gh([pr('MERGED', tip, 31)]) })
    expect(fate).toMatchObject({ deleted: false, reason: 'pr-ahead', pr: 31 })
    expect(branchLine(fate)).toBe('The branch worktree-fix is kept: it has local commits beyond what pull request #31 merged.')
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('merged pull request whose head is some other commit: kept', async () => {
    const { main, tree } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const { fate } = await settle(main, { github: gh([pr('MERGED', 'f'.repeat(40), 9)]) })
    expect(fate).toMatchObject({ deleted: false, reason: 'pr-differs', pr: 9 })
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('pull request still open, or closed without merging: kept', async () => {
    const { main, tree, tip } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const open = await settle(main, { github: gh([pr('OPEN', tip, 4)]) })
    expect(open.fate).toMatchObject({ deleted: false, reason: 'pr-open', pr: 4 })
    expect(branchLine(open.fate)).toBe('The branch worktree-fix is kept: pull request #4 is still open.')
    const closed = await settle(main, { github: gh([pr('CLOSED', tip, 5)]) })
    expect(branchLine(closed.fate)).toBe('The branch worktree-fix is kept: pull request #5 was closed without merging.')
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('no pull request and not in the default branch: kept', async () => {
    const { main, tree } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const { fate } = await settle(main, { github: gh([]) })
    expect(fate).toMatchObject({ deleted: false, reason: 'no-pr' })
    expect(branchLine(fate)).toBe('The branch worktree-fix is kept: no pull request was found for it, and it is not in main.')
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('GitHub failing and origin out of reach: kept, even with the tip in a stale origin/main', async () => {
    const { main, tree } = await repo()
    await git(tree, 'push', '-q', 'origin', 'worktree-fix:main')
    await git(main, 'fetch', '-q', 'origin')
    await git(main, 'worktree', 'remove', tree)
    await git(main, 'remote', 'set-url', 'origin', join(main, 'no-such-remote.git'))
    const { fate, logs } = await settle(main, { github: gh(new Error('gh pr list failed: could not connect')) })
    expect(fate).toMatchObject({ deleted: false, reason: 'unreachable' })
    expect(branchLine(fate)).toBe('The branch worktree-fix is kept: GitHub could not be reached and origin could not be fetched to check that it is merged.')
    expect(logs.join('\n')).toContain('could not connect')
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('GitHub failing, origin fetched, tip not in main: kept, saying GitHub could not be reached', async () => {
    const { main, tree } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const { fate } = await settle(main, { github: gh(new Error('gh: timed out')) })
    expect(branchLine(fate)).toBe('The branch worktree-fix is kept: it is not in main, and GitHub could not be reached to look for a merged pull request.')
  })

  test('worktree kept: the branch is kept and nothing is asked', async () => {
    const { main, tip } = await repo()
    const hub = gh([pr('MERGED', tip)])
    const { fate } = await settle(main, { github: hub, worktreeGone: false })
    expect(fate).toMatchObject({ deleted: false, reason: 'worktree-kept' })
    expect(branchLine(fate)).toBe('The branch worktree-fix is kept: its worktree was kept.')
    expect(hub.asked).toEqual([])
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('checked out in another worktree: kept, even with a merged pull request', async () => {
    const { main, tree, tip } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const other = join(main, '.claude', 'worktrees', 'other')
    await git(main, 'worktree', 'add', '-q', other, 'worktree-fix')
    const { fate } = await settle(main, { github: gh([pr('MERGED', tip)]) })
    expect(fate).toMatchObject({ deleted: false, reason: 'checked-out', detail: realpathSync(other) })
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('never the default branch, nor the branch the main checkout is on', async () => {
    const { main, tree } = await repo()
    await git(main, 'worktree', 'remove', tree)
    const tipMain = await git(main, 'rev-parse', 'main')
    const onMain = await settle(main, { branch: 'main', github: gh([pr('MERGED', tipMain)]) })
    expect(onMain.fate).toMatchObject({ deleted: false, reason: 'main-checkout' })
    await git(main, 'checkout', '-q', '-b', 'dev')
    const notCheckedOut = await settle(main, { branch: 'main', github: gh([pr('MERGED', tipMain)]) })
    expect(notCheckedOut.fate).toMatchObject({ deleted: false, reason: 'default-branch' })
    expect(await exists(main, 'main')).toBe(true)
  })

  test('no origin remote: kept', async () => {
    const { main, tree, tip } = await repo()
    await git(main, 'worktree', 'remove', tree)
    await git(main, 'remote', 'remove', 'origin')
    const { fate } = await settle(main, { github: gh([pr('MERGED', tip)]) })
    expect(fate).toMatchObject({ deleted: false, reason: 'no-remote' })
    expect(await exists(main, 'worktree-fix')).toBe(true)
  })

  test('a branch that does not exist: nothing to settle', async () => {
    const { main } = await repo()
    expect(await settleBranch({ repo: main, branch: 'nope', worktreeGone: true })).toBeNull()
    expect(existsSync(main)).toBe(true)
  })
})

test('gh pr list output: only this branch of the same repository', () => {
  const json = JSON.stringify([
    { number: 3, url: 'u3', state: 'MERGED', headRefName: 'worktree-fix', headRefOid: 'a'.repeat(40), isCrossRepository: false },
    { number: 2, url: 'u2', state: 'OPEN', headRefName: 'worktree-fix', headRefOid: 'b'.repeat(40), isCrossRepository: true },
    { number: 1, url: 'u1', state: 'CLOSED', headRefName: 'worktree-fix-2', headRefOid: 'c'.repeat(40), isCrossRepository: false },
  ])
  expect(parseBranchPrs(json, 'worktree-fix')).toEqual([{ number: 3, url: 'u3', state: 'MERGED', headOid: 'a'.repeat(40) }])
})

test('closing-note lines for the other reasons', () => {
  const kept = (reason: Extract<BranchFate, { deleted: false }>['reason'], more = {}): BranchFate => ({ branch: 'b', deleted: false, reason, ...more })
  expect(branchLine(kept('git-refused', { detail: "error: the branch 'b' is not fully merged" }))).toBe("The branch b is kept: git would not delete it (error: the branch 'b' is not fully merged).")
  expect(branchLine(kept('no-pr', { detail: 'default-unchecked', defaultBranch: 'main' }))).toBe('The branch b is kept: no pull request was found for it, and main could not be fetched.')
  expect(branchLine(kept('main-checkout'))).toBe("The branch b is kept: it is checked out in the project's main folder.")
})

test('sessions and `branch close` are told what closing does to the worktree and branch', async () => {
  const { branchPrimer } = await import('./link')
  const { CLOSE_EFFECT } = await import('./close')
  expect(CLOSE_EFFECT).toContain('deletes its local branch when the branch\'s pull request is merged')
  expect(branchPrimer({ project: 'p', threadName: 't', worktree: null })).toContain(CLOSE_EFFECT)
})
