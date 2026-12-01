// The PR status digest is switched by config.prStatus (or env DSH_RQ_PR_STATUS=1), off by default; its timers are unref'd and cleared on dispose.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewQueuePlugin } from '../index.js'

const ENV = 'DSH_RQ_PR_STATUS'
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms))

function setup(t, config, { titles = ['PR 6863'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rq-'))
  const disposers = []
  const calls = { list: 0, read: [] }
  const controller = { list: async () => { calls.list++; return { items: titles.map((title, n) => ({ sessionId: 's' + n, projections: { values: { title } } })) } } }
  const ctx = {
    on() {}, get: (name) => (name === 'sessionController' ? controller : undefined), effect: (f) => { disposers.push(f) }, logger: { warn() {}, info() {} },
    inject: (_names, fn) => fn({ effect: (f) => f(), connection: { admit: () => ({}) }, webServer: { register() {} } }),
  }
  const readPr = async (prId, opts) => { calls.read.push({ prId, env: opts?.env }); return { pr: { mergeStatus: 'conflicts', reviewers: [] }, threads: [], selfId: 'me' } }
  const made = createReviewQueuePlugin(ctx, { hub: false, stateDir: dir, prStatusDeps: { readPr, env: { AZURE_DEVOPS_EXT_PAT: 'x' } }, ...config })
  const dispose = async () => { for (const f of disposers.splice(0)) await f()?.() }
  t.after(async () => { await dispose(); rmSync(dir, { recursive: true, force: true }) })
  return { ...made, calls, dispose }
}
const cards = (store) => store.list({ status: 'open' }).filter((i) => i.type === 'pr-status')

test('prStatus: true raises one pr-status card for a "PR <n>" session, with no sessionId and ids and states only', async (t) => {
  const { store, calls } = setup(t, { prStatus: true, prStatusStartMs: 0 })
  await settle()
  const [card] = cards(store)
  assert.ok(card, 'a card appears')
  assert.equal(card.sessionId, undefined)
  assert.deepEqual(card.payload.rows.map((r) => [r.prId, r.state, r.flags]), [['6863', 'waiting-for-reviewer', ['conflict']]])
  assert.deepEqual(calls.read.map((r) => r.prId), ['6863'])
  assert.equal(calls.read[0].env.AZURE_DEVOPS_EXT_PAT, 'x', 'the PAT comes from the env handed in, no az process')
})

test('prStatus unset: nothing runs, even with a start time, and the environment alone cannot be misread', async (t) => {
  const was = process.env[ENV]
  delete process.env[ENV]
  t.after(() => { if (was === undefined) delete process.env[ENV]; else process.env[ENV] = was })
  const { store, calls } = setup(t, { prStatusStartMs: 0, prStatusCheckMs: 20 })
  await settle(120)
  assert.equal(calls.list, 0)
  assert.equal(cards(store).length, 0)
})

test('env DSH_RQ_PR_STATUS=1 turns it on, and prStatus: false still wins', async (t) => {
  const was = process.env[ENV]
  process.env[ENV] = '1'
  t.after(() => { if (was === undefined) delete process.env[ENV]; else process.env[ENV] = was })
  const on = setup(t, { prStatusStartMs: 0 })
  const off = setup(t, { prStatus: false, prStatusStartMs: 0 })
  await settle()
  assert.equal(cards(on.store).length, 1)
  assert.equal(off.calls.list, 0)
})

test('dispose clears the first-check timer and the interval', async (t) => {
  const first = setup(t, { prStatus: true, prStatusStartMs: 150 })
  await first.dispose()
  await settle(300)
  assert.equal(first.calls.list, 0, 'the first check never fires after dispose')

  const every = setup(t, { prStatus: true, prStatusStartMs: 0, prStatusCheckMs: 25 })
  await settle(120)
  await every.dispose()
  const seen = every.calls.list
  assert.ok(seen >= 2, 'the interval ran before dispose')
  await settle(150)
  assert.equal(every.calls.list, seen, 'the interval does not run after dispose')
})

test('the timers are unref\'d, and bad tunables fall back to the defaults', async (t) => {
  const made = []
  const realTimeout = globalThis.setTimeout; const realInterval = globalThis.setInterval
  globalThis.setTimeout = (fn, ms, ...a) => { const h = realTimeout(fn, ms, ...a); if (ms === 987_654) made.push(h); return h }
  globalThis.setInterval = (fn, ms, ...a) => { const h = realInterval(fn, ms, ...a); if (ms === 876_543) made.push(h); return h }
  try {
    setup(t, { prStatus: true, prStatusStartMs: 987_654, prStatusCheckMs: 876_543 })
  } finally { globalThis.setTimeout = realTimeout; globalThis.setInterval = realInterval }
  assert.equal(made.length, 2)
  for (const h of made) assert.equal(h.hasRef(), false)
  const odd = setup(t, { prStatus: true, prStatusStartMs: -5, prStatusCheckMs: Number.NaN, prStatusStaleHours: 0, prStatusDigestMinutes: 'x' })
  await settle()
  assert.equal(odd.calls.list, 0, 'a negative start time falls back to the 2-minute default, so nothing ran yet')
})
