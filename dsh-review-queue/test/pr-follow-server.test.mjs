import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRouter } from '../server.js'

// The PR Follow route: POST /v1/pr-follow/scan. The router is built on a bare http server over a fake queue.
let server, base, answer
let scanCalls = []
const fake = {
  prFollowScan: async (...a) => { scanCalls.push(a); return answer ?? { ok: true, scannedAt: 1, rows: [] } },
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

test('POST /v1/pr-follow/scan answers 200 with the rows', async () => {
  answer = { ok: true, scannedAt: 7, rows: [{ id: 1, repo: 'CTnP-QA', status: 'Required, not voted' }] }
  const res = await post('/v1/pr-follow/scan', {})
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, scannedAt: 7, rows: [{ id: 1, repo: 'CTnP-QA', status: 'Required, not voted' }] })
  answer = undefined
})

test('the body is ignored: the queue is asked with no arguments, whatever was posted', async () => {
  scanCalls = []
  for (const body of [{}, { actions: [{ prId: 1, kind: 'merge' }], url: 'http://x', reviewerId: 'abc', text: 'x' }]) {
    const res = await post('/v1/pr-follow/scan', body)
    assert.equal(res.status, 200)
  }
  assert.equal(scanCalls.length, 2)
  assert.ok(scanCalls.every((a) => a.length === 0), JSON.stringify(scanCalls))
})

test('the refusals no-pat and scan-failed are 409 and keep their code', async () => {
  for (const error of ['no-pat', 'scan-failed']) {
    answer = { ok: false, error }
    const res = await post('/v1/pr-follow/scan', {})
    assert.equal(res.status, 409, error); assert.deepEqual(await res.json(), { ok: false, error })
  }
  answer = undefined
})

test('a GET is 405', async () => {
  assert.equal((await fetch(base + '/v1/pr-follow/scan')).status, 405)
})

test('without the feature (the queue has no prFollowScan) the route answers 409 unavailable', async (t) => {
  const b = await start({})
  t.after(() => stop(b.s))
  const res = await post('/v1/pr-follow/scan', {}, b.url)
  assert.equal(res.status, 409); assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' })
})

test('a queue with only the PR chase has no PR Follow: the route says unavailable, the chase route still works', async (t) => {
  const b = await start({ prChaseScan: async () => ({ ok: true, scannedAt: 1, rows: [] }) })
  t.after(() => stop(b.s))
  assert.equal((await post('/v1/pr-follow/scan', {}, b.url)).status, 409)
  assert.equal((await post('/v1/pr-chase/scan', {}, b.url)).status, 200)
})
