/**
 * Writes wrangler.local.toml, the Wrangler configuration this machine deploys with, from
 * wrangler.template.toml. The file holds your KV namespace id (and optionally a Worker name), so git ignores it.
 *
 *   bun run init <kv namespace id> [--name <worker name>]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function renderConfig(template: string, kvId: string, name?: string): string {
  if (!/^[0-9a-f]{32}$/.test(kvId)) throw new Error('the KV namespace id is 32 hex characters, as printed by: bunx wrangler kv namespace create checker-state')
  if (name !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new Error('the Worker name may use lowercase letters, digits and dashes')
  let out = template.replace(/^(#.*\n)+/, '# Written by `bun run init`. Git ignores this file.\n').replace('__KV_NAMESPACE_ID__', kvId)
  if (name) out = out.replace(/^name = ".*"$/m, `name = "${name}"`)
  return out
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const nameAt = args.indexOf('--name')
  const name = nameAt >= 0 ? args[nameAt + 1] : undefined
  const kvId = args.find((a, i) => !a.startsWith('--') && (nameAt < 0 || i !== nameAt + 1))
  if (!kvId) {
    console.error('usage: bun run init <kv namespace id> [--name <worker name>]')
    process.exit(1)
  }
  try {
    const dir = import.meta.dir
    const target = join(dir, 'wrangler.local.toml')
    writeFileSync(target, renderConfig(readFileSync(join(dir, 'wrangler.template.toml'), 'utf8'), kvId, name))
    console.log(`${existsSync(target) ? 'Wrote' : 'Could not write'} ${target}`)
  } catch (e) {
    console.error((e as Error).message)
    process.exit(1)
  }
}
