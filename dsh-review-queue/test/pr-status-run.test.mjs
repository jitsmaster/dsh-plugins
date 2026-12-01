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

const conflicts = () => info({ pr: { status: 'active', mergeStatus: 'conflicts', reviewers: [] } })
const approved = () => info({ pr: { status: 'active', mergeStatus: 'succeeded', reviewers: [{ vote: 10, isRequired: true }] } })
const WAITING_HASH = '1:waiting-for-reviewer:'

test('gone PRs do not starve the read cap: the live PR is read, gone ones are skipped until goneRecheckMs, then re-checked', async () => {
  const sessions = [...Array.from({ length: 25 }, (_, i) => S('m' + i, 'PR ' + (200 + i))), S('live', 'PR 999')]
  const log = []
  const r = rig(sessions, {}, { maxReads: 20, goneRecheckMs: 30 * 60_000, readPr: async (id) => { log.push(id); return id === '999' ? info() : { missing: true } } })
  await r.ps.check(); r.advance(60_000)
  assert.ok(!log.includes('999'))
  log.length = 0; await r.ps.check(); r.advance(60_000)
  assert.ok(log.includes('999'), 'live PR read in the second pass')
  assert.equal(log.length, 6) // the 5 not yet read + the live one
  log.length = 0; await r.ps.check(); r.advance(60_000)
  assert.deepEqual(log, ['999'], 'no gone PR is re-read before goneRecheckMs')
  assert.deepEqual(open(r.store)[0].payload.rows.map((x) => x.prId), ['999'])
  log.length = 0; r.advance(31 * 60_000); await r.ps.check()
  assert.ok(log.some((id) => id !== '999'), 'a gone PR is re-checked after goneRecheckMs')
})

test('a gone PR that comes back (reopened) is read again after the recheck and shows up in the digest', async () => {
  const r = rig([S('a', 'PR 1'), S('b', 'PR 2')], { 1: info(), 2: { missing: true } })
  await r.ps.check(); r.advance(10 * 60_000)
  await r.ps.check(); assert.deepEqual(open(r.store)[0].payload.rows.map((x) => x.prId), ['1'])
  r.read[2] = info(); r.advance(31 * 60_000); await r.ps.check()
  assert.deepEqual(open(r.store)[0].payload.rows.map((x) => x.prId), ['1', '2'])
})

test('a gone PR whose session is gone is forgotten and re-read at once when its session returns', async () => {
  const sessions = [S('a', 'PR 1'), S('b', 'PR 2')]
  const log = []
  const r = rig(sessions, {}, { readPr: async (id) => { log.push(id); return id === '2' ? { missing: true } : info() } })
  await r.ps.check(); const gone = sessions.pop(); r.advance(60_000)
  await r.ps.check(); sessions.push(gone); r.advance(60_000); log.length = 0
  await r.ps.check(); assert.ok(log.includes('2'))
})

const never = () => new Promise(() => {})
const keepAlive = () => { const k = setTimeout(() => {}, 5000); return () => clearTimeout(k) } // timers are unref'd: keep the loop alive, bounded

test('a never-settling schedule list times out: unknown, no flag, and the next check runs', { timeout: 3000 }, async () => {
  const stop = keepAlive()
  try {
    const r = rig([S('a', 'PR 1')], { 1: info() }, { callTimeoutMs: 20, scheduleOf: () => ({ list: never }) })
    const res = await r.ps.check()
    assert.equal(res.ok, true); assert.ok(!open(r.store)[0].payload.rows[0].flags.includes('poll-not-running'))
    assert.equal((await r.ps.check()).ok, true)
  } finally { stop() }
})

test('a never-settling readPr times out as a failed read (two passes: poll-failed) and the next check runs', { timeout: 3000 }, async () => {
  const stop = keepAlive()
  try {
    const r = rig([S('a', 'PR 1')], {}, { callTimeoutMs: 20, readPr: never })
    const first = await r.ps.check()
    assert.equal(first.ok, true); assert.equal(open(r.store)[0].payload.rows[0].state, 'unknown')
    assert.equal((await r.ps.check()).ok, true)
    assert.equal(open(r.store)[0].payload.rows[0].state, 'poll-failed')
  } finally { stop() }
})

test('restores state on start: failed counts, hash and acknowledged hash', async () => {
  const io = memIo(); io.text = JSON.stringify({ v: 1, hash: 'x', ackedHash: WAITING_HASH, raisedAt: 100 * H, failed: { 1: 1 } })
  const r = rig([S('a', 'PR 1')], { 1: info() }, { io })
  await r.ps.check(); assert.equal(open(r.store).length, 0, 'acknowledged digest stays away')
  const io2 = memIo(); io2.text = JSON.stringify({ v: 1, failed: { 1: 1 } })
  const r2 = rig([S('a', 'PR 1')], { 1: undefined }, { io: io2 })
  await r2.ps.check(); assert.ok(open(r2.store)[0].payload.rows[0].flags.includes('poll-failed'), 'one restored failure + one new = two')
  const io3 = memIo(); io3.text = JSON.stringify({ v: 1, hash: WAITING_HASH, raisedAt: 100 * H, failed: {} })
  const r3 = rig([S('a', 'PR 1')], { 1: info() }, { io: io3 })
  r3.store.add({ type: 'pr-status', payload: { rows: [] } })
  const res = await r3.ps.check(); assert.equal(res.raised, false); assert.equal(res.updated, true)
})

test('corrupt state text or a wrong version starts empty without throwing', async () => {
  for (const text of ['not json{', JSON.stringify({ v: 2, ackedHash: WAITING_HASH, failed: { 1: 5 } }), '[]', 'null']) {
    const io = memIo(); io.text = text
    const r = rig([S('a', 'PR 1')], { 1: undefined }, { io })
    const res = await r.ps.check()
    assert.equal(res.ok, true); assert.equal(open(r.store).length, 1); assert.equal(open(r.store)[0].payload.rows[0].state, 'unknown')
  }
})

test('saved state holds no PR title and no PAT-looking env value', async () => {
  const pat = 'pat-SECRET-0123456789abcdef'
  const io = memIo()
  const r = rig([S('a', 'PR 1 - secret title')], { 1: info() }, { io, env: { AZURE_DEVOPS_EXT_PAT: pat } })
  await r.ps.check()
  assert.ok(io.text && io.text.length > 2)
  assert.ok(!io.text.includes('secret title') && !io.text.includes(pat))
  assert.equal(JSON.parse(io.text).v, 1)
})

test('cadence: a changed digest after digestMs raises a fresh card', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  await r.ps.check(); const first = open(r.store)[0].id
  r.read[1] = approved(); r.advance(2 * H + 60_000)
  const res = await r.ps.check()
  assert.equal(res.raised, true); assert.notEqual(open(r.store)[0].id, first); assert.equal(open(r.store).length, 1)
  assert.equal(open(r.store)[0].payload.rows[0].state, 'approved')
})

test('cadence: a changed digest before digestMs without a new flag updates the card silently', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  await r.ps.check(); const first = open(r.store)[0].id
  r.read[1] = approved(); r.advance(10 * 60_000)
  const res = await r.ps.check()
  assert.equal(res.raised, false); assert.equal(res.updated, true); assert.equal(open(r.store)[0].id, first)
  assert.equal(open(r.store)[0].payload.rows[0].state, 'approved')
})

test('no rows resolves the open card as superseded and does nothing else', async () => {
  const sessions = [S('a', 'PR 1')]
  const r = rig(sessions, { 1: info() })
  await r.ps.check(); assert.equal(open(r.store).length, 1)
  sessions.length = 0; r.advance(60_000)
  const res = await r.ps.check()
  assert.equal(res.polled, 0); assert.equal(res.raised, false); assert.equal(open(r.store).length, 0)
  const resolved = r.store.list({ status: 'resolved' }).filter((i) => i.type === 'pr-status')
  assert.equal(resolved.length, 1); assert.equal(resolved[0].resolution.kind, 'superseded'); assert.equal(resolved[0].resolution.by, 'pr-status')
})

test('a throwing schedule or a missing schedule service gives no poll-not-running flag', async () => {
  for (const scheduleOf of [() => { throw new Error('x') }, () => undefined, () => ({ list: async () => { throw new Error('y') } })]) {
    const r = rig([S('a', 'PR 1')], { 1: info() }, { scheduleOf })
    await r.ps.check()
    assert.ok(!open(r.store)[0].payload.rows[0].flags.includes('poll-not-running'))
  }
})

test('reads rotate across passes: with more PRs than maxReads every PR is eventually read', async () => {
  const sessions = Array.from({ length: 5 }, (_, i) => S('s' + i, 'PR ' + (10 + i)))
  const seen = new Set(); const perPass = []
  const r = rig(sessions, {}, { maxReads: 2, readPr: async (id) => { seen.add(id); perPass.at(-1).push(id); return info() } })
  for (let i = 0; i < 3; i++) { perPass.push([]); await r.ps.check(); r.advance(60_000) }
  assert.ok(perPass.every((p) => p.length <= 2))
  assert.deepEqual([...seen].sort(), ['10', '11', '12', '13', '14'])
})

test('several sessions of one PR give one row (the first session)', async () => {
  const r = rig([S('a', 'PR 1'), S('b', 'PR 1 - again')], { 1: info() })
  const res = await r.ps.check()
  assert.equal(res.polled, 1)
  const rows = open(r.store)[0].payload.rows
  assert.equal(rows.length, 1); assert.equal(rows[0].sessionId, 'a')
})

test('a card closed with any kind but superseded acknowledges its digest; a changed digest still raises', async () => {
  for (const kind of ['session-ended', 'ai-resolved', 'reviewed']) {
    const r = rig([S('a', 'PR 1')], { 1: info() })
    await r.ps.check(); r.store.resolve(open(r.store)[0].id, { kind, by: 'x' })
    r.advance(3 * H); await r.ps.check(); assert.equal(open(r.store).length, 0, kind + ' unchanged hash stays away')
    r.read[1] = conflicts(); await r.ps.check(); assert.equal(open(r.store).length, 1, kind + ' changed hash raises')
  }
})

test('a card closed as superseded by someone else is not an acknowledgement', async () => {
  const r = rig([S('a', 'PR 1')], { 1: info() })
  await r.ps.check(); r.store.resolve(open(r.store)[0].id, { kind: 'superseded', by: 'other' })
  r.advance(60_000); await r.ps.check(); assert.equal(open(r.store).length, 1)
})
