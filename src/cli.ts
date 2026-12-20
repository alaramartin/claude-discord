import { basename, join, resolve } from 'path'
import { createGitHub, type GitHub } from './github'
import { openTasks } from './tasks'
import { checkPrUrl } from './task-engine'
import { expandHome } from './projects'
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { Glob } from 'bun'
import { createDiscordApi, DiscordApiError, tidyThreadName, type DiscordApi } from './discord-api'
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
import { branchSlug, CLOSE_EFFECT, CLOSE_TIMEOUT_MS, matchThreads, openThreads, renameFailure } from './close'
import { run, type Runner } from './runner'
import { readTail, transcriptInfo } from './transcript'
import { LABEL, logPath, plistPath, plistText } from './launchd'
import { backPrompt, backToLocal, checkerApiOf, checkerConfig, cloudTarget, configInSync, memoryKv, moveToCloud, ROUTINE_TOKEN_FILE, ROUTINE_URL_FILE } from './cloud'
import { buildPayload, fireRoutine, newRunId, takeSource } from './cloud-core'
import { createActions } from '../checker/src/tick'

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
  github?: GitHub
  /** Runs the bridge in the foreground; only the real CLI provides it. */
  runBridge?: (token: string) => Promise<void>
  /** fetch for firing the cloud routine. */
  fetch?: typeof fetch
  /** Where `cloud checker-config` writes; defaults to checker/config.json in this repository. */
  checkerConfigPath?: string
}

class CliError extends Error {}
const fail = (msg: string): never => {
  throw new CliError(msg)
}

const USAGE = `usage: claude-discord <command>
  setup --guild <server id> --owner <your user id>
  sessions                                  list Claude sessions that can be linked
  link [--session <id>] [--name n] [--channel-name n] [--channel <id>] [--invite handle]... [--history n]
  unlink <name>
  branch <name> [--session s] [--from-message id] [--task text] [--model m] [--effort e] [--mode auto|edits|ask|plan] [--adopt <session id>]
  branch close [<name>]                     close a branch or task thread (inside a thread session, its own).
                                            The bridge removes the worktree when nothing in it is uncommitted
                                            or unpushed, and deletes the local branch when its pull request is
                                            merged or it is in the default branch. The closing note names
                                            whatever is kept and why. The session does not need to do this.
  branch rename [<name>] <new name>         rename a thread on Discord (inside a branch session, its own)
  send <file>... [--text caption] [--outside-project] [--session s]
                                            post images or files to the session's channel or thread
  prime [--session s]                       send the current Discord rules to a linked session again
  channel invite <handle> [--session s]
  channel remove <handle> [--session s]
  channel off|on [--session s]
  set model|effort|mode <value> [--session s]
  list
  feedback create [--project <record>] [--name feedback] | feedback list | feedback remove <channel id>
  ideas create [--name ideas]
  project add <alias> <path> | project list | project remove <alias>
  ask "<question>"                          (inside a task session) ask the owner in the task's thread
  task pr <url> | task list | task retry <message id>
  task done [--note "<text>"]               (inside a task session, on the owner's word) mark it done and close its thread
  cloud status                              routine files, cloud repositories, checker configuration
  cloud repo add|remove|list [<owner/name>] repositories attached to the cloud routine
  cloud checker-config [--out path]         write the cloud checker's configuration
  cloud fire --message <id> [--channel <id>] [--dry-run]
                                            run an #ideas or #feedback message in the cloud by hand
  cloud move --branch <b> --summary "<hand-off>"   (inside a session) move its chat to the cloud
  cloud local                               (inside a session) bring its chat back from the cloud
  bridge                                    run the bridge in the foreground
  bridge install | bridge uninstall         run it at login with launchd

--session takes a record name or a Claude session id. Inside a Claude session it defaults to that session.`

type Parsed = { positional: string[]; flags: Map<string, string[]> }

const BOOL_FLAGS = new Set(['outside-project', 'dry-run'])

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
      if (sub === 'close') return branchClose(p, rest[0], deps, reg)
      if (sub === 'rename') return branchRename(p, rest, deps, reg)
      return branch(p, sub, deps, reg)
    case 'send':
      return send(p, deps, reg)
    case 'prime':
      await primeSession(linkDeps(deps, reg), sessionKey(p, deps))
      return
    case 'feedback':
      return feedback(p, sub, rest[0], deps, reg)
    case 'ideas':
      if (sub !== 'create') return fail('usage: claude-discord ideas create [--name ideas]')
      return ideasCreate(p, deps, reg)
    case 'project':
      return projectAlias(sub, rest, deps, reg)
    case 'ask':
      return askOwner(p, sub, deps, reg)
    case 'task':
      return task(p, sub, rest[0], deps, reg)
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
    case 'cloud':
      return cloud(p, sub, rest, deps, reg)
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
    channelId: flag(p, 'channel'),
    invites: p.flags.get('invite') ?? [],
    historyLimit: limit === undefined ? undefined : Number(limit),
  })
}

async function feedback(p: Parsed, sub: string | undefined, arg: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  const config = needConfig(reg)
  if (sub === 'list') {
    if (!config.feedback?.length) return void deps.out('No feedback channels. Create one with: claude-discord feedback create')
    for (const f of config.feedback) deps.out(`${f.channelId}  project ${f.project}`)
    return
  }
  if (sub === 'remove') {
    if (!arg) fail('usage: claude-discord feedback remove <channel id>')
    if (!config.feedback?.some((f) => f.channelId === arg)) fail(`${arg} is not a feedback channel`)
    reg.writeConfig({ ...config, feedback: config.feedback!.filter((f) => f.channelId !== arg) })
    return void deps.out(`${arg} is no longer a feedback channel. The Discord channel itself is left as it is.`)
  }
  if (sub !== 'create') fail('usage: claude-discord feedback create|list|remove')
  const project = flag(p, 'project') ?? 'claude-discord'
  const rec = reg.get(project)
  if (!rec || rec.kind !== 'project') fail(`no linked project named ${project}; feedback needs one (see claude-discord list)`)
  if (!rec!.channelId) fail(`${project} has no channel; feedback tasks run in threads there`)
  const api = deps.makeApi(token(deps))
  const bot = await api.getBotUser()
  const ch = await api.createPublicChannel({ guildId: config.guildId, name: flag(p, 'name') ?? 'feedback', botId: bot.id, topic: `Feedback and ideas for ${project}` })
  reg.writeConfig({ ...config, feedback: [...(config.feedback ?? []), { channelId: ch.id, project }] })
  await api.sendMessage(
    ch.id,
    `Post bug reports and suggestions for ${project} here. Everyone in the server can read and write in this channel. The owner reads them and gives a thumbs up to the ones to work on; those are picked up and turned into pull requests, and the bot's reactions on your message show how far it got.`,
  )
  deps.out(`Created #${ch.name} (${ch.id}), open to everyone in the server, for ${project}.`)
}

async function ideasCreate(p: Parsed, deps: CliDeps, reg: Registry): Promise<void> {
  const config = needConfig(reg)
  if (config.ideas) fail(`#ideas already exists (${config.ideas.channelId})`)
  const api = deps.makeApi(token(deps))
  const bot = await api.getBotUser()
  const ch = await api.createPrivateChannel({ guildId: config.guildId, name: flag(p, 'name') ?? 'ideas', botId: bot.id, memberIds: [config.ownerId], topic: 'Things for Claude to do' })
  reg.writeConfig({ ...config, ideas: { channelId: ch.id } })
  await api.sendMessage(
    ch.id,
    'Write things for Claude to do here, one per message, e.g. `[project] what to do`. Add `(opus)` after the tag to pick a model, or `(note)` to keep a message as a note that nothing acts on.',
  )
  deps.out(`Created #${ch.name} (${ch.id}), private to you and the bot.`)
}

async function projectAlias(sub: string | undefined, rest: string[], deps: CliDeps, reg: Registry): Promise<void> {
  const config = needConfig(reg)
  const aliases = { ...(config.aliases ?? {}) }
  if (sub === 'list') {
    const rows = Object.entries(aliases)
    if (!rows.length) return void deps.out('No project aliases.')
    for (const [a, path] of rows) deps.out(`${a}  ${path}`)
    return
  }
  if (sub === 'add') {
    const [alias, path] = rest
    if (!alias || !path) fail('usage: claude-discord project add <alias> <path>')
    const full = resolve(expandHome(path))
    if (!existsSync(full)) fail(`no such folder: ${full}`)
    aliases[alias.toLowerCase()] = full
    reg.writeConfig({ ...config, aliases })
    return void deps.out(`[${alias}] now means ${full}.`)
  }
  if (sub === 'remove') {
    const alias = rest[0]?.toLowerCase()
    if (!alias || !(alias in aliases)) fail(`no alias ${rest[0] ?? ''}`)
    delete aliases[alias!]
    reg.writeConfig({ ...config, aliases })
    return void deps.out(`Removed the alias ${alias}.`)
  }
  fail('usage: claude-discord project add|list|remove')
}

/** The task whose session this command runs in. */
function taskHere(p: Parsed, deps: CliDeps, reg: Registry) {
  const key = sessionKey(p, deps)
  const store = openTasks(deps.home)
  const rec = findRecord(reg, key)
  const t = store.list().find((x) => x.sessionId === key || (rec && x.record === rec.name))
  if (!t) fail('this session is not running a task from #feedback or #ideas')
  return { store, t: t! }
}

async function askOwner(p: Parsed, question: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (!question?.trim()) fail('usage: claude-discord ask "<question>"')
  const { store, t } = taskHere(p, deps, reg)
  store.update(t.id, (x) => {
    x.state = 'question'
    x.question = { kind: 'session', text: question!.trim().slice(0, 1800) }
  })
  deps.out('Asked the owner in the task thread. End your turn now; the answer arrives as your next message.')
}

async function task(p: Parsed, sub: string | undefined, arg: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  if (sub === 'pr') {
    if (!arg) fail('usage: claude-discord task pr <pull request url>')
    const { store, t } = taskHere(p, deps, reg)
    const problem = await checkPrUrl(deps.github ?? createGitHub(run), t.project ?? '', arg!)
    if (problem) fail(problem)
    store.update(t.id, (x) => {
      x.prUrl = arg
      x.state = 'pr'
      x.question = undefined
      x.outbox = [...(x.outbox ?? []), `Pull request: ${arg}`]
    })
    return void deps.out(`Recorded the pull request ${arg}. The owner reviews it later; nothing else to do.`)
  }
  if (sub === 'done') {
    const { store, t } = taskHere(p, deps, reg)
    const rec = t.record ? reg.get(t.record) : null
    if (!rec || !rec.threadId) fail('this task has no thread to close')
    if (rec!.closedAt) fail(`the thread of ${rec!.name} is already closed`)
    const note = flag(p, 'note')?.trim()
    store.update(t.id, (x) => (x.closeAs = { done: true, ...(note ? { note: note.slice(0, 1000) } : {}) }))
    reg.update(rec!.name, { closeRequestedAt: (deps.now?.() ?? new Date()).toISOString() })
    return void deps.out(
      `The task is marked done and its thread closes when this turn ends: the bridge then stops this session${t.mode === 'pr' ? ', keeps its branch' : ''} and archives the thread. End your turn now with one short line.`,
    )
  }
  const store = openTasks(deps.home)
  if (sub === 'list') {
    const all = store.list()
    if (!all.length) return void deps.out('No tasks.')
    const rows = [['MESSAGE', 'FROM', 'STATE', 'PROJECT', 'TASK']]
    for (const t of all) rows.push([t.id, t.source.kind, t.state, t.project ?? '-', t.text.replace(/\s+/g, ' ').slice(0, 50)])
    return table(deps, rows)
  }
  if (sub === 'retry') {
    if (!arg) fail('usage: claude-discord task retry <message id>')
    const t = store.get(arg!)
    if (!t) fail(`no task for message ${arg}`)
    if (!['failed', 'closed', 'skipped', 'cancelled'].includes(t!.state)) fail(`task ${arg} is ${t!.state}, not failed, closed, skipped or cancelled`)
    if (!t!.project) fail(`task ${arg} has no project yet; post the idea again with a [tag]`)
    store.update(arg!, (x) => {
      if (x.threadClosedAt) {
        // Its thread is archived and locked: start over with a new thread, session and branch.
        for (const k of ['threadId', 'threadChannel', 'threadClosedAt', 'record', 'branch', 'sessionId', 'jobId', 'question', 'closeAs'] as const) delete x[k]
      }
      x.state = 'queued'
      x.attempts = 0
      x.nudged = false
      x.failure = undefined
      x.notBefore = undefined
      x.prUrl = undefined
    })
    return void deps.out(`Task ${arg} is queued again.`)
  }
  fail('usage: claude-discord task pr|done|list|retry')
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

/**
 * Ask the bridge to close a branch or task thread. It closes it once the session is free, so this works
 * from inside the very session being closed.
 */
async function branchClose(p: Parsed, name: string | undefined, deps: CliDeps, reg: Registry): Promise<void> {
  const key = flag(p, 'session') ?? deps.env.CLAUDE_CODE_SESSION_ID
  const here = key ? findRecord(reg, key) : null
  let rec: SessionRecord | null = null
  if (!name) {
    if (!here) fail('usage: claude-discord branch close <name>, or run it inside a branch or task session to close its own thread')
    rec = here
  } else {
    rec = threadByName(reg, here, name!, openThreads, 'open thread')
  }
  if (rec!.kind !== 'thread' || !rec!.threadId) fail(`${rec!.name} is a project channel, not a thread; only branch and task threads can be closed`)
  if (rec!.closedAt) fail(`the thread of ${rec!.name} is already closed`)
  reg.update(rec!.name, { closeRequestedAt: (deps.now?.() ?? new Date()).toISOString() })
  const minutes = Math.round(CLOSE_TIMEOUT_MS / 60_000)
  const task = openTasks(deps.home).list().find((t) => t.record === rec!.name)
  if (here && here.name === rec!.name) {
    deps.out(
      task
        ? `The thread of ${rec!.name} closes when this turn ends: the bridge then stops this session, handles its worktree and branch, and archives the thread. The task ends as closed unless it is done or has an open pull request. ${CLOSE_EFFECT} End your turn now with a short goodbye.`
        : `The thread of ${rec!.name} closes when this turn ends: the bridge then stops this session, handles its worktree and branch, and archives the thread. ${CLOSE_EFFECT} End your turn now with a short goodbye.`,
    )
  } else {
    deps.out(`The thread of ${rec!.name} closes once its session is free (at most ${minutes} minutes). ${CLOSE_EFFECT}`)
  }
}

/**
 * A thread record by its record name, or by a name matched loosely among the threads `pick` gives for
 * the caller's project (every project when run outside a linked session).
 */
function threadByName(
  reg: Registry,
  here: SessionRecord | null,
  name: string,
  pick: (project: string, records: SessionRecord[]) => SessionRecord[],
  what: string,
): SessionRecord {
  const exact = reg.get(name)
  if (exact) return exact
  const records = reg.list()
  const projects = here ? [projectOf(here)] : records.filter((r) => r.kind === 'project').map((r) => r.name)
  const pool = projects.flatMap((pr) => pick(pr, records))
  const hits = matchThreads(name, pool.map((r) => ({ rec: r, label: r.threadName ?? branchSlug(r) })))
  if (hits.length !== 1) {
    const names = pool.map((r) => (r.threadName ? `${r.name} (${r.threadName})` : r.name)).join(', ') || 'none'
    fail(`${hits.length ? `"${name}" fits more than one thread` : `no ${what} matches "${name}"`}. Threads: ${names}`)
  }
  return hits[0].rec
}

/** Rename a thread on Discord. The branch, worktree and session stay as they are. */
async function branchRename(p: Parsed, args: string[], deps: CliDeps, reg: Registry): Promise<void> {
  const usage = 'usage: claude-discord branch rename [<thread name>] "<new name>" (with only a new name inside a branch session, it renames that thread)'
  if (args.length < 1 || args.length > 2) fail(usage)
  const key = flag(p, 'session') ?? deps.env.CLAUDE_CODE_SESSION_ID
  const here = key ? findRecord(reg, key) : null
  let rec: SessionRecord
  if (args.length === 1) {
    if (!here) fail(usage)
    rec = here!
  } else {
    rec = threadByName(reg, here, args[0], (pr, records) => records.filter((r) => r.kind === 'thread' && r.parent === pr && r.threadId), 'thread')
  }
  if (rec.kind !== 'thread' || !rec.threadId) fail(`${rec.name} is a project channel, not a thread; only threads are renamed here`)
  const name = tidyThreadName(args.at(-1)!)
  if (!name) fail('thread names are 1 to 100 characters')
  const r = await deps.makeApi(token(deps)).renameThread(rec.threadId!, name!, { closed: !!rec.closedAt })
  if (!r.ok) fail(renameFailure(r))
  reg.update(rec.name, { threadName: r.ok ? r.name : name! })
  deps.out(`Renamed the thread of ${rec.name} to ${r.ok ? r.name : name}.${rec.closedAt ? ' It stays closed.' : ''}${r.ok && r.leftOpen ? ' It could not be archived again; archive it in Discord.' : ''}`)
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
  const threads = reg.list().filter((r) => r.kind === 'thread' && r.parent === project.name && r.threadId && !r.closedAt)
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
      r.threadName ? `${r.name} (#${r.threadName})` : r.name,
      r.kind === 'thread' ? `thread of ${r.parent}${r.closedAt ? ' (closed)' : r.closeRequestedAt ? ' (closing)' : ''}` : 'project',
      (r.kind === 'thread' ? r.threadId : r.channelId) ?? '-',
      r.paused ? 'yes' : 'no',
      `${r.model ?? 'default'}/${r.effort ?? 'default'}/${r.permissionMode}`,
      host === 'none' ? 'no' : host,
      r.claudeSessionId,
    ])
  }
  table(deps, rows)
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/

function defaultCheckerConfigPath(deps: CliDeps): string {
  return deps.checkerConfigPath ?? resolve(import.meta.dir, '..', 'checker', 'config.json')
}

async function cloud(p: Parsed, sub: string | undefined, rest: string[], deps: CliDeps, reg: Registry): Promise<void> {
  const github = deps.github ?? createGitHub(run)
  const fire = (target: { url: string; token: string }, text: string) => fireRoutine(deps.fetch ?? fetch, target, text)
  switch (sub) {
    case 'status': {
      const config = needConfig(reg)
      for (const [name, label] of [
        [ROUTINE_URL_FILE, 'Routine URL file'],
        [ROUTINE_TOKEN_FILE, 'Routine token file'],
      ]) {
        const path = join(deps.home, name)
        if (!existsSync(path)) deps.out(`${label}: missing (${path})`)
        else {
          const mode = statSync(path).mode & 0o777
          deps.out(`${label}: present${mode & 0o077 ? `, but readable by others (chmod 600 ${path})` : ''}`)
        }
      }
      const repos = config.cloud?.repos ?? []
      deps.out(`Cloud repositories: ${repos.length ? repos.join(', ') : 'none (add one with claude-discord cloud repo add <owner/name>)'}`)
      const path = defaultCheckerConfigPath(deps)
      try {
        const bot = await deps.makeApi(token(deps)).getBotUser()
        const want = await checkerConfig({ registry: reg, github, botId: bot.id, claudeHome: deps.claudeHome })
        deps.out(
          configInSync(path, want)
            ? `Checker configuration: ${path} is up to date. Upload it again only if you have not since writing it.`
            : `Checker configuration: ${existsSync(path) ? `${path} is out of date` : 'not written'}; run claude-discord cloud checker-config, then upload it (see SETUP.md).`,
        )
      } catch (err) {
        deps.out(`Checker configuration: could not check (${err instanceof Error ? err.message : err})`)
      }
      return
    }
    case 'repo': {
      const config = needConfig(reg)
      const [action, repo] = rest
      const repos = [...(config.cloud?.repos ?? [])]
      if (action === 'list' || !action) {
        if (!repos.length) return void deps.out('No repositories are attached to the cloud task.')
        for (const r of repos) deps.out(r)
        return
      }
      if (!repo || !REPO_RE.test(repo)) fail(`usage: claude-discord cloud repo ${action} <owner/name>`)
      const has = repos.findIndex((r) => r.toLowerCase() === repo!.toLowerCase())
      if (action === 'add') {
        if (has >= 0) return void deps.out(`${repo} is already on the list.`)
        reg.writeConfig({ ...config, cloud: { repos: [...repos, repo!] } })
        return void deps.out(`Added ${repo}. It must also be attached to the cloud routine on claude.ai. Run claude-discord cloud checker-config and upload the result so the checker knows.`)
      }
      if (action === 'remove') {
        if (has < 0) fail(`${repo} is not on the list`)
        repos.splice(has, 1)
        reg.writeConfig({ ...config, cloud: { repos } })
        return void deps.out(`Removed ${repo}. Run claude-discord cloud checker-config and upload the result so the checker knows.`)
      }
      return fail('usage: claude-discord cloud repo add|remove|list [<owner/name>]')
    }
    case 'checker-config': {
      needConfig(reg)
      const bot = await deps.makeApi(token(deps)).getBotUser()
      const cc = await checkerConfig({ registry: reg, github, botId: bot.id, claudeHome: deps.claudeHome })
      const path = flag(p, 'out') ?? defaultCheckerConfigPath(deps)
      writeFileSync(path, JSON.stringify(cc, null, 2) + '\n', { mode: 0o600 })
      deps.out(`Wrote ${path}: ${cc.projects.length} project(s), ${cc.cloudRepos.length} cloud repositor${cc.cloudRepos.length === 1 ? 'y' : 'ies'}. Upload it with: cd ${resolve(path, '..')} && bunx wrangler secret put CHECKER_CONFIG -c wrangler.local.toml < ${basename(path)}`)
      return
    }
    case 'fire': {
      const config = needConfig(reg)
      const messageId = flag(p, 'message') ?? rest[0]
      const channelId = flag(p, 'channel') ?? config.ideas?.channelId
      if (!messageId || !channelId) fail('usage: claude-discord cloud fire --message <id> [--channel <#ideas or #feedback channel id>] [--dry-run]')
      const feed = config.feedback?.find((f) => f.channelId === channelId)
      if (!feed && channelId !== config.ideas?.channelId) fail(`${channelId} is neither #ideas nor a #feedback channel`)
      const api = deps.makeApi(token(deps))
      const bot = await api.getBotUser()
      const cc = await checkerConfig({ registry: reg, github, botId: bot.id, claudeHome: deps.claudeHome })
      const m = await api.getMessage(channelId!, messageId!)
      const from = feed ? 'feedback' : 'idea'
      const t = takeSource(m, { from, config: cc, feedbackProject: feed?.project })
      if (t.kind === 'skip') fail('the cloud already took this message, or the bot already replied about it')
      if (t.kind === 'refuse') fail(t.text)
      if (t.kind !== 'fire') return
      if (flag(p, 'dry-run') === 'true') {
        deps.out(
          buildPayload({
            runId: newRunId(),
            kind: 'task',
            repo: t.repo,
            guildId: cc.guildId,
            chatId: '<thread id>',
            onMarkerId: '<marker id>',
            ownerId: cc.ownerId,
            memberIds: t.project.members,
            botId: cc.botId,
            source: { channelId: channelId!, messageId: messageId! },
            task: { text: t.text, authorName: m.authorName, authorId: m.authorId, from, ...(t.model ? { model: t.model } : {}) },
          }),
        )
        return
      }
      const target = cloudTarget(deps.home)
      if ('missing' in target) fail(`cloud runs are not set up: missing ${target.missing.join(' and ')}`)
      const ready = target as { target: { url: string; token: string } }
      const lines: string[] = []
      const actions = await createActions(
        { api: checkerApiOf(api), kv: memoryKv(), config: cc, fire: (text) => fire(ready.target, text), now: (deps.now?.() ?? new Date()).getTime(), log: (l) => lines.push(l) },
        1,
      )
      await actions.takeForCloud(m, channelId!, from, feed?.project)
      for (const l of lines) deps.out(l)
      return
    }
    case 'move': {
      const branch = flag(p, 'branch')
      const summary = flag(p, 'summary')
      if (!branch || !summary?.trim()) fail('usage: claude-discord cloud move --branch <pushed branch> --summary "<hand-off>"')
      const rec = recordFor(p, deps, reg)
      const api = deps.makeApi(token(deps))
      const bot = await api.getBotUser()
      const r = await moveToCloud({ registry: reg, api, github, home: deps.home, fire, botId: bot.id, tasks: openTasks(deps.home) }, rec, { branch: branch!, summary: summary! })
      if (!r.ok) fail(r.error)
      if (r.ok) deps.out(`Moved to the cloud: run ${r.runId} started (${r.sessionUrl}). Discord messages in this chat now go to cloud runs until the owner sends /local. End your turn now.`)
      return
    }
    case 'local': {
      const rec = recordFor(p, deps, reg)
      if (!rec.cloud) fail(`${rec.name} is not in the cloud`)
      const config = needConfig(reg)
      const api = deps.makeApi(token(deps))
      const bot = await api.getBotUser()
      const back = await backToLocal({ registry: reg, api, botId: bot.id }, rec, config.ownerId)
      deps.out(backPrompt(back).replace(/^\[claude-discord\] /, ''))
      return
    }
  }
  fail('usage: claude-discord cloud status|repo|checker-config|fire|move|local')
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
