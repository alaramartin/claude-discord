#!/usr/bin/env bun
/**
 * End-to-end check against a real Claude background session (haiku, low effort), with Discord
 * replaced by an in-memory chat. Usage: bun scripts/e2e.ts <trusted git folder>
 *
 * 1. live: a fake Discord message goes in through the inbox socket, the reply comes back through
 *    the tailer and is "posted".
 * 2. stopped: the same with the session stopped, so the bridge runs a headless turn.
 * 3. branch: a thread plus a forked background session in a git worktree answers in the thread.
 * Everything it starts is stopped and removed at the end.
 */
import { join } from 'path'
import { rmSync } from 'fs'
import { createBridge, type ChatMessage } from '../src/bridge'
import { branchSession, linkSession } from '../src/link'
import { openRegistry } from '../src/registry'
import { createRunner } from '../src/runner'
import { claudeHome, findTranscript, readEntries } from '../src/transcript'
import { createTaskEngine, type TaskEngine } from '../src/task-engine'
import { openTasks } from '../src/tasks'
import { createGitHub, type GitHub } from '../src/github'
import { run } from '../src/runner'
import { findLive } from '../src/inbox'
import { fakeApi, fakeChat, tempDir } from '../src/testing'

const work = process.argv[2]
if (!work) {
  console.error('usage: bun scripts/e2e.ts <trusted git folder>')
  process.exit(2)
}

const NAME = `cdtest-e2e-${Date.now().toString(36)}`
const claude = claudeHome()
const runner = createRunner('claude', { claudeHome: claudeHome() })
const sh = (cmd: string[], cwd = work) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  return (r.stdout.toString() + r.stderr.toString()).trim()
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`)

type Agent = { id: string; sessionId: string; name: string; cwd: string }
const agents = (all = false): Agent[] => JSON.parse(sh(['claude', 'agents', '--json', ...(all ? ['--all'] : [])], process.cwd()) || '[]')

const started: Agent[] = []
let remoteAdded = false
let failed = false

async function waitFor<T>(what: string, fn: () => T | undefined | null | false, ms = 120_000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = fn()
    if (v) return v
    await sleep(250)
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function main() {
  log(`starting background session ${NAME} in ${work}`)
  log(sh(['claude', '--bg', '-n', NAME, '--model', 'haiku', '--effort', 'low', '--permission-mode', 'auto', '--', 'Reply with exactly: ready.']).split('\n')[0])
  const main = await waitFor('the session in claude agents', () => agents().find((a) => a.name === NAME && a.sessionId), 60_000)
  started.push(main)
  log(`session ${main.sessionId} (job ${main.id})`)
  await waitFor('the session to go idle', () => findLive(claude, main.sessionId)?.status === 'idle', 90_000)

  const reg = openRegistry(join(tempDir('cd-e2e-'), 'home'))
  const config = { guildId: 'G', ownerId: 'OWNER' }
  reg.writeConfig(config)
  const { api, post } = fakeApi()
  const rec = await linkSession(
    { registry: reg, claudeHome: claude, api, runner, out: (l) => log(`link: ${l}`), postDelayMs: 0 },
    { config, sessionId: main.sessionId, name: NAME },
  )

  const { chat, posted, messages, reactions, reactionLog } = fakeChat({ CH1: rec.name, TH1: 'e2e-branch' })
  let engine: TaskEngine | null = null
  const bridge = createBridge({ registry: reg, claudeHome: claude, runner, chat, log: (l) => log(`bridge: ${l}`), onTurnEnd: (s) => engine?.onTurnEnd(s) })
  const timer = setInterval(() => void bridge.poll().catch((e) => log(`poll: ${e}`)), 250)
  let msgN = 0
  const msg = (content: string, chatId = 'CH1'): ChatMessage => ({
    id: `discord-${++msgN}`, chatId, parentId: null, guildId: 'G', authorId: 'ANA', authorIsBot: false, authorName: 'Ana', content, attachments: [],
  })
  reg.update(rec.name, { members: ['ANA'] })

  const waitPost = async (what: string, pred: (p: { chatId: string; text: string }) => boolean) => {
    const p = await waitFor(what, () => posted.find(pred), 180_000)
    log(`posted to ${p.chatId}: ${JSON.stringify(p.text)}`)
    return p
  }

  await waitPost('the primer reply', (p) => p.chatId === 'CH1')

  /** Wait for a message's square to settle, then check it went through the expected squares in order. */
  const checkSquares = async (id: string, expected: string[]) => {
    const final = expected.at(-1)!
    await waitFor(`${final} on ${id}`, () => reactions.get(id)?.join('') === final, 60_000)
    const added = reactionLog.filter((l) => l.startsWith(`${id} +`)).map((l) => l.split('+')[1])
    log(`reactions on ${id}: ${reactionLog.filter((l) => l.startsWith(id + ' ')).map((l) => l.slice(id.length + 1)).join(' ')}`)
    if (added.join('') !== expected.join('')) throw new Error(`squares on ${id} were ${added.join('')}, expected ${expected.join('')}`)
  }

  log('1. live session: Ana asks through the inbox')
  const n1 = posted.length
  const m1 = msg('What is 3 + 4? Answer with just the number.')
  await bridge.handleMessage(m1)
  await waitPost('the answer from the live session', (p) => posted.indexOf(p) >= n1 && /7/.test(p.text))
  await bridge.idle()
  await checkSquares(m1.id, ['🟨', '🟦', '🟩'])

  log('1b. a long turn: progress message, and three messages sent during it each get their own turn afterwards')
  const nb = posted.length
  const mb = msg("Use the Bash tool once, with run_in_background false, to run: python3 -c 'import time; time.sleep(40)' && echo done. It is safe. Wait for it to finish in this turn, then reply with exactly: slept")
  await bridge.handleMessage(mb)
  await waitFor('the long turn to start', () => reactions.get(mb.id)?.join('') === '🟦', 60_000)
  await sleep(8000)
  const words = ['one', 'two', 'three']
  const during = words.map((w) => msg(`Reply with exactly the word: ${w}`))
  for (const m of during) {
    await bridge.handleMessage(m)
    await sleep(1000)
  }
  const heldNow = during.map((m) => reactions.get(m.id)?.join('') ?? '-').join(' ')
  const longRunning = reactions.get(mb.id)?.join('') === '🟦'
  log(`while the long turn ${longRunning ? 'runs' : 'had already ended (the model ran the wait in the background)'}: ${heldNow}`)
  if (longRunning && heldNow !== '🟨 🟨 🟨') throw new Error('messages sent during the turn were not held')
  await waitPost('the reply after the long turn', (p) => posted.indexOf(p) >= nb && /\bslept\W*$/i.test(p.text))
  for (const w of words) await waitPost(`the answer "${w}"`, (p) => posted.indexOf(p) >= nb && p.text.trim().toLowerCase().replace(/\W/g, '') === w)
  const order = words.map((w) => posted.findIndex((p, i) => i >= nb && p.text.trim().toLowerCase().replace(/\W/g, '') === w))
  if (!(order[0] < order[1] && order[1] < order[2])) throw new Error(`answers out of order: ${order}`)
  await bridge.idle()
  const progressMsgs = [...messages.values()].filter((m) => m.text.startsWith('⏳') || m.text.includes('without a reply'))
  for (const p of progressMsgs) log(`progress message (edits ${p.edits}, deleted ${!!p.deleted}): ${JSON.stringify(p.text)}`)
  if (progressMsgs.length !== 1 || !progressMsgs[0].deleted) throw new Error(`expected one deleted progress message, got ${progressMsgs.length}`)
  if (/sleep/.test(progressMsgs[0].text)) throw new Error('the progress message showed the command')
  await checkSquares(mb.id, ['🟨', '🟦', '🟩'])
  for (const m of during) await checkSquares(m.id, ['🟨', '🟦', '🟩'])
  const peerTurns = readEntries(findTranscript(claude, main.sessionId)!).filter((e) => e.type === 'user' && e.origin?.kind === 'peer').length
  const folded = readEntries(findTranscript(claude, main.sessionId)!).filter((e) => e.type === 'queue-operation' && e.operation === 'remove').length
  log(`transcript: ${peerTurns} turns started from Discord, ${folded} messages folded into a running turn`)

  log('2. stopped session: Ana asks again, the bridge runs a headless turn')
  log(sh(['claude', 'stop', main.id], process.cwd()))
  await waitFor('the session to stop', () => !findLive(claude, main.sessionId), 30_000)
  const n2 = posted.length
  const m2 = msg('What is 10 + 5? Answer with just the number.')
  await bridge.handleMessage(m2)
  await waitPost('the answer from the headless turn', (p) => posted.indexOf(p) >= n2 && /15/.test(p.text))
  await bridge.idle()
  await checkSquares(m2.id, ['🟨', '🟦', '🟩'])

  log('3. branch: thread plus a forked session in a worktree')
  const branch = await branchSession(
    { registry: reg, claudeHome: claude, api, runner, out: (l) => log(`branch: ${l}`) },
    { session: rec.name, name: 'e2e branch', task: 'say hello from the branch' },
  )
  await waitPost('the branch reply in the thread', (p) => p.chatId === 'TH1')
  const n3 = posted.length
  await bridge.handleMessage({ ...msg('In the branch: what is 2 + 2? Answer with just the number.', 'TH1'), parentId: 'CH1' })
  await waitPost('the branch answer', (p) => posted.indexOf(p) >= n3 && p.chatId === 'TH1' && /4/.test(p.text))
  await bridge.idle()

  log('4. task channels: one #feedback task and one #ideas task, each ending in a (faked) pull request and merge')
  // Faked: the GitHub side. The scratch repo gets an origin remote that is never pushed to, the
  // session is told not to push or run gh, and pull request states come from the map below.
  sh(['git', 'remote', 'add', 'origin', 'https://github.com/cdtest/work.git'])
  remoteAdded = true
  const prs: Record<string, 'OPEN' | 'MERGED' | 'CLOSED'> = {}
  const realGit = createGitHub(run)
  const github: GitHub = {
    remote: (p) => realGit.remote(p),
    hasCommits: (p) => realGit.hasCommits(p),
    prState: async (url) => ({ state: prs[url] ?? 'OPEN' }),
    createPrivateRepo: async () => {
      throw new Error('not in the e2e')
    },
  }
  const home = reg.home
  const cliPath = `CLAUDE_DISCORD_HOME=${home} ${join(import.meta.dir, '..', 'bin', 'claude-discord')}`
  reg.writeConfig({
    ...reg.readConfig()!,
    ownerId: 'OWNER',
    ideas: { channelId: 'IDEAS' },
    feedback: [{ channelId: 'FEED', project: rec.name }],
    taskModel: 'haiku',
    taskEffort: 'low',
  })
  const taskStore = openTasks(home)
  let prN = 0
  engine = createTaskEngine({
    registry: reg,
    tasks: taskStore,
    api,
    chat,
    runner,
    github,
    bridge,
    log: (l) => log(`tasks: ${l}`),
    candidates: () => [{ path: work, via: 'folder' }],
    cli: cliPath,
    namePrefix: 'cdtest-task-',
    sweepEveryMs: 60_000,
    mergeEveryMs: 3_000,
    prSteps: () =>
      `Work only in this worktree. When the change is made, commit it with git. This is a test: do not push and do not run gh. After committing, run exactly: ${cliPath} task pr https://github.com/cdtest/work/pull/${++prN}`,
  })
  const tasksTimer = setInterval(() => void engine!.tick().catch((e) => log(`tasks: ${e}`)), 1000)
  const feedbackId = '1300000000000000001'
  post('FEED', { id: feedbackId, authorId: 'ANA', authorName: 'Ana', authorIsBot: false, content: 'Please add a file named FEEDBACK.md containing the single line: thanks' })
  await engine.onReaction({ channelId: 'FEED', messageId: feedbackId, emoji: '👍', userId: 'ANA' })
  if (taskStore.get(feedbackId)) throw new Error("a member's 👍 started a task")
  await engine.onReaction({ channelId: 'FEED', messageId: feedbackId, emoji: '👍', userId: 'OWNER' })
  const ideaId = '1300000000000000002'
  post('IDEAS', { id: ideaId, authorId: 'OWNER', authorName: 'Alara', authorIsBot: false, content: '[work] (haiku) add a file named IDEA.md containing the single line: hello' })
  await engine.onMessage({ id: ideaId, chatId: 'IDEAS', parentId: null, guildId: 'G', authorId: 'OWNER', authorIsBot: false, authorName: 'Alara', content: '[work] (haiku) add a file named IDEA.md containing the single line: hello', attachments: [] })
  const noteId = '1300000000000000003'
  await engine.onMessage({ id: noteId, chatId: 'IDEAS', parentId: null, guildId: 'G', authorId: 'OWNER', authorIsBot: false, authorName: 'Alara', content: '(not yet) [work] delete everything', attachments: [] })

  for (const [what, tid] of [['feedback', feedbackId], ['idea', ideaId]] as const) {
    const t = await waitFor(`the ${what} task's pull request`, () => {
      const x = taskStore.get(tid)
      if (x?.state === 'failed') throw new Error(`${what} task failed: ${x.failure}`)
      return x?.state === 'pr' ? x : null
    }, 240_000)
    const commit = sh(['git', 'log', '-1', '--format=%s', `worktree-${t.branch}`])
    log(`${what} task: ${t.record} in thread ${t.threadId}, branch worktree-${t.branch}, last commit "${commit}", pull request ${t.prUrl}`)
    prs[t.prUrl!] = 'MERGED'
    await waitFor(`the ${what} task to be merged`, () => taskStore.get(tid)?.state === 'merged', 60_000)
    await waitFor(`✅ on the ${what} message`, () => (reactions.get(tid) ?? []).join('') === '🇵🇷✅', 30_000).catch(() => null)
    await waitFor(`the merge line in the ${what} thread`, () => posted.some((p) => p.chatId === t.threadId && p.text.startsWith('Merged')), 30_000).catch(() => null)
    log(`${what} task reactions on the source message: ${(reactions.get(tid) ?? []).join(' ')}`)
    const thread = posted.filter((p) => p.chatId === t.threadId).map((p) => p.text.replace(/\n/g, ' ').slice(0, 100))
    log(`${what} thread: ${JSON.stringify(thread)}`)
    if ((reactions.get(tid) ?? []).join('') !== '🇵🇷✅') throw new Error(`${what} task reactions: ${(reactions.get(tid) ?? []).join('')}`)
  }
  const note = taskStore.get(noteId)
  log(`note: state ${note?.state}, reactions ${(reactions.get(noteId) ?? []).join(' ')}`)
  if (note?.state !== 'noted') throw new Error('the note was acted on')
  clearInterval(tasksTimer)

  clearInterval(timer)
  const echoed = posted.filter((p) => p.text.includes('(on their computer)') || p.text.startsWith('[Discord ') || p.text.startsWith('[claude-discord]'))
  await bridge.idle()
  log(`posted ${posted.length} message(s) in all; echoes of prompts: ${echoed.length}`)
  if (echoed.length) throw new Error(`prompts were echoed: ${JSON.stringify(echoed)}`)
  log('PASS')
}

async function cleanup() {
  const jobs = new Map(started.map((a) => [a.id, a.name]))
  for (const a of agents(true).filter((x) => x.name?.startsWith(NAME) || x.name?.startsWith('cdtest-task-'))) jobs.set(a.id, a.name)
  for (const [id, name] of jobs) {
    if (!id) continue
    log(`cleanup: stop and remove ${name} (${id})`)
    await runner.remove(id)
  }
  for (const line of sh(['git', 'worktree', 'list', '--porcelain']).split('\n')) {
    const path = line.startsWith('worktree ') ? line.slice(9) : ''
    if (path.includes('/.claude/worktrees/e2e-branch') || path.includes('/.claude/worktrees/cdtest-task-')) {
      log(`cleanup: remove worktree ${path}`)
      sh(['git', 'worktree', 'remove', '--force', path])
      rmSync(path, { recursive: true, force: true })
    }
  }
  sh(['git', 'worktree', 'prune'])
  if (remoteAdded) sh(['git', 'remote', 'remove', 'origin'])
  // Task sessions whose worktree held unpushed commits are kept by `claude rm`; retry now the worktree is gone.
  for (const a of agents(true).filter((x) => x.name?.startsWith('cdtest-task-'))) {
    log(`cleanup: remove ${a.name} (${a.id})`)
    await runner.remove(a.id)
  }
  sh(['git', 'worktree', 'prune'])
  for (const b of sh(['git', 'branch', '--list', 'worktree-e2e-branch*', 'worktree-cdtest-task-*']).split('\n').map((s) => s.replace(/^[*+]/, '').trim()).filter(Boolean)) {
    sh(['git', 'branch', '-D', b])
  }
}

try {
  await main()
} catch (err) {
  failed = true
  log(`FAIL: ${err instanceof Error ? err.message : err}`)
} finally {
  await cleanup()
}
process.exit(failed ? 1 : 0)
