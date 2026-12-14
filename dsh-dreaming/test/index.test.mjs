import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { createStore } from '../store.js'
import { fakeQuery, fakeLlm, tempDir, user } from './fakes.mjs'

const NOW = 10_000_000
const answer = JSON.stringify({ changes: [{ op: 'add', file: 'testing.md', title: 'T', description: 'd', content: 'Run tests.', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] }] })

function load(services, config = {}) {
  const defs = []
  const dir = tempDir()
  apply({ commands: { register: (d) => defs.push(d) }, get: (n) => services[n] }, { store: createStore(dir), now: () => NOW, ...config })
  return { def: defs[0], defs, dir }
}
const invocation = (over = {}) => ({ agent: { id: 'me', session: { header: { id: 'me' } } }, rawInput: '', signal: new AbortController().signal, ...over })
const goodServices = () => ({
  sessionQuery: fakeQuery([
    { header: { id: 'a', createdAt: 1 }, events: [user('Please always run the tests first.', NOW - 1000)] },
    { header: { id: 'me', createdAt: 1 }, events: [user('this very session /dream', NOW - 10)] },
  ]),
  llm: fakeLlm({ answer }),
})

test('registers exactly one /dream command with an input hint', () => {
  const { defs, def } = load(goodServices())
  assert.equal(defs.length, 1)
  assert.equal(def.name, 'dream')
  assert.equal(typeof def.handler, 'function')
  assert.ok(def.input.hint)
  assert.match(def.description, /only after you approve/)
})

test('fails soft with a clear error when a service is missing', async () => {
  const r = await load({ llm: fakeLlm() }).def.handler(invocation())
  assert.equal(r.kind, 'error')
  assert.match(r.text, /sessionQuery/)
  const r2 = await load({}).def.handler(invocation())
  assert.match(r2.text, /sessionQuery and llm/)
})

test('a dream runs, excludes the calling session, passes steering input and returns the report path', async () => {
  const services = goodServices()
  const { def } = load(services)
  const r = await def.handler(invocation({ rawInput: '  focus on testing  ' }))
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Report: /)
  assert.match(r.text, /read 1 session/)
  assert.match(services.llm.calls[0].messages[0].content[0].text, /Steering instructions from the user: focus on testing/)
  assert.doesNotMatch(services.llm.calls[0].messages[0].content[0].text, /this very session/)
})

test('an error inside the dream becomes an error result, not a throw', async () => {
  const services = goodServices()
  services.llm = { ...fakeLlm(), prepareCall: async () => { throw new Error('model down') } }
  const r = await load(services).def.handler(invocation())
  assert.equal(r.kind, 'error')
  assert.match(r.text, /Dream failed: model down/)
})

test('a second dream while one runs is refused', async () => {
  const services = goodServices()
  let release
  const gate = new Promise((res) => { release = res })
  const slow = { ...services.llm, prepareCall: async (s) => { await gate; return services.llm.prepareCall(s) } }
  const { def } = load({ ...services, llm: slow })
  const first = def.handler(invocation())
  await new Promise((r) => setTimeout(r, 20))
  const second = await def.handler(invocation())
  assert.equal(second.kind, 'error')
  assert.match(second.text, /already running/)
  release()
  assert.equal((await first).kind, 'success')
})
