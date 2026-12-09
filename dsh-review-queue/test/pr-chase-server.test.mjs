import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRouter } from '../server.js'

// The PR chase routes: POST /v1/pr-chase/scan and /v1/pr-chase/act. The router is built on a bare http server over a fake queue.
let server, base, answer, got
const fake = {
  prChaseScan: async () => answer ?? { ok: true, scannedAt: 1, rows: [] },
  prChaseAct: async (a) => { got = a; return answer ?? { ok: true, results: [] } },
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

test('POST /v1/pr-chase/scan answers 200 with the rows', async () => {
  answer = undefined
  const res = await post('/v1/pr-chase/scan', {})
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { ok: true, scannedAt: 1, rows: [] })
})

test('POST /v1/pr-chase/act passes body.actions through, as { prId, kind, reviewer? } only, and nothing else of the body', async () => {
  answer = undefined; got = undefined
  const res = await post('/v1/pr-chase/act', { actions: [{ prId: 5, kind: 'dm', reviewer: 'a@b.com', extra: 'x', url: 'http://x' }, { prId: 6, kind: 'merge' }], text: 'x', url: 'http://x' })
  assert.equal(res.status, 200)
  assert.deepEqual(got, [{ prId: 5, kind: 'dm', reviewer: 'a@b.com' }, { prId: 6, kind: 'merge' }])
  assert.ok(Array.isArray(got))
})

test('POST /v1/pr-chase/act without an actions array is 400 bad-input and never reaches the queue', async () => {
  got = undefined
  for (const body of [{}, { actions: 'x' }, { actions: { 0: { prId: 1 } } }, { actions: null }]) {
    const res = await post('/v1/pr-chase/act', body)
    assert.equal(res.status, 400); assert.deepEqual(await res.json(), { ok: false, error: 'bad-input' })
  }
  assert.equal(got, undefined)
})

test('the refusals map to the documented statuses: too-many and bad-input 400; busy, no-pat, scan-failed 409', async () => {
  for (const [error, status] of [['too-many', 400], ['bad-input', 400], ['busy', 409], ['no-pat', 409], ['scan-failed', 409]]) {
    answer = { ok: false, error }
    for (const [path, body] of [['/v1/pr-chase/scan', {}], ['/v1/pr-chase/act', { actions: [{ prId: 1, kind: 'merge' }] }]]) {
      const res = await post(path, body)
      assert.equal(res.status, status, error + ' on ' + path); assert.deepEqual(await res.json(), { ok: false, error })
    }
  }
  answer = undefined
})

test('a GET is 405', async () => {
  for (const path of ['/v1/pr-chase/scan', '/v1/pr-chase/act']) assert.equal((await fetch(base + path)).status, 405)
})

test('without the feature (no queue methods) both routes answer 409 unavailable', async (t) => {
  const b = await start({})
  t.after(() => stop(b.s))
  for (const [path, body] of [['/v1/pr-chase/scan', {}], ['/v1/pr-chase/act', { actions: [{ prId: 1, kind: 'merge' }] }]]) {
    const res = await post(path, body, b.url)
    assert.equal(res.status, 409); assert.deepEqual(await res.json(), { ok: false, error: 'unavailable' })
  }
})