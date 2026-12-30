/**
 * Send Discord traffic through a local HTTP proxy, for networks that block Discord. The proxy URL is
 * CLAUDE_DISCORD_PROXY, or the `proxy` file in the claude-discord home folder. Without either, or when
 * nothing is listening there, connections are direct. Only Discord hosts go through the proxy. Import
 * this before anything that loads discord.js, which keeps its own reference to `fetch` and `WebSocket`.
 * The first authenticated request a process sends through the proxy can come back with an empty body,
 * so importing this with a proxy in use first makes one plain request with no token.
 */
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { homeDir } from './registry'

const DISCORD_HOST = /(^|\.)(discord\.com|discord\.gg|discordapp\.com|discordapp\.net)$/

export function isDiscordUrl(url: string): boolean {
  try {
    return DISCORD_HOST.test(new URL(url).hostname)
  } catch {
    return false
  }
}

export function configuredProxy(env: Record<string, string | undefined> = process.env): string | null {
  if (env.CLAUDE_DISCORD_PROXY) return env.CLAUDE_DISCORD_PROXY
  try {
    return readFileSync(join(homeDir(env), 'proxy'), 'utf8').trim() || null
  } catch {
    return null
  }
}

export function isListening(proxy: string): Promise<boolean> {
  return new Promise((resolve) => {
    const { hostname, port } = new URL(proxy)
    const socket = connect({ host: hostname, port: Number(port || 80) })
    const done = (up: boolean) => {
      socket.destroy()
      resolve(up)
    }
    socket.setTimeout(1000, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/** One throwaway request, read to the end, so the connection is open before anything that matters. */
export async function warmUp(
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  timeoutMs = 3000,
): Promise<void> {
  try {
    const res = await fetchImpl('https://discord.com/api/v10/gateway', { signal: AbortSignal.timeout(timeoutMs) })
    await res.arrayBuffer()
  } catch {
    // The requests that follow report their own failures.
  }
}

function install(proxy: string): void {
  const plainFetch = globalThis.fetch
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      return plainFetch(input, isDiscordUrl(url) ? ({ ...init, proxy } as RequestInit) : init)
    },
    { preconnect: plainFetch.preconnect },
  )
  const PlainWebSocket = globalThis.WebSocket
  globalThis.WebSocket = class extends PlainWebSocket {
    constructor(url: string | URL, options?: any) {
      const opts = typeof options === 'string' || Array.isArray(options) ? { protocols: options } : options
      super(url, isDiscordUrl(String(url)) ? ({ ...opts, proxy } as any) : options)
    }
  }
}

const proxy = configuredProxy()
if (proxy && (await isListening(proxy))) {
  install(proxy)
  await warmUp()
}
