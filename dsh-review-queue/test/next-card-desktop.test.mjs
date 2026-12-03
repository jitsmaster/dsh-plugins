// After the user processes a card, the overlay opens the highest-priority remaining card (lowest tier number), not the neighbour.
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, el, okJson } from './client-todo-helpers.mjs'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const tier = (n) => ({ severity: 'low', urgency: 'free', tier: n, at: 1 })
const card = (id, t, over = {}) => ({ id, type: 'question', status: 'open', sessionId: 's-' + id, createdAt: 1, ...(t === undefined ? {} : { tier: tier(t) }), ...over })

function setup(open) {
  const posts = []
  const fetchImpl = async (url, init) => { posts.push([String(url), init && init.body ? JSON.parse(init.body) : undefined]); return okJson({ ok: true }) }
  const { T } = loadClient({ fetchImpl, react: { createElement: el }, globals: { AbortController, AbortSignal } })
  T.applySnapshot({ snapshotId: 'e:1', open, resolved: [] })
  return { T, posts }
}

test('nextByPriority picks the lowest tier number, never the acted card', () => {
  const { T } = setup([])
  const items = [card('a', 2), card('b', 3), card('c', 0), card('d', 1)]
  assert.equal(T.nextByPriority(items, 'a'), 'c')
  assert.equal(T.nextByPriority(items, 'c'), 'd')
})

test('nextByPriority: ties go to the card earlier in the list; a card without a tier ranks last', () => {
  const { T } = setup([])
  assert.equal(T.nextByPriority([card('a', 1), card('b', 2), card('c', 2), card('x', undefined)], 'a'), 'b')
  assert.equal(T.nextByPriority([card('a', 1), card('x', undefined), card('b', 4)], 'a'), 'b')
  assert.equal(T.nextByPriority([card('a', 1), card('x', undefined), card('y', undefined)], 'a'), 'x')
})

test('nextByPriority: nothing else open, an empty list or a missing list gives undefined', () => {
  const { T } = setup([])
  assert.equal(T.nextByPriority([card('a', 1)], 'a'), undefined)
  assert.equal(T.nextByPriority([], 'a'), undefined)
  assert.equal(T.nextByPriority(undefined, 'a'), undefined)
})

test('act(advance) selects the highest-priority remaining card, not the neighbour', async () => {
  const { T, posts } = setup([card('q1', 2), card('q2', 3), card('q3', 0)])
  T.set({ selected: 'q1' })
  assert.equal(await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true }), true)
  assert.equal(posts.length, 1)
  assert.equal(T.state.selected, 'q3')
})

test('act(advance) follows priority even when the queue order is oldest first', async () => {
  const { T } = setup([card('q1', 1, { createdAt: 1 }), card('q2', 4, { createdAt: 2 }), card('q3', 1, { createdAt: 3 }), card('q4', 0, { createdAt: 4 })])
  T.applySnapshot({ snapshotId: 'e:2', queueOrder: 'oldest', open: [card('q1', 1, { createdAt: 1 }), card('q2', 4, { createdAt: 2 }), card('q3', 1, { createdAt: 3 }), card('q4', 0, { createdAt: 4 })], resolved: [] })
  T.set({ selected: 'q1' })
  await T.act('/v1/approve', { id: 'q1' }, 'q1', { advance: true })
  assert.equal(T.state.selected, 'q4')
})

test('act(advance) on the last open card leaves nothing selected; a failed post or a non-advancing action keeps the selection', async () => {
  const { T } = setup([card('q1', 1)])
  T.set({ selected: 'q1' })
  await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true })
  assert.equal(T.state.selected, null)
  const w = setup([card('q1', 2), card('q2', 0)])
  w.T.set({ selected: 'q1' })
  await w.T.act('/v1/read', { id: 'q1' }, 'q1')
  assert.equal(w.T.state.selected, 'q1')
})

test('act(advance) on a card other than the selected one does not move the selection', async () => {
  const { T } = setup([card('q1', 2), card('q2', 3), card('q3', 0)])
  T.set({ selected: 'q2' })
  await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true })
  assert.equal(T.state.selected, 'q2')
})

test('nextByPriority skips excluded ids (the siblings an "Approve all" resolves too)', () => {
  const { T } = setup([])
  const items = [card('a', 2), card('s1', 0), card('s2', 0), card('b', 3)]
  assert.equal(T.nextByPriority(items, 'a'), 's1')
  assert.equal(T.nextByPriority(items, 'a', ['s1', 's2']), 'b')
  assert.equal(T.nextByPriority(items, 'a', new Set(['s1', 's2'])), 'b')
  assert.equal(T.nextByPriority([card('a', 1), card('s1', 0)], 'a', ['s1']), undefined)
})

const perm = (id, t, cmd = 'npm test', over = {}) => ({ id, type: 'permission', status: 'open', sessionId: 'sess', createdAt: 1, tier: tier(t), payload: { toolName: 'Bash', detail: cmd, summary: cmd }, ...over })

test('similarIds lists the open permissions identical to the item, and none for a risky or non-permission item', () => {
  const { T } = setup([])
  const open = [perm('p1', 1), perm('p2', 0), perm('p3', 0, 'other cmd'), card('q', 0)]
  const ids = (v) => [...v].sort() // client.js runs in a vm realm: copy into this realm before deepEqual
  assert.deepEqual(ids(T.similarIds(open, open[0])), ['p1', 'p2'])
  assert.deepEqual(ids(T.similarIds(open, open[3])), [])
  const risky = perm('r1', 0, 'rm', { risks: [{ code: 'x', label: 'x' }] })
  assert.deepEqual(ids(T.similarIds([risky], risky)), [])
})

test('act(advance, exclude) never opens a sibling that the same action resolved', async () => {
  const { T } = setup([perm('p1', 1), perm('p2', 0), card('q', 2)])
  T.set({ selected: 'p1' })
  await T.act('/v1/approve-similar', { id: 'p1' }, 'p1', { advance: true, exclude: ['p2'] })
  assert.equal(T.state.selected, 'q')
})

test('act(advance) picks the next card after the post, so a higher-priority card that arrived meanwhile wins', async () => {
  let T
  const posts = []
  const fetchImpl = async (url, init) => {
    posts.push(String(url))
    T.applySnapshot({ snapshotId: 'e:2', open: [card('q1', 2), card('q2', 3), card('urgent', 0)], resolved: [] })
    return okJson({ ok: true })
  }
  ;({ T } = loadClient({ fetchImpl, react: { createElement: el }, globals: { AbortController, AbortSignal } }))
  T.applySnapshot({ snapshotId: 'e:1', open: [card('q1', 2), card('q2', 3)], resolved: [] })
  T.set({ selected: 'q1' })
  await T.act('/v1/reviewed', { id: 'q1' }, 'q1', { advance: true })
  assert.equal(T.state.selected, 'urgent')
})

test('sessionIds lists the other open cards of the same session (what archive-session resolves too)', () => {
  const { T } = setup([])
  const open = [card('a', 2, { sessionId: 'S' }), card('b', 0, { sessionId: 'S' }), card('c', 1, { sessionId: 'T' }), card('d', 0, { sessionId: undefined })]
  const ids = (v) => [...v].sort() // client.js runs in a vm realm: copy into this realm before deepEqual
  assert.deepEqual(ids(T.sessionIds(open, open[0])), ['b'])
  assert.deepEqual(ids(T.sessionIds(open, open[2])), [])
  assert.deepEqual(ids(T.sessionIds(open, open[3])), [])
  assert.deepEqual(ids(T.sessionIds(undefined, open[0])), [])
})

test('act(advance, exclude) after archiving a session never opens a card of that session', async () => {
  const { T } = setup([card('a', 2, { sessionId: 'S' }), card('b', 0, { sessionId: 'S' }), card('c', 1, { sessionId: 'T' })])
  T.set({ selected: 'a' })
  await T.act('/v1/archive-session', { id: 'a' }, 'a', { advance: true, exclude: ['b'] })
  assert.equal(T.state.selected, 'c')
})

test('the desktop archive-session and follow-handoff buttons pass the session siblings as exclude', () => {
  const src = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')
  for (const path of ['/v1/archive-session', '/v1/follow-handoff']) {
    const lines = src.split('\n').filter((l) => l.includes('"' + path + '"') && l.includes('advance: true'))
    assert.ok(lines.length > 0, path + ' call site exists')
    for (const l of lines) assert.match(l, /exclude: sessionIds\(/, path + ' excludes the session siblings')
  }
})

test('nextByPriority: a tie goes to the earlier card when the queue order is oldest first', () => {
  const { T } = setup([])
  T.applySnapshot({ snapshotId: 'e:3', queueOrder: 'oldest', open: [card('q1', 1, { createdAt: 1 }), card('q2', 2, { createdAt: 2 }), card('q3', 2, { createdAt: 3 })], resolved: [] })
  T.set({ selected: 'q1' })
  assert.equal(T.nextByPriority(T.visibleOpen(), 'q1'), 'q2')
})

test('overlayKey ignores a held key (e.repeat): one press resolves one card, the auto-selected next card is not hit by the repeat', async () => {
  const { T, posts } = setup([card('q1', 0, { type: 'completed' }), card('q2', 1, { type: 'completed' })])
  T.set({ selected: 'q1' })
  T.overlayKey({ key: 'e', repeat: true, target: {}, preventDefault() {} })
  assert.equal(posts.length, 0)
  T.overlayKey({ key: 'e', target: {}, preventDefault() {} })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(posts.length, 1)
})

test('sessionIds only lists the card types archiving a session actually closes (a pr-status, paused or held card of the session stays open)', () => {
  const { T } = setup([])
  const open = [card('a', 2, { sessionId: 'S', type: 'completed' }), card('b', 0, { sessionId: 'S', type: 'question' }), card('c', 0, { sessionId: 'S', type: 'permission' }), card('d', 0, { sessionId: 'S', type: 'pr-merged' }), card('e', 0, { sessionId: 'S', type: 'archive' }), card('f', 0, { sessionId: 'S', type: 'pr-status' }), card('g', 0, { sessionId: 'S', type: 'paused' }), card('h', 0, { sessionId: 'S', type: 'onhold' })]
  const ids = (v) => [...v].sort()
  assert.deepEqual(ids(T.sessionIds(open, open[0])), ['b', 'c', 'd', 'e'])
})

test('nextByPriority: a tier outside 0..4 ranks last, like a card without a tier (tierChip shows none for it)', () => {
  const { T } = setup([])
  assert.equal(T.nextByPriority([card('a', 1), card('bad', -1), card('ok', 3)], 'a'), 'ok')
  assert.equal(T.nextByPriority([card('a', 1), card('bad', 9), card('x', undefined)], 'a'), 'bad') // both rank last: the earlier one wins
})

test('overlayKey: a held j / k still moves, a held r or Shift+A does nothing', async () => {
  const { T, posts } = setup([card('q1', 0, { type: 'permission' }), card('q2', 1, { type: 'permission' })])
  T.set({ selected: 'q1' })
  T.overlayKey({ key: 'j', repeat: true, target: {}, preventDefault() {} })
  assert.equal(T.state.selected, 'q2')
  T.set({ selected: 'q1' })
  T.overlayKey({ key: 'r', repeat: true, target: {}, preventDefault() {} })
  T.overlayKey({ key: 'A', shiftKey: true, repeat: true, target: {}, preventDefault() {} })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(posts.length, 0)
})
