import type { PermissionMode, SessionRecord } from './registry'

/** Everything that starts, stops or inspects `claude` processes goes through this interface. */
export type Sessions = {
  /** Launch the session from its record. With attach, open it in this terminal (attaching if it already runs). */
  start(name: string, opts?: { attach?: boolean; initialPrompt?: string }): Promise<void>
  /**
   * Re-launch with the record's current model, effort and permission mode, same conversation.
   * The caller may be the channel server inside that very session, so the kill and relaunch
   * must run in a detached process that outlives the caller.
   */
  restart(name: string): Promise<void>
  /** New session forked from the parent's conversation, in a git worktree when cwd is a git repo. */
  fork(parentName: string, threadName: string): Promise<void>
  stop(name: string): Promise<void>
  isRunning(name: string): Promise<boolean>
}

/** Stored permission mode to the value of `claude --permission-mode`. */
export const CLI_PERMISSION_MODE: Record<PermissionMode, string> = {
  auto: 'auto',
  acceptEdits: 'acceptEdits',
  manual: 'default',
  plan: 'plan',
}

export const MCP_SERVER_NAME = 'claude-discord'

export type ClaudeArgsOptions = {
  /** Fork from this Claude conversation id instead of resuming the record's own. */
  forkFrom?: string
  /** Git worktree name for a fork (passed as -w). */
  worktree?: string
  initialPrompt?: string
}

/** Arguments for `claude`, without the executable. */
export function buildClaudeArgs(record: SessionRecord, opts: ClaudeArgsOptions = {}): string[] {
  const args: string[] = []
  if (record.model) args.push('--model', record.model)
  if (record.effort) args.push('--effort', record.effort)
  args.push('--permission-mode', CLI_PERMISSION_MODE[record.permissionMode])
  args.push('-n', record.name)
  args.push('--remote-control', record.name)
  args.push('--allowedTools', `mcp__${MCP_SERVER_NAME}__*`)

  if (opts.forkFrom) {
    args.push('--resume', opts.forkFrom, '--fork-session')
    if (opts.worktree) args.push('-w', opts.worktree)
  } else {
    if (opts.worktree) throw new Error('a worktree is only created when forking')
    if (record.claudeSessionId) args.push('--resume', record.claudeSessionId)
  }

  if (opts.initialPrompt) args.push('--', opts.initialPrompt)
  return args
}

/** Branch part of a thread session name ("<project>--<branch>"), used as the worktree name. */
export function branchOf(threadName: string): string {
  const i = threadName.indexOf('--')
  return i < 0 ? threadName : threadName.slice(i + 2)
}

const notImplemented = async (): Promise<never> => {
  throw new Error('not implemented')
}

export function createSessions(): Sessions {
  return {
    start: notImplemented,
    restart: notImplemented,
    fork: notImplemented,
    stop: notImplemented,
    isRunning: notImplemented,
  }
}
