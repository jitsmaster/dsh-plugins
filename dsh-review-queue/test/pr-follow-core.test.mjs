import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decorate, compareRows } from '../pr-follow.js'

// The pure rules of the PR Follow tab (pr-follow.js): the status words of a row, the sort order. No I/O, never throws on junk.
const row = (over = {}) => ({
  id: 7001, repo: 'CTnP-QA', title: 'feat: x', author: { name: 'Bo Li' }, created: '2026-12-01T10:00:00Z',
  required: true, myVote: 0, ...over,
})

test('decorate: the status says required or optional, and not voted (vote 0) or waiting for the author (vote -5)', () => {
  assert.equal(decorate(row({ required: true, myVote: 0 })).status, 'Required, not voted')
  assert.equal(decorate(row({ required: false, myVote: 0 })).status, 'Optional, not voted')
  assert.equal(decorate(row({ required: true, myVote: -5 })).status, 'Required, waiting for author')
  assert.equal(decorate(row({ required: false, myVote: -5 })).status, 'Optional, waiting for author')
})

test('decorate keeps every field of the row and does not change the row it was given', () => {
  const r = row()
  const before = JSON.stringify(r)
  const d = decorate(r)
  assert.equal(JSON.stringify(r), before, 'the input is untouched')
  assert.deepEqual({ ...d, status: undefined }, { ...r, status: undefined })
  assert.equal(typeof d.status, 'string')
})

test('decorate without a session adds no session fields', () => {
  for (const s of [undefined, null]) {
    const d = decorate(row(), s)
    assert.ok(!('sessionId' in d), 'sessionId for ' + s); assert.ok(!('sessionRunning' in d), 'sessionRunning for ' + s)
  }
})

test('decorate with a session adds its id and whether it is running, as a boolean', () => {
  const run = decorate(row(), { sessionId: 's-1', running: true })
  assert.equal(run.sessionId, 's-1'); assert.equal(run.sessionRunning, true)
  const idle = decorate(row(), { sessionId: 's-2', running: false })
  assert.equal(idle.sessionId, 's-2'); assert.equal(idle.sessionRunning, false)
  const unknown = decorate(row(), { sessionId: 's-3' })
  assert.equal(unknown.sessionRunning, false, 'a missing running flag is a boolean false, not undefined')
})

test('decorate: a session with no usable id adds no session fields', () => {
  for (const s of [{}, { sessionId: '' }, { sessionId: 5 }, 'x', 7]) {
    const d = decorate(row(), s)
    assert.ok(!('sessionId' in d), JSON.stringify(s))
  }
})

test('decorate on junk rows falls back to optional and not voted, and still links a usable session', () => {
  for (const junk of [undefined, null, 'x', 5, [], {}, { required: 'yes', myVote: 'no' }, { myVote: -10 }]) {
    assert.equal(decorate(junk).status, 'Optional, not voted', String(junk))
    const linked = decorate(junk, { sessionId: 's', running: true })
    assert.equal(linked.status, 'Optional, not voted', String(junk))
    assert.equal(linked.sessionId, 's'); assert.equal(linked.sessionRunning, true)
  }
})

test('compareRows puts required reviews first, then the oldest PR (smallest id) first', () => {
  const rows = [row({ id: 30, required: false }), row({ id: 20, required: true }), row({ id: 10, required: false }), row({ id: 25, required: true })]
  assert.deepEqual(rows.sort(compareRows).map((r) => [r.id, r.required]), [[20, true], [25, true], [10, false], [30, false]])
})

test('compareRows is a number comparator: negative when a goes first, positive when b does, 0 for the same row', () => {
  assert.ok(compareRows(row({ id: 5, required: true }), row({ id: 1, required: false })) < 0)
  assert.ok(compareRows(row({ id: 1, required: false }), row({ id: 5, required: true })) > 0)
  assert.ok(compareRows(row({ id: 1 }), row({ id: 2 })) < 0)
  assert.ok(compareRows(row({ id: 2 }), row({ id: 1 })) > 0)
  assert.equal(compareRows(row({ id: 3 }), row({ id: 3 })), 0)
})

test('compareRows does not care about the vote: a waiting-for-author PR sorts by role and id like the others', () => {
  const rows = [row({ id: 2, myVote: 0 }), row({ id: 1, myVote: -5 })]
  assert.deepEqual(rows.sort(compareRows).map((r) => r.id), [1, 2])
})

test('compareRows always answers a number on junk, and junk sorts after real rows', () => {
  for (const [a, b] of [[null, undefined], [undefined, row()], [row(), 'x'], [{}, {}], [5, []]]) {
    const n = compareRows(a, b)
    assert.equal(typeof n, 'number'); assert.ok(!Number.isNaN(n))
  }
  const [r1, r2] = [row({ id: 1 }), row({ id: 2 })]
  assert.deepEqual([null, r2, undefined, r1].sort(compareRows), [r1, r2, null, undefined])
})
