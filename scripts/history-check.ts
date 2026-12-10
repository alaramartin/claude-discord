// Prints what `link` would post for a session: one line per history item.
// Usage: bun scripts/history-check.ts <session-id | transcript.jsonl>
import { claudeHome, findTranscript, history, readEntries } from '../src/transcript'

const arg = process.argv[2]
if (!arg) {
  console.error('usage: bun scripts/history-check.ts <session-id | transcript.jsonl>')
  process.exit(1)
}
const path = arg.endsWith('.jsonl') ? arg : findTranscript(claudeHome(), arg)
if (!path) {
  console.error(`no transcript for ${arg}`)
  process.exit(1)
}
const items = history(readEntries(path))
items.forEach((it, i) => {
  const first = it.text.replace(/\s+/g, ' ').slice(0, 80)
  console.log(`${String(i).padStart(3)} ${it.kind === 'prompt' ? 'user  ' : 'claude'} ${it.ts} ${String(it.text.length).padStart(5)} ${first}`)
})
console.log(`${items.length} items: ${items.filter((i) => i.kind === 'prompt').length} prompts, ${items.filter((i) => i.kind === 'reply').length} replies`)
