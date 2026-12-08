// "Dismiss" of a card whose app is gone: the user must always be able to clear it (an error on it never blocks the card). The hub settles it itself
// (resolved as dismissed); a card of an app that still runs (online or only away) is refused, so a live app's work is never thrown away.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AWAY_MS, GRACE_MS } from '../hub/instances.js'
import { ACTION_KINDS } from '../hub/routing.js'
import { postJson } from './hub-helpers.mjs'
import { P, agentOf, startHub, sync } from './hub-agent-helpers.mjs'

const act = (port, kind, body) => postJson(port, P + '/v1/' + kind, body)

async function goneOwnerHub(t) {
  const ctx = await startHub(t)
  const a = agentOf(ctx.port)
  await a.register({ sync: sync() })
  await a.send(a.add(1), a.add(2, { type: 'todo', text: 'fix it', state: 'starting' }), a.add(3))
  ctx.clock.advance(AWAY_MS + GRACE_MS + 1000)
  ctx.hub.instances.tick()
  assert.equal(ctx.hub.instances.get(a.id).state, 'gone')
  return { ...ctx, a }
}

test('discard is a known action of the hub', () => {
  assert.ok(ACTION_KINDS.includes('discard'))
})

test('Dismiss of cards of a gone app is settled by the hub whatever their type and state, with no app online', async (t) => {
  const { hub, port, a } = await goneOwnerHub(t)
  for (const n of [1, 2]) {
    const res = await act(port, 'discard', { id: a.itemId(n) })
    assert.deepEqual([res.status, res.json], [200, { ok: true }], 'item ' + n)
    const item = hub.store.get(a.itemId(n))
    assert.equal(item.status, 'resolved')
    assert.deepEqual([item.resolution.kind, item.resolution.by], ['dismissed', 'card'])
  }
  assert.equal(hub.store.get(a.itemId(3)).status, 'open', 'only the named card')
})

test('a second Dismiss is not-open and an unknown id is not-found', async (t) => {
  const { port, a } = await goneOwnerHub(t)
  await act(port, 'discard', { id: a.itemId(1) })
  assert.deepEqual((await act(port, 'discard', { id: a.itemId(1) })).json, { ok: false, error: 'not-open' })
  assert.deepEqual((await act(port, 'discard', { id: 'nope' })).json, { ok: false, error: 'not-found' })
})

test('discard is desktop-only in the router itself, not only in the HTTP layer: the device role is refused and the card stays open', async (t) => {
  const { hub, a } = await goneOwnerHub(t)
  assert.deepEqual(await hub.act('discard', { id: a.itemId(1) }, { role: 'device' }), { ok: false, error: 'desktop-only' })
  assert.equal(hub.store.get(a.itemId(1)).status, 'open')
  assert.deepEqual(await hub.act('discard', { id: a.itemId(1) }, { role: 'desktop' }), { ok: true })
})

test('a card of an app that is online or only away is not dismissed this way: owner-running', async (t) => {
  const ctx = await startHub(t)
  const a = agentOf(ctx.port)
  await a.register({ sync: sync() })
  await a.send(a.add(1))
  assert.deepEqual((await act(ctx.port, 'discard', { id: a.itemId(1) })).json, { ok: false, error: 'owner-running' })
  ctx.clock.advance(AWAY_MS + 1000)
  ctx.hub.instances.tick()
  assert.equal(ctx.hub.instances.get(a.id).state, 'away')
  assert.deepEqual((await act(ctx.port, 'discard', { id: a.itemId(1) })).json, { ok: false, error: 'owner-running' })
  assert.equal(ctx.hub.store.get(a.itemId(1)).status, 'open')
})
