// A card whose app is gone (restarted or closed): the card says so, has a Dismiss that always works, the error words name the problem
// (nothing is masked), and an error line on a card can be closed by the user instead of staying until another send succeeds.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadClient, el, findAll, textOf, okJson } from './client-todo-helpers.mjs'

function render({ answer = () => okJson({ ok: true }) } = {}) {
  const calls = []
  const c = loadClient({
    react: { createElement: el, useEffect() {}, useState: () => [0, () => {}] },
    fetchImpl: async (url, opts) => { calls.push([url, opts?.body ? JSON.parse(opts.body) : undefined]); return answer(url) },
  })
  return { ...c, calls }
}
const done = (over = {}) => ({ id: 'c1', type: 'completed', status: 'open', position: 1, createdAt: 1, sessionId: 's1', summary: 'Did it', payload: { reply: 'r' }, owner: 'aaaa1111', ownerLabel: 'DSH :1', ownerState: 'gone', ...over })
const button = (tree, label) => findAll(tree, (n) => n.type === 'button').find((b) => textOf(b) === label)

test('a card of a gone app says which app and has a Dismiss button that posts /v1/discard', async () => {
  const { T, calls } = render()
  const card = T.Card({ item: done(), forceFull: true })
  const note = findAll(card, (n) => n.props?.['data-owner-gone'] === 'c1')[0]
  assert.ok(note, 'the card has the gone-app note')
  assert.match(textOf(note), /DSH :1/)
  assert.match(textOf(note), /not running/i)
  await button(card, 'Dismiss').props.onClick()
  assert.deepEqual(calls, [['/review-queue/v1/discard', { id: 'c1' }]])
})

test('a done card of a gone app does not claim it cannot be answered: another app takes it over, and the note says so', () => {
  const { T } = render()
  const note = findAll(T.Card({ item: done(), forceFull: true }), (n) => n.props?.['data-owner-gone'] === 'c1')[0]
  assert.doesNotMatch(textOf(note), /cannot be answered/i)
  assert.match(textOf(note), /another app/i)
})

test('a question of a gone app (its request died) says it cannot be answered and offers Dismiss', () => {
  const { T } = render()
  const card = T.Card({ item: done({ type: 'question', payload: { questions: [] } }), forceFull: true })
  const note = findAll(card, (n) => n.props?.['data-owner-gone'] === 'c1')[0]
  assert.match(textOf(note), /cannot be answered/i)
  assert.ok(button(card, 'Dismiss'))
})

test('the gone-app note is worded per card type: paused and on-hold are taken over, a todo is cancelled or dismissed', () => {
  const { T } = render()
  const note = (over) => textOf(findAll(T.Card({ item: done(over), forceFull: true }), (n) => n.props?.['data-owner-gone'] === 'c1')[0])
  for (const type of ['paused', 'onhold']) {
    assert.match(note({ type }), /another app/i, type)
    assert.doesNotMatch(note({ type }), /cannot be answered/i, type)
  }
  assert.match(note({ type: 'todo', state: 'awaiting-confirm' }), /Cancel/)
  assert.doesNotMatch(note({ type: 'todo', state: 'awaiting-confirm' }), /another app/i)
  assert.match(note({ type: 'permission' }), /cannot be answered/i)
})

test('a todo of a gone app mentions Cancel only while Cancel is shown (awaiting-confirm, failed); otherwise only Dismiss', () => {
  const { T } = render()
  const note = (state) => textOf(findAll(T.Card({ item: done({ type: 'todo', state, text: 'do it' }), forceFull: true }), (n) => n.props?.['data-owner-gone'] === 'c1')[0])
  for (const state of ['awaiting-confirm', 'failed']) assert.match(note(state), /Cancel/, state)
  for (const state of ['starting', 'started']) {
    assert.doesNotMatch(note(state), /Cancel/, state)
    assert.match(note(state), /Dismiss/, state)
  }
})

test('an on-hold card of a gone app has no extra Dismiss (Release is its way out) and its note does not point to Dismiss', () => {
  const { T } = render()
  const card = T.Card({ item: done({ type: 'onhold', payload: { reason: 'wait' } }), forceFull: true })
  assert.equal(findAll(card, (n) => n.type === 'button' && textOf(n) === 'Dismiss' && /Remove this card: its app is not running/.test(n.props?.title ?? '')).length, 0)
  const note = textOf(findAll(card, (n) => n.props?.['data-owner-gone'] === 'c1')[0])
  assert.doesNotMatch(note, /Dismiss/)
  assert.match(note, /Release/)
})

test('an ownerless card (no app ever owned it) has no gone-app note and no Dismiss: the coordinator can still act on it', () => {
  const { T } = render()
  const card = T.Card({ item: done({ owner: undefined, ownerLabel: undefined }), forceFull: true })
  assert.equal(findAll(card, (n) => n.props?.['data-owner-gone']).length, 0)
  assert.equal(button(card, 'Dismiss'), undefined)
})

test('a paused card of a gone app gets the note but not a second Dismiss (its own Dismiss keeps the paused-dismissed record)', () => {
  const { T } = render()
  const card = T.Card({ item: done({ type: 'paused', payload: {} }), forceFull: true })
  assert.equal(findAll(card, (n) => n.props?.['data-owner-gone'] === 'c1').length, 1)
  assert.equal(findAll(card, (n) => n.type === 'button' && textOf(n) === 'Dismiss' && /Remove this card: its app is not running/.test(n.props?.title ?? '')).length, 0)
})

test('a card whose app state is unknown (the hub is unreachable) has no gone-app note and no Dismiss', () => {
  const { T } = render()
  const card = T.Card({ item: done({ ownerState: 'unknown' }), forceFull: true })
  assert.equal(findAll(card, (n) => n.props?.['data-owner-gone']).length, 0)
  assert.equal(button(card, 'Dismiss'), undefined)
})

test('a card of a running app has no gone-app note and no Dismiss', () => {
  const { T } = render()
  const card = T.Card({ item: done({ ownerState: 'online' }), forceFull: true })
  assert.equal(findAll(card, (n) => n.props?.['data-owner-gone']).length, 0)
  assert.equal(button(card, 'Dismiss'), undefined)
})

test('the error words say what is wrong and what to do; nothing is the same text as another problem', () => {
  const { T } = render()
  const off = T.errorText(409, { ok: false, error: 'owner-offline' })
  assert.match(off, /not running/i)
  assert.doesNotMatch(off, /Dismiss/, 'the text also serves forms with no card; the Dismiss hint lives in the card note')
  assert.match(T.errorText(409, { ok: false, error: 'owner-running' }), /still running/i)
  assert.match(T.errorText(409, { ok: false, error: 'hub-unreachable' }), /hub/i)
  assert.notEqual(T.errorText(409, { ok: false, error: 'hub-unreachable' }), off)
  assert.match(T.errorText(502, { ok: false, error: 'bad-gateway' }), /hub/i)
  assert.match(T.errorText(503, { error: 'hub-unavailable' }), /hub/i)
})

test('an error line on a card has a close button that clears it, whatever failed', () => {
  const { T } = render()
  T.state.errors = { c1: 'That app is not running, so this cannot be sent.' }
  const card = T.Card({ item: done({ ownerState: 'online' }), forceFull: true })
  const err = findAll(card, (n) => /rq-err/.test(n.props?.className ?? ''))[0]
  assert.ok(err, 'the error shows')
  const close = findAll(err, (n) => n.type === 'button')[0]
  assert.ok(close, 'the error has a close button')
  close.props.onClick()
  assert.equal(T.state.errors.c1, undefined)
})
