// PR chase wiring (index.js, service.js): config.prChase (default on) builds the runner and the queue gets prChaseScan / prChaseAct; the tunables and the state file.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, readdirSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewQueuePlugin } from '../index.js'

const row = (over = {}) => ({ id: 7, repo: 'CTnP-QA', repoId: 'r', title: 't', sourceBranch: 'task/1-x', mergeStatus: 'succeeded', autoComplete: false, isDraft: false, reviewers: [{ name: 'Laska Fitzhugh', email: 'laska.fitzhugh@ingeniux.com', vote: 0, required: true }], ciRounds: 1, newestBuild: null, buildPolicy: null, blockingFailing: [], activeThreads: 0, stuck: null, ...over })

function setup(t, config = {}, { rows = [row()], env = { AZURE_DEVOPS_EXT_PAT: 'x' }, titles = [], clock } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-'))
  const disposers = []
  const calls = []
  const prompts = []
  const controller = { list: async () => ({ items: titles.map((title, n) => ({ sessionId: 's' + n, projections: { values: { title } } })) }), prompt: async (req) => { prompts.push(req); return {} }, rename: async () => {}, create: async () => ({ sessionId: 'new' }) }
  const ctx = {
    on() {}, get: (name) => (name === 'sessionController' ? controller : undefined), effect: (f) => { disposers.push(f) }, logger: { warn() {}, info() {} },
    inject: (_names, fn) => fn({ effect: (f) => f(), connection: { admit: () => ({}) }, webServer: { register() {} } }),
  }
  const run = async (script, args, opts) => {
    const name = script.split(/[\\/]/).pop(); calls.push({ name, args, input: opts?.input })
    if (name === 'scan.ps1') return { code: 0, stdout: JSON.stringify(rows) }
    if (name === 'dm.ps1') return { code: 0, stdout: '{"ok":true}' }
    return { code: 0, stdout: '{}' }
  }
  const made = createReviewQueuePlugin(ctx, { hub: false, stateDir: dir, prStatus: false, idleResume: false, prChaseDeps: { run, env, ...(clock ? { now: () => clock.t } : {}) }, ...config })
  t.after(async () => { for (const f of disposers.splice(0)) await f()?.(); rmSync(dir, { recursive: true, force: true }) })
  return { ...made, calls, dir, prompts }
}
const arg = (call, name) => call.args[call.args.indexOf(name) + 1]

test('by default the queue has prChaseScan and prChaseAct, and a scan runs scan.ps1 with the default stuck minutes', async (t) => {
  const { queue, calls } = setup(t)
  assert.equal(typeof queue.prChaseScan, 'function'); assert.equal(typeof queue.prChaseAct, 'function')
  const r = await queue.prChaseScan()
  assert.equal(r.ok, true); assert.deepEqual(r.rows.map((x) => x.id), [7])
  assert.equal(arg(calls[0], '-StuckMinutes'), '60')
})

test('prChase: false leaves the queue without the methods', (t) => {
  const { queue } = setup(t, { prChase: false })
  assert.equal(queue.prChaseScan, undefined); assert.equal(queue.prChaseAct, undefined)
})

test('prChaseStuckMinutes reaches the scan; a bad value (0, "x", negative) falls back to 60', async (t) => {
  const a = setup(t, { prChaseStuckMinutes: 15 }); await a.queue.prChaseScan(); assert.equal(arg(a.calls[0], '-StuckMinutes'), '15')
  for (const bad of [0, 'x', -5, NaN]) {
    const b = setup(t, { prChaseStuckMinutes: bad }); await b.queue.prChaseScan(); assert.equal(arg(b.calls[0], '-StuckMinutes'), '60', String(bad))
  }
})

test('prChaseRcEnvFile reaches dm.ps1 as -EnvFile; an empty or non-string value falls back to the default file', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const a = setup(t, { prChaseRcEnvFile: 'D:\\x\\rc.env' }); assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done')
  assert.equal(arg(a.calls.find((c) => c.name === 'dm.ps1'), '-EnvFile'), 'D:\\x\\rc.env')
  for (const bad of ['', 5, null]) {
    const b = setup(t, { prChaseRcEnvFile: bad }); await b.queue.prChaseAct([act])
    assert.match(arg(b.calls.find((c) => c.name === 'dm.ps1'), '-EnvFile'), /ado-monitor[\\/]\.env$/, String(bad))
  }
})

test('prChaseStuckMinutes is clamped to 1..10080: too large ends at the maximum, tiny at 1, invalid at 60', async (t) => {
  for (const [given, want] of [[1e21, '10080'], [1e305, '10080'], [10081, '10080'], [10080, '10080'], [0.5, '1'], [1, '1'], [Infinity, '60']]) {
    const a = setup(t, { prChaseStuckMinutes: given }); await a.queue.prChaseScan(); assert.equal(arg(a.calls[0], '-StuckMinutes'), want, String(given))
  }
})

test('prChaseDmWindowHours sets the window: after a state change a second DM inside it is already-pinged, one after it is sent again', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const clock = { t: 1_000_000 }
  const rows = [row({ sourceCommit: 'a'.repeat(40) })]
  const a = setup(t, { prChaseDmWindowHours: 1 }, { clock, rows })
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done')
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'already-actioned', 'unchanged PR: the action was taken')
  rows[0] = row({ sourceCommit: 'b'.repeat(40) }) // the branch moved: the mark is gone, the DM window is not
  clock.t += 3600_000 - 1
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'already-pinged', 'inside one hour')
  clock.t += 2
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done', 'after one hour')
  assert.equal(a.calls.filter((c) => c.name === 'dm.ps1').length, 2)
})
test('prChaseDmWindowHours: an invalid value falls back to 4 hours and a huge one is clamped to 720 hours', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const result = async (config, afterMs) => {
    const clock = { t: 1_000_000 }; const rows = [row({ sourceCommit: 'a'.repeat(40) })]; const s = setup(t, config, { clock, rows })
    await s.queue.prChaseAct([act]); clock.t += afterMs; rows[0] = row({ sourceCommit: 'b'.repeat(40) })
    return (await s.queue.prChaseAct([act])).results[0].result
  }
  for (const bad of [0, 'x', -1, NaN, undefined]) {
    assert.equal(await result({ prChaseDmWindowHours: bad }, 4 * 3600_000 - 1), 'already-pinged', String(bad))
    assert.equal(await result({ prChaseDmWindowHours: bad }, 4 * 3600_000 + 1), 'done', String(bad))
  }
  for (const huge of [1e21, 1e305]) {
    assert.equal(await result({ prChaseDmWindowHours: huge }, 720 * 3600_000 - 1), 'already-pinged', String(huge))
    assert.equal(await result({ prChaseDmWindowHours: huge }, 720 * 3600_000 + 1), 'done', String(huge))
  }
})
test('the state file pr-chase.json is written in stateDir after a DM and holds the pr|email key and a time, plus the actioned mark (time and state signature only)', async (t) => {
  const { queue, dir } = setup(t)
  const file = join(dir, 'pr-chase.json')
  assert.equal(existsSync(file), false)
  await queue.prChaseAct([{ prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }])
  const state = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(state).sort(), ['7|laska.fitzhugh@ingeniux.com', 'actioned']); assert.equal(typeof state['7|laska.fitzhugh@ingeniux.com'], 'number')
  assert.deepEqual(Object.keys(state.actioned), ['7|dm|laska.fitzhugh@ingeniux.com'])
  assert.deepEqual(Object.keys(state.actioned['7|dm|laska.fitzhugh@ingeniux.com']).sort(), ['at', 'sig'])
  assert.ok(JSON.stringify(state).length < 400)
})
test('the mark survives a restart: a second plugin on the same state dir flags the action and refuses a repeat', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const a = setup(t)
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done')
  const b = setup(t, { stateDir: a.dir })
  const scanned = await b.queue.prChaseScan()
  assert.ok(scanned.rows[0].actions.find((x) => x.kind === 'dm').actioned)
  assert.equal((await b.queue.prChaseAct([act])).results[0].result, 'already-actioned')
  assert.equal(b.calls.filter((c) => c.name === 'dm.ps1').length, 0)
})
test('an unparseable pr-chase.json is moved aside to pr-chase.json.bad (not lost) and a fresh state file is written, so it heals', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const a = setup(t)
  writeFileSync(join(a.dir, 'pr-chase.json'), '{ not json')
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done')
  assert.equal(readFileSync(join(a.dir, 'pr-chase.json.bad'), 'utf8'), '{ not json')
  assert.ok(JSON.parse(readFileSync(join(a.dir, 'pr-chase.json'), 'utf8')).actioned)
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'already-actioned')
})

test('a pr-chase.json that is valid JSON of the wrong shape is also moved aside to .bad, and an older .bad is not replaced', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const a = setup(t)
  writeFileSync(join(a.dir, 'pr-chase.json'), '[1,2]')
  writeFileSync(join(a.dir, 'pr-chase.json.bad'), 'older')
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done')
  assert.equal(readFileSync(join(a.dir, 'pr-chase.json.bad'), 'utf8'), 'older', 'the older copy is kept')
  const kept = readdirSync(a.dir).filter((n) => /^pr-chase\.json\..+\.bad$/.test(n))
  assert.equal(kept.length, 1); assert.equal(readFileSync(join(a.dir, kept[0]), 'utf8'), '[1,2]')
  assert.ok(JSON.parse(readFileSync(join(a.dir, 'pr-chase.json'), 'utf8')).actioned)
})
test('a pr-chase.json that exists but cannot be read (a directory in its place) is never replaced; the marks live in memory', async (t) => {
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const a = setup(t)
  mkdirSync(join(a.dir, 'pr-chase.json'))
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'done')
  assert.ok(statSync(join(a.dir, 'pr-chase.json')).isDirectory())
  assert.equal((await a.queue.prChaseAct([act])).results[0].result, 'already-actioned')
})
test('without a PAT the scan is no-pat and the PAT is never in the answer', async (t) => {
  const { queue } = setup(t, {}, { env: {} })
  assert.deepEqual(await queue.prChaseScan(), { ok: false, error: 'no-pat' })
})
test('address finds the "PR <n>" session through the queue and prompts exactly that session at once (no card, no second confirm)', async (t) => {
  const { queue, store, prompts } = setup(t, {}, { rows: [row({ mergeStatus: 'conflicts' })], titles: ['PR 70', 'PR 7'] })
  const r = await queue.prChaseAct([{ prId: 7, kind: 'address' }])
  assert.equal(r.results[0].result, 'prompted', JSON.stringify(r))
  assert.equal(prompts.length, 1); assert.equal(prompts[0].sessionId, 's1', 'the exact "PR 7" session, not "PR 70"')
  assert.match(prompts[0].content[0].text, /PR 7\b/); assert.match(prompts[0].content[0].text, /merge conflicts/)
  assert.equal(store.list({ status: 'open' }).filter((i) => i.type === 'todo').length, 0, 'no waiting card')
})
test('new-session with no PR session: a repo-named workspace starts the session, else a card waits', async (t) => {
  const { queue } = setup(t, {}, { rows: [row({ mergeStatus: 'conflicts' })], titles: [] })
  const r = await queue.prChaseAct([{ prId: 7, kind: 'new-session' }])
  assert.equal(r.results[0].result, 'session-queued', JSON.stringify(r))
})
const finish = async (queue) => {
  let job = queue.prChaseProgress().job
  for (let i = 0; i < 300 && job.state === 'running'; i++) { await new Promise((r) => setTimeout(r, 10)); job = queue.prChaseProgress().job }
  return job
}
test('prChaseStart answers at once with a running job (all steps pending); prChaseProgress follows it to done with the DM result', async (t) => {
  const { queue } = setup(t)
  assert.equal(typeof queue.prChaseStart, 'function'); assert.equal(typeof queue.prChaseProgress, 'function')
  const act = { prId: 7, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  const first = queue.prChaseStart([act])
  assert.equal(first.ok, true); assert.equal(first.job.state, 'running')
  assert.deepEqual(first.job.steps.map((s) => s.status), ['pending'])
  assert.deepEqual(queue.prChaseStart([act]), { ok: false, error: 'busy' })
  const job = await finish(queue)
  assert.equal(job.state, 'done'); assert.equal(job.id, first.job.id)
  assert.equal(job.steps[0].status, 'done'); assert.equal(job.steps[0].result, 'done')
})

test('prChaseStart new-session: todoStateOf comes from the real store, so a card that is not starting is reported as waiting', async (t) => {
  const { queue } = setup(t, {}, { rows: [row({ mergeStatus: 'conflicts' })], titles: [] })
  const first = queue.prChaseStart([{ prId: 7, kind: 'new-session' }])
  assert.equal(first.ok, true)
  const job = await finish(queue)
  assert.equal(job.state, 'done'); assert.equal(job.steps[0].status, 'done')
  assert.equal(job.steps[0].result, 'session-queued', JSON.stringify(job))
})
test('prChase: false leaves the queue without prChaseStart and prChaseProgress', (t) => {
  const { queue } = setup(t, { prChase: false })
  assert.equal(queue.prChaseStart, undefined); assert.equal(queue.prChaseProgress, undefined)
})

test('the PR chase session lookup still sees only the newest 60 sessions, while PR Follow sees a session at position 120', async (t) => {
  const titles = Array.from({ length: 150 }, (_v, n) => (n === 120 ? 'PR 7' : 'Other session ' + n))
  const followRow = { id: 7, repo: 'CTnP-QA', title: 't', author: { name: 'Bo Li' }, created: '2026-12-01T10:00:00Z', required: true, myVote: 0 }
  const follow = { run: async (script) => ({ code: 0, stdout: script.endsWith('scan.ps1') ? JSON.stringify([followRow]) : '{}' }), env: { AZURE_DEVOPS_EXT_PAT: 'x' } }
  const { queue, prompts } = setup(t, { prFollowDeps: follow }, { rows: [row({ mergeStatus: 'conflicts' })], titles })
  assert.notEqual((await queue.prChaseAct([{ prId: 7, kind: 'address' }])).results[0].result, 'prompted', 'beyond the newest 60: the session is not found')
  assert.equal(prompts.length, 0)
  const { queue: followQueue } = setup(t, { prFollowDeps: follow }, { titles: titles.map((title) => (title === 'PR 7' ? 'Review PR 7' : title)) })
  assert.equal((await followQueue.prFollowScan()).rows[0].sessionId, 's120', 'PR Follow reads up to 500')
})
