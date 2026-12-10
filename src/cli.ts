import { join, resolve } from 'path'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { Glob } from 'bun'
import { createDiscordApi, DiscordApiError, type DiscordApi } from './discord-api'
import {
  EFFORTS,
  loadEnvFile,
  openRegistry,
  projectOf,
  setProjectPaused,
  type Config,
  type Effort,
  type PermissionMode,
  type Registry,
  type SessionRecord,
} from './registry'
import { describeMode, parseModeWord } from './control'
import { findLive, hostOf, HOST_LABEL, liveSessions } from './inbox'
import { noteSessionId } from './bridge'
import { sendToSession } from './send'
import { branchSession, findRecord, linkSession, primeSession, type LinkDeps } from './link'
import type { Runner } from './runner'
import { readTail, transcriptInfo } from './transcript'
import { LABEL, logPath, plistPath, plistText } from './launchd'

export type CliDeps = {
  home: string
  claudeHome: string
  env: Record<string, string | undefined>
  out: (line: string) => void
  /** Error lines; defaults to out. */
  err?: (line: string) => void
  makeApi: (token: string) => DiscordApi
  runner: Runner
  isAlive?: (pid: number) => boolean
  inject?: (socketPath: string, text: string) => Promise<string>
  now?: () => Date
  timeZone?: string
  postDelayMs?: number
  /** Folder relative paths are resolved against; defaults to the process's. */
  cwd?: string
  /** Temp folders `send` accepts files from; defaults to the system's. */
  tempDirs?: string[]
  /** Runs the bridge in the foreground; only the real CLI provides it. */
  runBridge?: (token: string) => Promise<void>
}

class CliError extends Error {}
const fail = (msg: string): never => {
  throw new CliError(msg)
}

const USAGE = `usage: claude-discord <command>
  setup --guild <server id> --owner <your user id>
  sessions                                  list Claude sessions that can be linked
  link [--session <id>] [--name n] [--channel-name n] [--invite handle]... [--history n]
  unlink <name>
  branch <name> [--session s] [--from-message id] [--task text] [--model m] [--effort e] [--mode auto|edits|ask|plan] [--adopt <session id>]
  send <file>... [--text caption] [--outside-project] [--session s]
                                            post images or files to the session's channel or thread
  prime [--session s]                       send the current Discord rules to a linked session again
  channel invite <handle> [--session s]
  channel remove <handle> [--session s]
  channel off|on [--session s]
  set model|effort|mode <value> [--session s]
  list
  bridge                                    run the bridge in the foreground
  bridge install | bridge uninstall         run it at login with launchd

--session takes a record name or a Claude session id. Inside a Claude session it defaults to that session.`

type Parsed = { positional: string[]; flags: Map<string, string[]> }

const BOOL_FLAGS = new Set(['outside-project'])

function parseArgs(argv: string[]): Parsed {
  const positional: string[] = []
  const flags = new Map<string, string[]>()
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
      if (value === undefined && BOOL_FLAGS.has(key)) value = 'true'
      if (value === undefined) {
        value = argv[++i]
        if (value === undefined) fail(`--${key} needs a value`)
      }
      flags.set(key, [...(flags.get(key) ?? []), value!])
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

const flag = (p: Parsed, name: string) => p.flags.get(name)?.at(-1)

function parseMode(raw: string): PermissionMode {
  const m = parseModeWord(raw)
  if (m === 'bypass') fail('bypass mode is not offered here; switch it in the session itself')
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
    case 'sessions':
      return sessions(deps, reg)
    case 'link':
      return link(p, deps, reg)
    case 'unlink':
      return unlink(sub, deps, reg)
    case 'branch':
      return branch(p, sub, deps, reg)
    case 'send':
      return send(p, deps, reg)
    case 'prime':
      await primeSession(linkDeps(deps, reg), sessionKey(p, deps))
      return
    case 'channel':
      switch (sub) {
        case 'invite':
          return channelInvite(p, rest[0], deps, reg)
        case 'remove':
          return channelRemove(p, rest[0], deps, reg)
        case 'off':
        case 'on':
          return channelPause(p, sub === 'off', deps, reg)
      }
      return fail(`unknown channel command "${sub ?? ''}"; use invite, remove, off or on`)
    case 'set':
      return set(p, sub, rest[0], deps, reg)
    case 'list':
      return list(deps, reg)
    case 'bridge':
      if (sub === 'install') return bridgeInstall(deps)
      if (sub === 'uninstall') return bridgeUninstall(deps)
      if (sub) return fail(`unknown bridge command "${sub}"; use install or uninstall, or nothing to run it`)
      if (!deps.runBridge) return fail('the bridge cannot run here')
      needConfig(reg)
      return deps.runBridge(token(deps))
    case undefined:
    case 'help':
    case '--help':
      deps.out(USAGE)
      return
  }
  fail(`unknown command "${cmd}"; run claude-discord help`)
}

function sessionKey(p: Parsed, deps: CliDeps): string {
  const key = flag(p, 'session') ?? deps.env.CLAUDE_CODE_SESSION_ID
  if (!key) fail('no session: pass --session <name or id>, or run this inside a Claude session')
  return key!
}

function recordFor(p: Parsed, deps: CliDeps, reg: Registry): SessionRecord {
  const key = sessionKey(p, deps)
  const rec = findRecord(reg, key)
  if (!rec) fail(`session ${key} is not linked; see claude-discord list, or link it with claude-discord link`)
  return rec!
}

function projectFor(p: Parsed, deps: CliDeps, reg: Registry): SessionRecord {
  const rec = recordFor(p, deps, reg)
  if (rec.kind === 'project') return rec
  const parent = reg.get(projectOf(rec))
  if (!parent) fail(`the project of ${rec.name} is not linked any more`)
  return parent!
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

function linkDeps(deps: CliDeps, reg: Registry): LinkDeps {
  return {
    registry: reg,
    claudeHome: deps.claudeHome,
    api: deps.makeApi(token(deps)),
    runner: deps.runner,
    out: deps.out,
    inject: deps.inject,
    isAlive: deps.isAlive,
    now: deps.now,
    timeZone: deps.timeZone,
    postDelayMs: deps.postDelayMs,
  }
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

async function sessions(deps: CliDeps, reg: Registry): Promise<void> {
  const linked = new Map(reg.list().map((r) => [r.claudeSessionId, r.name]))
  const live = liveSessions(deps.claudeHome, deps.isAlive)
  const rows: string[][] = [['SESSION ID', 'WHERE', 'LINKED', 'TITLE', 'FOLDER']]
  const shown = new Set<string>()
  for (const s of live) {
    shown.add(s.sessionId)
    const host = hostOf(s)
    rows.push([s.sessionId, `${host}${s.status ? ` (${s.status})` : ''}`, linked.get(s.sessionId) ?? '-', s.name ?? '', s.cwd ?? ''])
  }
  const dir = join(deps.claudeHome, 'projects')
  const recent: { id: string; path: string; mtime: number }[] = []
  if (existsSync(dir)) {
    for (const rel of new Glob('*/*.jsonl').scanSync({ cwd: dir, onlyFiles: true })) {
      const id = rel.split('/').at(-1)!.replace(/\.jsonl$/, '')
      if (shown.has(id) || !/^[0-9a-f-]{36}$/.test(id)) continue
      const path = join(dir, rel)
      recent.push({ id, path, mtime: statSync(path).mtimeMs })
    }
  }
  recent.sort((a, b) => b.mtime - a.mtime)
  for (const r of recent.slice(0, 15)) {
    let info: { title?: string; cwd?: string } = {}
    try {
      info = transcriptInfo(readTail(r.path))
    } catch {}
    rows.push([r.id, 'not running', linked.get(r.id) ?? '-', info.title ?? '', info.cwd ?? ''])
  }
  if (rows.length === 1) {
    deps.out('No Claude sessions found.')
    return
  }
  table(deps, rows)
}

function table(deps: CliDeps, rows: string[][]): void {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)))
  for (const row of rows) deps.out(row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd())
}

async function link(p: Parsed, deps: CliDeps, reg: Registry): Promise<void> {
  const sessionId = flag(p, 'session') ?? deps.env.CLAUDE_CODE_SESSION_ID
  if (!sessionId) fail('no session: pass --session <id> (see claude-discord sessions), or run this inside a Claude session')
  const config = needConfig(reg)
  const limit = flag(p, 'history')
  if (limit !== undefined && !/^\d+$/.test(limit)) fail('--history takes a number of messages')
  await linkSession(linkDeps(deps, reg), {
    config,
    sessionId: sessionId!,
    name: flag(p, 'name'),
    channelName: flag(p, 'channel-name'),
    invites: p.flags.get('invite') ?? [],
    historyLimit: limit === undefined ? undefined : Number(limit),
  })
}

async function unlink(name: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!name) fail('usage: claude-discord unlink <name>')
  const rec = findRecord(reg, name!)
  if (!rec) fail(`no linked session ${name}`)
  const gone = rec!.kind === 'project' ? reg.list().filter((r) => r.name === rec!.name || r.parent === rec!.name) : [rec!]
  for (const r of gone) reg.remove(r.name)
  deps.out(`Unlinked ${gone.map((r) => r.name).join(', ')}. The Discord channel and the Claude sessions are left as they are.`)
}

async function branch(p: Parsed, name: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!name) fail('usage: claude-discord branch <name> [--session s] [--from-message id] [--task text] [--model m] [--effort e] [--mode m] [--adopt id]')
  const effort = flag(p, 'effort')
  const mode = flag(p, 'mode')
  await branchSession(linkDeps(deps, reg), {
    session: sessionKey(p, deps),
    name: name!,
    fromMessage: flag(p, 'from-message'),
    task: flag(p, 'task'),
    model: flag(p, 'model'),
    effort: effort === undefined ? undefined : parseEffort(effort),
    mode: mode === undefined ? undefined : parseMode(mode),
    adopt: flag(p, 'adopt'),
  })
}

async function send(p: Parsed, deps: CliDeps, reg: Registry): Promise<void> {
  const files = p.positional.slice(1)
  if (files.length === 0) fail('usage: claude-discord send <file>... [--text caption] [--outside-project] [--session s]')
  const rec = recordFor(p, deps, reg)
  const sent = await sendToSession({
    registry: reg,
    api: deps.makeApi(token(deps)),
    record: rec,
    files,
    text: flag(p, 'text'),
    outsideProject: flag(p, 'outside-project') === 'true',
    base: deps.cwd ?? process.cwd(),
    temp: deps.tempDirs,
  })
  const where = rec.kind === 'thread' ? `thread ${sent.chatId}` : `channel ${sent.chatId}`
  const list = sent.attachments.map((a) => `${a.name} (${Math.max(1, Math.round(a.size / 1024))} KB)`).join(', ')
  deps.out(`Posted to ${rec.name}'s ${where} (message ${sent.id}): ${list}`)
}

function inviteText(handle: string, url: string, session: string): string {
  return `${handle} is not in the server yet. Send them this single-use invite (expires in 7 days): ${url}\n  Once they have joined, run: claude-discord channel invite ${handle} --session ${session}`
}

async function channelInvite(p: Parsed, handle: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!handle) fail('usage: claude-discord channel invite <handle>')
  const rec = projectFor(p, deps, reg)
  if (!rec.channelId) fail(`${rec.name} has no channel`)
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
  await eachBranchThread(reg, rec, deps, m.username, (threadId) => api.addThreadMember(threadId, m.id), 'add')
}

/** Apply a thread-membership change to every branch thread of a project; failures are reported, not fatal. */
async function eachBranchThread(
  reg: Registry,
  project: SessionRecord,
  deps: CliDeps,
  who: string,
  change: (threadId: string) => Promise<void>,
  verb: 'add' | 'remove',
): Promise<void> {
  const threads = reg.list().filter((r) => r.kind === 'thread' && r.parent === project.name && r.threadId)
  let done = 0
  for (const t of threads) {
    try {
      await change(t.threadId!)
      done++
    } catch (err) {
      deps.out(`warning: could not ${verb} ${who} ${verb === 'add' ? 'to' : 'from'} the thread of ${t.name}: ${err instanceof Error ? err.message : err}`)
    }
  }
  if (done) deps.out(`${verb === 'add' ? 'Added to' : 'Removed from'} ${done} branch thread(s).`)
}

async function channelRemove(p: Parsed, handle: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!handle) fail('usage: claude-discord channel remove <handle>')
  const rec = projectFor(p, deps, reg)
  if (!rec.channelId) fail(`${rec.name} has no channel`)
  const config = needConfig(reg)
  const api = deps.makeApi(token(deps))
  const m = await api.findMember(config.guildId, handle!)
  if (!m) fail(`no server member named ${handle}`)
  if (m!.id === config.ownerId) fail('the owner cannot be removed')
  reg.update(rec.name, { members: rec.members.filter((id) => id !== m!.id) })
  await api.removeMember(rec.channelId!, m!.id)
  deps.out(`Removed ${m!.username} from ${rec.name}'s channel.`)
  await eachBranchThread(reg, rec, deps, m!.username, (threadId) => api.removeThreadMember(threadId, m!.id), 'remove')
}

async function channelPause(p: Parsed, paused: boolean, deps: CliDeps, reg: Registry): Promise<void> {
  const rec = projectFor(p, deps, reg)
  for (const r of setProjectPaused(reg.list(), rec.name, paused)) reg.put(r)
  if (paused) deps.out(`${rec.name} and its branches are cut off from Discord.`)
  else deps.out(`${rec.name} and its branches are connected to Discord again.`)
}

async function set(p: Parsed, field: string | undefined, value: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!field || !value) fail('usage: claude-discord set model|effort|mode <value> [--session s]')
  const rec = recordFor(p, deps, reg)
  let patch: Partial<SessionRecord>
  switch (field) {
    case 'model':
      patch = { model: value === 'default' ? undefined : value }
      break
    case 'effort':
      patch = { effort: value === 'default' ? undefined : parseEffort(value!) }
      break
    case 'mode':
      patch = { permissionMode: parseMode(value!) }
      break
    default:
      return fail(`cannot set "${field}"; use model, effort or mode`)
  }
  const next = reg.update(rec.name, patch)
  const proc = findLive(deps.claudeHome, next.claudeSessionId, deps.isAlive)
  const host = hostOf(proc)
  const summary = `model ${next.model ?? 'default'}, effort ${next.effort ?? 'default'}, ${describeMode(next.permissionMode)} mode`
  if (host === 'background' && proc?.jobId) {
    deps.out(`${next.name}: ${summary}. Restarting the background session.`)
    const after = await deps.runner.restart({
      jobId: proc.jobId,
      sessionId: next.claudeSessionId,
      cwd: proc.cwd ?? next.cwd,
      name: proc.name ?? next.name,
      model: next.model,
      effort: next.effort,
      mode: next.permissionMode,
      prompt: '[claude-discord] The owner changed this session\'s settings. Reply with one short line confirming you are back.',
    })
    noteSessionId(reg, next.name, next.claudeSessionId, after.sessionId, deps.out)
  } else if (host === 'none') {
    deps.out(`${next.name}: ${summary}. Used from the next Discord message.`)
  } else {
    deps.out(`${next.name}: ${summary}. Saved for turns the bridge runs; the session is open in ${HOST_LABEL[host]}, so switch it there as well.`)
  }
}

async function list(deps: CliDeps, reg: Registry): Promise<void> {
  const records = reg.list()
  if (records.length === 0) {
    deps.out('No linked sessions. Link one with: claude-discord link')
    return
  }
  const rows: string[][] = [['NAME', 'KIND', 'CHANNEL', 'PAUSED', 'MODEL/EFFORT/MODE', 'RUNNING', 'SESSION ID']]
  for (const r of records) {
    const host = hostOf(findLive(deps.claudeHome, r.claudeSessionId, deps.isAlive))
    rows.push([
      r.name,
      r.kind === 'thread' ? `thread of ${r.parent}` : 'project',
      (r.kind === 'thread' ? r.threadId : r.channelId) ?? '-',
      r.paused ? 'yes' : 'no',
      `${r.model ?? 'default'}/${r.effort ?? 'default'}/${r.permissionMode}`,
      host === 'none' ? 'no' : host,
      r.claudeSessionId,
    ])
  }
  table(deps, rows)
}

function launchctl(args: string[]): { code: number; text: string } {
  const r = Bun.spawnSync(['launchctl', ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { code: r.exitCode, text: (r.stderr.toString() || r.stdout.toString()).trim() }
}

async function bridgeInstall(deps: CliDeps): Promise<void> {
  const script = resolve(import.meta.dir, '..', 'bin', 'claude-discord')
  const env: Record<string, string> = { PATH: deps.env.PATH ?? '/usr/bin:/bin', HOME: homedir() }
  if (deps.env.CLAUDE_DISCORD_HOME) env.CLAUDE_DISCORD_HOME = deps.env.CLAUDE_DISCORD_HOME
  if (deps.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = deps.env.CLAUDE_CONFIG_DIR
  const path = plistPath()
  const log = logPath()
  mkdirSync(join(log, '..'), { recursive: true })
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, plistText({ program: [process.execPath, script, 'bridge'], env, log, workingDirectory: homedir() }))
  const uid = process.getuid?.() ?? 501
  launchctl(['bootout', `gui/${uid}/${LABEL}`])
  const r = launchctl(['bootstrap', `gui/${uid}`, path])
  if (r.code !== 0) fail(`wrote ${path} but launchctl bootstrap failed: ${r.text}`)
  deps.out(`Installed ${path}. The bridge runs now and at every login. Log: ${log}`)
}

async function bridgeUninstall(deps: CliDeps): Promise<void> {
  const path = plistPath()
  const uid = process.getuid?.() ?? 501
  launchctl(['bootout', `gui/${uid}/${LABEL}`])
  const existed = existsSync(path)
  rmSync(path, { force: true })
  deps.out(existed ? `Stopped the bridge and removed ${path}.` : 'The bridge was not installed.')
}

export function realDeps(home: string, claudeHome: string, runner: Runner, runBridge: (token: string) => Promise<void>): CliDeps {
  return {
    home,
    claudeHome,
    env: process.env,
    out: (line) => process.stdout.write(line + '\n'),
    err: (line) => process.stderr.write(line + '\n'),
    makeApi: (t) => createDiscordApi(t),
    runner,
    runBridge,
  }
}
