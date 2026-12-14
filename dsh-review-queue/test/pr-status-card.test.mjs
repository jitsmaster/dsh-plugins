import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createStore } from '../store.js'
import { createReviewQueue } from '../service.js'
import { cancelStalePending } from '../capture.js'
import { severityOf, urgencyOf, tierOfItem } from '../tier.js'
import { groupIdOf, groupOpen } from '../groups.js'
import { spokenFor, titleFor, fullTextFor } from '../speech.js'
import { createInstances } from '../hub/instances.js'
import { loadClient, el, findAll, textOf } from './client-todo-helpers.mjs'

// The periodic PR status digest card (pr-status.js raises it as { type: 'pr-status', payload } with NO sessionId): a stand-alone card with a
// Reviewed button only. The row state is plain text ('unknown', 'poll-failed', ...), never a closed list.
const row = (over = {}) => ({ prId: '6863', sessionId: 's1', state: 'waiting-for-reviewer', last: Date.now() - 3 * 3600e3, flags: [], needsYou: false, stale: false, ...over })
const payload = (rows, over = {}) => ({ rows, needsYou: rows.filter((r) => r.needsYou).length, stale: rows.filter((r) => r.stale).length, generatedAt: Date.now(), ...over })
const quiet = () => payload([row(), row({ prId: '6900', state: 'unknown' })])
const loud = () => payload([row({ prId: '6900', state: 'blocked-on-user', flags: ['question'], needsYou: true }), row(), row({ prId: '7001', state: 'poll-failed', flags: ['poll-failed'], needsYou: true })])
const card = (p) => ({ id: 'ps1', type: 'pr-status', payload: p })

function setup() {
  let n = 0
  const store = createStore({ uuid: () => 'i' + ++n })
  const queue = createReviewQueue({ store, capture: {}, controllerOf: () => ({}), registryOf: () => ({}), speaker: { speak: () => ({ ok: true }), stop() {} } })
  return { store, queue }
}

test('service: markReviewed resolves a pr-status card (no session needed)', () => {
  const { store, queue } = setup()
  const item = store.add({ type: 'pr-status', payload: loud() })
  assert.deepEqual(queue.markReviewed(item.id), { ok: true })
  assert.equal(store.get(item.id).status, 'resolved')
  assert.equal(store.get(item.id).resolution.kind, 'reviewed')
})

test('service: count counts a pr-status card only when it has rows that need you', () => {
  const { store, queue } = setup()
  assert.equal(queue.count().byType['pr-status'], 0, 'the type is known to count()')
  const calm = store.add({ type: 'pr-status', payload: quiet() })
  assert.deepEqual([queue.count().total, queue.count().byType['pr-status']], [0, 0], 'a quiet digest does not wait on the user')
  store.resolve(calm.id, { kind: 'reviewed', by: 'card' })
  store.add({ type: 'pr-status', payload: loud() })
  assert.deepEqual([queue.count().total, queue.count().byType['pr-status']], [1, 1])
})

test('tier: medium when the digest has needs-you rows, housekeeping when it is quiet; never blocked', () => {
  assert.equal(severityOf({ item: card(loud()) }), 'medium')
  assert.equal(severityOf({ item: card(quiet()) }), 'housekeeping')
  assert.equal(severityOf({ item: card({ rows: [] }) }), 'housekeeping')
  assert.equal(severityOf({ item: { type: 'pr-status' } }), 'housekeeping', 'a card without a payload is read as quiet')
  assert.equal(urgencyOf(card(loud())), 'free')
  assert.equal(tierOfItem({ item: card(loud()) }), 2)
  assert.equal(tierOfItem({ item: card(quiet()) }), 4)
})

test('groups: a pr-status card stands alone, even if it ever carried a sessionId', () => {
  assert.equal(groupIdOf({ id: 'ps1', type: 'pr-status' }), 'item:ps1')
  assert.equal(groupIdOf({ id: 'ps2', type: 'pr-status', sessionId: 's1' }), 'item:ps2')
  const groups = groupOpen([{ id: 'a', type: 'pr-status', createdAt: 1 }, { id: 'b', type: 'pr-status', createdAt: 2 }])
  assert.deepEqual(groups.map((g) => g.id), ['item:a', 'item:b'])
})

test('speech: headline says how many need you; full text lists PR numbers and states and never a title', () => {
  const s = spokenFor(card(loud()), undefined)
  assert.equal(s.headline, 'PR status: 2 need you')
  assert.match(s.full, /PR 6900/)
  assert.match(s.full, /blocked on user/)
  assert.match(s.full, /PR 7001 poll failed/, 'a state is spoken as plain text')
  assert.equal(spokenFor(card(payload([row({ needsYou: true })])), undefined).headline, 'PR status: 1 needs you')
  assert.equal(spokenFor(card(quiet()), undefined).headline, 'PR status: all quiet')
  assert.match(spokenFor(card(quiet()), undefined).full, /PR 6900 unknown/, "'unknown' is spoken like any other state")
  assert.equal(spokenFor(card(quiet()), 3).headline, 'Item 3. PR status: all quiet')
  assert.equal(titleFor(card(loud())), 'PR status')
  assert.match(fullTextFor(card(loud()), 2), /^Item 2\./)
  assert.match(fullTextFor(card(loud()), 2), /PR 6863/)
})

test('speech: nothing but PR numbers, states and flags is spoken, whatever else sits in the payload or rows', () => {
  const evil = { ...row({ prId: '6863' }), title: 'Secret refactor of billing', comment: 'Please rename the SECRET_KEY' }
  const p = { ...payload([evil]), title: 'Secret refactor of billing' }
  for (const text of [spokenFor(card(p), 1).headline, spokenFor(card(p), 1).full, fullTextFor(card(p), 1), titleFor(card(p))]) {
    assert.doesNotMatch(text, /Secret|SECRET|billing|rename/i)
  }
  assert.doesNotThrow(() => spokenFor(card({ rows: [null, 5, { prId: { a: 1 }, state: 7, flags: 'x' }] }), 1))
  assert.doesNotThrow(() => spokenFor({ type: 'pr-status' }, 1))
})

// ---- client ----
function load() {
  const { T, mod } = loadClient({ react: { createElement: el } })
  T.state.snap = { snapshotId: 'e:1', open: [], resolved: [] }
  return { T, shared: mod.shared }
}

test('client: a resolved pr-status card has a text body (state as plain text, no title)', () => {
  const { T, shared } = load()
  const item = { ...card(loud()), status: 'resolved', createdAt: 1, resolvedAt: 2, resolution: { kind: 'reviewed', by: 'card' } }
  assert.equal(T.hasResolvedBody(item), true)
  const body = shared.resolvedBody(item, Date.now())
  assert.equal(body.kind, 'text')
  assert.match(body.text, /PR 6900/)
  assert.match(body.text, /blocked on user/)
  assert.doesNotMatch(body.text, /undefined|\[object/)
  assert.equal(shared.resolvedBody({ ...item, payload: {} }, Date.now()).kind, 'text', 'a malformed payload never throws')
  assert.equal(shared.resolvedBody({ ...item, payload: { rows: [null, 3, { prId: { a: 1 } }] } }, Date.now()).kind, 'text')
})

test('client: chip label, filter, stage, tier chip', () => {
  const { T, shared } = load()
  assert.equal(shared.typeLabel('pr-status'), 'PR status')
  assert.ok(shared.FILTER_TYPES.includes('pr-status'))
  assert.equal(shared.stageOf(card(loud())).counts, true)
  assert.equal(shared.stageOf(card(quiet())).counts, false, 'a quiet digest is not waiting on the user')
  assert.equal(shared.waitingCount([card(quiet()), card(loud())]), 1)
  assert.equal(T.waitingCount([card(quiet())]), 0)
})

test('client: the body shows one line per PR and a Reviewed button only, posted to /v1/reviewed', async () => {
  const posted = []
  const { T } = loadClient({ react: { createElement: el }, fetchImpl: async (url, init) => { posted.push([url, JSON.parse(init.body)]); return { ok: true, json: async () => ({ ok: true }) } } })
  T.state.snap = { snapshotId: 'e:1', open: [], resolved: [] }
  const tree = T.PrStatusBody({ item: card(loud()) })
  const all = textOf(tree)
  assert.match(all, /3 active PR polling sessions, 2 need you/)
  assert.match(all, /PR 6900 · blocked on user · last comment 3 h ago · question/)
  assert.match(all, /PR 7001 · poll failed · last comment 3 h ago · poll-failed/)
  assert.doesNotMatch(all, /undefined|\[object/)
  const buttons = findAll(tree, (n) => n.type === 'button')
  assert.deepEqual(buttons.map((b) => textOf(b)), ['Reviewed'])
  buttons[0].props.onClick()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(posted.map((p) => [String(p[0]).slice(String(p[0]).indexOf('/v1')), p[1]]), [['/v1/reviewed', { id: 'ps1' }]])
})

test('client source: the card body and chooser are wired', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /item\.type === "pr-status" \? PrStatusBody/)
  assert.match(source, /\.rq-chip\.pr-status\{/)
  assert.match(source, /"pr-merged", "todo", "paused", "pr-status", "dream"\]/)
})

test('phone source: the card has its own body, chip colour and the shared lines (it never falls back to the done card)', () => {
  const views = readFileSync(new URL('../lib/mobile/views.js', import.meta.url), 'utf8')
  assert.match(views, /item\.type === 'pr-status' \? PrStatusBody/)
  assert.match(views, /getCore\(\)\.prStatusLines\(/)
  assert.match(readFileSync(new URL('../lib/mobile/style.css', import.meta.url), 'utf8'), /\.chip\.pr-status \{/)
})

// ---- store / capture / hub: a card without a session is never closed as "session gone" ----
test('store.reconcile: an open pr-status card (no sessionId) survives an empty live set; other types are still reconciled', () => {
  const store = createStore()
  const ps = store.add({ type: 'pr-status', payload: loud() })
  const q = store.add({ type: 'question', sessionId: 'gone', payload: { questions: [] } })
  const d = store.add({ type: 'completed', sessionId: 'gone2', payload: {} })
  assert.equal(store.reconcile(new Set()), true)
  assert.equal(store.get(ps.id).status, 'open')
  assert.equal(store.get(q.id).status, 'resolved')
  assert.equal(store.get(d.id).resolution.kind, 'session-ended')
  const only = createStore()
  const lone = only.add({ type: 'pr-status', payload: loud() })
  assert.equal(only.reconcile(new Set()), false, 'nothing changed')
  assert.equal(only.get(lone.id).status, 'open')
})

test('cancelStalePending (restart) leaves an open pr-status card alone', () => {
  const store = createStore()
  const ps = store.add({ type: 'pr-status', payload: loud() })
  const perm = store.add({ type: 'permission', sessionId: 's', payload: {} })
  assert.equal(cancelStalePending(store), 1)
  assert.equal(store.get(ps.id).status, 'open', 'its digest is rebuilt from outside, not from a request that died')
  assert.equal(store.get(perm.id).resolution.by, 'restart')
})

test('hub: pr-status is an adoptable type like the other work that outlives its process', () => {
  const source = readFileSync(new URL('../hub/instances.js', import.meta.url), 'utf8')
  assert.match(source, /const ADOPTABLE = new Set\(\[[^\]]*'pr-status'/)
  assert.equal(typeof createInstances, 'function')
})
