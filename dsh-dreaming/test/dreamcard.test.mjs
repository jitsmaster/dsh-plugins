import test from 'node:test'
import assert from 'node:assert/strict'
import { askDreamCard, dreamSummary, supportsDreamCard } from '../dreamcard.js'

const changes = (n) => Array.from({ length: n }, (_, i) => ({ op: 'add', file: `f${i}.md`, title: `T${i}` }))
const proposal = (n = 1, sessions = ['a']) => ({ changes: changes(n), sessions })
const queue = (over = {}) => ({
  supports: { dream: true },
  offerDream: async () => ({ ok: true, id: 'card1' }),
  dreamDecision: async () => 'apply',
  ...over,
})

test('dreamSummary uses singular for one change and one session', () => {
  assert.equal(dreamSummary(proposal(1, ['a'])), '1 memory change proposed from 1 session. Nothing is applied until you press Apply.')
})

test('dreamSummary uses plural for several changes and sessions', () => {
  assert.equal(dreamSummary(proposal(3, ['a', 'b'])), '3 memory changes proposed from 2 sessions. Nothing is applied until you press Apply.')
})

test('dreamSummary leaves the session part out when there are no sessions or the list is missing', () => {
  assert.equal(dreamSummary(proposal(2, [])), '2 memory changes proposed. Nothing is applied until you press Apply.')
  assert.equal(dreamSummary({ changes: changes(1) }), '1 memory change proposed. Nothing is applied until you press Apply.')
})

test('dreamSummary is capped at 300 characters', () => {
  const s = dreamSummary({ changes: changes(1), sessions: Array.from({ length: 10 ** 6 }, () => 'x') })
  assert.ok(s.length <= 300)
  const big = dreamSummary({ changes: { length: 10 ** 300 }, sessions: ['a'] })
  assert.ok(big.length <= 300)
})

test('supportsDreamCard needs supports.dream === true and both functions', () => {
  assert.equal(supportsDreamCard(queue()), true)
  for (const flag of ['yes', 1, {}, [], 'true', false, undefined]) assert.equal(supportsDreamCard(queue({ supports: { dream: flag } })), false, String(flag))
  assert.equal(supportsDreamCard(queue({ offerDream: undefined })), false)
  assert.equal(supportsDreamCard(queue({ dreamDecision: undefined })), false)
  assert.equal(supportsDreamCard(queue({ offerDream: 'x' })), false)
  assert.equal(supportsDreamCard(queue({ supports: undefined })), false)
  assert.equal(supportsDreamCard(undefined), false)
  assert.equal(supportsDreamCard(null), false)
})

test('askDreamCard returns apply and reject as the queue decided, and hands over summary, report path and change list', async () => {
  const offered = []
  const waited = []
  const ac = new AbortController()
  const q = queue({
    offerDream: async (info) => { offered.push(info); return { ok: true, id: 'card9' } },
    dreamDecision: async (id, opts) => { waited.push({ id, opts }); return 'reject' },
  })
  assert.equal(await askDreamCard({ queue: q, proposal: proposal(2), reportPath: 'R.md', signal: ac.signal }), 'reject')
  assert.equal(offered[0].reportPath, 'R.md')
  assert.deepEqual(offered[0].changes, [{ op: 'add', file: 'f0.md', title: 'T0' }, { op: 'add', file: 'f1.md', title: 'T1' }])
  assert.deepEqual(waited, [{ id: 'card9', opts: { signal: ac.signal } }])
  assert.equal(await askDreamCard({ queue: queue(), proposal: proposal() }), 'apply')
})

test('askDreamCard without a signal passes empty options', async () => {
  let seen
  await askDreamCard({ queue: queue({ dreamDecision: async (id, opts) => { seen = opts; return 'apply' } }), proposal: proposal() })
  assert.deepEqual(seen, {})
})

test('askDreamCard maps any other decision, and a rejecting dreamDecision, to gone', async () => {
  for (const decision of ['gone', 'cancelled', 'timeout', undefined, null, 42, {}, 'APPLY']) {
    assert.equal(await askDreamCard({ queue: queue({ dreamDecision: async () => decision }), proposal: proposal() }), 'gone', String(decision))
  }
  assert.equal(await askDreamCard({ queue: queue({ dreamDecision: async () => { throw new Error('boom') } }), proposal: proposal() }), 'gone')
  assert.equal(await askDreamCard({ queue: queue({ dreamDecision: () => Promise.reject(new Error('boom')) }), proposal: proposal() }), 'gone')
})

test('askDreamCard says unavailable when the card could not be shown', async () => {
  assert.equal(await askDreamCard({ queue: queue({ offerDream: () => { throw new Error('boom') } }), proposal: proposal() }), 'unavailable')
  assert.equal(await askDreamCard({ queue: queue({ offerDream: async () => { throw new Error('boom') } }), proposal: proposal() }), 'unavailable')
  assert.equal(await askDreamCard({ queue: queue({ offerDream: async () => ({ ok: false, error: 'bad-input' }) }), proposal: proposal() }), 'unavailable')
  assert.equal(await askDreamCard({ queue: queue({ offerDream: async () => ({ ok: true }) }), proposal: proposal() }), 'unavailable')
  assert.equal(await askDreamCard({ queue: queue({ offerDream: async () => undefined }), proposal: proposal() }), 'unavailable')
  assert.equal(await askDreamCard({ queue: queue({ supports: { dream: 'yes' } }), proposal: proposal() }), 'unavailable')
  assert.equal(await askDreamCard({ queue: undefined, proposal: proposal() }), 'unavailable')
})
