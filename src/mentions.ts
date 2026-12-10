import { cleanName } from './label'

/** Names for the ids a message mentions. Each returns null when the name is not known. */
export type MentionNames = {
  user(id: string): string | null
  channel(id: string): string | null
  role(id: string): string | null
}

/**
 * Discord's raw mention syntax as people see it: <@id> and <@!id> become "@name", <#id> "#name",
 * <@&id> "@role", custom emoji <:name:id> and <a:name:id> ":name:", and command mentions </name:id>
 * "/name". Names are user-controlled, so they are cleaned like the names in the label.
 */
export function renderMentions(content: string, names: MentionNames): string {
  return content
    .replace(/<@!?(\d+)>/g, (_, id) => `@${clean(names.user(id)) ?? 'unknown-user'}`)
    .replace(/<@&(\d+)>/g, (_, id) => `@${clean(names.role(id)) ?? 'unknown-role'}`)
    .replace(/<#(\d+)>/g, (_, id) => `#${clean(names.channel(id)) ?? 'unknown-channel'}`)
    .replace(/<a?:(\w{1,64}):\d+>/g, (_, name) => `:${name}:`)
    .replace(/<\/([\w -]{1,100}):\d+>/g, (_, name) => `/${name}`)
}

function clean(name: string | null): string | null {
  if (!name) return null
  return cleanName(name) || null
}
