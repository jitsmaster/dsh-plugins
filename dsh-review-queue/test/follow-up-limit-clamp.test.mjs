import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../store.js'
import { createReviewQueue } from '../service.js'

// service.followUpSessions({ limit }): the caller's limit is clamped to a whole number from 1 to 1000; anything else is the default (60).
const items = Array.from({ length: 1500 }, (_, i) => ({ sessionId: 's' + i, updatedAt: 10_000 + i, running: false, blank: false }))
const queue = () => createReviewQueue({ store: createStore(), capture: {}, controllerOf: () => ({ list: async () => ({ items }) }), registryOf: () => ({ list: () => [], archivedSessionIds: [] }) })
const countFor = async (limit) => (await queue().followUpSessions({ snippets: false, limit })).length

test('followUpSessions: a limit above 1000 is clamped to 1000', async () => {
  assert.equal(await countFor(100000), 1000)
  assert.equal(await countFor(Number.MAX_SAFE_INTEGER), 1000)
  assert.equal(await countFor(Infinity), 1000)
  assert.equal(await countFor(1000), 1000)
})

test('followUpSessions: a limit from 1 to 1000 is used as a whole number', async () => {
  assert.equal(await countFor(1), 1)
  assert.equal(await countFor(500), 500)
  assert.equal(await countFor(2.9), 2)
})

test('followUpSessions: a limit of 0, a negative one, NaN or a value that is not a number falls back to the default 60', async () => {
  for (const limit of [0, -5, 0.5, NaN, -Infinity, '500', null, undefined, {}, [], true]) assert.equal(await countFor(limit), 60, String(limit))
  assert.equal((await queue().followUpSessions()).length, 60, 'no options at all')
})

// The list kept for a busy host is kept per limit only (not per snippets flag): a stale answer is always a list made for the same limit.
const flaky = () => {
  const state = { fail: false }
  const q = createReviewQueue({ store: createStore(), capture: {}, controllerOf: () => ({ list: async () => { if (state.fail) throw new Error('timed out'); return { items } } }), registryOf: () => ({ list: () => [], archivedSessionIds: [] }) })
  return { state, q }
}

test('followUpSessions: a failing 60-limit call does not give the list kept for the 500-limit call', async () => {
  const { state, q } = flaky()
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500 })).length, 500)
  state.fail = true
  assert.deepEqual(await q.followUpSessions({ snippets: false }), [])
})

test('followUpSessions: a failing 500-limit call does not give the list kept for the 60-limit call', async () => {
  const { state, q } = flaky()
  assert.equal((await q.followUpSessions({ snippets: false })).length, 60)
  state.fail = true
  assert.deepEqual(await q.followUpSessions({ snippets: false, limit: 500 }), [])
})

test('followUpSessions: a failing call gives the list kept for its own limit, whatever the other limits did since', async () => {
  const { state, q } = flaky()
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500 })).length, 500)
  assert.equal((await q.followUpSessions({ snippets: false })).length, 60)
  state.fail = true
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500 })).length, 500)
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500.7 })).length, 500, 'the same clamped limit shares its list')
  assert.equal((await q.followUpSessions({ snippets: false })).length, 60)
})

test('followUpSessions: a list kept by a call without snippets is given to a failing call that asks for snippets, and the other way round', async () => {
  const { state, q } = flaky()
  assert.equal((await q.followUpSessions({ snippets: false })).length, 60)
  state.fail = true
  assert.equal((await q.followUpSessions()).length, 60)
  state.fail = false
  assert.equal((await q.followUpSessions()).length, 60)
  state.fail = true
  assert.equal((await q.followUpSessions({ snippets: false })).length, 60)
})

test('followUpSessions: fresh: true gives [] for a failing list even when a good one is kept for the same limit; a call without it still gets the kept list', async () => {
  const { state, q } = flaky()
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500 })).length, 500)
  state.fail = true
  assert.deepEqual(await q.followUpSessions({ snippets: false, limit: 500, fresh: true }), [])
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500 })).length, 500)
  state.fail = false
  assert.equal((await q.followUpSessions({ snippets: false, limit: 500, fresh: true })).length, 500)
})
