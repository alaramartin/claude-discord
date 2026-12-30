import { describe, expect, test } from 'bun:test'
import { configuredProxy, isListening, warmUp } from './proxy'
import { isDiscordUrl } from './proxy-hosts'

describe('proxy', () => {
  test('only Discord hosts count', () => {
    expect(isDiscordUrl('https://discord.com/api/v10/gateway')).toBe(true)
    expect(isDiscordUrl('wss://gateway-us-east1-b.discord.gg/?v=10')).toBe(true)
    expect(isDiscordUrl('https://cdn.discordapp.com/a.png')).toBe(true)
    expect(isDiscordUrl('https://api.anthropic.com/v1/messages')).toBe(false)
    expect(isDiscordUrl('https://notdiscord.com/')).toBe(false)
  })

  test('the environment variable names the proxy, and without a setting there is none', () => {
    expect(configuredProxy({ CLAUDE_DISCORD_PROXY: 'http://127.0.0.1:9' })).toBe('http://127.0.0.1:9')
    expect(configuredProxy({ CLAUDE_DISCORD_HOME: '/nonexistent' })).toBeNull()
  })

  test('a proxy nothing listens on is not used', async () => {
    expect(await isListening('http://127.0.0.1:1')).toBe(false)
  })

  test('the warm-up asks for the gateway once, without a token', async () => {
    const calls: [string, RequestInit | undefined][] = []
    await warmUp(async (url, init) => {
      calls.push([url, init])
      return new Response('{}')
    })
    expect(calls.map(([url]) => url)).toEqual(['https://discord.com/api/v10/gateway'])
    expect(new Headers(calls[0]![1]?.headers).has('authorization')).toBe(false)
  })

  test('a warm-up that fails or takes too long is ignored', async () => {
    await warmUp(() => {
      throw new Error('refused')
    })
    await warmUp(
      (_url, init) =>
        new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason))),
      10,
    )
  })
})
