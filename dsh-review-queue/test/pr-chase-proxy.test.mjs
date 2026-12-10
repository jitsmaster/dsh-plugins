// The PR chase routes belong to this app (the local queue holds the PAT, the scripts and the RingCentral file): the proxy answers them itself and never asks the hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReviewQueue } from '../service.js'
import { createStore } from '../store.js'
import { hubSnap, startFakeHub, startProxy } from './agent-proxy-helpers.mjs'

test('in hub mode /v1/pr-chase/scan and /v1/pr-chase/act are answered by the local queue and never sent to the hub', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, hubSnap('E:5', [])]
  const seen = []
  const prChase = { scan: async () => { seen.push('scan'); return { ok: true, scannedAt: 1, rows: [] } }, act: async (a) => { seen.push(['act', a]); return { ok: true, results: [] } }, start: (a) => { seen.push(['start', a]); return { ok: true, job: { id: 1, state: 'running', message: '', steps: [] } } }, progress: () => { seen.push('progress'); return { ok: true, job: undefined } } }
  const queue = createReviewQueue({ store: createStore(), capture: {}, controllerOf: () => undefined, prChase })
  const p = await startProxy(t, { hub, queue })
  const scan = await p.post('/v1/pr-chase/scan', {})
  assert.equal(scan.status, 200); assert.equal(scan.json.ok, true)
  const act = await p.post('/v1/pr-chase/act', { actions: [{ prId: 3, kind: 'merge' }] })
  assert.equal(act.status, 200); assert.deepEqual(seen, ['scan', ['act', [{ prId: 3, kind: 'merge' }]]])
  const st = await p.post('/v1/pr-chase/start', { actions: [{ prId: 3, kind: 'merge' }] }); const pg = await p.post('/v1/pr-chase/progress', {})
  assert.equal(st.status, 200); assert.equal(pg.status, 200); assert.deepEqual(seen.slice(2), [['start', [{ prId: 3, kind: 'merge' }]], 'progress'])
  assert.deepEqual(hub.requests.filter((r) => r.url.includes('pr-chase')), [], 'the hub was not asked')
})

test('in hub mode with the hub gone the routes still answer locally (not a hub error)', async (t) => {
  const queue = createReviewQueue({ store: createStore(), capture: {}, controllerOf: () => undefined, prChase: { scan: async () => ({ ok: true, scannedAt: 1, rows: [] }), act: async () => ({ ok: true, results: [] }) } })
  const p = await startProxy(t, { hubUrl: 'http://127.0.0.1:1', queue })
  assert.equal((await p.post('/v1/pr-chase/scan', {})).json.ok, true)
})