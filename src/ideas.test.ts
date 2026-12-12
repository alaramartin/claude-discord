import { describe, expect, test } from 'bun:test'
import { isNote, isThumbsUp, parseIdea, stripNoteMarkers } from './ideas'
import { guessProject, matchProject, parseProjectAnswer, tagFits, withoutQuotes, type Candidate } from './projects'
import { backoffMs, feedbackDecision, ideaDecision, nextToStart, reactionDiff, type Task } from './tasks'

describe('parseIdea', () => {
  test('tag, model and request', () => {
    expect(parseIdea('[desktools-widgets] add "breathe" to the txt file')).toEqual({ tag: 'desktools-widgets', request: 'add "breathe" to the txt file' })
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
    expect(stripNoteMarkers('(note) [widgets] someday')).toBe('[widgets] someday')
    expect(stripNoteMarkers('[site] (not yet) rewrite (opus) it')).toBe('[site] rewrite (opus) it')
  })

  test('thumbs up in any skin tone', () => {
    for (const e of ['👍', '👍🏻', '👍🏿']) expect(isThumbsUp(e)).toBe(true)
    for (const e of ['👎', '✅', '👍👍']) expect(isThumbsUp(e)).toBe(false)
  })
})

describe('project matching', () => {
  const c = (path: string, via = 'folder'): Candidate => ({ path, via })
  const folders = [c('/p/desk-tools'), c('/p/desk-tools/widgets'), c('/p/desk-tools/clock'), c('/p/site'), c('/p/old/site'), c('/p/claude-discord', 'claude-discord')]

  test('tokens in order across the last two components', () => {
    expect(tagFits('desktools-widgets', '/p/desk-tools/widgets')).toBe(true)
    expect(tagFits('widgets', '/p/desk-tools/widgets')).toBe(true)
    expect(tagFits('Desk Tools', '/p/desk-tools')).toBe(true)
    expect(tagFits('widgets-desk', '/p/desk-tools/widgets')).toBe(false)
    expect(tagFits('clock', '/p/desk-tools/widgets')).toBe(false)
  })

  test('one clear winner, exact base name preferred, otherwise options', () => {
    expect(matchProject('desktools-widgets', {}, folders)).toEqual({ winner: '/p/desk-tools/widgets' })
    expect(matchProject('widgets', {}, folders)).toEqual({ winner: '/p/desk-tools/widgets' })
    expect(matchProject('Claude_Discord', {}, folders)).toEqual({ winner: '/p/claude-discord' })
    expect(matchProject('site', {}, folders)).toEqual({ options: ['/p/old/site', '/p/site'] })
    expect(matchProject('desk', {}, folders)).toEqual({ options: ['/p/desk-tools', '/p/desk-tools/clock', '/p/desk-tools/widgets'] })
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
    expect(parseProjectAnswer('widgets', [], {}, folders)).toBe('/p/desk-tools/widgets')
    expect(parseProjectAnswer('???', options, {}, folders)).toBeNull()
  })
})

describe('guessing the project of an idea with no tag', () => {
  const c = (path: string, via = 'folder'): Candidate => ({ path, via })
  const home = '/Users/me/Projects'
  const linked = [c(`${home}/berkeley-wayfinder`, 'berkeley-wayfinder'), c(`${home}/claude-discord`, 'claude-discord')]
  const folders = [
    ...linked,
    c(`${home}/berkeley-wayfinder`),
    c(`${home}/claude-discord`),
    c(`${home}/laptop-tools`),
    c(`${home}/laptop-tools/mantras`),
    c(`${home}/laptop-tools/tab`),
    c(`${home}/old`),
    c(`${home}/site`),
    c(`${home}/old/site`),
  ]

  test('the mantras example picks the mantras folder, not a linked one', () => {
    const text = 'add to my mantras txt file: "winning is the only option", "claude discord rules"'
    expect(guessProject(text, {}, folders)).toEqual({ winner: `${home}/laptop-tools/mantras`, name: 'mantras' })
  })

  test('whole words only: tab does not match table, and short names are skipped', () => {
    expect(guessProject('sort the table', {}, folders)).toEqual({ options: [] })
    expect(guessProject('fix the tab bar', {}, folders)).toEqual({ options: [] })
    expect(guessProject('clean up the old code', {}, folders)).toEqual({ options: [] })
    expect(guessProject('a mantra a day', {}, folders)).toEqual({ options: [] })
    // The whole-word rule holds for long names too.
    expect(guessProject('sort the tables', {}, [c('/p/table')])).toEqual({ options: [] })
    expect(guessProject('sort the table', {}, [c('/p/table')])).toEqual({ winner: '/p/table', name: 'table' })
  })

  test('a name only inside quotes does not count', () => {
    expect(guessProject('write "update the mantras" on the board', {}, folders)).toEqual({ options: [] })
    expect(guessProject('write “mantras” on the board', {}, folders)).toEqual({ options: [] })
    expect(guessProject("write 'mantras' on the board", {}, folders)).toEqual({ options: [] })
    expect(guessProject("write ‘mantras’ on the board", {}, folders)).toEqual({ options: [] })
    // Apostrophes do not start a quote.
    expect(guessProject("don't touch the mantras", {}, folders)).toEqual({ winner: `${home}/laptop-tools/mantras`, name: 'mantras' })
    expect(withoutQuotes("the users' files in 'it doesn't work' now")).toBe("the users' files in   now")
    // An unclosed quote hides nothing.
    expect(guessProject('add "more to mantras', {}, folders)).toEqual({ winner: `${home}/laptop-tools/mantras`, name: 'mantras' })
  })

  test('multi-word names: words next to each other and in order, or run together', () => {
    const wayfinder = { winner: `${home}/berkeley-wayfinder`, name: 'berkeley-wayfinder' }
    expect(guessProject('Berkeley Wayfinder needs a dark mode', {}, folders)).toEqual(wayfinder)
    expect(guessProject('in berkeley-wayfinder, fix the map', {}, folders)).toEqual(wayfinder)
    expect(guessProject('berkeleywayfinder: fix the map', {}, folders)).toEqual(wayfinder)
    expect(guessProject('wayfinder in berkeley', {}, folders)).toEqual({ options: [] })
    expect(guessProject('berkeley has a great wayfinder', {}, folders)).toEqual({ options: [] })
  })

  test('several folders give sorted options', () => {
    expect(guessProject('copy the mantras into the claude-discord README', {}, folders)).toEqual({
      options: [`${home}/claude-discord`, `${home}/laptop-tools/mantras`],
    })
    expect(guessProject('fix the site header', {}, folders)).toEqual({ options: [`${home}/old/site`, `${home}/site`] })
  })

  test('a name inside a longer match is dropped', () => {
    const withDiscord = [...folders, c(`${home}/discord`)]
    expect(guessProject('the claude-discord README', {}, withDiscord)).toEqual({ winner: `${home}/claude-discord`, name: 'claude-discord' })
    expect(guessProject('post it to discord', {}, withDiscord)).toEqual({ winner: `${home}/discord`, name: 'discord' })
  })

  test('alias keys match, and win over folders', () => {
    const aliases = { 'pep talk': `${home}/laptop-tools/mantras`, cd: `${home}/claude-discord` }
    expect(guessProject('a new line for pep talk', aliases, folders)).toEqual({ winner: `${home}/laptop-tools/mantras`, name: 'pep talk' })
    expect(guessProject('pep talk line, and fix claude-discord', aliases, folders)).toEqual({ winner: `${home}/laptop-tools/mantras`, name: 'pep talk' })
    // A short alias key is skipped for guessing.
    expect(guessProject('cd into it', aliases, folders)).toEqual({ options: [] })
  })

  test('a linked record answers to its name', () => {
    expect(guessProject('the bridge bot needs a fix', {}, [c('/p/claude-discord', 'bridge-bot')])).toEqual({ winner: '/p/claude-discord', name: 'bridge-bot' })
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
