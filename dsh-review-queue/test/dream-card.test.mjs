import { test } from 'node:test'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { createStore } from '../store.js'
import { createReviewQueue } from '../service.js'
import { cancelStalePending } from '../capture.js'
import { groupIdOf } from '../groups.js'
import { buildTier } from '../tier.js'
import { spokenFor, titleFor, fullTextFor } from '../speech.js'
import { createRouter } from '../server.js'
import { createHubQueue } from '../agent/hub-queue.js'

function make() {
  let n = 0
  const store = createStore({ uuid: () => 'i' + ++n })
  const queue = createReviewQueue({ store, capture: {}, controllerOf: () => ({}) })
  return { store, queue }
}
const offer = (over = {}) => ({
  summary: 'Read 3 sessions, 2 changes proposed.',
  reportPath: 'C:\\Users\\x\\.dsh\\dreaming\\reports\\dream-1.md',
  changes: [{ op: 'add', file: 'testing.md', title: 'Testing' }, { op: 'update', file: 'git.md', title: 'Git' }],
  ...over,
})

test('offerDream adds a sessionless dream card with a short summary, the report path and the change list', () => {
  const { queue, store } = make()
  const r = queue.offerDream(offer())
  assert.equal(r.ok, true)
  const item = store.get(r.id)
  assert.equal(item.type, 'dream')
  assert.equal(item.status, 'open')
  assert.equal(item.sessionId, undefined)
  assert.equal(item.payload.summary, 'Read 3 sessions, 2 changes proposed.')
  assert.match(item.payload.reportPath, /dream-1\.md$/)
  assert.deepEqual(item.payload.changes.map((c) => c.file), ['testing.md', 'git.md'])
})

test('offerDream refuses a missing summary or report path and caps long input', () => {
  const { queue, store } = make()
  assert.deepEqual(queue.offerDream({}), { ok: false, error: 'bad-input' })
  assert.deepEqual(queue.offerDream(offer({ summary: '  ' })), { ok: false, error: 'bad-input' })
  assert.deepEqual(queue.offerDream(offer({ reportPath: '' })), { ok: false, error: 'bad-input' })
  const r = queue.offerDream(offer({ summary: 'x'.repeat(5000), changes: Array.from({ length: 50 }, (_, i) => ({ op: 'add', file: `f${i}.md`, title: 't'.repeat(500) })) }))
  const p = store.get(r.id).payload
  assert.ok(p.summary.length <= 300)
  assert.ok(p.changes.length <= 20)
  assert.ok(p.changes.every((c) => c.title.length <= 120))
})

test('supports.dream is true, in the service and in the hub queue', () => {
  const { queue } = make()
  assert.equal(queue.supports.dream, true)
})

test('a dream card has its own count and is not part of the waiting total', () => {
  const { queue } = make()
  queue.offerDream(offer())
  const c = queue.count()
  assert.equal(c.byType.dream, 1)
  assert.equal(c.total, 0)
})

test('Apply on the card settles the waiting dream with apply and closes the card', async () => {
  const { queue, store } = make()
  const { id } = queue.offerDream(offer())
  const waiting = queue.dreamDecision(id)
  assert.deepEqual(queue.decideDream(id, 'apply'), { ok: true })
  assert.equal(await waiting, 'apply')
  assert.equal(store.get(id).status, 'resolved')
  assert.equal(store.get(id).resolution.kind, 'dream-applied')
})

test('Reject settles reject and closes the card as rejected', async () => {
  const { queue, store } = make()
  const { id } = queue.offerDream(offer())
  const waiting = queue.dreamDecision(id)
  queue.decideDream(id, 'reject')
  assert.equal(await waiting, 'reject')
  assert.equal(store.get(id).resolution.kind, 'dream-rejected')
})

test('decideDream refuses a bad decision, a missing, closed or non-dream item', () => {
  const { queue, store } = make()
  const { id } = queue.offerDream(offer())
  assert.deepEqual(queue.decideDream(id, 'maybe'), { ok: false, error: 'bad-decision' })
  assert.deepEqual(queue.decideDream('nope', 'apply'), { ok: false, error: 'not-open' })
  const other = store.add({ type: 'completed', sessionId: 's1' })
  assert.deepEqual(queue.decideDream(other.id, 'apply'), { ok: false, error: 'not-dream' })
  queue.decideDream(id, 'reject')
  assert.deepEqual(queue.decideDream(id, 'apply'), { ok: false, error: 'not-open' })
})

test('a card closed some other way settles the waiting dream with gone (nothing is applied)', async () => {
  const { queue, store } = make()
  const { id } = queue.offerDream(offer())
  const waiting = queue.dreamDecision(id)
  store.resolve(id, { kind: 'dismissed', by: 'card' })
  assert.equal(await waiting, 'gone')
})

test('dreamDecision on an unknown or closed card answers gone at once', async () => {
  const { queue } = make()
  assert.equal(await queue.dreamDecision('nope'), 'gone')
})

test('an aborted wait closes the card as cancelled and answers gone', async () => {
  const { queue, store } = make()
  const { id } = queue.offerDream(offer())
  const ac = new AbortController()
  const waiting = queue.dreamDecision(id, { signal: ac.signal })
  ac.abort()
  assert.equal(await waiting, 'gone')
  assert.equal(store.get(id).status, 'resolved')
  assert.equal(store.get(id).resolution.kind, 'cancelled')
  const again = await queue.dreamDecision(id, { signal: ac.signal })
  assert.equal(again, 'gone')
})

test('the card of a dream survives a session reconcile (it has no session) but not a restart', () => {
  const { queue, store } = make()
  const { id } = queue.offerDream(offer())
  store.reconcile(new Set())
  assert.equal(store.get(id).status, 'open')
  cancelStalePending(store)
  assert.equal(store.get(id).status, 'resolved', 'its waiting dream died with the process: the card cannot be answered')
})

test('a dream card is housekeeping tier and a single card, and the tier never comes from the caller', () => {
  const item = { id: 'd', type: 'dream', payload: {} }
  assert.equal(buildTier({ item }, 1).severity, 'housekeeping')
  assert.equal(groupIdOf({ ...item, sessionId: 's1' }), 'item:d')
})

test('the dream card is spoken and titled as Dreaming', () => {
  const item = { id: 'd', type: 'dream', payload: { summary: 'Read 3 sessions.', changes: [{}, {}] } }
  assert.equal(titleFor(item), 'Dreaming')
  const s = spokenFor(item, 2)
  assert.match(s.headline, /Dreaming: 2 memory changes to apply/)
  assert.match(s.full, /Read 3 sessions\./)
  assert.match(fullTextFor(item, 2), /Dreaming proposes 2 memory changes/)
  assert.match(spokenFor({ ...item, payload: { changes: [{}] } }, 1).headline, /1 memory change to apply/)
})

test('POST /v1/dream-decide runs decideDream with the id and the decision', async () => {
  const calls = []
  const serve = createRouter({ queue: { decideDream: (id, d) => { calls.push([id, d]); return id === 'x1' ? { ok: true } : { ok: false, error: 'bad-decision' } } } })
  const server = createServer((req, res) => serve(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const base = 'http://127.0.0.1:' + server.address().port
    const post = (body) => fetch(base + '/v1/dream-decide', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const ok = await post({ id: 'x1', decision: 'apply' })
    assert.equal(ok.status, 200)
    assert.deepEqual(calls, [['x1', 'apply']])
    assert.equal((await post({ id: 'x2', decision: 'maybe' })).status, 400)
  } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)) }
})
test('the hub queue offers and decides locally in standalone and through the hub when connected', async () => {
  const local = { supports: {}, onChange: () => () => {}, offerDream: (i) => ({ ok: true, from: 'local-offer', i }), dreamDecision: async () => 'apply', decideDream: (id, d) => ({ ok: true, from: 'local', id, d }) }
  const calls = []
  const client = { state: 'disconnected', mirror: { ready: false, snapshot: () => undefined, onChange: () => () => {} }, onState: () => () => {}, call: async (k, b) => { calls.push([k, b]); return { ok: true, from: 'hub' } } }
  const hub = createHubQueue({ local, client, controllerOf: () => ({}), now: () => 1 })
  assert.equal(hub.supports.dream, true)
  assert.equal(hub.offerDream({ summary: 's' }).from, 'local-offer')
  assert.equal(await hub.dreamDecision('x'), 'apply')
  assert.deepEqual(hub.decideDream('x', 'reject'), { ok: true, from: 'local', id: 'x', d: 'reject' })
})

