// A todo card whose app is gone (DSH was restarted, so its instance key changed): Cancel used to answer 409 owner-offline
// ("That app is not running, so this cannot be sent.") on every retry, so the card could never be cleared. The hub now settles the
// cancel itself (the todo is resolved as cancelled), with or without another app online.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AWAY_MS, GRACE_MS } from '../hub/instances.js'
import { postJson } from './hub-helpers.mjs'
import { P, agentOf, startHub, sync } from './hub-agent-helpers.mjs'

const act = (port, kind, body) => postJson(port, P + '/v1/' + kind, body)
const todo = (a, n, over = {}) => a.add(n, { type: 'todo', text: 'fix it', state: 'awaiting-confirm', ...over })

async function goneOwnerHub(t, { withB = true } = {}) {
  const ctx = await startHub(t)
  const a = agentOf(ctx.port)
  await a.register({ sync: sync() })
  await a.send(todo(a, 1), todo(a, 2, { state: 'failed' }), todo(a, 3, { state: 'starting' }), a.add(4, { sessionId: 'sd' }))
  ctx.clock.advance(AWAY_MS + GRACE_MS + 1000)
  ctx.hub.instances.tick()
  assert.equal(ctx.hub.instances.get(a.id).state, 'gone')
  let b
  if (withB) {
    b = agentOf(ctx.port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
    await b.register({ sync: sync() })
  }
  return { ...ctx, a, b }
}

test('Cancel of a todo whose app is gone is settled by the hub: resolved as cancelled, no app online', async (t) => {
  const { hub, port, a } = await goneOwnerHub(t, { withB: false })
  const res = await act(port, 'todo-cancel', { id: a.itemId(1) })
  assert.deepEqual([res.status, res.json], [200, { ok: true }])
  const item = hub.store.get(a.itemId(1))
  assert.equal(item.status, 'resolved')
  assert.deepEqual([item.resolution.kind, item.resolution.by], ['cancelled', 'card'])
  assert.equal(item.state, 'cancelled')
})

test('Cancel of a failed todo of a gone app works with another app online, and a second cancel is not-open', async (t) => {
  const { port, a } = await goneOwnerHub(t)
  assert.deepEqual((await act(port, 'todo-cancel', { id: a.itemId(2) })).json, { ok: true })
  assert.deepEqual((await act(port, 'todo-cancel', { id: a.itemId(2) })).json, { ok: false, error: 'not-open' })
})

test('Cancel of a todo that is already starting stays refused as not-confirmable', async (t) => {
  const { port, a } = await goneOwnerHub(t, { withB: false })
  assert.deepEqual((await act(port, 'todo-cancel', { id: a.itemId(3) })).json, { ok: false, error: 'not-confirmable' })
})

test('Cancel of an item that is not a todo is still owner-offline for a gone owner', async (t) => {
  const { port, a } = await goneOwnerHub(t, { withB: false })
  assert.deepEqual((await act(port, 'todo-cancel', { id: a.itemId(4) })).json, { ok: false, error: 'owner-offline' })
})

test('Cancel of a todo whose app is only away is not taken: owner-away', async (t) => {
  const ctx = await startHub(t)
  const a = agentOf(ctx.port)
  await a.register({ sync: sync() })
  await a.send(todo(a, 1))
  const b = agentOf(ctx.port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  await b.register({ sync: sync() })
  ctx.clock.advance(AWAY_MS + 1000)
  ctx.hub.instances.tick()
  assert.equal(ctx.hub.instances.get(a.id).state, 'away')
  await b.post('sync', { sync: sync() })
  assert.deepEqual((await act(ctx.port, 'todo-cancel', { id: a.itemId(1) })).json, { ok: false, error: 'owner-away' })
})
