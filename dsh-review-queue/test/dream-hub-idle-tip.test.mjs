import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHubQueue } from '../agent/hub-queue.js'
import { hubItem, hubSnap, startFakeHub, startProxy } from './agent-proxy-helpers.mjs'

// A dream card waits for nobody (it is not part of the waiting total): like a held session, it must not hide the idle tip.
const TIP = { id: 't1', title: 'Bloom filters', body: 'A Bloom filter is a bit array.', category: 'algorithms', at: 1, source: 'builtin' }
const dream = (n) => hubItem(n, { type: 'dream', sessionId: undefined, payload: { summary: 's', reportPath: 'r.md', changes: [] } })

test('hub queue: a dream card of any app does not end the reading of the tip, a waiting item does', () => {
  const stopped = []
  const listeners = new Set()
  let snap = { snapshotId: 'e:1', open: [], resolved: [] }
  const mirrorListeners = new Set()
  const local = { stopTip: () => { stopped.push(1) }, snapshot: () => ({ snapshotId: 'L', open: [], resolved: [] }), onChange: (l) => { listeners.add(l); return () => listeners.delete(l) }, stop: () => ({ ok: true }), uiState: () => ({ seq: 0 }) }
  const client = { state: 'connected', mirror: { ready: true, snapshot: () => snap, workspaces: () => [], onChange: (l) => { mirrorListeners.add(l); return () => {} } }, onState: () => () => {}, call: async () => ({ ok: true }) }
  createHubQueue({ local, client, speaker: { speak: () => ({ ok: true }), stop() {} }, controllerOf: () => ({}) })
  const set = (open) => { snap = { snapshotId: 'e:' + (open.length + 1) + open.map((i) => i.type).join(), open, resolved: [] }; mirrorListeners.forEach((l) => l()) }
  const base = { seq: 1, status: 'open', createdAt: 1, sessionId: 's', summary: 'x', payload: {}, owner: 'bbbb2222' }
  set([{ ...base, id: 'd', type: 'dream' }])
  assert.equal(stopped.length, 0, 'only a dream card: keep reading')
  set([{ ...base, id: 'd', type: 'dream' }, { ...base, id: 'a', seq: 2, type: 'completed' }])
  assert.equal(stopped.length, 1)
})

test('proxy: a hub list with only a dream card still carries the tip', async (t) => {
  const hub = await startFakeHub(t)
  const open = [dream(1)]
  hub.respond = () => [200, hubSnap('E:5', open)]
  const { queue } = tipQueue()
  const p = await startProxy(t, { hub, queue, mirror: () => hubSnap('E:5', open) })
  const snap = (await p.get('/v1/snapshot?tip=1')).json
  assert.equal(snap.tip?.id, 't1')
})

test('proxy: a dream card does not stop a tip being read, a waiting item does', async (t) => {
  const hub = await startFakeHub(t)
  let open = [dream(1)]
  hub.respond = () => [200, hubSnap('E:5', open)]
  const { queue, stops } = tipQueue()
  const p = await startProxy(t, { hub, queue, mirror: () => hubSnap('E:5', open) })
  await p.get('/v1/snapshot?tip=1')
  assert.equal(stops(), 0)
  open = [dream(1), hubItem(2)]
  hub.respond = () => [200, hubSnap('E:6', open)]
  await p.get('/v1/snapshot?tip=1')
  assert.ok(stops() >= 1)
})

function tipQueue() {
  let stopped = 0
  const queue = {
    snapshot: () => ({ snapshotId: 'L', open: [], resolved: [] }), tip: () => TIP, stopTip: () => { stopped++ }, markArchivable: (o) => o, onChange: () => () => {}, onSessionsChange: () => () => {}, workspaces: () => [], watchSessions: () => {},
  }
  return { queue, stops: () => stopped }
}
