/** Closing a branch or task thread: which thread a name means, and what the closing note says. */
import { tokens } from './projects'
import { HOST_LABEL, type Host } from './inbox'
import type { SessionRecord } from './registry'
import type { WorktreeState } from './runner'
import type { RenameResult } from './discord-api'
import { branchLine, type BranchFate } from './branch-cleanup'

/** How long a requested close waits for the session to be free before it closes anyway. */
export const CLOSE_TIMEOUT_MS = 10 * 60_000

/** What closing a thread does, for the text sessions start with and the `branch close` usage. */
export const CLOSE_EFFECT =
  "Closing a thread is the bridge's job, and the session does not need to do any of it: the bridge removes the thread's worktree when it has nothing uncommitted and nothing unpushed, and deletes its local branch when the branch's pull request is merged or the branch is in the default branch. Whatever it keeps is named in the closing note with the reason."

export type ThreadChoice = { rec: SessionRecord; label: string }

/** Open threads of a project: its branch threads, and task threads under it or in its channel. */
export function openThreads(project: string, records: SessionRecord[]): SessionRecord[] {
  const channelId = records.find((r) => r.kind === 'project' && r.name === project)?.channelId
  return records.filter((r) => r.kind === 'thread' && r.threadId && !r.closedAt && (r.parent === project || (!!channelId && r.channelId === channelId)))
}

/** The part of a thread record's name after "<project>--". */
export function branchSlug(rec: SessionRecord): string {
  return rec.parent && rec.name.startsWith(`${rec.parent}--`) ? rec.name.slice(rec.parent.length + 2) : rec.name
}

/**
 * The threads a name fits, matched like #ideas tags: every word of the name, in order, among the words
 * of the thread's Discord name, its branch name or its record name; case and punctuation ignored. An
 * exact match wins over partial ones.
 */
export function matchThreads(name: string, choices: ThreadChoice[]): ThreadChoice[] {
  const want = tokens(name)
  if (want.length === 0) return []
  const namesOf = (c: ThreadChoice) => [c.label, ...(c.rec.threadName ? [c.rec.threadName] : []), branchSlug(c.rec), c.rec.name]
  const exact = choices.filter((c) => namesOf(c).some((n) => tokens(n).join('') === want.join('')))
  if (exact.length) return exact
  return choices.filter((c) =>
    namesOf(c).some((n) => {
      const have = tokens(n)
      let i = 0
      for (const w of have) if (w === want[i]) i++
      return i === want.length || (want.join('').length >= 4 && have.join('').includes(want.join('')))
    }),
  )
}

export function threadList(choices: ThreadChoice[]): string {
  return choices.length ? `Open threads: ${choices.map((c) => c.label).join(', ')}.` : 'This project has no open threads.'
}

export const CLOSE_USAGE = 'To close a thread, send /close inside it, or /close <thread name> here.'

export const DONE_ONLY_IN_TASKS = '/done only works in task threads from #ideas or #feedback.'

export const RENAME_USAGE = 'To rename a thread, send /rename <new name> inside it, or /rename <thread name> to <new name> here.'

/** What the owner is told when Discord does not rename a thread. */
export function renameFailure(r: Exclude<RenameResult, { ok: true }>): string {
  switch (r.reason) {
    case 'rate-limited': {
      const minutes = Math.max(1, Math.ceil(r.retryAfterMs / 60_000))
      return `Discord allows two renames per thread every ten minutes. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`
    }
    case 'permission':
      return `Could not rename the thread: the bot needs the ${r.permission} permission in this server.`
    case 'error':
      return `Could not rename the thread: ${r.message}`
  }
}

/** The note posted in a thread as it closes. */
export function closingNote(o: { rec: SessionRecord; tree: WorktreeState | null; host: Host; stopFailed?: boolean; extra?: string[]; branch?: BranchFate | null }): string {
  const { tree } = o
  const lines = [
    !tree
      ? `Closing this thread (${o.rec.name}).`
      : tree.branch
        ? 'Closing this thread.'
        : `Closing this thread. Its worktree had no branch checked out${tree.head ? ` (it was at commit ${tree.head})` : ''}.`,
  ]
  if (tree?.removed) lines.push('Its worktree had nothing uncommitted or unpushed and was removed.')
  else if (tree?.dirty) lines.push(`Warning: the worktree at ${tree.path} has uncommitted changes. It was left in place.`)
  else if (tree && tree.unpushed > 0) lines.push(`The worktree at ${tree.path} has ${tree.unpushed} commit(s) not pushed anywhere. It was left in place.`)
  else if (tree?.inUse) lines.push(`Another session works in the worktree at ${tree.path}, so it was left in place.`)
  else if (tree?.locked !== undefined) lines.push(`The worktree at ${tree.path} is locked${tree.locked ? ` (${tree.locked})` : ''}. It was left in place.`)
  else if (tree?.refused !== undefined) lines.push(`Git did not remove the worktree at ${tree.path}${tree.refused ? ` (${tree.refused})` : ''}. It was left in place.`)
  else if (tree) lines.push(`The worktree at ${tree.path} was left in place.`)
  if (o.branch) lines.push(branchLine(o.branch))
  else if (tree?.branch) lines.push(`The branch ${tree.branch} is kept.`)
  if (o.stopFailed) lines.push('Its background session did not stop; the owner can stop it on their computer.')
  else if (o.host === 'desktop' || o.host === 'terminal') lines.push(`Its session is still open in ${HOST_LABEL[o.host]} and no longer gets messages from Discord.`)
  lines.push(...(o.extra ?? []))
  return lines.join(' ')
}
