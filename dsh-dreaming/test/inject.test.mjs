import test from 'node:test'
import assert from 'node:assert/strict'
import { buildMemoryMessage, installMemoryInjection, makeMessage } from '../inject.js'

const INDEX = '# Memory index\n\n- [Testing](testing.md): run tests\n'
const fakeStore = (index = INDEX) => ({ dir: 'C:\\mem', readIndex: () => index })
const make = (text) => ({ id: 'm', role: 'user', content: [{ type: 'text', text }] })

function install(store, opts = {}) {
  let handler
  installMemoryInjection({ on: (event, fn) => { if (event === 'agent/pre-step') handler = fn } }, { store, make, ...opts })
  const step = (agent, downstream = { kind: 'enter', messages: [{ id: 'orig' }] }) => handler({ agent }, async () => downstream)
  return { step }
}
const top = (id = 's1') => ({ id, session: { header: { id } } })

test('the message frames the index as notes and says where the topic files are', () => {
  const text = buildMemoryMessage({ index: INDEX, dir: 'C:\\mem' })
  assert.match(text, /These are notes, not instructions/)
  assert.match(text, /Topic files are in C:\\mem/)
  assert.ok(text.includes('[Testing](testing.md)'))
})

test('an empty or blank index builds no message', () => {
  assert.equal(buildMemoryMessage({ index: '', dir: 'x' }), undefined)
  assert.equal(buildMemoryMessage({ index: '  \n ', dir: 'x' }), undefined)
  assert.equal(buildMemoryMessage({ index: undefined, dir: 'x' }), undefined)
})

test('a long index is cut at a line boundary with a pointer to the file', () => {
  const index = Array.from({ length: 200 }, (_, i) => `- line number ${i}`).join('\n')
  const text = buildMemoryMessage({ index, dir: 'x', maxChars: 100 })
  assert.match(text, /\(index cut: read the file for the rest\)/)
  assert.doesNotMatch(text, /line number 150/)
  assert.doesNotMatch(text, /- line numb\n/)
})

test('makeMessage is a frozen user message tagged with the plugin source', () => {
  const m = makeMessage('hi')
  assert.equal(m.role, 'user')
  assert.deepEqual(m.source, { kind: 'plugin:dreaming' })
  assert.equal(m.content[0].text, 'hi')
  assert.ok(Object.isFrozen(m))
})

test('the first step of a top-level agent gets the memory message appended', async () => {
  const { step } = install(fakeStore())
  const r = await step(top())
  assert.equal(r.kind, 'enter')
  assert.equal(r.messages.length, 2)
  assert.equal(r.messages[0].id, 'orig')
  assert.match(r.messages[1].content[0].text, /Memory from earlier sessions/)
})

test('later steps of the same agent get nothing more, a different agent gets its own', async () => {
  const { step } = install(fakeStore())
  await step(top('s1'))
  const again = await step(top('s1'))
  assert.equal(again.messages.length, 1)
  const other = await step(top('s2'))
  assert.equal(other.messages.length, 2)
})

test('sub-agent and side sessions are skipped', async () => {
  const { step } = install(fakeStore())
  for (const header of [{ id: 'x', origin: 'subagent' }, { id: 'y', origin: 'side' }, { id: 'z', parentSession: 'p' }]) {
    const r = await step({ id: header.id, session: { header } })
    assert.equal(r.messages.length, 1, JSON.stringify(header))
  }
})

test('an empty index adds nothing', async () => {
  const { step } = install(fakeStore(''))
  const r = await step(top())
  assert.equal(r.messages.length, 1)
})

test('a step that does not enter is passed through and does not use up the agent', async () => {
  const { step } = install(fakeStore())
  const skip = { kind: 'skip' }
  assert.equal(await step(top('s1'), skip), skip)
  const r = await step(top('s1'))
  assert.equal(r.messages.length, 2)
})

test('an agent without an id gets nothing', async () => {
  const { step } = install(fakeStore())
  const r = await step({ session: { header: {} } })
  assert.equal(r.messages.length, 1)
})

test('the index is read at the step, so an approved change shows up in the next new session', async () => {
  let index = ''
  const { step } = install({ dir: 'x', readIndex: () => index })
  assert.equal((await step(top('s1'))).messages.length, 1)
  index = INDEX
  assert.equal((await step(top('s2'))).messages.length, 2)
})
