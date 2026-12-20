import { beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { createBridge, type ChatMessage } from './bridge'
import { createCatchUp, snowflakeAt } from './catchup'
import { runCli, type CliDeps } from './cli'
import { checkerConfig, createCloudBridge, ROUTINE_TOKEN_FILE, ROUTINE_URL_FILE } from './cloud'
import { cloudOnText, CLOUD_OFF_TEXT, NOT_INCLUDED_NOTICE, parseMarker } from './cloud-core'
import { parseControl } from './control'
import { createGitHub, type GitHub } from './github'
import { openRegistry, type Registry, type SessionRecord } from './registry'
import { run } from './runner'
import { route } from './routing'
import { openTasks } from './tasks'
import { entry, fakeApi, fakeChat, fakeClaudeHome, fakeRunner, record, tempDir } from './testing'

const G = '300000000000000001'
const OWNER = '300000000000000002'
const MEMBER = '300000000000000003'
const CH = '300000000000000010'
const TH = '300000000000000011'
const MIN = 60_000

let home: string
let reg: Registry
let clock: number
let seq = 0
const idAgo = (ms: number) => (BigInt(snowflakeAt(clock - ms)) + BigInt(++seq)).toString()

beforeEach(() => {
  home = join(tempDir('cd-cloud-'), 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, '.env'), 'DISCORD_BOT_TOKEN=SECRET-TOKEN\n', { mode: 0o600 })
  reg = openRegistry(home)
  reg.writeConfig({ guildId: G, ownerId: OWNER, cloud: { repos: ['me/site'] } })
  reg.put(record('site', { cwd: '/work/site', channelId: CH, members: [MEMBER] }))
  reg.put(record('site--fix', { kind: 'thread', parent: 'site', cwd: '/work/site/.claude/worktrees/fix', channelId: CH, threadId: TH }))
  clock = Date.parse('2026-12-11T12:00:00Z')
})

const routineFiles = () => {
  writeFileSync(join(home, ROUTINE_URL_FILE), 'https://api.example/fire\n', { mode: 0o600 })
  writeFileSync(join(home, ROUTINE_TOKEN_FILE), 'ROUTINE-SECRET\n', { mode: 0o600 })
}

function fakeGitHub(remotes: Record<string, string | null> = {}, onRemote = true): GitHub {
  return {
    async remote(path) {
      const r = path in remotes ? remotes[path] : 'me/site'
      return r ? { owner: r.split('/')[0], name: r.split('/')[1] } : null
    },
    async hasCommits() {
      return true
    },
    async prState() {
      return { state: 'OPEN' }
    },
    async createPrivateRepo(_p, name) {
      return { owner: 'me', name }
    },
    async listPrs() {
      return []
    },
    async branchOnRemote() {
      return onRemote
    },
    async branchPrs() {
      return []
    },
  }
}

function cloudSetup(o: { remotes?: Record<string, string | null> } = {}) {
  const fake = fakeApi()
  const { chat, posted, reactions } = fakeChat()
  const told: { name: string; text: string }[] = []
  const cloud = createCloudBridge({
    registry: reg,
    api: fake.api,
    chat,
    github: fakeGitHub(o.remotes),
    tasks: openTasks(home),
    home,
    tell: (name, text) => void told.push({ name, text }),
    botId: () => 'BOT',
    log: () => {},
    now: () => clock,
  })
  const msg = (m: Partial<ChatMessage>): ChatMessage => ({ id: idAgo(0), chatId: CH, parentId: null, guildId: G, authorId: OWNER, authorIsBot: false, authorName: 'Owen', content: '/cloud', attachments: [], ...m })
  return { cloud, fake, chat, posted, reactions, told, msg }
}

describe('commands and routing', () => {
  test('/cloud and /local parse; with words after them they are chat', () => {
    expect(parseControl('/cloud')).toEqual({ kind: 'cloud' })
    expect(parseControl('!LOCAL')).toEqual({ kind: 'local' })
    expect(parseControl('/cloud please')).toBeNull()
  })

  test('a chat in the cloud: messages are not delivered; /local, /cloud and /status still reach the bridge', () => {
    const records = [record('site', { channelId: CH, members: [MEMBER], cloud: { state: 'cloud', since: '', via: 'checker' } })]
    const config = { guildId: G, ownerId: OWNER }
    const r = (authorId: string, content: string) => route({ channelId: CH, authorId, authorIsBot: false, content }, records, config)
    expect(r(OWNER, 'hello')).toEqual({ drop: 'in the cloud' })
    expect(r(MEMBER, 'hello')).toEqual({ drop: 'in the cloud' })
    expect(r(OWNER, '/local')).toEqual({ control: { kind: 'local' }, session: 'site' })
    expect(r(MEMBER, '/local')).toEqual({ control: { kind: 'local' }, session: 'site' })
    expect(r(OWNER, '/model opus')).toEqual({ drop: 'in the cloud' })
  })
})

describe('/cloud from Discord', () => {
  test('the owner: acknowledged with ☁️ at once, marked moving, and the session is asked to push and hand over', async () => {
    routineFiles()
    const t = cloudSetup()
    const m = t.msg({})
    await t.cloud.command(m, 'cloud', reg.get('site')!, OWNER)
    expect(t.reactions.get(m.id)).toEqual(['☁️'])
    expect(reg.get('site')!.cloud).toMatchObject({ state: 'moving', via: 'bridge', repo: 'me/site', commandId: m.id })
    expect(t.told[0].name).toBe('site')
    expect(t.told[0].text).toContain('claude-discord cloud move --branch <branch> --summary')
    expect(t.posted.at(-1)!.text).toContain('Moving this to the cloud')
  })

  test('a member is refused and nothing changes', async () => {
    routineFiles()
    const t = cloudSetup()
    const m = t.msg({ authorId: MEMBER })
    await t.cloud.command(m, 'cloud', reg.get('site')!, OWNER)
    await t.cloud.command(t.msg({ authorId: MEMBER, content: '/local' }), 'local', reg.get('site')!, OWNER)
    expect(t.posted.map((p) => p.text)).toEqual(['Only the server owner can do that.', 'Only the server owner can do that.'])
    expect(reg.get('site')!.cloud).toBeUndefined()
    expect(t.told).toEqual([])
  })

  test('refusals: no routine files, no GitHub remote, repository not attached, task thread', async () => {
    const t = cloudSetup({ remotes: { '/work/site/.claude/worktrees/fix': null } })
    await t.cloud.command(t.msg({}), 'cloud', reg.get('site')!, OWNER)
    expect(t.posted.at(-1)!.text).toContain('Cloud runs are not set up on the Mac: cloud-routine.url and cloud-routine.token missing')
    routineFiles()
    await t.cloud.command(t.msg({ chatId: TH, parentId: CH }), 'cloud', reg.get('site--fix')!, OWNER)
    expect(t.posted.at(-1)!.text).toContain('has no GitHub remote')
    reg.writeConfig({ ...reg.readConfig()!, cloud: { repos: [] } })
    const m = t.msg({})
    await t.cloud.command(m, 'cloud', reg.get('site')!, OWNER)
    expect(t.posted.at(-1)!.text).toContain('me/site is not attached to the cloud task')
    expect(t.reactions.get(m.id)).toEqual(['⚠️'])
    reg.writeConfig({ ...reg.readConfig()!, cloud: { repos: ['me/site'] } })
    openTasks(home).put({ id: 'task-1', source: { kind: 'idea', channelId: 'I', messageId: '1', authorId: OWNER, authorName: 'A' }, text: 'x', model: 's', mode: 'pr', state: 'working', record: 'site--fix', attempts: 0, shown: [], createdAt: '', updatedAt: '' })
    await t.cloud.command(t.msg({ chatId: TH, parentId: CH }), 'cloud', reg.get('site--fix')!, OWNER)
    expect(t.posted.at(-1)!.text).toContain('task thread')
    expect(reg.get('site')!.cloud).toBeUndefined()
  })

  test('an old /cloud is left to the checker', async () => {
    routineFiles()
    const t = cloudSetup()
    const m = t.msg({ id: idAgo(3 * MIN) })
    await t.cloud.command(m, 'cloud', reg.get('site')!, OWNER)
    expect(t.reactions.get(m.id)).toBeUndefined()
    expect(reg.get('site')!.cloud).toBeUndefined()
  })
})

describe('/local', () => {
  test('ends cloud mode, posts the off marker and gives the session the history and the branch', async () => {
    const t = cloudSetup()
    t.fake.post(CH, { id: idAgo(30 * MIN), authorId: 'BOT', content: cloudOnText('move', { repo: 'me/site' }) })
    const markerId = t.fake.history.get(CH)![0].id
    reg.update('site', { cloud: { state: 'cloud', since: '', via: 'bridge', branch: 'feature-x', markerId } })
    t.fake.post(CH, { id: idAgo(20 * MIN), authorId: MEMBER, authorName: 'Ana', authorIsBot: false, content: 'please add a test' })
    t.fake.post(CH, { id: idAgo(10 * MIN), authorId: 'BOT', content: 'Pushed the test to feature-x.' })
    const m = t.msg({ content: '/local' })
    await t.cloud.command(m, 'local', reg.get('site')!, OWNER)
    expect(reg.get('site')!.cloud).toBeUndefined()
    expect(t.fake.calls.some((c) => c.fn === 'sendMessage' && c.args[1] === CLOUD_OFF_TEXT)).toBe(true)
    expect(t.reactions.get(m.id)).toEqual(['🟩'])
    const told = t.told[0].text
    expect(told).toContain('check out the branch feature-x and pull it')
    expect(told).toContain(`member ${MEMBER}] please add a test`)
    expect(told).toContain('bot] Pushed the test')
  })

  test('while moving, /local cancels', async () => {
    const t = cloudSetup()
    reg.update('site', { cloud: { state: 'moving', since: '', via: 'bridge' } })
    await t.cloud.command(t.msg({ content: '/local' }), 'local', reg.get('site')!, OWNER)
    expect(reg.get('site')!.cloud).toBeUndefined()
    expect(t.posted.at(-1)!.text).toContain('Cancelled')
    expect(t.told[0].text).toContain('cancelled the move')
  })
})

describe('the bridge learns from markers', () => {
  test("the checker's marker while the Mac was away puts the record in the cloud; the off marker takes it out", () => {
    const t = cloudSetup()
    const on = { id: idAgo(0), chatId: CH, parentId: null, authorId: 'BOT', authorIsBot: true, content: cloudOnText('takeover', { repo: 'me/site' }) }
    expect(t.cloud.observe(on)).toBe(true)
    expect(reg.get('site')!.cloud).toMatchObject({ state: 'cloud', via: 'checker', markerId: on.id, repo: 'me/site' })
    expect(t.cloud.observe({ ...on, id: idAgo(0), content: CLOUD_OFF_TEXT })).toBe(true)
    expect(reg.get('site')!.cloud).toBeUndefined()
  })

  test('markers from anyone but the bot are ignored', () => {
    const t = cloudSetup()
    expect(t.cloud.observe({ id: idAgo(0), chatId: CH, parentId: null, authorId: OWNER, authorIsBot: false, content: cloudOnText('task', { repo: 'me/site' }) })).toBe(false)
    expect(reg.get('site')!.cloud).toBeUndefined()
  })

  test('a thread without a record is a cloud thread when the bot turned cloud mode on in it', async () => {
    const t = cloudSetup()
    t.fake.post('TCLOUD', { id: idAgo(5 * MIN), authorId: 'BOT', content: cloudOnText('task', { repo: 'me/site' }) })
    t.fake.post('TPLAIN', { id: idAgo(5 * MIN), authorId: OWNER, authorIsBot: false, content: 'a thread someone made' })
    expect(await t.cloud.isCloudThread('TCLOUD')).toBe(true)
    expect(await t.cloud.isCloudThread('TPLAIN')).toBe(false)
  })

  test('the bridge delivers nothing from a cloud chat or a cloud thread, and passes /cloud and /local to the cloud module', async () => {
    const claude = fakeClaudeHome()
    claude.write('sid-site', [entry.prompt('x'), entry.reply('y')])
    const { chat } = fakeChat()
    const { runner, calls } = fakeRunner()
    const commands: string[] = []
    const bridge = createBridge({
      registry: reg,
      claudeHome: claude.root,
      runner,
      chat,
      isAlive: () => true,
      pollMs: 5,
      settleMs: 0,
      cloud: {
        command: async (_m, kind) => void commands.push(kind),
        isCloudThread: async (id) => id === 'TCLOUD',
      },
    })
    const base = { guildId: G, authorId: OWNER, authorIsBot: false, authorName: 'Owen', attachments: [] }
    await bridge.handleMessage({ ...base, id: '1', chatId: 'TCLOUD', parentId: CH, content: 'work on this' })
    reg.update('site', { cloud: { state: 'cloud', since: '', via: 'checker' } })
    await bridge.handleMessage({ ...base, id: '2', chatId: CH, parentId: null, content: 'and this' })
    await bridge.handleMessage({ ...base, id: '3', chatId: CH, parentId: null, content: '/local' })
    await bridge.idle()
    expect(calls.filter((c) => c.fn === 'headless').length).toBe(0)
    expect(commands).toEqual(['local'])
  })

  test('catch-up after time away: a chat the checker moved stops getting deliveries; only the owner\'s /local is handled', async () => {
    const fake = fakeApi()
    const { chat } = fakeChat()
    const delivered: ChatMessage[] = []
    const t = cloudSetup()
    const catchUp = createCatchUp({
      registry: reg,
      api: fake.api,
      chat,
      deliver: async (m) => void delivered.push(m),
      log: () => {},
      now: () => clock,
      observe: (m) => t.cloud.observe(m),
      isCloudThread: async () => false,
    })
    await catchUp.sweep()
    clock += 60 * MIN
    const say = (authorId: string, content: string, minutesAgo: number) => {
      const id = idAgo(minutesAgo * MIN)
      fake.post(CH, { id, authorId, authorName: authorId, authorIsBot: authorId === 'BOT', content, timestamp: new Date(clock - minutesAgo * MIN).toISOString() })
      return id
    }
    say(OWNER, 'start on the header', 40)
    say(OWNER, '/cloud', 38)
    say('BOT', cloudOnText('takeover', { repo: 'me/site' }), 36)
    say(OWNER, 'also the footer', 20)
    const local = say(OWNER, '/local', 2)
    await catchUp.sweep()
    expect(delivered.map((m) => m.id)).toEqual([local])
    expect(reg.get('site')!.cloud).toMatchObject({ state: 'cloud', via: 'checker' })
    expect(fake.calls.filter((c) => c.fn === 'sendMessage').length).toBe(0)
  })
})

describe('CLI', () => {
  function cli(o: { fetch?: typeof fetch; onRemote?: boolean } = {}) {
    const fake = fakeApi()
    const { runner } = fakeRunner()
    const lines: string[] = []
    const fired: { url: string; body: string; auth: string }[] = []
    const fetchFn = (o.fetch ??
      (async (url: string, init: RequestInit) => {
        fired.push({ url, body: String(init.body), auth: (init.headers as Record<string, string>).Authorization })
        return new Response(JSON.stringify({ type: 'routine_fire', claude_code_session_id: 'cse_9', claude_code_session_url: 'https://claude.ai/code/session_9' }))
      })) as unknown as typeof fetch
    const deps: CliDeps = {
      home,
      claudeHome: home,
      env: {},
      out: (l) => lines.push(l),
      makeApi: () => fake.api,
      runner,
      github: fakeGitHub({}, o.onRemote ?? true),
      fetch: fetchFn,
      checkerConfigPath: join(home, 'checker-config.json'),
    }
    return { run: (...argv: string[]) => runCli(argv, deps), lines, fake, fired }
  }

  test('cloud repo add, list and remove', async () => {
    const c = cli()
    expect(await c.run('cloud', 'repo', 'add', 'me/other')).toBe(0)
    expect(reg.readConfig()!.cloud!.repos).toEqual(['me/site', 'me/other'])
    expect(await c.run('cloud', 'repo', 'add', 'Me/Other')).toBe(0)
    expect(c.lines.at(-1)).toContain('already on the list')
    expect(await c.run('cloud', 'repo', 'add', 'not a repo')).toBe(1)
    expect(await c.run('cloud', 'repo', 'remove', 'me/other')).toBe(0)
    await c.run('cloud', 'repo', 'list')
    expect(c.lines.at(-1)).toBe('me/site')
  })

  test('cloud status and checker-config: files, repositories, configuration in sync; no secret printed', async () => {
    const c = cli()
    await c.run('cloud', 'status')
    expect(c.lines.join('\n')).toContain('Routine URL file: missing')
    expect(c.lines.join('\n')).toContain('Checker configuration: not written')
    routineFiles()
    expect(await c.run('cloud', 'checker-config')).toBe(0)
    const written = JSON.parse(readFileSync(join(home, 'checker-config.json'), 'utf8'))
    expect(written).toMatchObject({ version: 1, guildId: G, ownerId: OWNER, botId: 'BOT', cloudRepos: ['me/site'] })
    // The records' folders do not exist here, so the thread has no branch; real git is tested below.
    expect(written.projects[0]).toMatchObject({ name: 'site', repo: 'me/site', channelId: CH, members: [MEMBER], threads: [{ threadId: TH, branch: null }] })
    c.lines.length = 0
    await c.run('cloud', 'status')
    const out = c.lines.join('\n')
    expect(out).toContain('Routine token file: present')
    expect(out).toContain('Cloud repositories: me/site')
    expect(out).toContain('is up to date')
    expect(out).not.toContain('ROUTINE-SECRET')
    expect(out).not.toContain('api.example')
    expect(c.lines.join('\n')).not.toContain('SECRET-TOKEN')
  })

  test('cloud fire --dry-run prints the payload and fires nothing', async () => {
    reg.writeConfig({ ...reg.readConfig()!, ideas: { channelId: '300000000000000020' }, aliases: { site: '/work/site' } })
    const c = cli()
    const id = idAgo(MIN)
    c.fake.post('300000000000000020', { id, authorId: OWNER, authorName: 'Owen', authorIsBot: false, content: '[site] add a footer' })
    expect(await c.run('cloud', 'fire', '--message', id, '--dry-run')).toBe(0)
    const out = c.lines.join('\n')
    expect(out).toContain('Repository: me/site')
    expect(out).toContain('add a footer')
    expect(out).toContain(`claude-discord-task: 300000000000000020/${id}`)
    expect(c.fired.length).toBe(0)
    expect(c.fake.calls.filter((x) => x.fn === 'sendMessage' || x.fn === 'react' || x.fn === 'createThread').length).toBe(0)
  })

  test('cloud move: posts the markers, fires once with the hand-off, records the run and posts its link', async () => {
    routineFiles()
    const c = cli()
    reg.update('site', { cloud: { state: 'moving', since: '', via: 'bridge', commandId: '300000000000000099' } })
    expect(await c.run('cloud', 'move', '--session', 'site', '--branch', 'feature-x', '--summary', 'Header half done.')).toBe(0)
    expect(c.fired.length).toBe(1)
    expect(c.fired[0].url).toBe('https://api.example/fire')
    expect(c.fired[0].auth).toBe('Bearer ROUTINE-SECRET')
    const text = JSON.parse(c.fired[0].body).text as string
    expect(text).toContain('pushed branch feature-x')
    expect(text).toContain('Header half done.')
    expect(text).toContain(`Members are Discord users ${MEMBER}`)
    expect(text).toContain(`claude-discord-task: ${CH}/300000000000000099`)
    const sent = c.fake.calls.filter((x) => x.fn === 'sendMessage').map((x) => x.args[1] as string)
    expect(parseMarker(sent[0])).toEqual({ kind: 'on' })
    const edits = c.fake.calls.filter((x) => x.fn === 'editMessage').map((x) => x.args[2] as string)
    expect(edits[0]).toMatch(/^☁️ Cloud run `r-[a-z0-9]+` started: https:\/\/claude\.ai\/code\/session_9$/)
    expect(reg.get('site')!.cloud).toMatchObject({ state: 'cloud', branch: 'feature-x' })
    expect(c.lines.join('\n')).not.toContain('ROUTINE-SECRET')
  })

  test('cloud move refuses an unpushed branch, and reports a failed fire without retrying', async () => {
    routineFiles()
    const unpushed = cli({ onRemote: false })
    expect(await unpushed.run('cloud', 'move', '--session', 'site', '--branch', 'feature-x', '--summary', 'x')).toBe(1)
    expect(unpushed.fired.length).toBe(0)
    let calls = 0
    const limited = cli({ fetch: (async () => (calls++, new Response('{}', { status: 429, headers: { 'Retry-After': '300' } }))) as unknown as typeof fetch })
    expect(await limited.run('cloud', 'move', '--session', 'site', '--branch', 'feature-x', '--summary', 'x')).toBe(1)
    expect(calls).toBe(1)
    const edits = limited.fake.calls.filter((x) => x.fn === 'editMessage').map((x) => x.args[2] as string)
    expect(edits[0]).toContain('did not start: the routine allows 30 runs an hour')
  })

  test('cloud local prints the history for the session', async () => {
    const c = cli()
    c.fake.post(CH, { id: idAgo(30 * MIN), authorId: 'BOT', content: cloudOnText('takeover', { repo: 'me/site' }) })
    const markerId = c.fake.history.get(CH)![0].id
    c.fake.post(CH, { id: idAgo(10 * MIN), authorId: OWNER, authorIsBot: false, content: 'looks good' })
    reg.update('site', { cloud: { state: 'cloud', since: '', via: 'checker', markerId } })
    expect(await c.run('cloud', 'local', '--session', 'site')).toBe(0)
    expect(c.lines.join('\n')).toContain(`owner ${OWNER}] looks good`)
    expect(reg.get('site')!.cloud).toBeUndefined()
    expect(existsSync(join(home, 'checker-config.json'))).toBe(false)
  })

  test('the checker configuration needs no token and holds nothing secret', async () => {
    routineFiles()
    const cc = await checkerConfig({ registry: reg, github: fakeGitHub(), botId: 'BOT', claudeHome: home })
    expect(JSON.stringify(cc)).not.toContain('SECRET')
    expect(cc.projects.map((p) => p.name)).toEqual(['site'])
  })
})

describe("a branch thread's git branch in the checker configuration (real git)", () => {
  const git = async (cwd: string, ...args: string[]) => {
    const r = await run(['git', ...args], cwd)
    if (r.code !== 0) throw new Error(r.stderr)
    return r.stdout.trim()
  }
  /** A repository whose main checkout is on main, with a worktree on worktree-fix that has work main does not. */
  async function repo() {
    const main = join(realpathSync(tempDir('cd-cloud-wt-')), 'site')
    mkdirSync(main)
    await git(main, 'init', '-q', '-b', 'main')
    await git(main, 'config', 'user.email', 't@example.com')
    await git(main, 'config', 'user.name', 'T')
    writeFileSync(join(main, 'a.txt'), 'a\n')
    await git(main, 'add', '.')
    await git(main, 'commit', '-qm', 'first')
    await git(main, 'remote', 'add', 'origin', 'https://github.com/me/site.git')
    const tree = join(main, '.claude', 'worktrees', 'fix')
    await git(main, 'worktree', 'add', '-q', '-b', 'worktree-fix', tree)
    writeFileSync(join(tree, 'b.txt'), 'b\n')
    await git(tree, 'add', '.')
    await git(tree, 'commit', '-qm', 'thread work')
    return { main, tree }
  }
  const worktreeState = (path: string, sid: string) => ({
    type: 'worktree-state',
    worktreeSession: { originalCwd: dirname(dirname(dirname(path))), worktreePath: path, worktreeName: basename(path), worktreeBranch: 'worktree-fix', originalBranch: 'main', sessionId: sid },
    sessionId: sid,
  })
  const FIX_SID = '0f1e2d3c-0000-4000-8000-00000000f1c5'
  /** The project and its thread both work from the main checkout, as a `-w` fork's record does. */
  function threadFromMain(main: string, extra: Partial<SessionRecord> = {}) {
    reg.update('site', { cwd: main })
    reg.update('site--fix', { cwd: main, claudeSessionId: FIX_SID, ...extra })
  }
  const branchOfThread = async (claudeHome: string) => {
    const cc = await checkerConfig({ registry: reg, github: createGitHub(run), botId: 'BOT', claudeHome })
    return cc.projects.find((p) => p.name === 'site')!.threads.find((t) => t.threadId === TH)?.branch
  }

  test("the worktree the thread's transcript names, while the main checkout is on main", async () => {
    const { main, tree } = await repo()
    threadFromMain(main)
    const claude = fakeClaudeHome()
    claude.write(FIX_SID, [worktreeState(tree, FIX_SID), entry.prompt('working')])
    expect(await git(main, 'branch', '--show-current')).toBe('main')
    expect(await branchOfThread(claude.root)).toBe('worktree-fix')
  })

  test('the worktree on the record, and the one a job record names', async () => {
    const { main, tree } = await repo()
    threadFromMain(main, { worktree: tree })
    expect(await branchOfThread(fakeClaudeHome().root)).toBe('worktree-fix')

    threadFromMain(main, { worktree: undefined })
    const claude = fakeClaudeHome()
    mkdirSync(join(claude.root, 'jobs', '0000cafe'), { recursive: true })
    writeFileSync(join(claude.root, 'jobs', '0000cafe', 'state.json'), JSON.stringify({ state: 'idle', sessionId: FIX_SID, cwd: main, worktreePath: tree, worktreeBranch: 'worktree-fix' }))
    expect(await branchOfThread(claude.root)).toBe('worktree-fix')
  })

  test('a thread record whose folder is the worktree itself', async () => {
    const { tree, main } = await repo()
    reg.update('site', { cwd: main })
    reg.update('site--fix', { cwd: tree })
    expect(await branchOfThread(fakeClaudeHome().root)).toBe('worktree-fix')
  })

  test('a named worktree that is gone gives no branch, never the main checkout\'s', async () => {
    const { main, tree } = await repo()
    await git(main, 'worktree', 'remove', tree)
    // A leftover folder inside the main checkout, which git alone would read as the main checkout.
    mkdirSync(tree, { recursive: true })
    threadFromMain(main, { worktree: tree })
    expect(await branchOfThread(fakeClaudeHome().root)).toBeNull()
  })

  test('a thread with no worktree anywhere shares the folder, so it has the folder\'s branch', async () => {
    const { main } = await repo()
    threadFromMain(main)
    expect(await branchOfThread(fakeClaudeHome().root)).toBe('main')
  })
})

test('the takeover notice is in the marker text the bridge recognises', () => {
  expect(cloudOnText('takeover', { repo: 'me/site' })).toContain(NOT_INCLUDED_NOTICE)
  expect(parseMarker(cloudOnText('takeover', { repo: 'me/site' }))).toEqual({ kind: 'on' })
})
