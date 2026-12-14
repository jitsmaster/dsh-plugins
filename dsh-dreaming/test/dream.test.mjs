import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runDream, applyDream } from '../dream.js'
import { createStore } from '../store.js'
import { createLock } from '../lock.js'
import { fakeQuery, fakeLlm, tempDir, user, assistant } from './fakes.mjs'

const NOW = 10_000_000
const sessions = () => [
  { header: { id: 'a', createdAt: 1, cwd: 'D:\\p' }, title: 'Tests', events: [user('Please always run the tests with node --test before committing.', NOW - 1000), assistant('Will do.', NOW - 900)] },
  { header: { id: 'sub', createdAt: 1, origin: 'subagent' }, events: [user('subagent prompt', NOW - 1000)] },
]
const answer = JSON.stringify({ changes: [{ op: 'add', file: 'testing.md', title: 'Testing', description: 'tests', content: 'Run `node --test`.', reason: 'stated', evidence: [{ sessionId: 'a', quote: 'always run the tests with node --test' }] }] })

test('runDream writes a report and state, applies nothing and releases the lock', async () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'existing.md'), 'untouched')
  const store = createStore(dir)
  const lock = createLock(dir)
  const r = await runDream({ query: fakeQuery(sessions()), llm: fakeLlm({ answer }), store, lock, now: () => NOW })
  assert.equal(r.ok, true)
  assert.match(r.text, /1 change\(s\) proposed/)
  assert.match(r.text, /Nothing is applied yet/)
  assert.equal(r.proposal.changes.length, 1)
  assert.ok(existsSync(r.reportPath))
  assert.match(readFileSync(r.reportPath, 'utf8'), /always run the tests with node --test/)
  assert.equal(store.readState().lastDryRunAt, NOW)
  assert.equal(store.readState().lastDreamAt, undefined)
  assert.equal(readFileSync(join(dir, 'existing.md'), 'utf8'), 'untouched')
  assert.ok(!existsSync(join(dir, 'testing.md')), 'a dry run never creates the proposed file')
  assert.equal(readdirSync(join(dir, 'runs')).length, 1)
  assert.ok(lock.tryAcquire(), 'the lock was released')
})

test('a held lock refuses the dream without touching anything', async () => {
  const dir = tempDir()
  const lock = createLock(dir)
  const held = lock.tryAcquire()
  const r = await runDream({ query: fakeQuery(sessions()), llm: fakeLlm({ answer }), store: createStore(dir), lock, now: () => NOW })
  assert.equal(r.ok, false)
  assert.match(r.text, /already running/)
  held.release()
})

test('no usable sessions: a short answer, no model call, no report', async () => {
  const dir = tempDir()
  const llm = fakeLlm({ answer })
  const r = await runDream({ query: fakeQuery([sessions()[1]]), llm, store: createStore(dir), lock: createLock(dir), now: () => NOW })
  assert.equal(r.ok, true)
  assert.match(r.text, /no usable sessions/)
  assert.equal(llm.calls.length, 0)
  assert.ok(!existsSync(join(dir, 'reports')))
})

test('a model failure releases the lock and rejects', async () => {
  const dir = tempDir()
  const lock = createLock(dir)
  const llm = { ...fakeLlm(), prepareCall: async () => { throw new Error('model down') } }
  await assert.rejects(runDream({ query: fakeQuery(sessions()), llm, store: createStore(dir), lock, now: () => NOW }), /model down/)
  assert.ok(lock.tryAcquire())
})

test('the dream looks back lookbackDays when there was no earlier dream, and since lastDreamAt after one', async () => {
  const dir = tempDir()
  const store = createStore(dir)
  const old = [{ header: { id: 'o', createdAt: 1 }, events: [user('old message here', NOW - 20 * 86_400_000)] }]
  const first = await runDream({ query: fakeQuery(old), llm: fakeLlm(), store, lock: createLock(dir), config: { lookbackDays: 14 }, now: () => NOW })
  assert.match(first.text, /no usable sessions/)
  store.writeState({ lastDreamAt: NOW - 30 * 86_400_000 })
  const second = await runDream({ query: fakeQuery(old), llm: fakeLlm(), store, lock: createLock(dir), config: { lookbackDays: 14 }, now: () => NOW })
  assert.match(second.text, /Report:/)
})

const proposalFor = (over = {}) => ({
  runId: 'dream-19700101-000000',
  startedAt: NOW,
  existing: [],
  sessions: ['a'],
  changes: [{ op: 'add', file: 'testing.md', title: 'Testing', description: 'd', content: 'Run tests.', evidence: [{ sessionId: 'a', role: 'user', quote: 'q' }] }],
  ...over,
})

const noSleep = async () => {}

test('applyDream with the lock held applies nothing and says so after the bounded wait', async () => {
  const dir = tempDir()
  const lock = createLock(dir)
  const held = lock.tryAcquire()
  const store = createStore(dir)
  const slept = []
  const r = await applyDream({ store, lock, proposal: proposalFor(), now: () => NOW + 5, sleep: async (ms) => { slept.push(ms) } })
  assert.equal(r.ok, false)
  assert.match(r.text, /holds the lock; nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(slept.length, 50, 'default wait is 10000 ms in 200 ms polls')
  assert.ok(slept.every((ms) => ms === 200))
  held.release()
})

test('applyDream waits for a lock that is released while it polls, then applies', async () => {
  const dir = tempDir()
  const real = createLock(dir)
  const held = real.tryAcquire()
  let polls = 0
  const store = createStore(dir)
  const r = await applyDream({ store, lock: real, proposal: proposalFor(), now: () => NOW, sleep: async () => { if (++polls === 3) held.release() } })
  assert.equal(r.ok, true)
  assert.equal(polls, 3)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
})

test('config.applyLockWaitMs bounds the wait', async () => {
  const dir = tempDir()
  const lock = createLock(dir)
  const held = lock.tryAcquire()
  let polls = 0
  const r = await applyDream({ store: createStore(dir), lock, proposal: proposalFor(), config: { applyLockWaitMs: 600 }, sleep: async () => { polls++ } })
  assert.equal(r.ok, false)
  assert.equal(polls, 3)
  const none = await applyDream({ store: createStore(dir), lock, proposal: proposalFor(), config: { applyLockWaitMs: 0 }, sleep: async () => { throw new Error('must not sleep') } })
  assert.equal(none.ok, false)
  held.release()
})

test('applyDream sets lastDreamAt to the dream start, not the apply time, writes an applied run and releases the lock', async () => {
  const dir = tempDir()
  const lock = createLock(dir)
  const store = createStore(dir)
  const r = await applyDream({ store, lock, proposal: proposalFor(), now: () => NOW + 60_000, sleep: noSleep })
  assert.equal(r.ok, true)
  assert.match(r.text, /Applied 1 of 1 change\(s\)/)
  assert.ok(r.text.includes(join(dir, 'backups', 'dream-19700101-000000')), 'the backups path is built with path.join')
  assert.equal(store.readState().lastDreamAt, NOW)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
  const run = JSON.parse(readFileSync(join(dir, 'runs', 'dream-19700101-000000-applied.json'), 'utf8'))
  assert.equal(run.appliedAt, NOW + 60_000)
  assert.equal(run.failed, undefined)
  assert.ok(lock.tryAcquire(), 'the lock was released')
})

test('applyDream with nothing applied leaves lastDreamAt unset and reports the skips', async () => {
  const dir = tempDir()
  const store = createStore(dir)
  store.writeTopic('testing.md', 'appeared\n')
  const r = await applyDream({ store, lock: createLock(dir), proposal: proposalFor(), now: () => NOW, sleep: noSleep })
  assert.equal(r.ok, true)
  assert.match(r.text, /Applied 0 of 1/)
  assert.match(r.text, /Skipped 1: testing\.md/)
  assert.equal(store.readState().lastDreamAt, undefined)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'appeared\n')
})

const twoChanges = () => proposalFor({
  changes: ['one.md', 'two.md', 'three.md'].map((file) => ({ op: 'add', file, title: file, description: 'd', content: 'x', evidence: [{ sessionId: 'a', role: 'user', quote: 'q' }] })),
})

test('a failure partway: ok:false, the applied count and backups path in the text, the run record with failed, lastDreamAt moved, lock released', async () => {
  const dir = tempDir()
  const real = createStore(dir)
  let writes = 0
  const store = { ...real, writeTopic(file, content) { if (++writes === 2) throw new Error('disk full'); return real.writeTopic(file, content) } }
  const lock = createLock(dir)
  const r = await applyDream({ store, lock, proposal: twoChanges(), now: () => NOW + 1, sleep: noSleep })
  assert.equal(r.ok, false)
  assert.match(r.text, /Applied 1 of 3 change\(s\) before a failure/)
  assert.match(r.text, /two\.md/)
  assert.match(r.text, /disk full/)
  assert.ok(r.text.includes(join(dir, 'backups', 'dream-19700101-000000')))
  assert.deepEqual(r.applied, [{ op: 'add', file: 'one.md' }])
  assert.equal(real.readState().lastDreamAt, NOW)
  const run = JSON.parse(readFileSync(join(dir, 'runs', 'dream-19700101-000000-applied.json'), 'utf8'))
  assert.equal(run.failed.file, 'two.md')
  assert.match(run.failed.message, /disk full/)
  assert.deepEqual(run.notAttempted, ['three.md'])
  assert.deepEqual(run.applied, [{ op: 'add', file: 'one.md' }])
  assert.ok(lock.tryAcquire(), 'the lock was released')
})

test('a failure on the very first change moves nothing: lastDreamAt stays unset but the run record is written', async () => {
  const dir = tempDir()
  const real = createStore(dir)
  const store = { ...real, writeTopic() { throw new Error('read-only') } }
  const r = await applyDream({ store, lock: createLock(dir), proposal: twoChanges(), now: () => NOW, sleep: noSleep })
  assert.equal(r.ok, false)
  assert.match(r.text, /Applied 0 of 3/)
  assert.equal(real.readState().lastDreamAt, undefined)
  const run = JSON.parse(readFileSync(join(dir, 'runs', 'dream-19700101-000000-applied.json'), 'utf8'))
  assert.equal(run.failed.file, 'one.md')
})

// ---- gates for an automatic dream (options.gates) ----
test('gates: too few sessions skips the dream before any model call or report', async () => {
  const dir = tempDir()
  const llm = fakeLlm({ answer })
  const store = createStore(dir)
  const r = await runDream({ query: fakeQuery(sessions()), llm, store, lock: createLock(dir), now: () => NOW, gates: { minHours: 24, minSessions: 5 } })
  assert.equal(r.ok, true)
  assert.equal(r.gated, true)
  assert.match(r.text, /Automatic dream skipped: only 1 session/)
  assert.equal(llm.calls.length, 0)
  assert.ok(!existsSync(join(dir, 'reports')))
  assert.equal(store.readState().lastDryRunAt, undefined, 'a skipped dream records nothing')
})

test('gates: a dream proposed less than minHours ago (applied or not) skips the next automatic one', async () => {
  const dir = tempDir()
  const store = createStore(dir)
  store.writeState({ lastDryRunAt: NOW - 3_600_000 })
  const llm = fakeLlm({ answer })
  const r = await runDream({ query: fakeQuery(sessions()), llm, store, lock: createLock(dir), now: () => NOW, gates: { minHours: 24, minSessions: 1 } })
  assert.equal(r.gated, true)
  assert.match(r.text, /only 1\.0 h since the last dream/)
  assert.equal(llm.calls.length, 0)
})

test('gates: enough sessions and time lets the dream run as usual', async () => {
  const dir = tempDir()
  const store = createStore(dir)
  store.writeState({ lastDryRunAt: NOW - 48 * 3_600_000 })
  const r = await runDream({ query: fakeQuery(sessions()), llm: fakeLlm({ answer }), store, lock: createLock(dir), now: () => NOW, gates: { minHours: 24, minSessions: 1 } })
  assert.equal(r.gated, undefined)
  assert.equal(r.proposal.changes.length, 1)
})

test('without gates a manual dream is never skipped', async () => {
  const dir = tempDir()
  const store = createStore(dir)
  store.writeState({ lastDryRunAt: NOW - 1000 })
  const r = await runDream({ query: fakeQuery(sessions()), llm: fakeLlm({ answer }), store, lock: createLock(dir), now: () => NOW })
  assert.equal(r.proposal.changes.length, 1)
})
