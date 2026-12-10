import { basename, join } from 'path'
import { existsSync } from 'fs'
import { createDiscordApi, DiscordApiError, type DiscordApi } from './discord-api'
import {
  EFFORTS,
  loadEnvFile,
  openRegistry,
  projectOf,
  setProjectPaused,
  slugify,
  uniqueName,
  type Config,
  type Effort,
  type PermissionMode,
  type Registry,
  type SessionRecord,
} from './registry'
import { describeMode, parseModeWord } from './control'
import type { Sessions } from './sessions'

export type CliDeps = {
  home: string
  env: Record<string, string | undefined>
  cwd: string
  out: (line: string) => void
  /** Error lines; defaults to out. */
  err?: (line: string) => void
  makeApi: (token: string) => DiscordApi
  sessions: Sessions
  now?: () => Date
}

class CliError extends Error {}
const fail = (msg: string): never => {
  throw new CliError(msg)
}

const USAGE = `usage: claude-discord <command>
  setup --guild <id> --owner <id>
  start [name] [--model m] [--effort e] [--mode auto|edits|ask|plan] [--detach]
  channel create [--name n] [--invite handle]... [--session name]
  channel invite <handle> [--session name]
  channel remove <handle> [--session name]
  channel off|on [--session name]
  set model|effort|mode <value> [--session name]
  list
  attach <name>
  stop <name>`

type Parsed = { positional: string[]; flags: Map<string, string[]>; bools: Set<string> }

const BOOL_FLAGS = new Set(['detach'])

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = []
  const flags = new Map<string, string[]>()
  const bools = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      let key = a.slice(2)
      let value: string | undefined
      const eq = key.indexOf('=')
      if (eq >= 0) {
        value = key.slice(eq + 1)
        key = key.slice(0, eq)
      }
      if (BOOL_FLAGS.has(key)) {
        bools.add(key)
        continue
      }
      if (value === undefined) {
        value = argv[++i]
        if (value === undefined) fail(`--${key} needs a value`)
      }
      flags.set(key, [...(flags.get(key) ?? []), value!])
    } else {
      positional.push(a)
    }
  }
  return { positional, flags, bools }
}

const flag = (p: Parsed, name: string) => p.flags.get(name)?.at(-1)

function parseMode(raw: string): PermissionMode {
  const m = parseModeWord(raw)
  if (m === 'bypass') fail('bypass mode is not offered here; attach to the session and switch it there')
  if (!m) fail(`unknown mode "${raw}"; use auto, edits, ask or plan`)
  return m as PermissionMode
}

function parseEffort(raw: string): Effort {
  const e = raw.toLowerCase() as Effort
  if (!EFFORTS.includes(e)) fail(`unknown effort "${raw}"; use ${EFFORTS.join(', ')}`)
  return e
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const errOut = deps.err ?? deps.out
  try {
    await dispatch(argv, deps)
    return 0
  } catch (err) {
    if (err instanceof DiscordApiError) errOut(`error: ${err.message}${err.hint ? `. ${err.hint}` : ''}`)
    else errOut(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

async function dispatch(argv: string[], deps: CliDeps): Promise<void> {
  const reg = openRegistry(deps.home)
  const p = parseArgs(argv)
  const [cmd, sub, ...rest] = p.positional
  switch (cmd) {
    case 'setup':
      return setup(p, deps, reg)
    case 'start':
      return start(p, sub, deps, reg)
    case 'channel':
      switch (sub) {
        case 'create':
          return channelCreate(p, deps, reg)
        case 'invite':
          return channelInvite(p, rest[0], deps, reg)
        case 'remove':
          return channelRemove(p, rest[0], deps, reg)
        case 'off':
        case 'on':
          return channelPause(p, sub === 'off', deps, reg)
      }
      return fail(`unknown channel command "${sub ?? ''}"; use create, invite, remove, off or on`)
    case 'set':
      return set(p, sub, rest[0], deps, reg)
    case 'list':
      return list(deps, reg)
    case 'attach': {
      const rec = requireRecord(reg, sub)
      await deps.sessions.start(rec.name, { attach: true })
      return
    }
    case 'stop': {
      const rec = requireRecord(reg, sub)
      await deps.sessions.stop(rec.name)
      deps.out(`Stopped ${rec.name}.`)
      return
    }
    case undefined:
    case 'help':
    case '--help':
      deps.out(USAGE)
      return
  }
  fail(`unknown command "${cmd}"; run claude-discord help`)
}

function requireRecord(reg: Registry, name: string | undefined): SessionRecord {
  if (!name) fail('session name required')
  const rec = reg.get(name!)
  if (!rec) fail(`no session named ${name}; see claude-discord list`)
  return rec!
}

function sessionFor(p: Parsed, deps: CliDeps, reg: Registry): SessionRecord {
  const name = flag(p, 'session') ?? deps.env.CLAUDE_DISCORD_SESSION
  if (!name) fail('no session: pass --session <name> or run this inside a claude-discord session')
  return requireRecord(reg, name)
}

function projectFor(p: Parsed, deps: CliDeps, reg: Registry): SessionRecord {
  const rec = sessionFor(p, deps, reg)
  return rec.kind === 'project' ? rec : requireRecord(reg, projectOf(rec))
}

function token(deps: CliDeps): string {
  const env = { ...deps.env }
  loadEnvFile(deps.home, env)
  const t = env.DISCORD_BOT_TOKEN
  if (!t) {
    const file = join(deps.home, '.env')
    fail(
      existsSync(file)
        ? `${file} has no DISCORD_BOT_TOKEN line; add DISCORD_BOT_TOKEN=<token>`
        : `no bot token: create ${file} containing DISCORD_BOT_TOKEN=<token> (chmod 600)`,
    )
  }
  return t!
}

function needConfig(reg: Registry): Config {
  const c = reg.readConfig()
  if (!c) fail('not set up yet; run claude-discord setup --guild <id> --owner <id>')
  return c!
}

const SNOWFLAKE = /^\d{15,25}$/

async function setup(p: Parsed, deps: CliDeps, reg: Registry): Promise<void> {
  const guildId = flag(p, 'guild')
  const ownerId = flag(p, 'owner')
  if (!guildId || !ownerId) fail('usage: claude-discord setup --guild <server id> --owner <your user id>')
  if (!SNOWFLAKE.test(guildId!)) fail(`--guild must be a numeric Discord id, got "${guildId}"`)
  if (!SNOWFLAKE.test(ownerId!)) fail(`--owner must be a numeric Discord user id, got "${ownerId}"`)
  const api = deps.makeApi(token(deps))
  const bot = await api.getBotUser()
  const guild = (await api.listGuilds()).find((g) => g.id === guildId)
  if (!guild) fail(`the bot (${bot.username}) is not in server ${guildId}; invite it to the server first`)
  reg.writeConfig({ guildId: guildId!, ownerId: ownerId! })
  deps.out(`Saved ${join(deps.home, 'config.json')}: server "${guild!.name}" (${guildId}), owner ${ownerId}, bot ${bot.username}.`)
}

async function start(p: Parsed, rawName: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  const records = reg.list()
  const model = flag(p, 'model')
  const effort = flag(p, 'effort')
  const mode = flag(p, 'mode')

  let rec: SessionRecord
  const existing = rawName ? reg.get(slugify(rawName)) : null
  if (existing && existing.kind === 'project' && existing.cwd === deps.cwd) {
    rec = existing
    if (model || effort || mode) fail(`${rec.name} already exists; change it with claude-discord set`)
    deps.out(`Starting existing session ${rec.name} in ${rec.cwd}.`)
  } else {
    const name = uniqueName(slugify(rawName ?? basename(deps.cwd)), records.map((r) => r.name))
    rec = {
      name,
      kind: 'project',
      cwd: deps.cwd,
      members: [],
      paused: false,
      permissionMode: mode ? parseMode(mode) : 'auto',
      createdAt: (deps.now?.() ?? new Date()).toISOString(),
    }
    if (model) rec.model = model
    if (effort) rec.effort = parseEffort(effort)
    reg.put(rec)
    deps.out(`Created session ${rec.name} in ${rec.cwd}.`)
  }
  await deps.sessions.start(rec.name, { attach: !p.bools.has('detach') })
  if (p.bools.has('detach')) deps.out(`Started ${rec.name} in the background. Attach with: claude-discord attach ${rec.name}`)
}

function inviteText(handle: string, url: string, session: string): string {
  return `${handle} is not in the server yet. Send them this single-use invite (expires in 7 days): ${url}\n  Once they have joined, run: claude-discord channel invite ${handle} --session ${session}`
}

async function channelCreate(p: Parsed, deps: CliDeps, reg: Registry): Promise<void> {
  const rec = sessionFor(p, deps, reg)
  if (rec.kind !== 'project') fail(`${rec.name} is a branch session; channels belong to project sessions`)
  if (rec.channelId) fail(`${rec.name} already has a channel (${rec.channelId})`)
  const config = needConfig(reg)
  const api = deps.makeApi(token(deps))
  const bot = await api.getBotUser()

  const handles = p.flags.get('invite') ?? []
  const resolved: { handle: string; id: string; username: string }[] = []
  const unresolved: string[] = []
  for (const h of handles) {
    const m = await api.findMember(config.guildId, h)
    if (m) resolved.push({ handle: h, id: m.id, username: m.username })
    else unresolved.push(h)
  }
  const members = [...new Set(resolved.map((r) => r.id).filter((id) => id !== config.ownerId))]

  const ch = await api.createPrivateChannel({
    guildId: config.guildId,
    name: flag(p, 'name') ?? rec.name,
    botId: bot.id,
    memberIds: [config.ownerId, ...members],
    topic: `Claude Code session ${rec.name}`,
  })
  reg.update(rec.name, { channelId: ch.id, members })

  await api.sendMessage(
    ch.id,
    `Claude is connected to this channel (session ${rec.name}). Write here to talk to it. To work on something separately, ask Claude to branch and it will start a thread with its own session. Type /status to see the model and mode.`,
  )

  deps.out(`Created #${ch.name} (${ch.id}) for session ${rec.name}.`)
  deps.out(resolved.length ? `Members: ${resolved.map((r) => r.username).join(', ')}` : 'Members: only you')
  for (const h of unresolved) {
    const inv = await api.createInvite(ch.id)
    deps.out(inviteText(h, inv.url, rec.name))
  }
}

async function channelInvite(p: Parsed, handle: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!handle) fail('usage: claude-discord channel invite <handle>')
  const rec = projectFor(p, deps, reg)
  if (!rec.channelId) fail(`${rec.name} has no channel yet; run claude-discord channel create`)
  const config = needConfig(reg)
  const api = deps.makeApi(token(deps))
  const m = await api.findMember(config.guildId, handle!)
  if (!m) {
    const inv = await api.createInvite(rec.channelId!)
    deps.out(inviteText(handle!, inv.url, rec.name))
    return
  }
  await api.addMember(rec.channelId!, m.id)
  if (m.id !== config.ownerId && !rec.members.includes(m.id)) reg.update(rec.name, { members: [...rec.members, m.id] })
  deps.out(`Added ${m.username} to ${rec.name}'s channel.`)
}

async function channelRemove(p: Parsed, handle: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!handle) fail('usage: claude-discord channel remove <handle>')
  const rec = projectFor(p, deps, reg)
  if (!rec.channelId) fail(`${rec.name} has no channel yet`)
  const config = needConfig(reg)
  const api = deps.makeApi(token(deps))
  const m = await api.findMember(config.guildId, handle!)
  if (!m) fail(`no server member named ${handle}`)
  if (m!.id === config.ownerId) fail('the owner cannot be removed')
  reg.update(rec.name, { members: rec.members.filter((id) => id !== m!.id) })
  await api.removeMember(rec.channelId!, m!.id)
  deps.out(`Removed ${m!.username} from ${rec.name}'s channel.`)
}

async function channelPause(p: Parsed, paused: boolean, deps: CliDeps, reg: Registry): Promise<void> {
  const rec = projectFor(p, deps, reg)
  const changed = setProjectPaused(reg.list(), rec.name, paused)
  for (const r of changed) reg.put(r)
  if (paused) deps.out(`${rec.name} and its branches are cut off from Discord.`)
  else deps.out(`${rec.name} and its branches receive Discord messages again.`)
}

async function set(p: Parsed, field: string | undefined, value: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!field || !value) fail('usage: claude-discord set model|effort|mode <value> [--session name]')
  const rec = sessionFor(p, deps, reg)
  let patch: Partial<SessionRecord>
  let label: string
  switch (field) {
    case 'model':
      patch = { model: value === 'default' ? undefined : value }
      label = `model ${value}`
      break
    case 'effort':
      patch = { effort: value === 'default' ? undefined : parseEffort(value!) }
      label = `effort ${value}`
      break
    case 'mode': {
      const mode = parseMode(value!)
      patch = { permissionMode: mode }
      label = `${describeMode(mode)} mode`
      break
    }
    default:
      return fail(`cannot set "${field}"; use model, effort or mode`)
  }
  reg.update(rec.name, patch)
  deps.out(`${rec.name}: set ${label}. Restarting the session.`)
  await deps.sessions.restart(rec.name)
}

async function list(deps: CliDeps, reg: Registry): Promise<void> {
  const records = reg.list()
  if (records.length === 0) {
    deps.out('No sessions. Create one with: claude-discord start')
    return
  }
  const rows: string[][] = [['NAME', 'KIND', 'CHANNEL', 'PAUSED', 'MODEL/EFFORT/MODE', 'RUNNING']]
  for (const r of records) {
    let running: string
    try {
      running = (await deps.sessions.isRunning(r.name)) ? 'yes' : 'no'
    } catch {
      running = 'unknown'
    }
    rows.push([
      r.name,
      r.kind === 'thread' ? `thread of ${r.parent}` : 'project',
      (r.kind === 'thread' ? r.threadId : r.channelId) ?? '-',
      r.paused ? 'yes' : 'no',
      `${r.model ?? 'default'}/${r.effort ?? 'default'}/${r.permissionMode}`,
      running,
    ])
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)))
  for (const row of rows) deps.out(row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd())
}

export function realDeps(sessions: Sessions, home: string): CliDeps {
  return {
    home,
    env: process.env,
    cwd: process.cwd(),
    out: (line) => process.stdout.write(line + '\n'),
    err: (line) => process.stderr.write(line + '\n'),
    makeApi: (t) => createDiscordApi(t),
    sessions,
  }
}
