import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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

const asking = (selected) => ({ calls: [], ask: async function (req) { this.calls.push(req); return { answers: [{ id: 'dream', selected }] } } })

test('Apply on the card writes the memory file, its index and lastDreamAt', async () => {
  const q = asking(['Apply'])
  const { def, dir } = load({ ...goodServices(), userQuestions: q })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Applied 1 of 1 change\(s\)/)
  assert.equal(q.calls.length, 1)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
  assert.match(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), /testing\.md/)
  assert.equal(createStore(dir).readState().lastDreamAt, NOW)
})

test('Reject on the card applies nothing', async () => {
  const { def, dir } = load({ ...goodServices(), userQuestions: asking(['Reject']) })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Rejected: nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(createStore(dir).readState().lastDreamAt, undefined)
})

test('without a card service nothing is applied and the answer says so', async () => {
  const { def, dir } = load(goodServices())
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.match(r.text, /No approval card could be shown, so nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('a card service that throws leaves nothing applied', async () => {
  const { def, dir } = load({ ...goodServices(), userQuestions: { ask: async () => { throw new Error('boom') } } })
  const r = await def.handler(invocation())
  assert.match(r.text, /nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('a dream with no proposed changes shows no card', async () => {
  const q = asking(['Apply'])
  const services = { ...goodServices(), userQuestions: q, llm: fakeLlm({ answer: '{"changes":[]}' }) }
  const r = await load(services).def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.equal(q.calls.length, 0)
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


// ---- Dreaming card in the review queue (supports.dream) ----
const queueWith = (decision, over = {}) => ({
  supports: { dream: true },
  offered: [],
  waited: [],
  offerDream(info) { this.offered.push(info); return { ok: true, id: 'card1' } },
  dreamDecision(id, opts) { this.waited.push({ id, opts }); return typeof decision === 'function' ? decision(opts) : Promise.resolve(decision) },
  ...over,
})

test('queue card: Apply applies, the card gets a short summary, the report path and the change list', async () => {
  const rq = queueWith('apply')
  const q = asking(['Reject'])
  const { def, dir } = load({ ...goodServices(), reviewQueue: rq, userQuestions: q })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Applied 1 of 1 change\(s\)/)
  assert.equal(q.calls.length, 0, 'no question card when the dream card is shown')
  assert.equal(rq.offered.length, 1)
  const info = rq.offered[0]
  assert.match(info.summary, /1 memory change/)
  assert.ok(info.summary.length <= 300)
  assert.match(info.reportPath, /\.md$/)
  assert.deepEqual(info.changes, [{ op: 'add', file: 'testing.md', title: 'T' }])
  assert.equal(rq.waited[0].id, 'card1')
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
})

test('queue card: Reject applies nothing', async () => {
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith('reject') })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Rejected: nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(createStore(dir).readState().lastDreamAt, undefined)
})

test('queue card: a card closed another way applies nothing and says so', async () => {
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith('gone') })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.match(r.text, /card was closed, nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('queue card: the invocation signal is handed to dreamDecision, an abort applies nothing', async () => {
  const ac = new AbortController()
  const rq = queueWith((opts) => new Promise((res) => opts.signal.addEventListener('abort', () => res('gone'), { once: true })))
  const { def, dir } = load({ ...goodServices(), reviewQueue: rq })
  const pending = def.handler(invocation({ signal: ac.signal }))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(rq.waited[0].opts.signal, ac.signal)
  ac.abort()
  const r = await pending
  assert.match(r.text, /nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('a queue without supports.dream falls back to the question card', async () => {
  const rq = queueWith('apply', { supports: {} })
  const q = asking(['Apply'])
  const { def } = load({ ...goodServices(), reviewQueue: rq, userQuestions: q })
  const r = await def.handler(invocation())
  assert.match(r.text, /Applied 1 of 1/)
  assert.equal(rq.offered.length, 0)
  assert.equal(q.calls.length, 1)
})

test('a queue with supports.dream but no offerDream or dreamDecision function falls back', async () => {
  for (const missing of ['offerDream', 'dreamDecision']) {
    const rq = queueWith('apply'); rq[missing] = undefined
    const q = asking(['Reject'])
    const r = await load({ ...goodServices(), reviewQueue: rq, userQuestions: q }).def.handler(invocation())
    assert.match(r.text, /Rejected: nothing was applied/, missing)
    assert.equal(q.calls.length, 1, missing)
  }
})

test('offerDream returning ok:false or throwing falls back to the question card', async () => {
  for (const offerDream of [() => ({ ok: false, error: 'bad-input' }), () => { throw new Error('boom') }, () => ({ ok: true })]) {
    const rq = queueWith('apply', { offerDream })
    const q = asking(['Apply'])
    const r = await load({ ...goodServices(), reviewQueue: rq, userQuestions: q }).def.handler(invocation())
    assert.match(r.text, /Applied 1 of 1/)
    assert.equal(rq.waited.length, 0)
    assert.equal(q.calls.length, 1)
  }
})

test('a dreamDecision that throws applies nothing', async () => {
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith(() => { throw new Error('boom') }) })
  const r = await def.handler(invocation())
  assert.match(r.text, /nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('queue card: a dream with no proposed changes shows no card', async () => {
  const rq = queueWith('apply')
  const r = await load({ ...goodServices(), reviewQueue: rq, llm: fakeLlm({ answer: '{"changes":[]}' }) }).def.handler(invocation())
  assert.equal(r.kind, 'success')
  assert.equal(rq.offered.length, 0)
})

test('queue card: more than 20 changes still offers (the queue caps the list), summary stays short', async () => {
  const many = JSON.stringify({ changes: Array.from({ length: 25 }, (_, i) => ({ op: 'add', file: `f${i}.md`, title: 'T'.repeat(200), description: 'd', content: 'x', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] })) })
  const rq = queueWith('reject')
  await load({ ...goodServices(), reviewQueue: rq, llm: fakeLlm({ answer: many }) }).def.handler(invocation())
  assert.ok(rq.offered[0].summary.length <= 300)
  assert.ok(rq.offered[0].changes.length >= 1)
})
