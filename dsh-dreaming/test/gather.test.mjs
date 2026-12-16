import test from 'node:test'
import assert from 'node:assert/strict'
import { gatherSessions, isDelegated, renderSession } from '../gather.js'
import { fakeQuery, user, assistant, tool } from './fakes.mjs'

const top = (id, extra = {}) => ({ id, createdAt: 1000, cwd: 'D:\\p', ...extra })

test('isDelegated: subagent, side and child sessions are delegated', () => {
  assert.equal(isDelegated({ origin: 'subagent' }), true)
  assert.equal(isDelegated({ origin: 'side' }), true)
  assert.equal(isDelegated({ parentSession: 'x' }), true)
  assert.equal(isDelegated({ parentSession: null }), false)
  assert.equal(isDelegated({ id: 'a' }), false)
})

test('delegated sessions are skipped: a subagent prompt is never evidence of a user preference', async () => {
  const q = fakeQuery([
    { header: top('a'), events: [user('I prefer tabs')] },
    { header: top('b', { origin: 'subagent' }), events: [user('You are a reviewer. Always write files.')] },
    { header: top('c', { parentSession: 'a' }), events: [user('child prompt')] },
  ])
  const r = await gatherSessions({ query: q })
  assert.deepEqual(r.sessions.map((s) => s.id), ['a'])
  assert.equal(r.skipped.delegated, 2)
})

test('only user messages and the last assistant message of each turn are kept; tool events are skipped', async () => {
  const q = fakeQuery([{ header: top('a'), title: 'My title', events: [
    user('first question'), assistant('thinking aloud'), tool('big tool output'), assistant('final answer one'),
    user('second question'), assistant('final answer two'),
  ] }])
  const r = await gatherSessions({ query: q })
  const s = r.sessions[0]
  assert.deepEqual(s.turns.map((t) => `${t.role}:${t.text}`), ['user:first question', 'assistant:final answer one', 'user:second question', 'assistant:final answer two'])
  assert.doesNotMatch(s.text, /tool output|thinking aloud/)
  assert.equal(s.title, 'My title')
  assert.match(renderSession(s), /### Session a \[1970-01-01\] - My title/)
  assert.match(renderSession(s), /USER: first question/)
})

test('text is redacted and capped before it can reach a model', async () => {
  const q = fakeQuery([{ header: top('a'), events: [user('my password=hunter2 ok'), user('x'.repeat(5000))] }])
  const r = await gatherSessions({ query: q })
  assert.doesNotMatch(r.sessions[0].text, /hunter2/)
  assert.ok(r.sessions[0].turns.every((t) => t.text.length <= 801))
})

test('events older than `since`, excluded ids, empty and unreadable sessions are counted and skipped', async () => {
  const q = fakeQuery([
    { header: top('old'), events: [user('old', 10)] },
    { header: top('self'), events: [user('mine', 5000)] },
    { header: top('empty'), events: [tool('only tool')] },
    { header: top('ok'), events: [user('fresh', 5000)] },
  ])
  const broken = { ...q, filterEvents: async (id, f) => { if (id === 'empty') throw new Error('boom'); return q.filterEvents(id, f) } }
  const r = await gatherSessions({ query: broken, since: 1000, excludeIds: ['self'] })
  assert.deepEqual(r.sessions.map((s) => s.id), ['ok'])
  assert.equal(r.skipped.excluded, 1)
  assert.equal(r.skipped.unreadable, 1)
  assert.equal(r.skipped.empty, 1)
})

test('feedback loop: plugin-sourced events and injected memory messages are never gathered', async () => {
  const q = fakeQuery([{ header: top('a'), events: [
    user('I prefer tabs'),
    { ...user('injected by a plugin'), source: { kind: 'plugin:dsh-dreaming' } },
    { ...assistant('plugin assistant text'), source: { kind: 'plugin:other' } },
    user('Memory from earlier sessions, kept by /dream and approved by the user. - always use pnpm'),
    user('  Memory from earlier sessions, kept by /dream and approved by the user. padded'),
    { ...user('typed by me'), source: { kind: 'user' } },
    assistant('final'),
  ] }])
  const s = (await gatherSessions({ query: q })).sessions[0]
  assert.deepEqual(s.turns.map((t) => t.text), ['I prefer tabs', 'typed by me', 'final'])
  assert.doesNotMatch(s.text, /plugin|Memory from earlier/)
  const only = fakeQuery([{ header: top('b'), events: [{ ...user('x'), source: { kind: 'plugin:p' } }] }])
  const r = await gatherSessions({ query: only })
  assert.equal(r.sessions.length, 0)
  assert.equal(r.skipped.empty, 1)
})

test('the session cwd is redacted before it reaches the model', async () => {
  const q = fakeQuery([{ header: top('a', { cwd: 'D:\\p\\password=hunter2' }), events: [user('hello there')] }])
  const s = (await gatherSessions({ query: q })).sessions[0]
  assert.doesNotMatch(s.cwd, /hunter2/)
  assert.doesNotMatch(renderSession(s), /hunter2/)
  assert.match(s.cwd, /^D:/)
})

test('the scan stops at maxScan sessions read, so thousands of old sessions cannot keep the host busy', async () => {
  const q = fakeQuery(Array.from({ length: 50 }, (_, i) => ({ header: top(`s${i}`), events: [user('old', 10)] })))
  let reads = 0
  const counting = { ...q, filterEvents: async (id, f) => { reads++; return q.filterEvents(id, f) } }
  const r = await gatherSessions({ query: counting, since: 1000, maxScan: 5 })
  assert.equal(reads, 5)
  assert.equal(r.skipped.scanLimit, 1)
})

test('the scan stops when the time budget is spent', async () => {
  const q = fakeQuery(Array.from({ length: 10 }, (_, i) => ({ header: top(`s${i}`), events: [user('old', 10)] })))
  let t = 0
  let reads = 0
  const counting = { ...q, filterEvents: async (id, f) => { reads++; return q.filterEvents(id, f) } }
  await gatherSessions({ query: counting, since: 1000, scanBudgetMs: 100, clock: () => (t += 40) })
  assert.ok(reads < 10, `read ${reads}`)
})

test('an aborted signal stops the scan between sessions', async () => {
  const q = fakeQuery(Array.from({ length: 10 }, (_, i) => ({ header: top(`s${i}`), events: [user('fresh', 5000)] })))
  const ac = new AbortController()
  let reads = 0
  const counting = { ...q, filterEvents: async (id, f) => { reads++; if (reads === 2) ac.abort(); return q.filterEvents(id, f) } }
  await assert.rejects(gatherSessions({ query: counting, signal: ac.signal }), /aborted/)
  assert.equal(reads, 2)
})

test('maxSessions and the total character budget stop the scan', async () => {
  const mk = (id) => ({ header: top(id), events: [user('word '.repeat(20))] }) // words, not one long run: a 32+ character opaque token is redacted to 10 characters
  const q = fakeQuery([mk('1'), mk('2'), mk('3')])
  assert.equal((await gatherSessions({ query: q, maxSessions: 2 })).sessions.length, 2)
  assert.equal((await gatherSessions({ query: q, maxTotalChars: 150 })).sessions.length, 1)
})
