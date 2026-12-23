import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createHubQueue } from '../agent/hub-queue.js'
import { createRouter } from '../server.js'

// The PR Follow scan uses this app's own PAT and script: the hub-mode queue must pass it to the local service (whatever the hub mode),
// and must not invent it when the feature is off (prFollow: false), so the router says 'unavailable'.

function make(connected, withFollow) {
  const calls = []
  const local = {
    snapshot: () => ({ snapshotId: 'L', open: [], resolved: [] }),
    onChange: () => () => {}, stop: () => ({ ok: true }), uiState: () => ({ seq: 0 }),
  }
  if (withFollow) local.prFollowScan = (...a) => { calls.push(['prFollowScan', a]); return { ok: true, scannedAt: 1, rows: [] } }
  const client = {
    state: connected ? 'connected' : 'stopped',
    mirror: { ready: connected, snapshot: () => (connected ? { snapshotId: 'e:1', open: [], resolved: [] } : undefined), workspaces: () => [], onChange: () => () => {} },
    onState: () => () => {}, call: async () => { throw new Error('PR Follow must never go to the hub') },
  }
  return { queue: createHubQueue({ local, client, speaker: { speak: () => ({ ok: true }), stop() {} }, controllerOf: () => ({}) }), calls }
}

async function post(queue, url, body) {
  const handle = createRouter({ queue })
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url, headers: { 'content-type': 'application/json' } })
  let code, out
  const res = { destroyed: false, writeHead: (c) => { code = c }, end: (b) => { out = b }, once() {}, on() {} }
  await handle(req, res)
  return { code, out: JSON.parse(String(out)) }
}

for (const connected of [true, false]) {
  const mode = connected ? 'hub connected' : 'degraded'
  test(`prFollowScan delegates to the local service (${mode})`, async () => {
    const { queue, calls } = make(connected, true)
    assert.equal(typeof queue.prFollowScan, 'function')
    assert.deepEqual(await queue.prFollowScan(), { ok: true, scannedAt: 1, rows: [] })
    assert.deepEqual(calls, [['prFollowScan', []]])
  })

  test(`the router scans over the hub-mode queue instead of answering unavailable (${mode})`, async () => {
    const { queue, calls } = make(connected, true)
    const { code, out } = await post(queue, '/v1/pr-follow/scan', {})
    assert.equal(code, 200, JSON.stringify(out))
    assert.equal(out.ok, true)
    assert.deepEqual(calls, [['prFollowScan', []]])
  })

  test(`prFollowScan is absent when the local service has none, so the router says unavailable (${mode})`, async () => {
    const { queue } = make(connected, false)
    assert.equal(queue.prFollowScan, undefined)
    const { code, out } = await post(queue, '/v1/pr-follow/scan', {})
    assert.equal(code, 409); assert.equal(out.error, 'unavailable')
  })
}

test('a local service that only has the PR chase gives no prFollowScan', () => {
  const local = { snapshot: () => ({ snapshotId: 'L', open: [], resolved: [] }), onChange: () => () => {}, stop: () => ({ ok: true }), uiState: () => ({ seq: 0 }), prChaseScan: () => ({ ok: true, scannedAt: 1, rows: [] }) }
  const client = { state: 'stopped', mirror: { ready: false, snapshot: () => undefined, workspaces: () => [], onChange: () => () => {} }, onState: () => () => {}, call: async () => { throw new Error('no hub') } }
  const queue = createHubQueue({ local, client, speaker: { speak: () => ({ ok: true }), stop() {} }, controllerOf: () => ({}) })
  assert.equal(typeof queue.prChaseScan, 'function')
  assert.equal(typeof make(true, true).queue.prFollowScan, 'function')
  assert.equal(queue.prFollowScan, undefined)
})
