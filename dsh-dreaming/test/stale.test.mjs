import test from 'node:test'
import assert from 'node:assert/strict'
import { findRecurrences, stalePhrases } from '../stale.js'
import { removesUserLines, validateChanges } from '../propose.js'
import { buildUserPrompt } from '../prompt.js'

test('stalePhrases keeps up to 3 strings of 8+ characters', () => {
  assert.deepEqual(stalePhrases({ stale: ['short', 'API uses Express', 5, 'a b c d e f g h', 'x'.repeat(100), 'one more phrase', 'fifth phrase here'] }).map((s) => s.length), [16, 15, 80])
  assert.deepEqual(stalePhrases({}), [])
})

test('findRecurrences: a user turn of a later session repeats the old phrase', () => {
  const sessions = [
    { id: 'old', startedAt: 500, turns: [{ role: 'user', text: 'API uses Express' }] },
    { id: 'new', startedAt: 2000, turns: [{ role: 'assistant', text: 'API uses Express' }, { role: 'user', text: 'so the  API USES express still?' }] },
  ]
  const checks = [{ phrase: 'API uses Express', appliedAt: 1000 }, { phrase: 'never said this', appliedAt: 1000 }]
  assert.deepEqual(findRecurrences({ checks, sessions }), [{ phrase: 'API uses Express', sessionId: 'new' }])
  assert.deepEqual(findRecurrences({ checks: undefined, sessions }), [])
})

test('removesUserLines: a user-tagged line may only be replaced by a newer user-tagged line', () => {
  const old = 'Use tabs (user 2026-11-01)\nNote (inferred)'
  assert.equal(removesUserLines(old, 'Note (inferred)'), true)
  assert.equal(removesUserLines(old, 'Use tabs (user 2026-11-01)'), false)
  assert.equal(removesUserLines(old, 'Use spaces (user 2026-12-15)\nNote (inferred)'), false)
  assert.equal(removesUserLines('plain', ''), false)
})

test('validateChanges drops an update that removes a user-stated line and keeps stale phrases', () => {
  const sessions = [{ id: 's1', turns: [{ role: 'user', text: 'we use Fastify now, not Express' }] }]
  const existing = [{ file: 'api.md', content: 'Use Express (user 2026-11-01)' }]
  const ev = [{ sessionId: 's1', quote: 'we use Fastify now' }]
  const bad = validateChanges({ changes: [{ op: 'update', file: 'api.md', content: 'Fastify (inferred)', evidence: ev }], sessions, existing })
  assert.equal(bad.accepted.length, 0)
  assert.match(bad.dropped[0].reason, /user-stated line/)
  const good = validateChanges({ changes: [{ op: 'update', file: 'api.md', content: 'Use Fastify (user 2026-12-15)', evidence: ev, stale: ['Use Express'] }], sessions, existing })
  assert.deepEqual(good.accepted[0].stale, ['Use Express'])
})

test('the user prompt lists corrections that did not hold', () => {
  const out = buildUserPrompt({ sessions: [], recurred: [{ phrase: 'API uses Express', sessionId: 'new' }] })
  assert.match(out, /<corrections-that-did-not-hold>\n- "API uses Express" \(said again in session new\)/)
  assert.doesNotMatch(buildUserPrompt({ sessions: [] }), /corrections-that-did-not-hold/)
})
