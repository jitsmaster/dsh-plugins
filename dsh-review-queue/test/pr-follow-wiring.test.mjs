// PR Follow wiring (index.js, service.js): config.prFollow (default on) builds the runner and the queue gets prFollowScan; prFollowDeps is the test seam;
// the session titles come from the same session lister the PR chase gets.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewQueuePlugin } from '../index.js'

const row = (over = {}) => ({ id: 7, repo: 'CTnP-QA', title: 't', author: { name: 'Bo Li' }, created: '2026-12-01T10:00:00Z', required: true, myVote: 0, ...over })

function setup(t, config = {}, { rows = [row()], env = { AZURE_DEVOPS_EXT_PAT: 'x' }, titles = [], clock, listState = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-'))
  const disposers = []
  const calls = []
  const controller = { list: async () => { if (listState.fail) throw new Error('timed out'); return { items: titles.map((title, n) => ({ sessionId: 's' + n, projections: { values: { title } } })) } }, prompt: async () => ({}), rename: async () => {}, create: async () => ({ sessionId: 'new' }) }
  const ctx = {
    on() {}, get: (name) => (name === 'sessionController' ? controller : undefined), effect: (f) => { disposers.push(f) }, logger: { warn() {}, info() {} },
    inject: (_names, fn) => fn({ effect: (f) => f(), connection: { admit: () => ({}) }, webServer: { register() {} } }),
  }
  const run = async (script, args, opts) => {
    const name = script.split(/[\\/]/).pop(); calls.push({ name, script, args, env: opts?.env })
    if (name === 'scan.ps1') return { code: 0, stdout: JSON.stringify(rows) }
    return { code: 0, stdout: '{}' }
  }
  const made = createReviewQueuePlugin(ctx, { hub: false, stateDir: dir, prStatus: false, idleResume: false, prChaseDeps: { run: async () => ({ code: 0, stdout: '[]' }), env }, prFollowDeps: { run, env, ...(clock ? { now: () => clock.t } : {}) }, ...config })
  t.after(async () => { for (const f of disposers.splice(0)) await f()?.(); rmSync(dir, { recursive: true, force: true }) })
  return { ...made, calls, dir }
}

test('by default the queue has prFollowScan, and a scan runs scripts/pr-follow/scan.ps1 with the PAT of the environment', async (t) => {
  const { queue, calls } = setup(t)
  assert.equal(typeof queue.prFollowScan, 'function')
  const r = await queue.prFollowScan()
  assert.equal(r.ok, true); assert.deepEqual(r.rows.map((x) => x.id), [7])
  assert.equal(calls.length, 1); assert.equal(calls[0].name, 'scan.ps1')
  assert.match(calls[0].script, /scripts[\\/]pr-follow[\\/]scan\.ps1$/)
  assert.equal(calls[0].env.AZURE_DEVOPS_EXT_PAT, 'x')
})

test('a scan decorates the rows with the status words', async (t) => {
  const { queue } = setup(t, {}, { rows: [row({ id: 1, required: false, myVote: -5 })] })
  const r = await queue.prFollowScan()
  assert.equal(r.rows[0].status, 'Optional, waiting for author')
})

test('prFollow: false leaves the queue without prFollowScan (the default has it), and the PR chase is not touched', (t) => {
  assert.equal(typeof setup(t).queue.prFollowScan, 'function', 'the default is on')
  const { queue } = setup(t, { prFollow: false })
  assert.equal(queue.prFollowScan, undefined)
  assert.equal(typeof queue.prChaseScan, 'function')
})

test('the two features are independent: prChase: false keeps PR Follow on', async (t) => {
  const { queue } = setup(t, { prChase: false })
  assert.equal(queue.prChaseScan, undefined)
  assert.equal(typeof queue.prFollowScan, 'function')
  assert.equal((await queue.prFollowScan()).ok, true)
})

test('without a PAT the scan is no-pat and runs nothing', async (t) => {
  const { queue, calls } = setup(t, {}, { env: {} })
  assert.deepEqual(await queue.prFollowScan(), { ok: false, error: 'no-pat' })
  assert.equal(calls.length, 0)
})

test('the scan time comes from prFollowDeps.now', async (t) => {
  const clock = { t: 1_234_567 }
  const { queue } = setup(t, {}, { clock })
  assert.equal((await queue.prFollowScan()).scannedAt, 1_234_567)
})

test('a "Review PR <n>" session found through the queue is linked on its row: the exact PR, not a longer id', async (t) => {
  const { queue } = setup(t, {}, { rows: [row({ id: 7 }), row({ id: 70 }), row({ id: 8 })], titles: ['Review PR 70', 'Review PR 7', 'PR 8'] })
  const r = await queue.prFollowScan()
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x]))
  assert.equal(by[7].sessionId, 's1', 'the exact "Review PR 7" session, not "Review PR 70"')
  assert.equal(by[70].sessionId, 's0')
  assert.ok(!('sessionId' in by[8]), 'the PR chase title "PR 8" is not a review session')
})

test('the session lookup is not cut to the newest 60 sessions: a "Review PR" session far down a long list is still linked', async (t) => {
  const titles = Array.from({ length: 150 }, (_v, n) => (n === 120 ? 'Review PR 7' : 'Other session ' + n))
  const { queue } = setup(t, {}, { titles })
  const r = await queue.prFollowScan()
  assert.equal(r.rows[0].sessionId, 's120')
})

test('rows without a review session carry no session fields', async (t) => {
  const { queue } = setup(t, {}, { titles: ['Something else'] })
  const r = await queue.prFollowScan()
  assert.ok(!('sessionId' in r.rows[0])); assert.ok(!('sessionRunning' in r.rows[0]))
})

test('a failing script is scan-failed through the queue', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rq-'))
  const ctx = { on() {}, get: () => undefined, effect() {}, logger: { warn() {}, info() {} }, inject: (_n, fn) => fn({ effect: (f) => f(), connection: { admit: () => ({}) }, webServer: { register() {} } }) }
  const { queue } = createReviewQueuePlugin(ctx, { hub: false, stateDir: dir, prStatus: false, idleResume: false, prFollowDeps: { run: async () => ({ code: 1, stdout: '' }), env: { AZURE_DEVOPS_EXT_PAT: 'x' } } })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual(await queue.prFollowScan(), { ok: false, error: 'scan-failed' })
})

test('an unreadable session list is not answered from the kept one: the second scan links no session (a stale list could show a running session as idle)', async (t) => {
  const listState = {}
  const { queue } = setup(t, {}, { titles: ['Review PR 7'], listState })
  assert.equal((await queue.prFollowScan()).rows[0].sessionId, 's0')
  listState.fail = true
  const r = await queue.prFollowScan()
  assert.equal(r.ok, true)
  assert.ok(!('sessionId' in r.rows[0]))
})