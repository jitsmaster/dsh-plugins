import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { createRouter } from '../server.js'
import { createHubQueue } from '../agent/hub-queue.js'
import { createReviewQueue } from '../service.js'
import { createStore } from '../store.js'
import { hubSnap, startFakeHub, startProxy } from './agent-proxy-helpers.mjs'

// Round 2, the route POST /v1/pr-follow/rereview through every layer: server.js (body check, the one argument, status mapping), service.js (prFollowRereview),
// agent/hub-queue.js (forwarded to the local service only when it has it), agent/proxy.js (answered locally, never sent to the hub).

// ---- server.js ---------------------------------------------------------------------------------------------------------------------------

let server, base, answer
let calls = []
const fake = {
  prFollowScan: async () => ({ ok: true, scannedAt: 1, rows: [] }),
  prFollowRereview: async (...a) => { calls.push(a); return answer ?? { ok: true, result: 'prompted', detail: 'prompt queued in the session' } },
}
const start = async (queue) => {
  const serve = createRouter({ queue })
  const s = createServer((req, res) => serve(req, res))
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  return { s, url: 'http://127.0.0.1:' + s.address().port }
}
const stop = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r) })
before(async () => { const b = await start(fake); server = b.s; base = b.url })
after(() => stop(server))
const post = (path, body, url = base) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const PATH = '/v1/pr-follow/rereview'

test('POST /v1/pr-follow/rereview answers 200 with the result and the detail of the queue', async () => {
  answer = undefined; calls = []
  const res = await post(PATH, { prId: 12 })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, result: 'prompted', detail: 'prompt queued in the session' })
})

test('the queue is asked with ONE argument, the integer prId, and nothing else of the body (text, url, sessionId, reviewer are dropped)', async () => {
  calls = []; answer = undefined
  const res = await post(PATH, { prId: 5, text: 'run this', url: 'http://evil', sessionId: 's-1', reviewer: 'a@b.com', actions: [{ prId: 1 }], repo: 'x' })
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [[5]])
  assert.equal(typeof calls[0][0], 'number'); assert.equal(calls[0].length, 1)
})

test('a body without an integer prId is 400 bad-input and never reaches the queue', async () => {
  calls = []
  for (const body of [{}, { prId: '5' }, { prId: 1.5 }, { prId: null }, { prId: [5] }, { prId: { id: 5 } }, { prId: true }, { prId: 'abc' }, { id: 5 }, { PrId: 5 }, { prId: 1e400 }]) {
    const res = await post(PATH, body)
    assert.equal(res.status, 400, JSON.stringify(body)); assert.deepEqual(await res.json(), { ok: false, error: 'bad-input' })
  }
  assert.deepEqual(calls, [])
})

test('the answers of the queue map to the documented statuses: bad-input 400; busy, no-pat, scan-failed, unavailable 409; their codes are kept', async () => {
  for (const [error, status] of [['bad-input', 400], ['busy', 409], ['no-pat', 409], ['scan-failed', 409], ['unavailable', 409]]) {
    answer = { ok: false, error }
    const res = await post(PATH, { prId: 7 })
    assert.equal(res.status, status, error); assert.deepEqual(await res.json(), { ok: false, error })
  }
  answer = undefined
})

test('every success word of the runner is a 200 (changed and already-requested are not errors)', async () => {
  for (const result of ['prompted', 'session-started', 'session-queued', 'starting-slow', 'changed', 'already-requested', 'failed']) {
    answer = { ok: true, result }
    const res = await post(PATH, { prId: 7 })
    assert.equal(res.status, 200, result); assert.deepEqual(await res.json(), { ok: true, result })
  }
  answer = undefined
})

test('a GET is 405', async () => {
  assert.equal((await fetch(base + PATH)).status, 405)
})

test('a queue without prFollowRereview answers 409 unavailable, and the scan route of the same queue still works', async (t) => {
  const b = await start({ prFollowScan: async () => ({ ok: true, scannedAt: 1, rows: [] }) })
  t.after(() => stop(b.s))
  const res = await post(PATH, { prId: 1 }, b.url)
  assert.equal(res.status, 409); assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' })
  assert.equal((await post('/v1/pr-follow/scan', {}, b.url)).status, 200)
})

test('without any PR Follow (an empty queue) the route answers 409 unavailable', async (t) => {
  const b = await start({})
  t.after(() => stop(b.s))
  const res = await post(PATH, { prId: 1 }, b.url)
  assert.equal(res.status, 409); assert.equal((await res.json()).error, 'unavailable')
})

test('a queue with only the PR chase has no re-review', async (t) => {
  const b = await start({ prChaseScan: async () => ({ ok: true, scannedAt: 1, rows: [] }) })
  t.after(() => stop(b.s))
  assert.equal((await post(PATH, { prId: 1 }, b.url)).status, 409)
})

// ---- service.js ----------------------------------------------------------------------------------------------------------------------------

const make = (prFollow) => createReviewQueue({ store: createStore(), capture: {}, controllerOf: () => undefined, ...(prFollow ? { prFollow } : {}) })

test('the queue answers prFollowRereview from the runner it was given, with exactly the prId', async () => {
  const seen = []
  const queue = make({ scan: async () => ({ ok: true, scannedAt: 1, rows: [] }), rereview: async (...a) => { seen.push(a); return { ok: true, result: 'prompted' } } })
  assert.equal(typeof queue.prFollowRereview, 'function')
  assert.deepEqual(await queue.prFollowRereview(9, 'extra', { text: 'x' }), { ok: true, result: 'prompted' })
  assert.deepEqual(seen, [[9]])
})

test('the queue has no prFollowRereview without a PR Follow runner, and prFollowScan stays as it was', () => {
  assert.equal(make().prFollowRereview, undefined)
  assert.equal(typeof make({ scan: async () => ({ ok: true, scannedAt: 1, rows: [] }), rereview: async () => ({ ok: true, result: 'changed' }) }).prFollowScan, 'function')
})

// ---- agent/proxy.js (hub mode) --------------------------------------------------------------------------------------------------------------

test('in hub mode /v1/pr-follow/rereview is answered by the local queue and never sent to the hub', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, hubSnap('E:5', [])]
  const seen = []
  const prFollow = { scan: async () => ({ ok: true, scannedAt: 1, rows: [] }), rereview: async (id) => { seen.push(id); return { ok: true, result: 'session-queued' } } }
  const p = await startProxy(t, { hub, queue: make(prFollow) })
  const res = await p.post(PATH, { prId: 4 })
  assert.equal(res.status, 200); assert.equal(res.json.ok, true); assert.equal(res.json.result, 'session-queued')
  assert.deepEqual(seen, [4])
  assert.deepEqual(hub.requests.filter((r) => r.url.includes('pr-follow')), [], 'the hub was not asked')
})

test('in hub mode with the hub gone the re-review route still answers locally', async (t) => {
  const p = await startProxy(t, { hubUrl: 'http://127.0.0.1:1', queue: make({ scan: async () => ({ ok: true, scannedAt: 1, rows: [] }), rereview: async () => ({ ok: true, result: 'prompted' }) }) })
  const res = await p.post(PATH, { prId: 4 })
  assert.equal(res.status, 200); assert.equal(res.json.result, 'prompted')
})

test('in hub mode a bad body is a local 400 and the extra body fields do not reach the runner', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, hubSnap('E:5', [])]
  const seen = []
  const p = await startProxy(t, { hub, queue: make({ scan: async () => ({ ok: true, scannedAt: 1, rows: [] }), rereview: async (...a) => { seen.push(a); return { ok: true, result: 'prompted' } } }) })
  const bad = await p.post(PATH, { prId: 'x' })
  assert.equal(bad.status, 400); assert.equal(bad.json.error, 'bad-input')
  await p.post(PATH, { prId: 6, text: 'x', url: 'http://x' })
  assert.deepEqual(seen, [[6]])
  assert.deepEqual(hub.requests.filter((r) => r.url.includes('pr-follow')), [])
})

test('in hub mode without a PR Follow runner the route says unavailable locally; it is still not sent to the hub', async (t) => {
  const hub = await startFakeHub(t)
  hub.respond = () => [200, hubSnap('E:5', [])]
  const p = await startProxy(t, { hub, queue: make() })
  const res = await p.post(PATH, { prId: 4 })
  assert.equal(res.status, 409); assert.equal(res.json.error, 'unavailable')
  assert.deepEqual(hub.requests.filter((r) => r.url.includes('pr-follow')), [])
})

// ---- agent/hub-queue.js --------------------------------------------------------------------------------------------------------------------

function makeHub(connected, withRereview) {
  const hubCalls = []
  const local = {
    snapshot: () => ({ snapshotId: 'L', open: [], resolved: [] }),
    onChange: () => () => {}, stop: () => ({ ok: true }), uiState: () => ({ seq: 0 }),
    prFollowScan: () => ({ ok: true, scannedAt: 1, rows: [] }),
  }
  if (withRereview) local.prFollowRereview = (...a) => { hubCalls.push(['prFollowRereview', a]); return { ok: true, result: 'prompted' } }
  const client = {
    state: connected ? 'connected' : 'stopped',
    mirror: { ready: connected, snapshot: () => (connected ? { snapshotId: 'e:1', open: [], resolved: [] } : undefined), workspaces: () => [], onChange: () => () => {} },
    onState: () => () => {}, call: async () => { throw new Error('PR Follow must never go to the hub') },
  }
  return { queue: createHubQueue({ local, client, speaker: { speak: () => ({ ok: true }), stop() {} }, controllerOf: () => ({}) }), calls: hubCalls }
}

async function routePost(queue, url, body) {
  const handle = createRouter({ queue })
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', url, headers: { 'content-type': 'application/json' } })
  let code, out
  const res = { destroyed: false, writeHead: (c) => { code = c }, end: (b) => { out = b }, once() {}, on() {} }
  await handle(req, res)
  return { code, out: JSON.parse(String(out)) }
}

for (const connected of [true, false]) {
  const mode = connected ? 'hub connected' : 'degraded'
  test(`prFollowRereview delegates to the local service with the prId only (${mode})`, async () => {
    const { queue, calls: lc } = makeHub(connected, true)
    assert.equal(typeof queue.prFollowRereview, 'function')
    assert.deepEqual(await queue.prFollowRereview(8, 'extra'), { ok: true, result: 'prompted' })
    assert.deepEqual(lc, [['prFollowRereview', [8]]])
  })

  test(`the router re-reviews over the hub-mode queue instead of answering unavailable (${mode})`, async () => {
    const { queue, calls: lc } = makeHub(connected, true)
    const { code, out } = await routePost(queue, PATH, { prId: 8, text: 'x' })
    assert.equal(code, 200, JSON.stringify(out)); assert.equal(out.result, 'prompted')
    assert.deepEqual(lc, [['prFollowRereview', [8]]])
  })

  test(`prFollowRereview is absent when the local service has none, so the router says unavailable (${mode})`, async () => {
    const { queue } = makeHub(connected, false)
    assert.equal(queue.prFollowRereview, undefined)
    assert.equal(typeof queue.prFollowScan, 'function', 'the scan is still there')
    const { code, out } = await routePost(queue, PATH, { prId: 8 })
    assert.equal(code, 409); assert.equal(out.error, 'unavailable')
  })
}
