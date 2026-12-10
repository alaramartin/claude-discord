import { describe, expect, test } from 'bun:test'
import { ownReactions } from './discord-port'

function fakeRest(fail?: unknown) {
  const calls: string[] = []
  const rest = {
    put: async (route: string) => void calls.push(`PUT ${route}`),
    delete: async (route: string) => {
      calls.push(`DELETE ${route}`)
      if (fail) throw fail
    },
  } as any
  return { calls, rest }
}

describe('ownReactions', () => {
  test('react and unreact hit the own-reaction route with the emoji encoded', async () => {
    const { calls, rest } = fakeRest()
    const r = ownReactions(rest)
    await r.react('c1', 'm1', '🟨')
    await r.unreact('c1', 'm1', '🟨')
    const e = encodeURIComponent('🟨')
    expect(calls).toEqual([`PUT /channels/c1/messages/m1/reactions/${e}/@me`, `DELETE /channels/c1/messages/m1/reactions/${e}/@me`])
  })
  test('unknown message and unknown emoji count as removed', async () => {
    for (const code of [10008, 10014]) await ownReactions(fakeRest({ code }).rest).unreact('c', 'm', '🟦')
  })
  test('other errors propagate', async () => {
    await expect(ownReactions(fakeRest({ code: 50013 }).rest).unreact('c', 'm', '🟦')).rejects.toBeTruthy()
  })
})
