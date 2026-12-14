import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createExecutor } from '../agent/executor.js'
import { AWAY_MS } from '../hub/instances.js'
import { postJson } from './hub-helpers.mjs'
import { P, agentOf, startHub, sync } from './hub-agent-helpers.mjs'

const dream = (over = {}) => ({ type: 'dream', sessionId: undefined, payload: { summary: 's', reportPath: 'r.md', changes: [] }, ...over })
const act = (port, kind, body) => postJson(port, P + '/v1/' + kind, body)

async function twoAgents(t, over = {}) {
  const ctx = await startHub(t, over)
  const a = agentOf(ctx.port)
  const b = agentOf(ctx.port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  await a.register({ sync: sync() })
  await b.register({ sync: sync() })
  return { ...ctx, a, b }
}
const nothingQueued = async (agent) => assert.deepEqual((await agent.poll(0, 0)).json.commands, [])

test('dream-decide for a card of A goes to A only, with the decision as its argument, and A\'s answer is the response (phone and desktop)', async (t) => {
  for (const role of ['device', 'desktop']) {
    const { port, a, b } = await twoAgents(t, { roleOf: () => role })
    await a.send(a.add(1, dream()))
    const pending = act(port, 'dream-decide', { id: a.itemId(1), decision: 'apply', via: 'desktop' })
    const cmd = (await a.poll(0, 3000)).json.commands[0]
    assert.deepEqual([cmd.kind, cmd.itemId, cmd.args], ['dream-decide', a.itemId(1), { decision: 'apply' }], role)
    await a.result(cmd.cid, { ok: false, error: 'not-waiting' })
    const res = await pending
    assert.deepEqual([res.status, res.json], [409, { ok: false, error: 'not-waiting' }], 'the owner\'s refusal passes through unchanged')
    await nothingQueued(b)
  }
})

test('dream-decide for a card whose owner is only away is refused owner-away, and for a gone owner not-open (its card ended): no other app takes it over', async (t) => {
  const { hub, clock, port, a, b } = await twoAgents(t)
  await a.send(a.add(1, dream()))
  clock.advance(AWAY_MS + 1000)
  hub.instances.tick()
  const away = await act(port, 'dream-decide', { id: a.itemId(1), decision: 'apply' })
  assert.deepEqual([away.status, away.json], [409, { ok: false, error: 'owner-away' }])
  hub.instances.bye(a.id)
  const gone = await act(port, 'dream-decide', { id: a.itemId(1), decision: 'apply' })
  assert.deepEqual([gone.status, gone.json], [409, { ok: false, error: 'not-open' }])
  await nothingQueued(b)
})

test('the executor runs dream-decide as queue.decideDream(itemId, decision) and answers with its result', async () => {
  const calls = []
  const executor = createExecutor({ queue: { decideDream: (id, d) => { calls.push([id, d]); return { ok: true, from: 'decideDream' } } }, adapter: {} })
  assert.deepEqual(await executor.execute({ cid: 'c1', seq: 1, kind: 'dream-decide', itemId: 'i1', args: { decision: 'reject' } }), { ok: true, from: 'decideDream' })
  assert.deepEqual(calls, [['i1', 'reject']])
  const refused = createExecutor({ queue: { decideDream: () => ({ ok: false, error: 'not-waiting' }) }, adapter: {} })
  assert.deepEqual(await refused.execute({ cid: 'c2', seq: 1, kind: 'dream-decide', itemId: 'i1', args: { decision: 'apply' } }), { ok: false, error: 'not-waiting' })
})
