// A restarted DSH app has a new instance key (its port changed), so the hub never sees the old one again and used to keep it "away" (45 s) and then
// wait out the 120 s grace before the old app's cards could be taken over: the first cards after a start could not be answered. When the hub can see
// that the old app's process is dead it settles the instance at once (a new registration and every tick check it).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { postJson } from './hub-helpers.mjs'
import { P, agentOf, startHub, sync } from './hub-agent-helpers.mjs'

const alive = new Set()
const isAlive = (pid) => alive.has(pid)

test('the instance of a dead process is gone as soon as another app registers, and its done card is adopted by the session the new app reports', async (t) => {
  alive.clear(); alive.add(111)
  const { hub, port } = await startHub(t, { isAlive })
  const a = agentOf(port)
  await a.register({ pid: 111, sync: sync() })
  await a.send(a.add(1, { sessionId: 'sa' }))
  alive.delete(111)
  const b = agentOf(port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  const r = await b.register({ pid: 222, sync: sync({ sessionIds: ['sa'] }) })
  assert.equal(hub.instances.get(a.id).state, 'gone')
  assert.deepEqual(r.json.adoptedItems.map((i) => i.id), [a.itemId(1)])
})

test('a card of a dead app is handled by an online app at once, not after the grace', async (t) => {
  alive.clear(); alive.add(111); alive.add(222)
  const { hub, port } = await startHub(t, { isAlive })
  const a = agentOf(port)
  await a.register({ pid: 111, sync: sync() })
  await a.send(a.add(1))
  const b = agentOf(port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  await b.register({ pid: 222, sync: sync() })
  alive.delete(111)
  hub.instances.tick()
  assert.equal(hub.instances.get(a.id).state, 'gone')
  const pending = postJson(port, P + '/v1/reply', { id: a.itemId(1), text: 'hi' })
  const cmd = (await b.poll(0, 3000)).json.commands.find((c) => c.kind === 'reply')
  await b.result(cmd.cid, { ok: true })
  assert.equal((await pending).status, 200)
})

test('a live process, or one whose pid is unknown, is never settled early', async (t) => {
  alive.clear(); alive.add(111)
  const { hub, port } = await startHub(t, { isAlive })
  const a = agentOf(port)
  await a.register({ pid: 111, sync: sync() })
  const b = agentOf(port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  await b.register({ sync: sync() }) // no pid
  hub.instances.tick()
  assert.equal(hub.instances.get(a.id).state, 'online')
  assert.equal(hub.instances.get(b.id).state, 'online')
})

test('a pid that is not a positive integer (0, -1) is never probed, and a probe that throws never settles an app', async (t) => {
  alive.clear()
  const probed = []
  const { hub, port } = await startHub(t, { isAlive: (pid) => { probed.push(pid); if (pid === 333) throw new Error('boom'); return false } })
  const a = agentOf(port)
  await a.register({ pid: 0, sync: sync() })
  const b = agentOf(port, { id: 'bbbb2222', key: 'k2', label: 'DSH :2' })
  await b.register({ pid: -1, sync: sync() })
  const c = agentOf(port, { id: 'cccc3333', key: 'k3', label: 'DSH :3' })
  await c.register({ pid: 333, sync: sync() })
  hub.instances.tick()
  assert.deepEqual([a.id, b.id, c.id].map((id) => hub.instances.get(id).state), ['online', 'online', 'online'])
  assert.deepEqual(probed.filter((p) => p <= 0), [])
})

test('a pid that is not a safe positive 32-bit integer is not stored at all', async (t) => {
  alive.clear()
  const { hub, port } = await startHub(t, { isAlive })
  const bad = [0, -1, 1.5, 2 ** 31, 1e21, '123', null]
  const ids = []
  for (const [n, pid] of bad.entries()) {
    const x = agentOf(port, { id: 'dddd' + String(n).padStart(4, '0'), key: 'kk' + n, label: 'DSH :' + n })
    await x.register({ pid, sync: sync() })
    ids.push(x.id)
  }
  assert.deepEqual(ids.map((id) => hub.instances.get(id).pid), bad.map(() => undefined))
  const ok = agentOf(port, { id: 'eeee0001', key: 'kok', label: 'DSH ok' })
  await ok.register({ pid: 4242, sync: sync() })
  assert.equal(hub.instances.get(ok.id).pid, 4242)
})

test('a dead-pid verdict is not trusted while the app has a long poll open (the hub may not see its pid: another pid namespace)', async (t) => {
  alive.clear()
  const { hub, port } = await startHub(t, { isAlive })
  const a = agentOf(port)
  await a.register({ pid: 111, sync: sync() })
  assert.ok(hub.instances.pollOpen(a.id))
  hub.instances.tick()
  assert.equal(hub.instances.get(a.id).state, 'online')
  hub.instances.pollClose(a.id)
  hub.instances.tick()
  assert.equal(hub.instances.get(a.id).state, 'gone')
})

test('the pid is kept over a hub restart: a persisted instance whose process is dead is gone when the hub starts', async (t) => {
  alive.clear(); alive.add(111)
  const first = await startHub(t, { isAlive })
  const a = agentOf(first.port)
  await a.register({ pid: 111, sync: sync() })
  await first.hub.stop()
  alive.delete(111)
  const second = await startHub(t, { isAlive, dir: first.dir })
  assert.equal(second.hub.instances.get(a.id).state, 'gone')
})
