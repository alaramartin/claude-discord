import { describe, expect, test } from 'bun:test'
import { isNote, isThumbsUp, parseIdea, stripNoteMarkers } from './ideas'
import { matchProject, parseProjectAnswer, tagFits, type Candidate } from './projects'
import { backoffMs, feedbackDecision, ideaDecision, nextToStart, reactionDiff, type Task } from './tasks'

describe('parseIdea', () => {
  test('tag, model and request', () => {
    expect(parseIdea('[laptoptools-mantras] add "breathe" to the txt file')).toEqual({ tag: 'laptoptools-mantras', request: 'add "breathe" to the txt file' })
    expect(parseIdea('[site] (opus) redo the header')).toEqual({ tag: 'site', model: 'opus', request: 'redo the header' })
    expect(parseIdea('(Haiku) fix typos')).toEqual({ model: 'haiku', request: 'fix typos' })
    expect(parseIdea('fix typos (opus)')).toEqual({ request: 'fix typos (opus)' })
    expect(parseIdea('[site] (gpt-5) do it')).toEqual({ tag: 'site', request: '(gpt-5) do it' })
    expect(parseIdea('  just a request ')).toEqual({ request: 'just a request' })
  })

  test('notes', () => {
    for (const t of ['(do not act on this) idea', 'later (Not Yet)', "(don't act) x", '(note) remember this', 'x (NO ACTION)', '(do not act)', '(Don’t act on this)'])
      expect(isNote(t)).toBe(true)
    for (const t of ['note to self: fix it', '(opus) do it', 'do not act rashly', '(notes) x']) expect(isNote(t)).toBe(false)
  })

  test('note markers come out when a note becomes a task', () => {
    expect(stripNoteMarkers('(note) [mantras] someday')).toBe('[mantras] someday')
    expect(stripNoteMarkers('[site] (not yet) rewrite (opus) it')).toBe('[site] rewrite (opus) it')
  })

  test('thumbs up in any skin tone', () => {
    for (const e of ['👍', '👍🏻', '👍🏿']) expect(isThumbsUp(e)).toBe(true)
    for (const e of ['👎', '✅', '👍👍']) expect(isThumbsUp(e)).toBe(false)
  })
})

describe('project matching', () => {
  const c = (path: string, via = 'folder'): Candidate => ({ path, via })
  const folders = [c('/p/laptop-tools'), c('/p/laptop-tools/mantras'), c('/p/laptop-tools/clock'), c('/p/site'), c('/p/old/site'), c('/p/claude-discord', 'claude-discord')]

  test('tokens in order across the last two components', () => {
    expect(tagFits('laptoptools-mantras', '/p/laptop-tools/mantras')).toBe(true)
    expect(tagFits('mantras', '/p/laptop-tools/mantras')).toBe(true)
    expect(tagFits('Laptop Tools', '/p/laptop-tools')).toBe(true)
    expect(tagFits('mantras-laptop', '/p/laptop-tools/mantras')).toBe(false)
    expect(tagFits('clock', '/p/laptop-tools/mantras')).toBe(false)
  })

  test('one clear winner, exact base name preferred, otherwise options', () => {
    expect(matchProject('laptoptools-mantras', {}, folders)).toEqual({ winner: '/p/laptop-tools/mantras' })
    expect(matchProject('mantras', {}, folders)).toEqual({ winner: '/p/laptop-tools/mantras' })
    expect(matchProject('Claude_Discord', {}, folders)).toEqual({ winner: '/p/claude-discord' })
    expect(matchProject('site', {}, folders)).toEqual({ options: ['/p/old/site', '/p/site'] })
    expect(matchProject('laptop', {}, folders)).toEqual({ options: ['/p/laptop-tools', '/p/laptop-tools/clock', '/p/laptop-tools/mantras'] })
    expect(matchProject('nothing-like-this', {}, folders)).toEqual({ options: [] })
  })

  test('aliases win', () => {
    expect(matchProject('Site', { site: '/p/old/site' }, folders)).toEqual({ winner: '/p/old/site' })
  })

  test('answers: number, path or name', () => {
    const options = ['/p/old/site', '/p/site']
    expect(parseProjectAnswer('2', options, {}, folders)).toBe('/p/site')
    expect(parseProjectAnswer('9', options, {}, folders)).toBeNull()
    expect(parseProjectAnswer('/p/old/site', options, {}, folders)).toBe('/p/old/site')
    expect(parseProjectAnswer('old site', options, {}, folders)).toBe('/p/old/site')
    expect(parseProjectAnswer('mantras', [], {}, folders)).toBe('/p/laptop-tools/mantras')
    expect(parseProjectAnswer('???', options, {}, folders)).toBeNull()
  })
})

describe('task decisions', () => {
  const m = (o: Partial<Parameters<typeof feedbackDecision>[0]> = {}) => ({ id: '100', authorId: 'A', authorIsBot: false, reactions: [], ...o })

  test('feedback: a 👍 needs its users checked unless already handled', () => {
    expect(feedbackDecision(m(), false)).toBe('skip')
    expect(feedbackDecision(m({ reactions: [{ emoji: '👍🏽', me: false }] }), false)).toBe('check-thumbs')
    expect(feedbackDecision(m({ reactions: [{ emoji: '👍', me: false }] }), true)).toBe('skip')
    for (const mark of ['🟦', '🇵', '✅']) expect(feedbackDecision(m({ reactions: [{ emoji: '👍', me: false }, { emoji: mark, me: true }] }), false)).toBe('skip')
    // Someone else's 🟦 is not the bot's mark.
    expect(feedbackDecision(m({ reactions: [{ emoji: '👍', me: false }, { emoji: '🟦', me: false }] }), false)).toBe('check-thumbs')
  })

  test('ideas: owner messages start, replies and others do not, notes wait for a 👍', () => {
    expect(ideaDecision(m({ authorId: 'O' }), false, 'O')).toBe('start')
    expect(ideaDecision(m({ authorId: 'X' }), false, 'O')).toBe('skip')
    expect(ideaDecision(m({ authorId: 'O', replyTo: '9' }), false, 'O')).toBe('skip')
    expect(ideaDecision(m({ authorId: 'O', reactions: [{ emoji: '📝', me: true }] }), false, 'O')).toBe('skip')
    expect(ideaDecision(m({ authorId: 'O', reactions: [{ emoji: '📝', me: true }, { emoji: '👍', me: false }] }), false, 'O')).toBe('check-thumbs')
    expect(ideaDecision(m({ authorId: 'O', reactions: [{ emoji: '🟦', me: true }] }), false, 'O')).toBe('skip')
  })

  const task = (id: string, state: Task['state'], extra: Partial<Task> = {}): Task => ({
    id, source: { kind: 'idea', channelId: 'I', messageId: id, authorId: 'O', authorName: 'o' }, text: 't', model: 'sonnet', mode: 'pr', state, attempts: 0, shown: [], createdAt: '', updatedAt: '', ...extra,
  })

  test('queue: oldest first, one slot, waiting and open pull requests do not hold it', () => {
    const tasks = [task('300', 'queued'), task('100', 'queued'), task('200', 'queued', { notBefore: 5000 })]
    expect(nextToStart(tasks, 1, 1000).map((t) => t.id)).toEqual(['100'])
    expect(nextToStart([...tasks, task('50', 'working')], 1, 1000)).toEqual([])
    expect(nextToStart([...tasks, task('50', 'question'), task('60', 'pr')], 1, 1000).map((t) => t.id)).toEqual(['100'])
    expect(nextToStart(tasks, 2, 9000).map((t) => t.id)).toEqual(['100', '200'])
    expect(nextToStart([task('99', 'queued'), task('100', 'queued')], 1, 0).map((t) => t.id)).toEqual(['99'])
  })

  test('reactions follow the state', () => {
    expect(reactionDiff(['🟦'], 'pr')).toEqual({ add: ['🇵', '🇷'], remove: ['🟦'] })
    expect(reactionDiff(['🇵', '🇷'], 'merged')).toEqual({ add: ['✅'], remove: [] })
    expect(reactionDiff(['🟨'], 'working')).toEqual({ add: ['🟦'], remove: ['🟨'] })
    expect(backoffMs(1)).toBe(60_000)
  })
})
