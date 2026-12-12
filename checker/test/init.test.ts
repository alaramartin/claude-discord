import { expect, test } from 'bun:test'
import { renderConfig } from '../init'

const template = '# Template.\n# More.\nname = "claude-discord-checker"\n[[kv_namespaces]]\nid = "__KV_NAMESPACE_ID__"\n'
const ID = 'a'.repeat(32)

test('puts the id in and replaces the template header', () => {
  const out = renderConfig(template, ID)
  expect(out).toContain(`id = "${ID}"`)
  expect(out).toStartWith('# Written by')
  expect(out).not.toContain('__KV')
})

test('renames the worker when asked', () => {
  expect(renderConfig(template, ID, 'my-checker')).toContain('name = "my-checker"')
})

test('refuses a malformed id or name', () => {
  expect(() => renderConfig(template, 'nope')).toThrow()
  expect(() => renderConfig(template, ID, 'Bad Name')).toThrow()
})
