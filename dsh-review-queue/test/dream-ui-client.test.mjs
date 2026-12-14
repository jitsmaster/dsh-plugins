// The desktop side of the /dream card (lib/client.js): not part of the "waiting on you" count, its own tab, empty state, the card header,
// the resolution words, the error text and the Apply / Reject buttons of DreamBody.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadClient, el, findAll, textOf, okJson } from './client-todo-helpers.mjs'

const react = { createElement: el, useEffect() {}, useState: (v) => [v, () => {}], useRef: () => ({ current: null }) }
const dream = (over = {}) => ({ id: 'd1', type: 'dream', status: 'open', position: 1, createdAt: 1, title: 'Dreaming', summary: 'x', payload: { summary: 'Read 3 sessions.', reportPath: 'C:\\r\\dream-1.md', changes: [{ op: 'add', file: 'a.md', title: 'A' }, { op: 'update', file: 'b.md', title: 'B' }] }, ...over })
const question = (over = {}) => ({ id: 'q1', type: 'question', status: 'open', position: 2, createdAt: 1, sessionId: 's1', title: 'Q', payload: { questions: [] }, ...over })
const snap = (over = {}) => ({ snapshotId: 'e:1', open: [], resolved: [], ...over })
function load({ fetchImpl } = {}) {
  const calls = []
  const f = fetchImpl ?? (async (url, init) => { calls.push([String(url).replace('/review-queue', ''), init && init.body ? JSON.parse(init.body) : undefined]); return okJson({ ok: true }) })
  const { T, mod } = loadClient({ fetchImpl: f, react, globals: { AbortController, AbortSignal } })
  T.state.snap = snap()
  return { T, mod, shared: mod.shared, calls }
}

test('a dream card is not part of the waiting count (header badge)', () => {
  const { T, shared } = load()
  const s = shared.stageOf(dream())
  assert.equal(s.stage, 'dream')
  assert.equal(s.counts, false)
  assert.equal(shared.waitingCount([dream()]), 0)
  assert.equal(T.waitingCount([dream()]), 0)
  assert.equal(T.waitingCount([dream(), question()]), 1, 'a real waiting item still counts next to it')
  assert.equal(shared.stageOf(dream({ status: 'resolved', resolution: { kind: 'dream-applied' } })).counts, false)
})

test('the header badge shows no waiting count for a lone dream card', () => {
  const { T } = load()
  T.state.snap = snap({ open: [dream()] })
  const head = findAll(T.Panel(), (x) => typeof x.type === 'function' && x.type.name === 'Head')[0]
  assert.ok(head, 'Head is rendered')
  assert.match(textOf(head.type(head.props)), /(^|\D)0 waiting/)
})

test('a lone dream card leaves the empty state and the tip as if nothing was open', () => {
  const { T } = load()
  T.state.snap = snap({ open: [dream()], tip: { text: 'A tip' } })
  const tree = T.Panel()
  const empty = findAll(tree, (n) => n.props?.className === 'rq-empty').map((n) => textOf(n))
  assert.ok(empty.includes('Nothing waiting on you.'), JSON.stringify(empty))
  assert.ok(!empty.includes('Nothing matches this filter.'))
  assert.equal(findAll(tree, (n) => typeof n.type === 'function' && n.type.name === 'TipCard').length > 0, true, 'the tip card stays')
  // a real waiting item that the filter hides still says "matches"
  T.state.snap = snap({ open: [dream(), question()], tip: { text: 'A tip' } })
  T.state.filter = { ...T.state.filter, query: 'zzz-no-match' }
  const empty2 = findAll(T.Panel(), (n) => n.props?.className === 'rq-empty').map((n) => textOf(n))
  assert.ok(empty2.includes('Nothing matches this filter.'), JSON.stringify(empty2))
})

test('the Dreaming tab lists the open dream cards', () => {
  const { T, shared } = load()
  assert.deepEqual(shared.filterItems([dream(), question()], { type: 'dream' }).map((i) => i.id), ['d1'])
  assert.deepEqual(shared.filterItems([dream(), question()], { type: 'all' }).map((i) => i.id), ['q1'])
  assert.equal(T.typeLabel('dream'), 'Dreaming')
})

test('Open session and Git view need a session: a sessionless dream card has neither', () => {
  const { T } = load()
  T.setHostOpen(() => {})
  T.setHostSidebar(() => {})
  T.state.snap = snap({ open: [dream(), question()] })
  const links = (item) => findAll(T.Card({ item, forceFull: true }), (n) => n.type === 'button' && /Open session|Git view/.test(textOf(n))).map((n) => textOf(n))
  assert.deepEqual(links(dream()), [])
  assert.deepEqual(links(question()), ['Open session ↗', 'Git view'])
})

test('resolutionText says what happened to a dream card', () => {
  const { shared } = load()
  assert.equal(shared.resolutionText({ type: 'dream', resolution: { kind: 'dream-applied', by: 'card' } }), 'Memory changes applied')
  assert.equal(shared.resolutionText({ type: 'dream', resolution: { kind: 'dream-rejected', by: 'card' } }), 'Memory changes rejected')
})

test('the card heading counts the proposed changes instead of repeating the Dreaming chip', () => {
  const { T, shared } = load()
  const two = dream()
  const one = dream({ payload: { summary: 's', changes: [{ op: 'add', file: 'a.md', title: 'A' }] } })
  assert.equal(shared.cardTitle(two), '2 memory changes proposed')
  assert.equal(T.cardTitle(one), '1 memory change proposed')
  assert.equal(shared.cardTitle(dream({ payload: {} })), 'Memory changes proposed')
  assert.equal(shared.typeLabel('dream'), 'Dreaming', 'the chip keeps its label')
  const head = findAll(T.Card({ item: two, forceFull: true }), (n) => n.props?.className === 'rq-title').map((n) => textOf(n))
  assert.deepEqual(head, ['2 memory changes proposed'])
})

test('a 500 character path wraps: the sub line breaks anywhere', () => {
  const { T } = load()
  assert.match(T.CSS, /\.rq-sub\{[^}]*overflow-wrap:anywhere/)
})

test('"not-waiting" from /v1/dream-decide reads as words', () => {
  const { T } = load()
  assert.equal(T.errorText(409, { error: 'not-waiting' }), 'That dream is no longer waiting. Run /dream again.')
})

test('DreamBody: Apply and Reject post the decision; both are disabled while busy', async () => {
  const { T, calls } = load()
  T.state.snap = snap({ open: [dream()] })
  const buttons = () => findAll(T.DreamBody({ item: dream() }), (n) => n.type === 'button')
  const [apply, reject] = buttons()
  assert.deepEqual(buttons().map((b) => !!b.props.disabled), [false, false])
  assert.equal(textOf(apply), 'Apply')
  assert.equal(textOf(reject), 'Reject')
  apply.props.onClick()
  await new Promise((r) => setImmediate(r))
  reject.props.onClick()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(calls, [['/v1/dream-decide', { id: 'd1', decision: 'apply' }], ['/v1/dream-decide', { id: 'd1', decision: 'reject' }]])
  T.set({ busy: { d1: true } })
  assert.deepEqual(buttons().map((b) => !!b.props.disabled), [true, true])
  T.set({ busy: { d1: false } })
  assert.deepEqual(buttons().map((b) => !!b.props.disabled), [false, false])
})

test('DreamBody shows the error of a refused decision on the card', async () => {
  const { T } = load({ fetchImpl: async () => okJson({ ok: false, error: 'not-waiting' }, 409) })
  T.state.snap = snap({ open: [dream()] })
  const apply = findAll(T.DreamBody({ item: dream() }), (n) => n.type === 'button')[0]
  apply.props.onClick()
  await new Promise((r) => setImmediate(r))
  const err = findAll(T.Card({ item: dream(), forceFull: true }), (n) => n.props?.className === 'rq-err').map((n) => textOf(n))
  assert.match(err[0], /That dream is no longer waiting\. Run \/dream again\./)
})

test('isWaitingListItem: dream and held items are never in the Waiting list (shared with the phone)', () => {
  const { shared } = load()
  assert.equal(shared.isWaitingListItem(dream()), false)
  assert.equal(shared.isWaitingListItem({ type: 'onhold' }), false)
  assert.equal(shared.isWaitingListItem(question()), true)
})