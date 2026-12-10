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
import { claudeHome } from '../src/transcript'
import { findLive } from '../src/inbox'
import { fakeApi, fakeChat, tempDir } from '../src/testing'

const work = process.argv[2]
if (!work) {
  console.error('usage: bun scripts/e2e.ts <trusted git folder>')
  process.exit(2)
}

const NAME = `cdtest-e2e-${Date.now().toString(36)}`
const claude = claudeHome()
const runner = createRunner()
const sh = (cmd: string[], cwd = work) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  return (r.stdout.toString() + r.stderr.toString()).trim()
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`)

type Agent = { id: string; sessionId: string; name: string; cwd: string }
const agents = (): Agent[] => JSON.parse(sh(['claude', 'agents', '--json'], process.cwd()) || '[]')

const started: Agent[] = []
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
  const { api } = fakeApi()
  const rec = await linkSession(
    { registry: reg, claudeHome: claude, api, runner, out: (l) => log(`link: ${l}`), postDelayMs: 0 },
    { config, sessionId: main.sessionId, name: NAME },
  )

  const { chat, posted } = fakeChat({ CH1: rec.name, TH1: 'e2e-branch' })
  const bridge = createBridge({ registry: reg, claudeHome: claude, runner, chat, log: (l) => log(`bridge: ${l}`) })
  const timer = setInterval(() => void bridge.poll().catch((e) => log(`poll: ${e}`)), 250)
  const msg = (content: string, chatId = 'CH1'): ChatMessage => ({
    id: String(Date.now()), chatId, parentId: null, guildId: 'G', authorId: 'ANA', authorIsBot: false, authorName: 'Ana', content, attachments: [],
  })
  reg.update(rec.name, { members: ['ANA'] })

  const waitPost = async (what: string, pred: (p: { chatId: string; text: string }) => boolean) => {
    const p = await waitFor(what, () => posted.find(pred), 180_000)
    log(`posted to ${p.chatId}: ${JSON.stringify(p.text)}`)
    return p
  }

  await waitPost('the primer reply', (p) => p.chatId === 'CH1')

  log('1. live session: Ana asks through the inbox')
  const n1 = posted.length
  await bridge.handleMessage(msg('What is 3 + 4? Answer with just the number.'))
  await waitPost('the answer from the live session', (p) => posted.indexOf(p) >= n1 && /7/.test(p.text))
  await bridge.idle()

  log('2. stopped session: Ana asks again, the bridge runs a headless turn')
  log(sh(['claude', 'stop', main.id], process.cwd()))
  await waitFor('the session to stop', () => !findLive(claude, main.sessionId), 30_000)
  const n2 = posted.length
  await bridge.handleMessage(msg('What is 10 + 5? Answer with just the number.'))
  await waitPost('the answer from the headless turn', (p) => posted.indexOf(p) >= n2 && /15/.test(p.text))
  await bridge.idle()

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

  clearInterval(timer)
  const echoed = posted.filter((p) => p.text.includes('(on their computer)') || p.text.startsWith('[Discord ') || p.text.startsWith('[claude-discord]'))
  log(`posted ${posted.length} message(s) in all; echoes of prompts: ${echoed.length}`)
  if (echoed.length) throw new Error(`prompts were echoed: ${JSON.stringify(echoed)}`)
  log('PASS')
}

async function cleanup() {
  const jobs = new Map(started.map((a) => [a.id, a.name]))
  for (const a of agents().filter((x) => x.name?.startsWith(NAME))) jobs.set(a.id, a.name)
  for (const [id, name] of jobs) {
    if (!id) continue
    log(`cleanup: stop and remove ${name} (${id})`)
    await runner.remove(id)
  }
  for (const line of sh(['git', 'worktree', 'list', '--porcelain']).split('\n')) {
    const path = line.startsWith('worktree ') ? line.slice(9) : ''
    if (path.includes('/.claude/worktrees/e2e-branch')) {
      log(`cleanup: remove worktree ${path}`)
      sh(['git', 'worktree', 'remove', '--force', path])
      rmSync(path, { recursive: true, force: true })
    }
  }
  sh(['git', 'worktree', 'prune'])
  for (const b of sh(['git', 'branch', '--list', 'worktree-e2e-branch*']).split('\n').map((s) => s.replace('*', '').trim()).filter(Boolean)) {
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
