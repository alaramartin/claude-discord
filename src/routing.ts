import { parseControl, type ControlCommand } from './control'
import { isAside } from './ideas'
import type { Config, SessionRecord } from './registry'

export type InboundMessage = {
  channelId: string
  /** Set when the message is in a thread: the thread's parent channel. */
  parentId?: string | null
  /** True for direct messages. */
  isDM?: boolean
  authorId: string
  authorIsBot: boolean
  /** A notice Discord posts itself (thread created, pin, join, boost, ...) rather than a person's message. */
  isSystem?: boolean
  content: string
}

export type Route =
  | { deliverTo: string }
  | { control: ControlCommand; session: string }
  | { drop: string }

/**
 * The session that owns a chat. In a thread, a thread record for that thread wins; otherwise the
 * project whose channel is the thread's parent. In a channel, the project with that channel.
 */
export function chatOwner(
  chat: { channelId: string; parentId?: string | null },
  records: SessionRecord[],
): SessionRecord | null {
  if (chat.parentId) {
    const thread = records.find((r) => r.kind === 'thread' && r.threadId === chat.channelId)
    if (thread) return thread
    return records.find((r) => r.kind === 'project' && r.channelId === chat.parentId) ?? null
  }
  return records.find((r) => r.kind === 'project' && r.channelId === chat.channelId) ?? null
}

/** Project record for a session: itself, or a thread's parent. */
export function projectRecord(rec: SessionRecord, records: SessionRecord[]): SessionRecord | null {
  if (rec.kind === 'project') return rec
  return records.find((r) => r.kind === 'project' && r.name === rec.parent) ?? null
}

/** People allowed to talk in a session's chats, besides the owner. Thread sessions use the parent's list. */
export function membersOf(rec: SessionRecord, records: SessionRecord[]): string[] {
  return projectRecord(rec, records)?.members ?? []
}

/** A session is cut off when its own record or its project's record is paused. */
export function isPaused(rec: SessionRecord, records: SessionRecord[]): boolean {
  return rec.paused || projectRecord(rec, records)?.paused === true
}

/**
 * Decide which session handles a Discord message. Every server instance computes this the same way
 * and acts only when the session is its own, so exactly one instance handles each message.
 */
export function route(msg: InboundMessage, records: SessionRecord[], config: Config): Route {
  if (msg.isSystem) return { drop: 'system message' }
  if (msg.authorIsBot) return { drop: 'bot author' }
  if (msg.isDM) return { drop: 'direct message' }
  if (isAside(msg.content)) return { drop: 'aside' }

  const target = chatOwner(msg, records)
  if (!target) return { drop: 'no session for this chat' }
  const isOwner = msg.authorId === config.ownerId
  if (target.closedAt) {
    // A closed thread hears only the owner renaming it.
    const cmd = isOwner ? parseControl(msg.content) : null
    return cmd?.kind === 'rename' ? { control: cmd, session: target.name } : { drop: 'closed thread' }
  }
  if (!isOwner && !membersOf(target, records).includes(msg.authorId)) return { drop: 'not a member' }

  const cmd = parseControl(msg.content)
  if (target.cloud) {
    // A chat in the cloud: cloud runs handle messages. Only /local, /cloud and /status reach the bridge.
    if (cmd && (cmd.kind === 'local' || cmd.kind === 'cloud' || cmd.kind === 'status')) return { control: cmd, session: target.name }
    return { drop: 'in the cloud' }
  }
  if (isPaused(target, records)) {
    // While cut off, the only thing heard is the owner asking to reconnect.
    if (cmd?.kind === 'reconnect' && isOwner) return { control: cmd, session: target.name }
    return { drop: 'paused' }
  }

  if (cmd) {
    if (cmd.kind === 'cutoff' && !isOwner) return { drop: 'cut-off phrase from a non-owner' }
    return { control: cmd, session: target.name }
  }
  return { deliverTo: target.name }
}
