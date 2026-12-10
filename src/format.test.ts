import { expect, test } from 'bun:test'
import { chunk, oneLine, safeAttName } from './format'

test('chunk keeps short text whole', () => {
  expect(chunk('hi', 10, 'newline')).toEqual(['hi'])
})

test('chunk by length cuts hard', () => {
  expect(chunk('abcdefghij', 4, 'length')).toEqual(['abcd', 'efgh', 'ij'])
})

test('chunk by newline prefers paragraph breaks', () => {
  const text = 'a'.repeat(6) + '\n\n' + 'b'.repeat(6)
  expect(chunk(text, 10, 'newline')).toEqual(['aaaaaa', 'bbbbbb'])
})

test('every chunk fits the limit', () => {
  const text = Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ')
  for (const c of chunk(text, 100, 'newline')) expect(c.length).toBeLessThanOrEqual(100)
})

test('safeAttName and oneLine strip delimiters', () => {
  expect(safeAttName('a]b[c;d\ne')).toBe('a_b_c_d_e')
  expect(oneLine('a\r\nb\n\nc')).toBe('a ⏎ b ⏎ c')
})
