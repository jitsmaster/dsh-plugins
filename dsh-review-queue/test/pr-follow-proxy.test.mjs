// The PR Follow route belongs to this app (the local queue holds the PAT and the script): the proxy answers it itself and never asks the hub.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createReviewQueue } from '../service.js'
import { createStore } from '../store.js'
import { hubSnap, startFakeHub, startProxy } from './agent-proxy-helpers.mjs'

const make = (prFollow) => createReviewQueue({ store: createStore(), capture: {}, controllerOf: () => undefined, ...(prFollow ? { prFollow } : {}) })

test('in hub mode /v1/pr-follow/scan is answered by the local queue and never sent to the hub', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, hubSnap('E:5', [])]
  const seen = []
  const prFollow = { scan: async () => { seen.push('scan'); return { ok: true, scannedAt: 1, rows: [{ id: 4, status: 'Required, not voted' }] } } }
  const p = await startProxy(t, { hub, queue: make(prFollow) })
  const scan = await p.post('/v1/pr-follow/scan', {})
  assert.equal(scan.status, 200); assert.equal(scan.json.ok, true); assert.equal(scan.json.rows[0].id, 4)
  assert.deepEqual(seen, ['scan'])
  assert.deepEqual(hub.requests.filter((r) => r.url.includes('pr-follow')), [], 'the hub was not asked')
})

test('in hub mode with the hub gone the route still answers locally (not a hub error)', async (t) => {
  const p = await startProxy(t, { hubUrl: 'http://127.0.0.1:1', queue: make({ scan: async () => ({ ok: true, scannedAt: 1, rows: [] }) }) })
  const res = await p.post('/v1/pr-follow/scan', {})
  assert.equal(res.status, 200); assert.equal(res.json.ok, true)
})

test('the queue answers prFollowScan from the PR Follow runner it was given', async () => {
  const queue = make({ scan: async () => ({ ok: true, scannedAt: 9, rows: [] }) })
  assert.equal(typeof queue.prFollowScan, 'function')
  assert.deepEqual(await queue.prFollowScan(), { ok: true, scannedAt: 9, rows: [] })
})

test('the queue has no prFollowScan without a PR Follow runner', () => {
  assert.equal(typeof make({ scan: async () => ({ ok: true, scannedAt: 1, rows: [] }) }).prFollowScan, 'function')
  assert.equal(make().prFollowScan, undefined)
})

test('in hub mode without a PR Follow runner the route says unavailable locally; it is still not sent to the hub', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, hubSnap('E:5', [])]
  const p = await startProxy(t, { hub, queue: make() })
  const res = await p.post('/v1/pr-follow/scan', {})
  assert.equal(res.status, 409); assert.equal(res.json.error, 'unavailable')
  assert.deepEqual(hub.requests.filter((r) => r.url.includes('pr-follow')), [])
})
