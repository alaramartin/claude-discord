/**
 * The cloud checker: a Cloudflare Worker with a cron trigger every minute and no HTTP routes.
 * Secrets: DISCORD_BOT_TOKEN, ROUTINE_URL, ROUTINE_TOKEN and CHECKER_CONFIG (written by
 * `claude-discord cloud checker-config`). KV namespace: STATE.
 */
import { fireRoutine, type CheckerConfig } from '../../src/cloud-core'
import { createCheckerApi } from './discord'
import { tick, type Kv } from './tick'

export type Env = {
  DISCORD_BOT_TOKEN: string
  ROUTINE_URL: string
  ROUTINE_TOKEN: string
  CHECKER_CONFIG: string
  STATE: Kv
}

/** Discord calls per tick. The free plan allows 50 subrequests per invocation; KV and the fire use the rest. */
export const DISCORD_BUDGET = 40

export function parseConfig(raw: string): CheckerConfig {
  const c = JSON.parse(raw) as CheckerConfig
  if (c.version !== 1 || !c.guildId || !c.ownerId || !c.botId) throw new Error('CHECKER_CONFIG is not a version 1 checker configuration')
  return c
}

export async function runScheduled(env: Env, now: number, fetchFn: typeof fetch = fetch): Promise<void> {
  const missing = (['DISCORD_BOT_TOKEN', 'ROUTINE_URL', 'ROUTINE_TOKEN', 'CHECKER_CONFIG'] as const).filter((k) => !env[k]?.trim())
  if (missing.length) {
    console.log(`not configured yet: set the secrets ${missing.join(', ')}`)
    return
  }
  const config = parseConfig(env.CHECKER_CONFIG)
  const budget = { left: DISCORD_BUDGET }
  await tick({
    api: createCheckerApi(env.DISCORD_BOT_TOKEN.trim(), fetchFn, budget),
    kv: env.STATE,
    config,
    fire: (text) => fireRoutine(fetchFn, { url: env.ROUTINE_URL.trim(), token: env.ROUTINE_TOKEN.trim() }, text),
    now,
    log: (line) => console.log(line),
  })
}

export default {
  async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 })
  },
  async scheduled(controller: { scheduledTime: number }, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(runScheduled(env, controller.scheduledTime || Date.now()))
  },
}
