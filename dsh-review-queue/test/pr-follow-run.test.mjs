import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPrFollow } from '../pr-follow-run.js'

// The PR Follow runner: scan() runs scripts/pr-follow/scan.ps1 through the injected run(), validates the rows, finds each PR's "Review PR <id>" session, sorts.
const PAT = 'secret-pat-123'
const row = (id, over = {}) => ({
  id, repo: 'CTnP-QA', title: 'feat: t' + id, author: { name: 'Bo Li' }, created: '2026-12-01T10:00:00Z',
  required: true, myVote: 0, ...over,
})
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

function setup({ rows = [], sessions = [], env = { AZURE_DEVOPS_EXT_PAT: PAT }, now = () => 1_700_000_000_000, log, result, run: custom, sessionsOf, scanTimeoutMs } = {}) {
  const calls = []
  const lines = []
  const run = custom ?? (async (script, args, opts) => {
    calls.push({ script, name: script.split(/[\\/]/).pop(), args, env: opts?.env, timeoutMs: opts?.timeoutMs })
    return result ?? { code: 0, stdout: JSON.stringify(typeof rows === 'function' ? rows() : rows) }
  })
  const p = createPrFollow({ run, env, scriptsDir: 'S', now, log: log ?? ((l) => lines.push(String(l))), sessionsOf: sessionsOf ?? (async () => sessions), ...(scanTimeoutMs ? { scanTimeoutMs } : {}) })
  return { p, calls, lines }
}

test('scan: without the PAT it answers no-pat and never runs the script', async () => {
  for (const env of [{}, { AZURE_DEVOPS_EXT_PAT: '' }, { OTHER: 'x' }, null]) {
    const { p, calls } = setup({ env })
    assert.deepEqual(await p.scan(), { ok: false, error: 'no-pat' })
    assert.equal(calls.length, 0, JSON.stringify(env))
  }
})

test('scan: runs scan.ps1 from the scripts dir with no extra arguments; the PAT is only in the environment', async () => {
  const { p, calls } = setup({ rows: [], scanTimeoutMs: 4321 })
  await p.scan()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'scan.ps1'); assert.ok(calls[0].script.startsWith('S'), 'the script is under scriptsDir')
  assert.deepEqual([...calls[0].args], [])
  assert.equal(calls[0].env.AZURE_DEVOPS_EXT_PAT, PAT)
  assert.ok(!JSON.stringify(calls[0].args).includes(PAT))
  assert.equal(calls[0].timeoutMs, 4321, 'scanTimeoutMs is the run timeout')
})

test('scan: an empty list is ok with no rows and the scan time of now()', async () => {
  const { p } = setup({ rows: [], now: () => 4242 })
  assert.deepEqual(await p.scan(), { ok: true, scannedAt: 4242, rows: [] })
})

test('scan: a row comes back with its fields, decorated with the status words', async () => {
  const input = row(5, { required: false, myVote: -5 })
  const r = await setup({ rows: [input] }).p.scan()
  assert.equal(r.ok, true); assert.equal(r.rows.length, 1)
  assert.equal(r.rows[0].status, 'Optional, waiting for author')
  assert.deepEqual({ ...r.rows[0], status: undefined }, { ...input, status: undefined })
})

test('scan: a script that exits non-zero, times out, prints junk or throws is scan-failed', async () => {
  const cases = {
    'non-zero exit': { result: { code: 1, stdout: '', stderr: 'pr-follow scan: failed (HttpRequestException, http 401)' } },
    'timeout': { result: { code: 1, stdout: '', timedOut: true } },
    'unparsable stdout': { result: { code: 0, stdout: 'nope' } },
    'empty stdout': { result: { code: 0, stdout: '' } },
    'an object, not an array': { result: { code: 0, stdout: '{"id":1}' } },
    'null': { result: { code: 0, stdout: 'null' } },
    'a string': { result: { code: 0, stdout: '"x"' } },
    'a thrown runner': { run: async () => { throw new Error('spawn failed') } },
    'a rejected runner with junk': { run: async () => Promise.reject('x') },
    'no result at all': { run: async () => undefined },
  }
  for (const [name, c] of Object.entries(cases)) {
    const { p } = setup(c)
    assert.deepEqual(await p.scan(), { ok: false, error: 'scan-failed' }, name)
  }
})

test('scan: the log line of a failed scan names pr-follow, and no log line ever carries the PAT', async () => {
  for (const result of [{ code: 1, stdout: '', timedOut: true }, { code: 1, stdout: '' }, { code: 1, stdout: '', stderr: 'pr-follow scan: failed (HttpRequestException, http 401)' }]) {
    const { p, lines } = setup({ result })
    await p.scan()
    assert.ok(lines.length >= 1, 'a failed scan is logged: ' + JSON.stringify(result))
    assert.ok(lines.some((l) => /pr-follow/.test(l)), lines.join('|'))
    assert.ok(lines.every((l) => !l.includes(PAT)), 'no PAT in the log')
  }
  for (const result of [{ code: 0, stdout: 'nope' }, { code: 0, stdout: '{}' }]) {
    const { p, lines } = setup({ result })
    await p.scan()
    assert.ok(lines.every((l) => !l.includes(PAT)), 'no PAT in the log of ' + JSON.stringify(result))
  }
  const ok = setup({ rows: [row(1)] })
  await ok.p.scan()
  assert.ok(ok.lines.every((l) => !l.includes(PAT)))
  const thrown = setup({ run: async () => { throw new Error('boom ' + PAT) } })
  await thrown.p.scan()
  assert.ok(thrown.lines.every((l) => !l.includes(PAT)), 'not even through an exception text')
})

test('scan never rejects: a logger that throws still ends in scan-failed', async () => {
  const { p } = setup({ result: { code: 1, stdout: '' }, log: () => { throw new Error('log down') } })
  assert.deepEqual(await p.scan(), { ok: false, error: 'scan-failed' })
})

test('scan: single flight, two overlapping calls share one run and one answer; a later call runs again', async () => {
  const gate = deferred()
  let runs = 0
  const run = async () => { runs++; await gate.promise; return { code: 0, stdout: JSON.stringify([row(1)]) } }
  const { p } = setup({ run })
  const a = p.scan(), b = p.scan()
  gate.resolve()
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(runs, 1)
  assert.deepEqual(ra, rb)
  await p.scan()
  assert.equal(runs, 2, 'the flight is over, so the next scan runs the script again')
})

test('scan: a failed scan does not block the next one', async () => {
  let n = 0
  const run = async () => (++n === 1 ? { code: 1, stdout: '' } : { code: 0, stdout: JSON.stringify([row(1)]) })
  const { p } = setup({ run })
  assert.equal((await p.scan()).error, 'scan-failed')
  assert.equal((await p.scan()).ok, true)
})

test('rows: junk entries and a bad id are dropped, good rows stay', async () => {
  const junk = [null, undefined, 'x', 5, [], {}, { repo: 'CTnP-QA' }, row(0), row(-3), row(1.5), row('12'), row(null), row(undefined), row(NaN), row(true), row(2)]
  const r = await setup({ rows: junk }).p.scan()
  assert.equal(r.ok, true)
  assert.deepEqual(r.rows.map((x) => x.id), [2])
})

test('rows: a hostile or missing repo name drops the row', async () => {
  const bad = ['x"><script>alert(1)</script>', '../../etc', 'a b', '', 'a'.repeat(65), 'repo\n', 'repo;calc', 'a/b', undefined, null, 7, ['CTnP-QA']]
  const rows = [...bad.map((repo, i) => row(100 + i, { repo })), row(1, { repo: 'CTnP-QA' }), row(2, { repo: 'a.b_c-D9' }), row(3, { repo: 'a'.repeat(64) })]
  const r = await setup({ rows }).p.scan()
  assert.deepEqual(r.rows.map((x) => x.id).sort((a, b) => a - b), [1, 2, 3])
})

test('rows: junk in the text fields never throws; a kept row has a string title and an author with a string name', async () => {
  const rows = [row(1), row(2, { title: 42 }), row(3, { title: null }), row(4, { author: 'x' }), row(5, { author: null }), row(6, { author: { name: 7 } }), row(7, { author: undefined }), row(8, { created: 5 })]
  const r = await setup({ rows }).p.scan()
  assert.equal(r.ok, true)
  assert.ok(r.rows.some((x) => x.id === 1), 'the good row is kept')
  for (const x of r.rows) {
    assert.equal(typeof x.title, 'string', 'title of ' + x.id)
    assert.equal(typeof x.author?.name, 'string', 'author name of ' + x.id)
  }
})

test('rows: a hostile title stays one plain string (the client shows it as text)', async () => {
  const title = '<img src=x onerror=alert(1)>'
  const r = await setup({ rows: [row(9, { title })] }).p.scan()
  assert.equal(r.rows[0].title, title)
  assert.equal(typeof r.rows[0].title, 'string')
})

test('rows: required reviews first, then the oldest PR (smallest id) first', async () => {
  const r = await setup({ rows: [row(30, { required: false }), row(20), row(10, { required: false }), row(25)] }).p.scan()
  assert.deepEqual(r.rows.map((x) => x.id), [20, 25, 10, 30])
})

test('rows: all four status words come out of the vote and the role', async () => {
  const r = await setup({ rows: [row(1, { required: true, myVote: 0 }), row(2, { required: true, myVote: -5 }), row(3, { required: false, myVote: 0 }), row(4, { required: false, myVote: -5 })] }).p.scan()
  assert.deepEqual(r.rows.map((x) => [x.id, x.status]), [[1, 'Required, not voted'], [2, 'Required, waiting for author'], [3, 'Optional, not voted'], [4, 'Optional, waiting for author']])
})

const sess = (sessionId, title, running = false) => ({ sessionId, title, running })

test('sessions: a "Review PR <id>" session adds its id and running flag to that row only', async () => {
  const r = await setup({ rows: [row(12), row(13)], sessions: [sess('s12', 'Review PR 12', true), sess('x', 'Something else')] }).p.scan()
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x]))
  assert.equal(by[12].sessionId, 's12'); assert.equal(by[12].sessionRunning, true)
  assert.ok(!('sessionId' in by[13])); assert.ok(!('sessionRunning' in by[13]))
})

test('sessions: "Review PR 12" does not belong to PR 123, and "Review PR 123" does not belong to PR 12', async () => {
  const r = await setup({ rows: [row(12), row(123)], sessions: [sess('s12', 'Review PR 12'), sess('s123', 'Review PR 123')] }).p.scan()
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x]))
  assert.equal(by[12].sessionId, 's12'); assert.equal(by[123].sessionId, 's123')
  const only = await setup({ rows: [row(123)], sessions: [sess('s12', 'Review PR 12')] }).p.scan()
  assert.ok(!('sessionId' in only.rows[0]), 'PR 123 has no session when only PR 12 has one')
})

test('sessions: the title must be exactly "Review PR <id>" (no other case, no suffix, no prefix)', async () => {
  const r = await setup({ rows: [row(1), row(2), row(3), row(4)], sessions: [sess('s1', 'Review PR 1'), sess('s2', 'REVIEW PR 2: fix the thing'), sess('s3', 'PR 3'), sess('s4', 'My Review PR 4')] }).p.scan()
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x]))
  assert.equal(by[1].sessionId, 's1'); assert.ok(!('sessionId' in by[2]), 'a suffix or another case is no review session')
  assert.ok(!('sessionId' in by[3]), 'the PR chase title "PR 3" is not a review session')
  assert.ok(!('sessionId' in by[4]), 'the title must start with Review PR')
})

test('sessions: an idle session is preferred over a running one, whatever the order', async () => {
  for (const sessions of [[sess('idle', 'Review PR 5'), sess('busy', 'Review PR 5', true)], [sess('busy', 'Review PR 5', true), sess('idle', 'Review PR 5')]]) {
    const r = await setup({ rows: [row(5)], sessions }).p.scan()
    assert.equal(r.rows[0].sessionId, 'idle'); assert.equal(r.rows[0].sessionRunning, false)
  }
  for (const sessions of [[sess('busy', 'Review PR 5', true)]]) {
    const r = await setup({ rows: [row(5)], sessions }).p.scan()
    assert.equal(r.rows[0].sessionId, 'busy'); assert.equal(r.rows[0].sessionRunning, true, 'a lone running session is still linked')
  }
  const idle = await setup({ rows: [row(5)], sessions: [sess('i1', 'Review PR 5'), sess('i2', 'Review PR 5')] }).p.scan()
  assert.equal(idle.rows[0].sessionRunning, false); assert.equal(typeof idle.rows[0].sessionId, 'string')
})

test('sessions: junk entries of the list are skipped', async () => {
  const sessions = [null, undefined, 'x', 7, {}, { title: 'Review PR 5' }, { sessionId: '', title: 'Review PR 5' }, { sessionId: 9, title: 'Review PR 5' }, { sessionId: 'ok', title: null }, sess('good', 'Review PR 5')]
  const r = await setup({ rows: [row(5)], sessions }).p.scan()
  assert.equal(r.rows[0].sessionId, 'good')
})

test('sessions: an unreadable list (throws, rejects, not an array) leaves every row without session fields and the scan ok', async () => {
  const lists = { throws: () => { throw new Error('x') }, rejects: async () => { throw new Error('x') }, undefined: async () => undefined, object: async () => ({ items: [] }), string: async () => 'x', null: async () => null }
  for (const [name, sessionsOf] of Object.entries(lists)) {
    const r = await setup({ rows: [row(1), row(2)], sessionsOf }).p.scan()
    assert.equal(r.ok, true, name); assert.equal(r.rows.length, 2, name)
    for (const x of r.rows) { assert.ok(!('sessionId' in x), name); assert.ok(!('sessionRunning' in x), name) }
  }
})

test('sessions: the list is read once per scan, not once per row', async () => {
  let reads = 0
  await setup({ rows: [row(1), row(2), row(3)], sessionsOf: async () => { reads++; return [] } }).p.scan()
  assert.equal(reads, 1)
})

test('sessions: without a sessionsOf the scan still works and the rows have no session fields', async () => {
  const p = createPrFollow({ run: async () => ({ code: 0, stdout: JSON.stringify([row(1)]) }), env: { AZURE_DEVOPS_EXT_PAT: PAT }, scriptsDir: 'S', log() {} })
  const r = await p.scan()
  assert.equal(r.ok, true); assert.ok(!('sessionId' in r.rows[0]))
})
