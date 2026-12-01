import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../store.js'
import { createPrStatus } from '../pr-status.js'

const H = 3600_000
const memIo = () => { const io = { text: undefined, read: () => io.text, write: (t) => { io.text = t } }; return io }
const S = (id, title, more = {}) => ({ sessionId: id, title, running: false, updatedAt: 1, ...more })
const info = (o = {}) => ({ pr: { status: 'active', mergeStatus: 'succeeded', reviewers: [{ vote: 0, isRequired: true }] }, threads: [], selfId: 'me', ...o })

function rig(sessions, reads, extra = {}) {
  let t = 100 * H
  const store = createStore()
  const read = { ...reads }
  const ps = createPrStatus({
    controllerOf: () => ({ list: async () => ({ items: sessions }) }),
    store, readPr: async (id) => read[id], now: () => t, io: memIo(), staleMs: 8 * H, digestMs: 2 * H, ...extra,
  })
  return { ps, store, read, advance: (ms) => { t += ms } }
}
const open = (store) => store.list({ status: 'open' }).filter((i) => i.type === 'pr-status')

test('lists polling sessions only: PR titles yes, "after PR", archived, held and subagents no', async () => {
  const r = rig([S('a', 'PR 6863 - Task: x'), S('b', 'Task: y - after PR 6863'), S('c', 'PR 7000', { parentSessionId: 'a' }), S('d', 'PR 7001'), S('e', 'PR 7002')],
    { 6863: info(), 7001: info(), 7002: info() }, { registryOf: () => ({ archivedSessionIds: ['d'] }), heldIds: () => new Set(['e']) })
  const res = await r.ps.check()
  assert.equal(res.polled, 1)
  assert.deepEqual(open(r.store)[0].payload.rows.map((x) => x.prId), ['6863'])
})

test('first digest adds one card; same state later updates silently, no second card', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  await r.ps.check(); const first = open(r.store)[0].id
  r.advance(10 * 60_000); const res = await r.ps.check()
  assert.equal(res.raised, false); assert.equal(open(r.store).length, 1); assert.equal(open(r.store)[0].id, first)
})

test('a new needs-you flag raises a fresh card at once', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  await r.ps.check(); const first = open(r.store)[0].id
  r.read[1] = info({ pr: { status: 'active', mergeStatus: 'conflicts', reviewers: [] } })
  r.advance(10 * 60_000); const res = await r.ps.check()
  assert.equal(res.raised, true); assert.notEqual(open(r.store)[0].id, first); assert.equal(open(r.store).length, 1)
  assert.ok(open(r.store)[0].payload.rows[0].flags.includes('conflict'))
})

test('stale flag after 8 h without approval or comment', async () => {
  const old = new Date(100 * H - 9 * H).toISOString()
  const r = rig([S('a', 'PR 1')], { 1: info({ threads: [{ id: 1, status: 'closed', comments: [{ id: 1, publishedDate: old }] }] }) })
  await r.ps.check()
  assert.ok(open(r.store)[0].payload.rows[0].flags.includes('stale'))
})

test('Reviewed on the card keeps it away until the digest changes', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  await r.ps.check(); r.store.resolve(open(r.store)[0].id, { kind: 'reviewed', by: 'card' })
  r.advance(3 * H); await r.ps.check(); assert.equal(open(r.store).length, 0)
  r.read[1] = info({ pr: { status: 'active', mergeStatus: 'conflicts', reviewers: [] } })
  await r.ps.check(); assert.equal(open(r.store).length, 1)
})

test('blocked on user: an open question card of the session', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  r.store.add({ type: 'question', sessionId: 'a', payload: { questions: [] } })
  await r.ps.check()
  const row = open(r.store)[0].payload.rows[0]
  assert.equal(row.state, 'blocked-on-user'); assert.ok(row.flags.includes('question'))
})

test('missing poll task flagged; failed read flagged after two passes; completed PR dropped; no PR text in the card', async () => {
  const r = rig([S('a', 'PR 1 - secret title'), S('b', 'PR 2')], { 1: undefined, 2: { missing: true } },
    { scheduleOf: () => ({ list: async () => ({ items: [], total: 0 }) }) })
  await r.ps.check(); await r.ps.check()
  const card = open(r.store)[0]
  assert.deepEqual(card.payload.rows.map((x) => x.prId), ['1'])
  assert.ok(card.payload.rows[0].flags.includes('poll-failed') && card.payload.rows[0].flags.includes('poll-not-running'))
  assert.ok(!JSON.stringify(card).includes('secret title'))
})

test('caps reads per pass; never throws; passes do not overlap', async () => {
  const many = Array.from({ length: 30 }, (_, i) => S('s' + i, 'PR ' + (100 + i)))
  let reads = 0
  const r = rig(many, {}, { maxReads: 20 })
  r.ps = createPrStatus({ controllerOf: () => ({ list: async () => ({ items: many }) }), store: r.store, readPr: async () => { reads++; return info() }, now: () => 100 * H, io: memIo(), maxReads: 20 })
  const [a, b] = [r.ps.check(), r.ps.check()]
  assert.equal(a, b); await a; assert.equal(reads, 20)
  const bad = createPrStatus({ controllerOf: () => ({ list: async () => { throw new Error('x') } }), store: r.store })
  assert.equal((await bad.check()).ok, false)
})
