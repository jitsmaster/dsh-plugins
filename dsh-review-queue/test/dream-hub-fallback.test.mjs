import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHubQueue } from '../agent/hub-queue.js'

// An older hub does not know 'dream-decide' (404 unknown-action) and an unreachable hub answers hub-unreachable: a dream card of THIS app is then decided locally.
function make(hubAnswer, localAnswer = (id, d) => ({ ok: true, from: 'local', id, d })) {
  const local = { supports: {}, onChange: () => () => {}, decideDream: (id, d) => { local.calls.push([id, d]); return localAnswer(id, d) }, calls: [] }
  const client = { state: 'connected', mirror: { ready: true, snapshot: () => ({ snapshotId: 'e:1', open: [], resolved: [] }), onChange: () => () => {} }, onState: () => () => {}, call: async () => hubAnswer }
  return { hub: createHubQueue({ local, client, controllerOf: () => ({}), now: () => 1 }), local }
}

test('an older hub that does not know dream-decide: the local service decides', async () => {
  const { hub, local } = make({ error: 'unknown-action' })
  assert.deepEqual(await hub.decideDream('x', 'apply'), { ok: true, from: 'local', id: 'x', d: 'apply' })
  assert.deepEqual(local.calls, [['x', 'apply']])
})

test('an unreachable hub: the local service decides', async () => {
  const { hub } = make({ ok: false, error: 'hub-unreachable' })
  assert.equal((await hub.decideDream('x', 'reject')).from, 'local')
})

test('the local answer is kept (not-waiting is told), but a card that is not this app\'s gives the hub\'s answer back', async () => {
  assert.deepEqual(await make({ ok: false, error: 'hub-unreachable' }, () => ({ ok: false, error: 'not-waiting' })).hub.decideDream('x', 'apply'), { ok: false, error: 'not-waiting' })
  assert.deepEqual(await make({ error: 'unknown-action' }, () => ({ ok: false, error: 'not-open' })).hub.decideDream('x', 'apply'), { error: 'unknown-action' })
  assert.deepEqual(await make({ ok: false, error: 'hub-unreachable' }, () => ({ ok: false, error: 'not-dream' })).hub.decideDream('x', 'apply'), { ok: false, error: 'hub-unreachable' })
})

test('a refusal of the hub that knows the action is final: the local service is not tried', async () => {
  for (const answer of [{ ok: false, error: 'owner-away' }, { ok: false, error: 'not-waiting' }, { ok: false, error: 'not-open' }, { ok: true }]) {
    const { hub, local } = make(answer)
    assert.deepEqual(await hub.decideDream('x', 'apply'), answer)
    assert.deepEqual(local.calls, [])
  }
})
