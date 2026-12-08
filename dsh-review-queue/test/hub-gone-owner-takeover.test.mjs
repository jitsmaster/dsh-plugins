// A done / merged-PR / archive card whose app is gone (DSH was restarted: its instance key changed, and the new app did not report the session yet):
// reply / archive / hold used to answer 409 owner-offline ("That app is not running") on every retry although another app is online. Like a paused card,
// the coordinator now takes such a card (handed a copy first), runs the action and keeps it on success. With no app online the refusal names the app.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AWAY_MS, GRACE_MS } from '../hub/instances.js'
import { postJson } from './hub-helpers.mjs'
import { P, agentOf, startHub, sync } from './hub-agent-helpers.mjs'

const act = (port, kind, body) => postJson(port, P + '/v1/' + kind, body)

async function goneOwnerHub(t, { withB = true } = {}) {
  const ctx = await startHub(t)
  const a = agentOf(ctx.port)
  await a.register({ sync: sync() })
  await a.send(a.add(1), a.add(2, { type: 'pr-merged' }), a.add(3, { type: 'question', sessionId: 'sq', payload: { questions: [] } }))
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

test('reply to a done card of a gone app goes to the online app: handed the item first, then asked, and it becomes the owner', async (t) => {
  const { hub, port, a, b } = await goneOwnerHub(t)
  const pending = act(port, 'reply', { id: a.itemId(1), text: 'go on' })
  const cmds = (await b.poll(0, 3000)).json.commands
  assert.deepEqual(cmds.map((c) => c.kind), ['apply', 'reply'])
  assert.deepEqual([cmds[0].args.change.op, cmds[0].args.change.item.id], ['adopt', a.itemId(1)])
  await b.result(cmds[1].cid, { ok: true })
  assert.deepEqual([(await pending).status, (await pending).json], [200, { ok: true }])
  assert.equal(hub.store.get(a.itemId(1)).owner, b.id)
})

test('archive of a merged-PR card of a gone app works the same way', async (t) => {
  const { port, a, b } = await goneOwnerHub(t)
  const pending = act(port, 'archive', { id: a.itemId(2) })
  const cmd = (await b.poll(0, 3000)).json.commands.find((c) => c.kind === 'archive')
  assert.equal(cmd?.itemId, a.itemId(2))
  await b.result(cmd.cid, { ok: true })
  assert.equal((await pending).status, 200)
})

test('when the online app does not know the session the card says so (session-unavailable) and keeps its owner', async (t) => {
  const { hub, port, a, b } = await goneOwnerHub(t)
  const pending = act(port, 'reply', { id: a.itemId(1), text: 'x' })
  const cmd = (await b.poll(0, 3000)).json.commands.find((c) => c.kind === 'reply')
  await b.result(cmd.cid, { ok: false, error: 'no-session' })
  assert.deepEqual((await pending).json, { ok: false, error: 'session-unavailable' })
  assert.equal(hub.store.get(a.itemId(1)).owner, a.id)
})

test('with no app online the refusal is owner-offline, and the card still names the app that is gone (ownerLabel, ownerState)', async (t) => {
  const { hub, port, a } = await goneOwnerHub(t, { withB: false })
  const res = await act(port, 'reply', { id: a.itemId(1), text: 'x' })
  assert.deepEqual([res.status, res.json], [409, { ok: false, error: 'owner-offline' }])
  const card = hub.snapshot().open.find((i) => i.id === a.itemId(1))
  assert.deepEqual([card.ownerLabel, card.ownerState], ['DSH :1', 'gone'])
})

test('an owner that is only away still answers owner-away', async (t) => {
  const ctx = await startHub(t)
  const a = agentOf(ctx.port)
  await a.register({ sync: sync() })
  await a.send(a.add(1))
  const b = agentOf(ctx.port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  await b.register({ sync: sync() })
  ctx.clock.advance(AWAY_MS + 1000)
  ctx.hub.instances.tick()
  await b.post('sync', { sync: sync() })
  assert.deepEqual((await act(ctx.port, 'reply', { id: a.itemId(1), text: 'x' })).json, { ok: false, error: 'owner-away' })
})

test('a question of a gone app is not taken over by reply (its request died): still owner-offline', async (t) => {
  const { port, a } = await goneOwnerHub(t)
  const res = await act(port, 'answer', { id: a.itemId(3), answers: [] })
  assert.equal(res.json.error, 'owner-offline')
})
