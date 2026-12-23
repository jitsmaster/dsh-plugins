import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPrFollow } from '../pr-follow-run.js'

// Round 2 of the PR Follow runner: archiveApproved() archives the "Review PR <id>" session of a PR the user approved (vote 5 or 10), asking scripts/pr-follow/votes.ps1;
// scan() runs it after a successful scan and reports archived: [ids]; startWatch(minutes) runs it from a timer. Everything is injected.
const PAT = 'secret-pat-123'
const row = (id, over = {}) => ({
  id, repo: 'CTnP-QA', title: 'feat: t' + id, author: { name: 'Bo Li' }, created: '2026-12-01T10:00:00Z',
  required: true, myVote: 0, ...over,
})
const sess = (sessionId, title, running = false) => ({ sessionId, title, running })
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }
const tick = () => new Promise((r) => setImmediate(r))
const idsOf = (call) => String(call.args[call.args.indexOf('-Ids') + 1]).split(',').map(Number).sort((a, b) => a - b)

/**
 * votes: { [id]: myVote } for the ids that exist; a PR that is not listed is missing from the output.
 * The session list shrinks as sessions are archived, like the real one.
 */
function setup({
  sessions = [], votes = {}, rows = [], env = { AZURE_DEVOPS_EXT_PAT: PAT }, votesRaw, votesResult, runThrows, archiveThrowsFor = [], noArchive = false,
  sessionsOf, log, voteGate, scanRows, every, now = () => 1_700_000_000_000, archiveHook,
} = {}) {
  const archived = []; const calls = []; const lines = []
  const live = sessions.slice()
  const run = async (script, args, opts) => {
    const name = script.split(/[\\/]/).pop()
    calls.push({ name, script, args, env: opts?.env, timeoutMs: opts?.timeoutMs })
    if (runThrows) throw new Error('spawn failed ' + PAT)
    if (name === 'scan.ps1') return { code: 0, stdout: JSON.stringify(scanRows ?? rows) }
    if (name === 'votes.ps1') {
      if (voteGate) await voteGate.promise
      if (votesResult) return votesResult
      if (votesRaw !== undefined) return { code: 0, stdout: votesRaw }
      const asked = String(args[args.indexOf('-Ids') + 1]).split(',').map(Number)
      const out = asked.filter((id) => id in votes).map((id) => ({ id, myVote: votes[id] }))
      return { code: 0, stdout: JSON.stringify(out) }
    }
    throw new Error('unexpected script ' + name)
  }
  const p = createPrFollow({
    run, env, scriptsDir: 'S', now, log: log ?? ((l) => lines.push(String(l))),
    sessionsOf: sessionsOf ?? (async () => live.filter((s) => !archived.includes(s?.sessionId))),
    ...(noArchive ? {} : { archiveSession: async (id) => { if (archiveThrowsFor.includes(id)) throw new Error('archive failed ' + PAT); archived.push(id); await archiveHook?.(id) } }),
    ...(every ? { every } : {}),
  })
  return { p, archived, calls, lines, votesCalls: () => calls.filter((c) => c.name === 'votes.ps1') }
}

// ---- which sessions are asked about ---------------------------------------------------------------------------------------------------------

test('archiveApproved with no "Review PR" session never runs a script and answers an empty list', async () => {
  const { p, calls } = setup({ sessions: [sess('a', 'Something else'), sess('b', 'PR 5'), sess('c', 'After Review PR 5')] })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.equal(calls.length, 0)
})

test('archiveApproved ignores a title that is not exactly "Review PR <n>": any suffix, other case or padding is no review session', async () => {
  const titles = ['Review PR 12a', 'Review PR 12<script>', 'Review PR 12.5', 'Review PR 12_x', 'Review PR 1234567890', 'Review PR 12: fix', 'Review PR 12-x', 'Review PR 12 - again', 'review pr 12', ' Review PR 12']
  const { p, archived, calls } = setup({ sessions: titles.map((t, i) => sess('s' + i, t)), votes: { 12: 10, 1234567890: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.equal(calls.length, 0, 'no vote lookup for a title that is no review title')
  assert.deepEqual(archived, [])
  const ok = setup({ sessions: [sess('a', 'Review PR 12: fix'), sess('b', 'Review PR 12-x'), sess('c', 'Review PR 12')], votes: { 12: 10 } })
  assert.deepEqual((await ok.p.archiveApproved()).archived, [12])
  assert.deepEqual(ok.archived, ['c'], 'only the exact title')
})

test('archiveApproved asks votes.ps1 for the unique ids of the review sessions: -Ids "a,b", the PAT only in the environment, a timeout', async () => {
  const { p, votesCalls } = setup({ sessions: [sess('a', 'Review PR 7'), sess('b', 'Review PR 9'), sess('c', 'Review PR 7'), sess('d', 'Other')] })
  await p.archiveApproved()
  const calls = votesCalls()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].script.startsWith('S')); assert.deepEqual(idsOf(calls[0]), [7, 9])
  assert.equal(calls[0].args[0], '-Ids'); assert.equal(calls[0].args.length, 2)
  assert.match(calls[0].args[1], /^\d+(,\d+)*$/, 'integers only, comma separated')
  assert.equal(calls[0].env.AZURE_DEVOPS_EXT_PAT, PAT); assert.ok(!JSON.stringify(calls[0].args).includes(PAT))
  assert.ok(Number.isFinite(calls[0].timeoutMs) && calls[0].timeoutMs > 0)
})

test('a running session is skipped entirely: it is not even asked about, and a list of running sessions runs nothing', async () => {
  const mixed = setup({ sessions: [sess('run', 'Review PR 9', true), sess('idle', 'Review PR 8')], votes: { 8: 10, 9: 10 } })
  assert.deepEqual(await mixed.p.archiveApproved(), { ok: true, archived: [8] })
  assert.deepEqual(idsOf(mixed.votesCalls()[0]), [8])
  assert.deepEqual(mixed.archived, ['idle'])
  const onlyRunning = setup({ sessions: [sess('run', 'Review PR 9', true)], votes: { 9: 10 } })
  assert.deepEqual(await onlyRunning.p.archiveApproved(), { ok: true, archived: [] })
  assert.equal(onlyRunning.calls.length, 0)
})

test('a PR with a running and an idle session: only the idle one is archived, the running one never', async () => {
  const { p, archived } = setup({ sessions: [sess('run', 'Review PR 9', true), sess('idle', 'Review PR 9')], votes: { 9: 5 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [9] })
  assert.deepEqual(archived, ['idle'])
})

test('a session row without a boolean running field is not archived: only running === false counts as idle (fail closed)', async () => {
  for (const missing of [undefined, null, 'false', 0, 'idle']) {
    const row = { sessionId: 'x', title: 'Review PR 9' }
    if (missing !== undefined) row.running = missing
    const { p, archived, calls } = setup({ sessions: [row], votes: { 9: 10 } })
    assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }, String(missing))
    assert.deepEqual(archived, [], String(missing))
    assert.equal(calls.length, 0, 'not even asked about: ' + String(missing))
  }
})

test('duplicate sessions of one PR: one id in the query, every idle session archived, the PR listed once', async () => {
  const { p, archived, votesCalls } = setup({ sessions: [sess('a', 'Review PR 5'), sess('b', 'Review PR 5'), sess('c', 'Review PR 5')], votes: { 5: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [5] })
  assert.deepEqual(idsOf(votesCalls()[0]), [5])
  assert.deepEqual(archived.sort(), ['a', 'b', 'c'])
})

test('junk in the session list is skipped: non-strings, missing ids, other titles; a title with markup is no review session', async () => {
  const sessions = [null, undefined, 'x', 7, {}, { title: 'Review PR 1' }, { sessionId: '', title: 'Review PR 1' }, { sessionId: 9, title: 'Review PR 1' }, { sessionId: 'n', title: null }, { sessionId: 'n2', title: 42 }, { sessionId: 'n3', title: ['Review PR 2'] }, { sessionId: 'n4', title: { toString: () => 'Review PR 3' } }, sess('ok', 'Review PR 7'), sess('bad', 'Review PR 8 <script>alert(1)</script>')]
  const { p, archived, votesCalls } = setup({ sessions, votes: { 1: 10, 2: 10, 3: 10, 7: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [7] })
  assert.deepEqual(idsOf(votesCalls()[0]), [7]); assert.match(votesCalls()[0].args[1], /^\d+$/)
  assert.deepEqual(archived, ['ok'])
})

test('an unreadable session list (throws, rejects, not an array) archives nothing and runs nothing', async () => {
  const lists = { throws: () => { throw new Error('x') }, rejects: async () => { throw new Error('x') }, undefined: async () => undefined, object: async () => ({ items: [] }), string: async () => 'Review PR 5', null: async () => null }
  for (const [name, sessionsOf] of Object.entries(lists)) {
    const { p, calls } = setup({ sessionsOf, votes: { 5: 10 } })
    assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }, name)
    assert.equal(calls.length, 0, name)
  }
})

test('more than 30 review sessions: 30 ids per pass, the rest on the next pass', async () => {
  const sessions = Array.from({ length: 35 }, (_, i) => sess('s' + (i + 1), 'Review PR ' + (i + 1)))
  const every = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [i + 1, 10]))
  const { p, votesCalls } = setup({ sessions, votes: every })
  const first = await p.archiveApproved()
  assert.equal(votesCalls().length, 1)
  const firstIds = idsOf(votesCalls()[0])
  assert.equal(firstIds.length, 30); assert.equal(new Set(firstIds).size, 30)
  assert.ok(firstIds.every((id) => id >= 1 && id <= 35))
  assert.equal(first.archived.length, 30)
  const second = await p.archiveApproved()
  const secondIds = idsOf(votesCalls()[1])
  assert.equal(secondIds.length, 5)
  assert.deepEqual([...firstIds, ...secondIds].sort((a, b) => a - b), Array.from({ length: 35 }, (_, i) => i + 1), 'together every PR was asked once')
  assert.equal(second.archived.length, 5)
})

test('a votes script that answers for more PRs than were asked about archives only the asked ones (the rest wait for the next pass)', async () => {
  const sessions = Array.from({ length: 35 }, (_, i) => sess('s' + (i + 1), 'Review PR ' + (i + 1)))
  const everyone = JSON.stringify(Array.from({ length: 35 }, (_, i) => ({ id: i + 1, myVote: 10 })))
  const { p, archived, votesCalls } = setup({ sessions, votesRaw: everyone })
  const r = await p.archiveApproved()
  const asked = idsOf(votesCalls()[0])
  assert.equal(asked.length, 30)
  assert.deepEqual([...r.archived].sort((a, b) => a - b), asked, 'exactly the asked PRs')
  assert.equal(archived.length, 30)
})
// ---- which votes archive -----------------------------------------------------------------------------------------------------------------

test('vote 5 (approved with suggestions) and 10 (approved) archive the session, and the PR is in the answer', async () => {
  const { p, archived } = setup({ sessions: [sess('a', 'Review PR 1'), sess('b', 'Review PR 2')], votes: { 1: 5, 2: 10 } })
  const r = await p.archiveApproved()
  assert.equal(r.ok, true); assert.deepEqual([...r.archived].sort((x, y) => x - y), [1, 2])
  assert.deepEqual(archived.sort(), ['a', 'b'])
})

test('no vote, waiting for author and rejected never archive; neither does a PR the votes script did not return', async () => {
  const { p, archived } = setup({ sessions: [sess('a', 'Review PR 1'), sess('b', 'Review PR 2'), sess('c', 'Review PR 3'), sess('d', 'Review PR 4')], votes: { 1: 0, 2: -5, 3: -10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.deepEqual(archived, [])
})

test('a vote that is not the number 5 or 10 (strings, null, 6, 1) archives nothing', async () => {
  const stdout = JSON.stringify([{ id: 1, myVote: '10' }, { id: 2, myVote: null }, { id: 3, myVote: 6 }, { id: 4 }, { id: 5, myVote: [10] }])
  const { p, archived } = setup({ sessions: [1, 2, 3, 4, 5].map((n) => sess('s' + n, 'Review PR ' + n)), votesRaw: stdout })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }); assert.deepEqual(archived, [])
})

test('only rows for the asked ids count: an id nobody asked about, a string id or a junk row never archives a session', async () => {
  const stdout = JSON.stringify([null, 'x', 5, [], { id: '5', myVote: 10 }, { id: 5.5, myVote: 10 }, { id: 99, myVote: 10 }, { myVote: 10 }, { id: 5, myVote: 0 }])
  const { p, archived } = setup({ sessions: [sess('s5', 'Review PR 5'), sess('run99', 'Review PR 99', true)], votesRaw: stdout })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.deepEqual(archived, [], 'the running session of PR 99 is untouched even though the output names PR 99')
})

test('a votes output that is junk (not JSON, an object, null, empty), a failing script, a timeout, or a thrown runner archives nothing and never throws', async () => {
  const cases = {
    'not json': { votesRaw: 'nope' }, 'an object': { votesRaw: '{"id":1,"myVote":10}' }, 'null': { votesRaw: 'null' }, 'empty': { votesRaw: '' }, 'a string': { votesRaw: '"x"' },
    'non-zero exit': { votesResult: { code: 1, stdout: JSON.stringify([{ id: 1, myVote: 10 }]), stderr: 'pr-follow votes: failed' } },
    'timeout': { votesResult: { code: 1, stdout: '', timedOut: true } },
    'no stdout at all': { votesResult: { code: 0, stdout: undefined } },
    'thrown runner': { runThrows: true },
  }
  for (const [name, c] of Object.entries(cases)) {
    const { p, archived } = setup({ sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 }, ...c })
    const r = await p.archiveApproved()
    assert.deepEqual(r, { ok: true, archived: [] }, name); assert.deepEqual(archived, [], name)
  }
})

test('without the PAT nothing is archived and votes.ps1 is not run', async () => {
  for (const env of [{}, { AZURE_DEVOPS_EXT_PAT: '' }, null]) {
    const { p, calls, archived } = setup({ env, sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 } })
    assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }, JSON.stringify(env))
    assert.equal(calls.length, 0); assert.deepEqual(archived, [])
  }
})

test('without the PAT a pass reads no sessions, runs nothing and logs nothing, from archiveApproved and from the timer alike', async () => {
  for (const env of [{}, { AZURE_DEVOPS_EXT_PAT: '' }, null]) {
    let reads = 0
    let tickFn
    const { p, calls, lines, archived } = setup({ env, votes: { 1: 10 }, every: (fn) => { tickFn = fn; return () => {} }, sessionsOf: async () => { reads++; return [sess('s1', 'Review PR 1')] } })
    assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }, JSON.stringify(env))
    p.startWatch(2)
    await tickFn(); await tick()
    assert.equal(reads, 0, 'no session is read'); assert.equal(calls.length, 0); assert.deepEqual(lines, []); assert.deepEqual(archived, [])
  }
})

test('without an archiveSession nothing is archived and the answer is still ok', async () => {
  const { p } = setup({ noArchive: true, sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
})

test('an archiveSession that throws for one session does not stop the others, and that PR is not counted', async () => {
  const { p, archived } = setup({ sessions: [sess('s1', 'Review PR 1'), sess('s2', 'Review PR 2'), sess('s3', 'Review PR 3')], votes: { 1: 10, 2: 10, 3: 5 }, archiveThrowsFor: ['s2'] })
  const r = await p.archiveApproved()
  assert.equal(r.ok, true); assert.deepEqual([...r.archived].sort((a, b) => a - b), [1, 3])
  assert.deepEqual(archived.sort(), ['s1', 's3'])
})

test('archiveApproved never rejects, even when the logger throws', async () => {
  const { p } = setup({ sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 }, log: () => { throw new Error('log down') } })
  assert.equal((await p.archiveApproved()).ok, true)
})

test('a session that is archived is not asked about again on the next pass', async () => {
  const { p, votesCalls } = setup({ sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 } })
  assert.deepEqual((await p.archiveApproved()).archived, [1])
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.equal(votesCalls().length, 1, 'no session is left, so no script runs')
})

// ---- logging -----------------------------------------------------------------------------------------------------------------------------

test('each archive is logged as exactly "pr-follow: archived session for PR <id>"; no title, session id, name or PAT is in any line', async () => {
  const { p, lines } = setup({ sessions: [sess('sess-secret-1', 'Review PR 5')], votes: { 5: 10 } })
  await p.archiveApproved()
  const archivedLines = lines.filter((l) => /archived/i.test(l))
  assert.deepEqual(archivedLines, ['pr-follow: archived session for PR 5'])
  for (const l of lines) for (const leak of ['Mallory', '<b>', 'sess-secret-1', PAT, 'Review PR 5']) assert.ok(!l.includes(leak), l)
})

test('no line of any failure path carries the PAT', async () => {
  const paths = [
    setup({ sessions: [sess('s1', 'Review PR 1')], runThrows: true }),
    setup({ sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 }, archiveThrowsFor: ['s1'] }),
    setup({ sessions: [sess('s1', 'Review PR 1')], votesResult: { code: 1, stdout: '', stderr: 'denied ' + PAT } }),
    setup({ sessions: [sess('s1', 'Review PR 1')], votesRaw: 'junk ' + PAT }),
  ]
  for (const s of paths) { await s.p.archiveApproved(); assert.ok(s.lines.every((l) => !l.includes(PAT))) }
})

// ---- one pass at a time -----------------------------------------------------------------------------------------------------------------

test('a call while a pass is running shares it: one votes.ps1 run, one archive, the same answer; a later call runs again', async () => {
  const gate = deferred()
  let t = 1_700_000_000_000
  const { p, votesCalls, archived } = setup({ now: () => t, sessions: [sess('s1', 'Review PR 1'), sess('s2', 'Review PR 2')], votes: { 1: 10, 2: 0 }, voteGate: gate })
  const a = p.archiveApproved(); const b = p.archiveApproved()
  await tick(); gate.resolve()
  const [ra, rb] = await Promise.all([a, b])
  assert.deepEqual(ra, { ok: true, archived: [1] }); assert.deepEqual(ra, rb)
  assert.equal(votesCalls().length, 1); assert.deepEqual(archived, ['s1'])
  t += 11 * 60_000 // past the vote backoff of the unapproved PR 2
  await p.archiveApproved()
  assert.equal(votesCalls().length, 2, 'the flight is over, so the next call runs again')
})

// ---- scan() runs it ---------------------------------------------------------------------------------------------------------------------

test('scan adds archived: [ids] only when something was archived, so a plain scan answer has no archived key', async () => {
  const none = setup({ rows: [row(1)], sessions: [sess('s500', 'Review PR 500')], votes: { 500: 0 } })
  const r0 = await none.p.scan()
  assert.equal(r0.ok, true); assert.ok(!('archived' in r0), JSON.stringify(Object.keys(r0)))
  const nothing = setup({ rows: [row(1)] })
  assert.ok(!('archived' in await nothing.p.scan()))
})

test('scan archives the session of an approved PR that is not in the list and reports it in archived; the rows are the scanned ones', async () => {
  const { p, archived } = setup({ rows: [row(1), row(2)], sessions: [sess('s500', 'Review PR 500'), sess('s1', 'Review PR 1')], votes: { 500: 10, 1: 0 } })
  const r = await p.scan()
  assert.equal(r.ok, true); assert.deepEqual(r.archived, [500]); assert.deepEqual(r.rows.map((x) => x.id), [1, 2])
  assert.deepEqual(archived, ['s500'])
  assert.equal(r.rows.find((x) => x.id === 1).sessionId, 's1', 'the other session still links')
})

test('a row whose review session a pass it joined archived loses its session fields', async () => {
  const gate = deferred()
  const { p } = setup({ rows: [row(12), row(13)], sessions: [sess('s12', 'Review PR 12'), sess('s13', 'Review PR 13')], votes: { 12: 10, 13: 0 }, voteGate: gate })
  const timerPass = p.archiveApproved() // already running when the scan arrives: the scan shares it (and its lookups, which cover the listed PRs too)
  await tick()
  const scanning = p.scan()
  await tick(); gate.resolve()
  await timerPass
  const r = await scanning
  assert.deepEqual(r.archived, [12])
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x]))
  assert.ok(!('sessionId' in by[12]) && !('sessionRunning' in by[12]), 'no link to an archived session')
  assert.equal(by[13].sessionId, 's13')
})

test('a scan reads the session list once for its rows and the archive pass, plus one fresh look per archive', async () => {
  let reads = 0
  const live = [sess('s500', 'Review PR 500'), sess('s1', 'Review PR 1')]
  const gone = []
  const { p } = setup({ rows: [row(1)], votes: { 500: 10, 1: 0 }, sessionsOf: async () => { reads++; return live.filter((s) => !gone.includes(s.sessionId)) } })
  await p.scan()
  assert.equal(reads, 2, 'one shared read, one fresh look before the single archive')
  reads = 0
  const quiet = setup({ rows: [row(1)], votes: { 1: 0 }, sessionsOf: async () => { reads++; return [sess('s1', 'Review PR 1')] } })
  await quiet.p.scan()
  assert.equal(reads, 1, 'no archive, no fresh look')
})

test('a scan asks votes.ps1 only about the review sessions whose PR is not in its rows (the listed PRs are unapproved by construction)', async () => {
  const { p, votesCalls } = setup({ rows: [row(1), row(2)], sessions: [sess('s1', 'Review PR 1'), sess('s2', 'Review PR 2'), sess('s500', 'Review PR 500')], votes: { 500: 10 } })
  const r = await p.scan()
  assert.equal(votesCalls().length, 1); assert.deepEqual(idsOf(votesCalls()[0]), [500])
  assert.deepEqual(r.archived, [500])
})

test('a scan whose rows cover every review session runs no votes script, while the timer pass still asks about them', async () => {
  const { p, votesCalls } = setup({ rows: [row(1)], sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 } })
  await p.scan()
  assert.equal(votesCalls().length, 0)
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [1] })
  assert.deepEqual(idsOf(votesCalls()[0]), [1])
})

test('a failed scan archives nothing and runs no votes script', async () => {
  const calls = []
  const p = createPrFollow({
    run: async (script) => { calls.push(script.split(/[\\/]/).pop()); return { code: 1, stdout: '' } }, env: { AZURE_DEVOPS_EXT_PAT: PAT }, scriptsDir: 'S', log() {},
    sessionsOf: async () => [sess('s500', 'Review PR 500')], archiveSession: async () => { throw new Error('must not archive') },
  })
  assert.deepEqual(await p.scan(), { ok: false, error: 'scan-failed' })
  assert.deepEqual(calls, ['scan.ps1'])
})

test('scan still answers its rows when the archive pass fails (votes script down, archive throws)', async () => {
  for (const o of [{ votesResult: { code: 1, stdout: '' } }, { votes: { 500: 10 }, archiveThrowsFor: ['s500'] }, { runThrows: false, votesRaw: 'junk' }]) {
    const { p } = setup({ rows: [row(1)], sessions: [sess('s500', 'Review PR 500')], ...o })
    const r = await p.scan()
    assert.equal(r.ok, true, JSON.stringify(o)); assert.deepEqual(r.rows.map((x) => x.id), [1]); assert.ok(!('archived' in r))
  }
})

test('scan answers the same rows and archived list to two overlapping callers, with one archive pass', async () => {
  const gate = deferred()
  const { p, votesCalls } = setup({ rows: [row(1)], sessions: [sess('s500', 'Review PR 500')], votes: { 500: 10 }, voteGate: gate })
  const a = p.scan(); const b = p.scan()
  await tick(); gate.resolve()
  const [ra, rb] = await Promise.all([a, b])
  assert.deepEqual(ra, rb); assert.deepEqual(ra.archived, [500]); assert.equal(votesCalls().length, 1)
})

// ---- startWatch / dispose ----------------------------------------------------------------------------------------------------------------

function fakeEvery() {
  const timers = []
  const every = (fn, ms) => { const t = { fn, ms, cancelled: 0 }; timers.push(t); return () => { t.cancelled++ } }
  return { every, timers }
}

test('startWatch(2) schedules one pass every 2 minutes through every(fn, ms), and the pass is archiveApproved', async () => {
  const { every, timers } = fakeEvery()
  const { p, archived, votesCalls } = setup({ every, sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 } })
  assert.equal(typeof p.startWatch, 'function')
  const stop = p.startWatch(2)
  assert.equal(timers.length, 1); assert.equal(timers[0].ms, 120_000)
  assert.equal(typeof stop, 'function')
  assert.equal(votesCalls().length, 0, 'nothing runs before the first tick')
  await timers[0].fn()
  for (let i = 0; i < 20; i++) await tick() // the tick may start the pass without returning it
  assert.equal(votesCalls().length, 1); assert.deepEqual(archived, ['s1'])
})

test('startWatch takes fractional and large minute values as minutes * 60000', () => {
  for (const [minutes, ms] of [[1, 60_000], [0.5, 30_000], [1440, 86_400_000]]) {
    const { every, timers } = fakeEvery()
    setup({ every }).p.startWatch(minutes)
    assert.equal(timers[0].ms, ms, String(minutes))
  }
})

test('startWatch(0), a negative, NaN, Infinity or a non-number never schedules and returns a harmless function', () => {
  for (const minutes of [0, -1, -0.5, NaN, Infinity, '2', '', null, undefined, true, {}, [2]]) {
    const { every, timers } = fakeEvery()
    const stop = setup({ every }).p.startWatch(minutes)
    assert.equal(timers.length, 0, String(typeof minutes) + ' ' + String(minutes))
    assert.equal(typeof stop, 'function'); assert.equal(stop(), undefined)
  }
})

test('calling startWatch twice does not schedule twice', () => {
  const { every, timers } = fakeEvery()
  const { p } = setup({ every })
  p.startWatch(2); p.startWatch(2); p.startWatch(5)
  assert.equal(timers.length, 1)
})

test('dispose cancels the timer; the cancel function returned by startWatch does too', () => {
  const a = fakeEvery()
  const first = setup({ every: a.every }).p
  first.startWatch(2)
  assert.equal(typeof first.dispose, 'function')
  first.dispose()
  assert.equal(a.timers[0].cancelled, 1)
  const b = fakeEvery()
  const second = setup({ every: b.every }).p
  const stop = second.startWatch(2)
  stop()
  assert.equal(b.timers[0].cancelled, 1)
})

test('dispose without a watch is a no-op', () => {
  const { p } = setup({})
  assert.equal(p.dispose(), undefined)
})

test('a pass of the timer that cannot finish (sessions unreadable, runner thrown, archive throws) never produces an unhandled rejection', async () => {
  const seen = []
  const onReject = (e) => { seen.push(e) }
  process.on('unhandledRejection', onReject)
  try {
    for (const o of [{ sessionsOf: async () => { throw new Error('x') } }, { sessions: [sess('s1', 'Review PR 1')], runThrows: true }, { sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 }, archiveThrowsFor: ['s1'] }, { sessions: [sess('s1', 'Review PR 1')], votes: { 1: 10 }, log: () => { throw new Error('log down') } }]) {
      const { every, timers } = fakeEvery()
      setup({ every, ...o }).p.startWatch(1)
      const out = timers[0].fn()
      await Promise.resolve(out)
      await tick(); await tick()
    }
  } finally { process.off('unhandledRejection', onReject) }
  assert.deepEqual(seen, [])
})

test('the default timer is setInterval, unref\'d, at minutes * 60000 ms, and dispose clears it', () => {
  const realSet = globalThis.setInterval; const realClear = globalThis.clearInterval
  const made = []; const cleared = []
  globalThis.setInterval = (fn, ms) => { const h = { fn, ms, unref() { h.unreffed = true; return h } }; made.push(h); return h }
  globalThis.clearInterval = (h) => { cleared.push(h) }
  try {
    const { p } = setup({})
    p.startWatch(3)
    assert.equal(made.length, 1); assert.equal(made[0].ms, 180_000); assert.equal(made[0].unreffed, true)
    p.dispose()
    assert.deepEqual(cleared, [made[0]])
  } finally { globalThis.setInterval = realSet; globalThis.clearInterval = realClear }
})

// ---- the session is checked again right before each archive (a stale idle snapshot never decides) ---------------------------------------------------

/** A session list that changes with each read: the (n+1)th read answers the nth argument, the last one repeats. An Error is thrown, not answered. */
const changing = (...reads) => { let n = 0; const seen = { n: 0 }; return { seen, sessionsOf: async () => { seen.n++; const r = reads[Math.min(n++, reads.length - 1)]; if (r instanceof Error) throw r; return r } } }

test('a session that started running after the first list is not archived: the list is read again right before the archive', async () => {
  const c = changing([sess('a', 'Review PR 5')], [sess('a', 'Review PR 5', true)])
  const { p, archived } = setup({ sessionsOf: c.sessionsOf, votes: { 5: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.deepEqual(archived, []); assert.ok(c.seen.n >= 2, 'a second read happened')
})

test('a session that is gone, was renamed to a longer title or is unreadable at the second look is not archived', async () => {
  for (const second of [[], [sess('a', 'Review PR 5 - reopened')], [sess('a', 'Something else')], [sess('a', 'Review PR 6')], new Error('list failed'), null]) {
    const c = changing([sess('a', 'Review PR 5')], second)
    const { p, archived } = setup({ sessionsOf: c.sessionsOf, votes: { 5: 10, 6: 10 } })
    assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }, String(second))
    assert.deepEqual(archived, [], String(second))
  }
})

test('the one fresh look after the votes checks every candidate: of two sessions of one PR the one that started running meanwhile is kept', async () => {
  const idle = [sess('a', 'Review PR 5'), sess('b', 'Review PR 5')]
  const c = changing(idle, [sess('a', 'Review PR 5'), sess('b', 'Review PR 5', true)])
  const { p, archived } = setup({ sessionsOf: c.sessionsOf, votes: { 5: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [5] })
  assert.deepEqual(archived, ['a'])
})

test('an empty fresh list after the votes is a failed read: nothing is archived and the approved PRs are backed off (not asked again at once)', async () => {
  const c = changing([sess('a', 'Review PR 5'), sess('b', 'Review PR 6')], [])
  const { p, archived, votesCalls } = setup({ sessionsOf: c.sessionsOf, votes: { 5: 10, 6: 5 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.deepEqual(archived, [])
  assert.equal(votesCalls().length, 1)
})

test('after an empty fresh read the backed-off approved PRs are skipped on the next pass until the backoff ends', async () => {
  let t = 1_700_000_000_000
  let reads = 0
  const live = [sess('a', 'Review PR 5')]
  const { p, archived, votesCalls } = setup({ now: () => t, sessionsOf: async () => (++reads === 2 ? [] : live), votes: { 5: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] }) // reads: 1 candidate read, 2 empty fresh read
  assert.deepEqual(archived, [])
  t += 60_000
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.equal(votesCalls().length, 1, 'PR 5 is backed off after the failed read')
  t += 11 * 60_000
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [5] })
  assert.equal(votesCalls().length, 2)
  assert.deepEqual(archived, ['a'])
})

test('an idle session that stays idle is still archived after the fresh look', async () => {
  const same = [sess('a', 'Review PR 5')]
  const c = changing(same, same)
  const { p, archived } = setup({ sessionsOf: c.sessionsOf, votes: { 5: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [5] })
  assert.deepEqual(archived, ['a'])
})

test('an archive the queue refuses (open question, guard) is not counted and the next session is still tried', async () => {
  const { p, archived } = setup({ sessions: [sess('a', 'Review PR 5'), sess('b', 'Review PR 5')], votes: { 5: 10 }, archiveThrowsFor: ['a'] })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [5] })
  assert.deepEqual(archived, ['b'])
})
test('the revalidation read after the votes asks for a fresh list; the per-tick candidate read is the normal one', async () => {
  const asked = []
  const live = [sess('s5', 'Review PR 5')]
  const { p, archived } = setup({ votes: { 5: 10 }, sessionsOf: async (o) => { asked.push(o); return live } })
  await p.archiveApproved()
  assert.deepEqual(archived, ['s5'])
  assert.equal(asked.length, 2, 'the pass read the list and re-read it once before archiving')
  assert.notEqual(asked[0]?.fresh, true, 'candidates come from the normal read')
  assert.equal(asked[1]?.fresh, true, 'the revalidation read is fresh')
})

// ---- one revalidation read per pass, vote backoff, stop ------------------------------------------------------------------------------------------

test('several approved candidates share ONE fresh read after the votes (not one read each); an unreadable read archives nothing', async () => {
  let reads = 0
  const live = [sess('a', 'Review PR 1'), sess('b', 'Review PR 2'), sess('c', 'Review PR 3')]
  const { p, archived } = setup({ votes: { 1: 10, 2: 10, 3: 5 }, sessionsOf: async () => { reads++; return live } })
  assert.deepEqual((await p.archiveApproved()).archived.sort(), [1, 2, 3])
  assert.equal(reads, 2, 'one candidate read, one revalidation read'); assert.deepEqual(archived.sort(), ['a', 'b', 'c'])
  let n = 0
  const bad = setup({ votes: { 1: 10, 2: 10 }, sessionsOf: async () => { if (n++ === 0) return [sess('a', 'Review PR 1'), sess('b', 'Review PR 2')]; throw new Error('down') } })
  assert.deepEqual(await bad.p.archiveApproved(), { ok: true, archived: [] }); assert.deepEqual(bad.archived, [])
})

test('vote backoff: a PR the last pass found unapproved is not asked about again for about 10 minutes, then it is', async () => {
  let t = 1_700_000_000_000
  const { p, votesCalls } = setup({ now: () => t, sessions: [sess('a', 'Review PR 7'), sess('b', 'Review PR 8')], votes: { 7: 0, 8: 0 } })
  await p.archiveApproved()
  assert.equal(votesCalls().length, 1)
  t += 5 * 60_000; await p.archiveApproved()
  assert.equal(votesCalls().length, 1, 'still backed off after 5 minutes')
  t += 6 * 60_000; await p.archiveApproved()
  assert.equal(votesCalls().length, 2, 'asked again after 11 minutes')
  assert.deepEqual(idsOf(votesCalls()[1]), [7, 8])
})

test('vote backoff is per PR: a backed-off PR is left out of the query while a new one is asked; approved PRs are still archived', async () => {
  let t = 1_700_000_000_000
  const live = [sess('a', 'Review PR 7')]
  const { p, votesCalls, archived } = setup({ now: () => t, sessionsOf: async () => live.filter((s) => !archived.includes(s.sessionId)), votes: { 7: 0, 9: 10 } })
  await p.archiveApproved()
  live.push(sess('n', 'Review PR 9')); t += 60_000
  assert.deepEqual((await p.archiveApproved()).archived, [9])
  assert.deepEqual(idsOf(votesCalls()[1]), [9], 'PR 7 is not asked again yet'); assert.deepEqual(archived, ['n'])
})

test('vote backoff map is pruned to the listed PRs: an id that left the list is asked at once when it comes back', async () => {
  let t = 1_700_000_000_000
  let live = [sess('a', 'Review PR 7')]
  const { p, votesCalls } = setup({ now: () => t, sessionsOf: async () => live, votes: { 7: 0 } })
  await p.archiveApproved()
  live = [sess('x', 'Something else')]; t += 60_000; await p.archiveApproved()
  live = [sess('a', 'Review PR 7')]; t += 60_000; await p.archiveApproved()
  assert.equal(votesCalls().length, 2, 'the entry was dropped while PR 7 was not listed')
})

test('vote backoff survives an empty (failed) session read: only a non-empty list prunes the map', async () => {
  let t = 1_700_000_000_000
  let live = [sess('a', 'Review PR 7')]
  const { p, votesCalls } = setup({ now: () => t, sessionsOf: async () => live, votes: { 7: 0 } })
  await p.archiveApproved()
  assert.equal(votesCalls().length, 1)
  live = []; t += 60_000; await p.archiveApproved() // a failed read comes back as []: unknown, not "no PR is listed"
  live = [sess('a', 'Review PR 7')]; t += 60_000; await p.archiveApproved()
  assert.equal(votesCalls().length, 1, 'PR 7 is still backed off after the empty read')
})

test('a failed votes run sets no backoff: the PR is asked again on the next pass', async () => {
  const { p, votesCalls } = setup({ sessions: [sess('a', 'Review PR 7')], votesResult: { code: 1, stdout: '' } })
  await p.archiveApproved(); await p.archiveApproved()
  assert.equal(votesCalls().length, 2)
})

test('an approved PR whose archives all failed or were refused is backed off like an unapproved one; one that archived a session is not', async () => {
  let t = 1_700_000_000_000
  const live = [sess('a', 'Review PR 5'), sess('b', 'Review PR 5'), sess('c', 'Review PR 6'), sess('d', 'Review PR 6')]
  const { p, votesCalls, archived } = setup({
    now: () => t, sessionsOf: async () => live.filter((s) => !archived.includes(s.sessionId)), votes: { 5: 10, 6: 10 }, archiveThrowsFor: ['a', 'b', 'c'],
  })
  assert.deepEqual((await p.archiveApproved()).archived, [6], 'PR 6 archived its second session')
  assert.deepEqual(idsOf(votesCalls()[0]), [5, 6])
  t += 60_000
  await p.archiveApproved()
  assert.equal(votesCalls().length, 2)
  assert.deepEqual(idsOf(votesCalls()[1]), [6], 'PR 5 (every archive refused) is not asked again yet; PR 6 (one archived) is')
  t += 11 * 60_000
  await p.archiveApproved()
  assert.deepEqual(idsOf(votesCalls()[2]), [5, 6], 'both are asked again after the backoff (PR 6 failed its last archive on the second pass)')
})

test('dispose stops the pass: no votes run starts when it happens during the session read, and no archive when it happens during the votes', async () => {
  const gate = deferred()
  const early = setup({ sessionsOf: async () => { await gate.promise; return [sess('a', 'Review PR 5')] }, votes: { 5: 10 } })
  const pass = early.p.archiveApproved(); await tick(); early.p.dispose(); gate.resolve()
  assert.deepEqual(await pass, { ok: true, archived: [] }); assert.equal(early.votesCalls().length, 0); assert.deepEqual(early.archived, [])
  const vg = deferred()
  const late = setup({ sessions: [sess('a', 'Review PR 5')], votes: { 5: 10 }, voteGate: vg })
  const pass2 = late.p.archiveApproved(); await tick(); late.p.dispose(); vg.resolve()
  assert.deepEqual(await pass2, { ok: true, archived: [] }); assert.deepEqual(late.archived, [])
})

test('dispose between two archives of one pass keeps the second session', async () => {
  let ref
  const s = setup({ sessions: [sess('a', 'Review PR 5'), sess('b', 'Review PR 6')], votes: { 5: 10, 6: 10 }, archiveHook: () => ref.dispose() })
  ref = s.p
  await s.p.archiveApproved()
  assert.equal(s.archived.length, 1, 'only the first archive ran')
})

// ---- review fixes: unread titles, no activity stop, cooldown, minimal child env -----------------------------------------------------------------

test('a row whose title could not be read (titleUnread: true) never qualifies for an archive or a vote lookup', async () => {
  const { p, archived, calls } = setup({ sessions: [{ sessionId: 'u', title: 'Review PR 5', running: false, titleUnread: true }], votes: { 5: 10 } })
  assert.deepEqual(await p.archiveApproved(), { ok: true, archived: [] })
  assert.deepEqual(archived, []); assert.equal(calls.length, 0)
})

test('a row with titleUnread: true is not linked to a scan row either', async () => {
  const { p } = setup({ rows: [row(5)], sessions: [{ sessionId: 'u', title: 'Review PR 5', running: false, titleUnread: true }], votes: { 5: 0 } })
  const r = await p.scan()
  assert.ok(!('sessionId' in r.rows[0]))
})

test('the automatic archive passes stopActivity: false to archiveSession', async () => {
  const seen = []
  const p = createPrFollow({
    run: async (script, args) => (script.endsWith('votes.ps1') ? { code: 0, stdout: JSON.stringify([{ id: 5, myVote: 10 }]) } : { code: 0, stdout: '[]' }), env: { AZURE_DEVOPS_EXT_PAT: PAT }, scriptsDir: 'S', log() {},
    sessionsOf: async () => [sess('s5', 'Review PR 5')], archiveSession: async (id, opts) => { seen.push([id, opts]) },
  })
  assert.deepEqual((await p.archiveApproved()).archived, [5])
  assert.deepEqual(seen, [['s5', { stopActivity: false }]])
})

test('a PR in a re-review cooldown is not archived, even when approved and idle', async () => {
  const t = 1_700_000_000_000
  const ctl = []
  const live = [sess('s5', 'Review PR 5')]
  const archived = []
  const p = createPrFollow({
    run: async (script) => (script.endsWith('votes.ps1') ? { code: 0, stdout: JSON.stringify([{ id: 5, myVote: 10 }]) } : { code: 0, stdout: JSON.stringify([row(5)]) }), env: { AZURE_DEVOPS_EXT_PAT: PAT }, scriptsDir: 'S', log() {}, now: () => t,
    sessionsOf: async () => live, archiveSession: async (id) => { archived.push(id) }, sendPrompt: async (...a) => { ctl.push(a) },
  })
  assert.equal((await p.rereview(5)).result, 'prompted') // holds PR 5 for the cooldown
  assert.deepEqual((await p.archiveApproved()).archived, [], 'cooling down: kept')
  assert.deepEqual(archived, [])
})

test('an injected run still receives the env that was given, unchanged', async () => {
  const seam = []
  const given = { AZURE_DEVOPS_EXT_PAT: PAT, SECRET_OTHER: 'x' }
  const p = createPrFollow({ run: async (s, a, o) => { seam.push(o.env); return { code: 0, stdout: '[]' } }, env: given, scriptsDir: 'S', log() {} })
  await p.scan()
  assert.equal(seam[0], given)
})

test('the default runner of PR Follow starts pwsh with a minimal environment: the PAT and the system variables, nothing else', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'pr-follow-env-'))
  try {
    writeFileSync(join(dir, 'scan.ps1'), "Get-ChildItem Env: | ForEach-Object { $_.Name } | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $PSScriptRoot 'names.json')\n'[]'\n")
    const env = { ...process.env, AZURE_DEVOPS_EXT_PAT: PAT, DSH_SECRET_OTHER: 'leak', OPENAI_API_KEY: 'leak2' }
    const p = createPrFollow({ env, scriptsDir: dir, log() {}, sessionsOf: async () => [] })
    assert.equal((await p.scan()).ok, true)
    const names = JSON.parse(readFileSync(join(dir, 'names.json'), 'utf8').replace(/^﻿/, '')).map((n) => String(n).toLowerCase())
    assert.ok(names.includes('azure_devops_ext_pat'), 'the PAT reaches the script')
    assert.ok(names.includes('path'), 'PATH is kept')
    assert.ok(!names.includes('dsh_secret_other') && !names.includes('openai_api_key'), 'unrelated variables are dropped')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('minimalEnv keeps only the allowed names (case-insensitive) that have a value', async () => {
  const { minimalEnv } = await import('../chase-shared.js')
  const out = minimalEnv({ Path: 'p', SYSTEMROOT: 'r', TEMP: '', AZURE_DEVOPS_EXT_PAT: 'x', 'ProgramFiles(x86)': 'pf', OTHER: 'o', COMSPEC: undefined })
  assert.deepEqual(out, { Path: 'p', SYSTEMROOT: 'r', AZURE_DEVOPS_EXT_PAT: 'x', 'ProgramFiles(x86)': 'pf' })
  assert.deepEqual(minimalEnv(null), {})
  const net = { HTTP_PROXY: 'h', https_proxy: 's', No_Proxy: 'n', ALL_PROXY: 'a', SSL_CERT_FILE: 'f', SSL_CERT_DIR: 'd', REQUESTS_CA_BUNDLE: 'r', NODE_EXTRA_CA_CERTS: 'c' }
  assert.deepEqual(minimalEnv({ ...net, OTHER: 'o' }), net, 'proxy and CA variables are kept')
})
