import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createHubQueue } from '../agent/hub-queue.js'
import { createRouter } from '../server.js'

// The PR chase scan and actions use this app's own PAT and scripts: the hub-mode queue must pass them to the local service
// (whatever the hub mode), and must not invent them when the feature is off (prChase: false), so the router says 'unavailable'.

function make(connected, withChase) {
  const calls = []
  const local = {
    snapshot: () => ({ snapshotId: 'L', open: [], resolved: [] }),
    onChange: () => () => {}, stop: () => ({ ok: true }), uiState: () => ({ seq: 0 }),
  }
  if (withChase) {
    local.prChaseScan = (...a) => { calls.push(['prChaseScan', a]); return { ok: true, scannedAt: 1, rows: [] } }
    local.prChaseAct = (...a) => { calls.push(['prChaseAct', a]); return { ok: true, results: [] } }
    local.prChaseStart = (...a) => { calls.push(['prChaseStart', a]); return { ok: true, job: { id: 1, state: 'running', message: '', steps: [] } } }
    local.prChaseProgress = () => { calls.push(['prChaseProgress']); return { ok: true, job: undefined } }
  }
  const client = {
    state: connected ? 'connected' : 'stopped',
    mirror: { ready: connected, snapshot: () => (connected ? { snapshotId: 'e:1', open: [], resolved: [] } : undefined), workspaces: () => [], onChange: () => () => {} },
    onState: () => () => {}, call: async () => { throw new Error('PR chase must never go to the hub') },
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
  test(`prChaseScan and prChaseAct delegate to the local service (${mode})`, async () => {
    const { queue, calls } = make(connected, true)
    assert.equal(typeof queue.prChaseScan, 'function')
    assert.equal(typeof queue.prChaseAct, 'function')
    assert.deepEqual(await queue.prChaseScan(), { ok: true, scannedAt: 1, rows: [] })
    const actions = [{ prId: 7, kind: 'merge' }]
    assert.deepEqual(await queue.prChaseAct(actions), { ok: true, results: [] })
    assert.deepEqual(calls, [['prChaseScan', []], ['prChaseAct', [actions]]])
  })

  test(`the router scans over the hub-mode queue instead of answering unavailable (${mode})`, async () => {
    const { queue, calls } = make(connected, true)
    const { code, out } = await post(queue, '/v1/pr-chase/scan', {})
    assert.equal(code, 200, JSON.stringify(out))
    assert.equal(out.ok, true)
    assert.deepEqual(calls, [['prChaseScan', []]])
  })

  test(`the PR chase methods are absent when the local service has none, so the router says unavailable (${mode})`, async () => {
    const { queue } = make(connected, false)
    assert.equal(queue.prChaseScan, undefined)
    assert.equal(queue.prChaseAct, undefined)
    const { out } = await post(queue, '/v1/pr-chase/scan', {})
    assert.equal(out.error, 'unavailable')
  })
}

test('the hub-mode queue passes prChaseStart and prChaseProgress to the local service, and has them only when the local one does', () => {
  const on = make(true, true).queue, off = make(true, false).queue
  assert.equal(typeof on.prChaseStart, 'function'); assert.equal(typeof on.prChaseProgress, 'function')
  assert.equal(off.prChaseStart, undefined); assert.equal(off.prChaseProgress, undefined)
  assert.equal(on.prChaseStart([{ prId: 1, kind: 'merge' }]).ok, true); assert.equal(on.prChaseProgress().ok, true)
})