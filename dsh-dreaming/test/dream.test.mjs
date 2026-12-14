import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runDream } from '../dream.js'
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
