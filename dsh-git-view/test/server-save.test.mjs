import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionRegistry } from '../sessions.js'
import { startServer } from '../server.js'

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const sha256 = (s) => createHash('sha256').update(s).digest('hex')
const PORT = 38087 // not 38085 (review-fixes2) or 38086 (review-fixes2 apply): files run concurrently
const ORIGIN = 'http://127.0.0.1:3080'
const MAX_BODY = 8 * 1024 * 1024
let tmp, repo, handle

/** `body` objects are sent as JSON; `raw` is sent as is. `contentType: null` sends no Content-Type. */
function call(path, { method = 'GET', origin = ORIGIN, host, body, raw, contentType, headers = {}, port = PORT } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    const type = contentType === undefined ? (payload === undefined ? undefined : 'application/json') : contentType
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { ...(origin ? { Origin: origin } : {}), ...(host ? { Host: host } : {}), ...(type ? { 'Content-Type': type } : {}), ...headers } }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        let json
        try { json = JSON.parse(buf.toString('utf8')) } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

const save = (body, session = 'sess', opts = {}) => call(`/v1/save?session=${session}`, { method: 'POST', body, ...opts })
const fileOf = async (path) => (await call(`/v1/file?session=sess&path=${encodeURIComponent(path)}`)).json

/**
 * Stream a body that is over the limit and resolve on the server's response. `length` set -> explicit Content-Length
 * (otherwise chunked). With `stopAfter` only that many bytes are ever written: a 413 then proves the server answered
 * before the body arrived instead of buffering it first.
 */
function oversize({ length, total = MAX_BODY + 1, stopAfter = total }) {
  return new Promise((resolve, reject) => {
    const headers = { Origin: ORIGIN, 'Content-Type': 'application/json', ...(length === undefined ? {} : { 'Content-Length': length }) }
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/v1/save?session=sess', method: 'POST', headers }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode }))
      res.on('error', reject)
      if (stopAfter < total) setImmediate(() => req.destroy()) // the answer is in; the rest of the body is never sent
    })
    req.on('error', (error) => { if (error.code !== 'ECONNRESET') reject(error) })
    const chunk = 'x'.repeat(64 * 1024)
    let sent = 0
    const pump = () => {
      while (sent < stopAfter) {
        const n = Math.min(chunk.length, stopAfter - sent)
        sent += n
        if (!req.write(n === chunk.length ? chunk : chunk.slice(0, n))) return req.once('drain', pump)
      }
      if (stopAfter >= total) req.end()
    }
    pump()
  })
}

before(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-git-view-sv-')))
  repo = join(tmp, 'repo'); mkdirSync(repo)
  sh(repo, 'init', '-q', '-b', 'main')
  sh(repo, 'config', 'user.email', 't@e.com'); sh(repo, 'config', 'user.name', 'T'); sh(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'a.txt'), 'one\n'); writeFileSync(join(repo, 'b.txt'), 'bee\n'); writeFileSync(join(repo, 'c.txt'), 'sea\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-qm', 'init')
  const registry = createSessionRegistry({ stateDir: join(tmp, 'state') })
  registry.seen('sess', repo); registry.seen('lim', repo)
  handle = startServer({ registry, logger: { warn: () => {} }, port: PORT, webUrl: ORIGIN })
  await new Promise(r => handle.server.once('listening', r))
})
after(() => { handle?.close(); try { rmSync(tmp, { recursive: true, force: true }) } catch { /* windows locks */ } })

test('GET /vendor serves loader.js without a session and refuses traversal', async () => {
  const ok = await call('/vendor/monaco-0.58.0/vs/loader.js')
  assert.equal(ok.status, 200)
  assert.match(ok.headers['content-type'], /javascript/)
  assert.equal((await call('/vendor/monaco-0.58.0/vs/..%2f..%2fserver.js')).status, 404)
  assert.equal((await call('/vendor/monaco-0.58.0/vs/../../server.js')).status, 404)
  assert.equal((await call('/vendor/monaco-0.58.0/vs/loader.js', { method: 'POST', body: {} })).status, 405)
})

test('GET /vendor with a malformed percent escape answers 404 and the server stays up', async () => {
  for (const bad of ['/vendor/monaco-0.58.0/%80', '/vendor/monaco-0.58.0/%E0%A4%A', '/vendor/%80', '/vendor/monaco-0.58.0/vs/loader.js%']) {
    assert.equal((await call(bad)).status, 404, bad)
  }
  assert.equal((await call('/vendor/monaco-0.58.0/vs/loader.js')).status, 200)
})

test('GET /v1/sides and /v1/file answer for the session', async () => {
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
  const sides = (await call('/v1/sides?session=sess&scope=unstaged&path=a.txt')).json
  assert.equal(sides.ok, true, JSON.stringify(sides))
  assert.equal(sides.original.text, 'one\n')
  assert.equal(sides.modified.text, 'one\ntwo\n')
  assert.equal(sides.modified.sha256, sha256('one\ntwo\n'))
  assert.equal(sides.editable, true)
  const file = (await call('/v1/file?session=sess&path=a.txt')).json
  assert.equal(file.ok, true)
  assert.equal(file.content, 'one\ntwo\n')
  assert.equal(file.sha256, sha256('one\ntwo\n'))
  assert.equal(file.eol, 'lf')
  // The staged scope is shown but never editable.
  assert.equal((await call('/v1/sides?session=sess&scope=staged&path=a.txt')).json.editable, false)
  // An untracked file has no original side.
  writeFileSync(join(repo, 'n.txt'), 'new\n')
  const untracked = (await call('/v1/sides?session=sess&scope=untracked&path=n.txt')).json
  assert.equal(untracked.ok, true)
  assert.equal(untracked.original.missing, true)
  assert.equal(untracked.modified.text, 'new\n')
  assert.equal(untracked.editable, true)
})

test('GET /v1/sides and /v1/file refuse traversal, unknown sessions and oversize files', async () => {
  assert.equal((await call('/v1/sides?session=sess&scope=unstaged&path=' + encodeURIComponent('../../etc/passwd'))).json.ok, false)
  assert.equal((await call('/v1/file?session=sess&path=' + encodeURIComponent('../x'))).json.ok, false)
  assert.equal((await call('/v1/file?session=ghost&path=a.txt')).json.ok, false)
  writeFileSync(join(repo, 'big.txt'), 'x\n'.repeat(1024 * 1024 + 1)) // just over 2 MB
  const sides = (await call('/v1/sides?session=sess&scope=untracked&path=big.txt')).json
  assert.equal(sides.ok, false)
  assert.equal(sides.reason, 'too-large')
  const file = (await call('/v1/file?session=sess&path=big.txt')).json
  assert.equal(file.ok, false)
  assert.equal(file.reason, 'too-large')
})

test('POST /v1/save writes the file and the response carries the new sha256', async () => {
  const cur = await fileOf('a.txt')
  const r = await save({ path: 'a.txt', content: 'one\nthree\n', expectedSha256: cur.sha256 })
  assert.equal(r.status, 200, JSON.stringify(r.json))
  assert.equal(r.json.ok, true)
  assert.equal(r.json.sha256, sha256('one\nthree\n'))
  assert.equal(r.json.size, 10)
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\nthree\n')
  assert.equal((await fileOf('a.txt')).sha256, r.json.sha256)
  assert.equal(sh(repo, 'diff', '--cached', '--name-only').trim(), '', 'nothing was staged')
  assert.equal(sh(repo, 'log', '--oneline').trim().split('\n').length, 1, 'nothing was committed')
})

test('POST /v1/save answers 409 with the current content on a stale expectedSha256', async () => {
  const before = readFileSync(join(repo, 'b.txt'), 'utf8')
  const stale = sha256('what the editor loaded')
  const r = await save({ path: 'b.txt', content: 'mine\n', expectedSha256: stale })
  assert.equal(r.status, 409)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.conflict, true)
  assert.equal(r.json.current.content, before)
  assert.equal(r.json.current.sha256, sha256(before))
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), before, 'the file on disk is untouched')
  // "Overwrite" is an explicit second request with force.
  const forced = await save({ path: 'b.txt', content: 'mine\n', expectedSha256: stale, force: true })
  assert.equal(forced.status, 200)
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'mine\n')
})

test('POST /v1/save refuses: no JSON content type (415), foreign Origin (403), body over 8 MB (413), unknown session (ok:false), traversal path (400)', async () => {
  const cur = await fileOf('c.txt')
  const good = { path: 'c.txt', content: 'changed\n', expectedSha256: cur.sha256 }
  const untouched = () => assert.equal(readFileSync(join(repo, 'c.txt'), 'utf8'), 'sea\n')

  // 415: not JSON.
  const text = await call('/v1/save?session=sess', { method: 'POST', raw: JSON.stringify(good), contentType: 'text/plain' })
  assert.equal(text.status, 415)
  assert.equal(text.json.ok, false)
  assert.equal((await call('/v1/save?session=sess', { method: 'POST', raw: JSON.stringify(good), contentType: null })).status, 415)
  untouched()

  // 403: the standalone fence refuses a foreign Origin outright; a cross-site fetch with an allowed Origin reaches the route and is refused there.
  assert.equal((await save(good, 'sess', { origin: 'https://evil.example' })).status, 403)
  const cross = await save(good, 'sess', { headers: { 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(cross.status, 403)
  assert.equal(cross.json.error, 'forbidden origin')
  untouched()

  // 413: over 8 MB with an explicit Content-Length. Nothing but the first chunk is ever sent, so the answer cannot have waited for the body.
  assert.equal((await oversize({ length: MAX_BODY + 1, stopAfter: 64 * 1024 })).status, 413)
  // ... and the same body sent in full.
  assert.equal((await oversize({ length: MAX_BODY + 1 })).status, 413)
  // 413 without a Content-Length (chunked): the streamed size check stops it.
  assert.equal((await oversize({})).status, 413)
  untouched()

  // Malformed JSON.
  const bad = await call('/v1/save?session=sess', { method: 'POST', raw: '{nope' })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error, 'invalid JSON')

  // Unknown session: an ok:false answer and no write anywhere.
  const ghost = await save(good, 'ghost')
  assert.equal(ghost.json.ok, false)
  assert.equal(ghost.status, 200)
  untouched()

  // Traversal and other bad paths: 400, and nothing is created outside the repository.
  for (const path of ['../outside.txt', '..\\outside.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '.git/config', 'does-not-exist.txt']) {
    const r = await save({ path, content: 'x\n', expectedSha256: cur.sha256 })
    assert.equal(r.status, 400, path)
    assert.equal(r.json.ok, false, path)
  }
  assert.equal(existsSync(join(tmp, 'outside.txt')), false)
  // Missing or malformed fields.
  assert.equal((await save({ path: 'c.txt', content: 'x\n' })).status, 400)
  assert.equal((await save({ path: 'c.txt', expectedSha256: cur.sha256 })).status, 400)
  assert.equal((await save({})).status, 400)
  assert.equal((await call('/v1/save?session=sess', { method: 'POST', raw: 'null' })).status, 400)
  untouched()
})

test('a foreign Origin is also refused by the route itself when it is mounted embedded', async () => {
  const registry = createSessionRegistry({ stateDir: join(tmp, 'state-embedded') })
  registry.seen('sess', repo)
  const { serve } = startServer({ registry, logger: { warn: () => {} }, port: PORT, webUrl: ORIGIN, embedded: true })
  const server = http.createServer(serve) // no fence of its own: the route must refuse on its own
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    const port = server.address().port
    const good = { path: 'c.txt', content: 'changed\n', expectedSha256: sha256('sea\n') }
    const evil = await save(good, 'sess', { origin: 'https://evil.example', port })
    assert.equal(evil.status, 403)
    assert.equal(evil.json.error, 'forbidden origin')
    assert.equal(readFileSync(join(repo, 'c.txt'), 'utf8'), 'sea\n')
    // The same-host origin of the embedding server passes the check (and the save is stale-checked as usual).
    const same = await save({ ...good, expectedSha256: sha256('stale') }, 'sess', { origin: `http://127.0.0.1:${port}`, port })
    assert.equal(same.status, 409)
  } finally { server.close(); server.closeAllConnections?.() }
})

test('POST /v1/save is rate limited per session (429 after 30 in 10 s)', async () => {
  const body = { path: 'c.txt', content: 'sea\n', expectedSha256: sha256('sea\n') }
  for (let i = 0; i < 30; i++) {
    const r = await save(body, 'lim')
    assert.equal(r.status, 200, `request ${i + 1}: ${JSON.stringify(r.json)}`)
  }
  const limited = await save(body, 'lim')
  assert.equal(limited.status, 429)
  assert.equal(limited.json.busy, true)
  assert.equal(limited.headers['retry-after'], '1')
  // Another session has its own bucket.
  assert.equal((await save(body, 'sess')).status, 200)
})

test('other POST routes are still 405 and nothing else changed', async () => {
  for (const path of ['/v1/stage', '/v1/unstage', '/v1/commit-now', '/v1/refs', '/v1/checkout', '/v1/sides', '/v1/file', '/v1/snapshot']) {
    const r = await call(path + '?session=sess', { method: 'POST', body: { paths: ['n.txt'] } })
    assert.equal(r.status, 405, path)
    assert.match(r.headers.allow, /GET/)
  }
  // No body: the 405 is sent without reading one, and a reset of a reused keep-alive socket would only be test noise.
  for (const method of ['PUT', 'DELETE', 'PATCH']) assert.equal((await call('/v1/save?session=sess', { method })).status, 405, method)
  assert.equal((await call('/v1/save?session=sess')).status, 404, 'save is POST only')
  assert.deepEqual((await call('/v1/snapshot?session=sess')).json.status.staged, [], 'nothing was staged')
})
