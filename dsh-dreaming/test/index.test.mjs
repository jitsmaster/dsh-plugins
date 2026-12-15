import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../index.js'
import { createStore, sha256 } from '../store.js'
import { fakeQuery, fakeLlm, tempDir, user } from './fakes.mjs'

const NOW = 10_000_000
const answer = JSON.stringify({ changes: [{ op: 'add', file: 'testing.md', title: 'T', description: 'd', content: 'Run tests.', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] }] })

function load(services, config = {}, ctxExtra = {}) {
  const defs = []
  const dir = tempDir()
  apply({ commands: { register: (d) => defs.push(d) }, get: (n) => services[n], ...ctxExtra }, { store: createStore(dir), now: () => NOW, ...config })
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
  let reach
  const gate = new Promise((res) => { release = res })
  const reached = new Promise((res) => { reach = res })
  const slow = { ...services.llm, prepareCall: async (s) => { reach(); await gate; return services.llm.prepareCall(s) } }
  const { def } = load({ ...services, llm: slow })
  const first = def.handler(invocation())
  await reached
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

// The handler must return as soon as the card is on the queue: DSH keeps the composer locked until a command handler returns.
const drain = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
const logger = () => { const logs = []; return { logs, log: (m) => logs.push(String(m)) } }

test('queue card: the handler returns while the card is still open, and a later Apply applies', async () => {
  let decide
  const rq = queueWith(() => new Promise((res) => { decide = res }))
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: rq }, { log })
  const ac = new AbortController()
  const r = await def.handler(invocation({ signal: ac.signal })) // resolves although nobody has decided
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Dreaming card is in the review queue/)
  assert.match(r.text, /Nothing is applied until you press Apply/)
  assert.equal(rq.waited[0].opts.signal, undefined, 'the card wait is not tied to the command signal')
  ac.abort() // the command is over: this must not cancel the pending card
  await drain()
  assert.ok(!existsSync(join(dir, 'testing.md')))
  decide('apply')
  await drain()
  assert.ok(logs.some((m) => /Applied 1 of 1 change\(s\)/.test(m)))
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
})

test('queue card: Apply applies, the card gets a short summary, the report path and the change list', async () => {
  const rq = queueWith('apply')
  const q = asking(['Reject'])
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: rq, userQuestions: q }, { log })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  await drain()
  assert.ok(logs.some((m) => /Applied 1 of 1 change\(s\)/.test(m)))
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
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith('reject') }, { log })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  await drain()
  assert.ok(logs.some((m) => /Rejected: nothing was applied/.test(m)))
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(createStore(dir).readState().lastDreamAt, undefined)
})

test('queue card: a card closed another way applies nothing and says so', async () => {
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith('gone') }, { log })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  await drain()
  assert.ok(logs.some((m) => /card was closed, nothing was applied/.test(m)))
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
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith(() => { throw new Error('boom') }) }, { log })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  await drain()
  assert.ok(logs.some((m) => /nothing was applied/.test(m)))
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

test('question-card fallback: a signal aborted after the user pressed Apply cancels before anything is written', async () => {
  const ac = new AbortController()
  const q = { ask: async () => { ac.abort(); return { answers: [{ id: 'dream', selected: ['Apply'] }] } } }
  const { def, dir } = load({ ...goodServices(), userQuestions: q })
  const r = await def.handler(invocation({ signal: ac.signal }))
  assert.equal(r.kind, 'success')
  assert.match(r.text, /cancelled/)
  assert.match(r.text, /nothing was applied/)
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(createStore(dir).readState().lastDreamAt, undefined)
})

test('config.inject: false installs no injection, and neither does a ctx without `on`', () => {
  const events = []
  load(goodServices(), { inject: false }, { on: (e) => events.push(e) })
  const preSteps = () => events.filter((e) => e === 'agent/pre-step').length
  assert.equal(preSteps(), 1, 'only the idle scheduler listens when injection is off')
  load(goodServices(), {}, { on: (e) => events.push(e) })
  assert.equal(preSteps(), 3, 'injection adds one more agent/pre-step listener')
  assert.doesNotThrow(() => load(goodServices()), 'no `on` on the ctx: nothing to install, nothing thrown')
})

test('injectMaxChars reaches the injection', async () => {
  const handlers = []
  const store = createStore(tempDir())
  const index = Array.from({ length: 50 }, (_, i) => `- [Topic ${i}](t${i}.md): something`).join('\n')
  store.writeIndex(index)
  store.writeState({ indexSha: sha256(index) })
  apply({ commands: { register() {} }, get: () => undefined, on: (e, fn) => { if (e === 'agent/pre-step') handlers.push(fn) } }, { store, injectMaxChars: 80 })
  const handler = handlers[0] // the injection is installed first, the idle scheduler after it
  const r = await handler({ agent: { id: 'top', session: { header: { id: 'top' } } } }, async () => ({ kind: 'enter', messages: [] }))
  assert.match(r.messages[0].content[0].text, /index cut: read the file for the rest/)
  assert.doesNotMatch(r.messages[0].content[0].text, /Topic 40/)
})

test('excludeIds also holds back the session header id when it differs from the agent id', async () => {
  const services = {
    sessionQuery: fakeQuery([
      { header: { id: 'a', createdAt: 1 }, events: [user('Please always run the tests first.', NOW - 1000)] },
      { header: { id: 'hdr', createdAt: 1 }, events: [user('header session secret text', NOW - 10)] },
      { header: { id: 'agentid', createdAt: 1 }, events: [user('agent id session secret text', NOW - 10)] },
    ]),
    llm: fakeLlm({ answer }),
  }
  await load(services).def.handler(invocation({ agent: { id: 'agentid', session: { header: { id: 'hdr' } } } }))
  const prompt = services.llm.calls[0].messages[0].content[0].text
  assert.doesNotMatch(prompt, /header session secret text/)
  assert.doesNotMatch(prompt, /agent id session secret text/)
  assert.match(prompt, /always run the tests first/)
})

test('an apply that fails partway comes back as an error result and keeps what was applied', async () => {
  const dir = tempDir()
  const real = createStore(dir)
  const many = JSON.stringify({ changes: ['one', 'two'].map((n) => ({ op: 'add', file: `${n}.md`, title: n, description: 'd', content: 'x', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] })) })
  let writes = 0
  const store = { ...real, writeTopic(file, content) { if (++writes === 2) throw new Error('disk full'); return real.writeTopic(file, content) } }
  const { def } = load({ ...goodServices(), llm: fakeLlm({ answer: many }), userQuestions: asking(['Apply']) }, { store })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'error')
  assert.match(r.text, /Applied 1 of 2 change\(s\) before a failure/)
  assert.ok(existsSync(join(dir, 'one.md')))
  assert.ok(!existsSync(join(dir, 'two.md')))
})

test('queue card: an apply that fails partway after the handler returned is logged and keeps what was applied', async () => {
  const dir = tempDir()
  const real = createStore(dir)
  const many = JSON.stringify({ changes: ['one', 'two'].map((n) => ({ op: 'add', file: `${n}.md`, title: n, description: 'd', content: 'x', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] })) })
  let writes = 0
  const store = { ...real, writeTopic(file, content) { if (++writes === 2) throw new Error('disk full'); return real.writeTopic(file, content) } }
  const { logs, log } = logger()
  const { def } = load({ ...goodServices(), llm: fakeLlm({ answer: many }), reviewQueue: queueWith('apply') }, { store, log })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  await drain()
  assert.ok(logs.some((m) => /Applied 1 of 2 change\(s\) before a failure/.test(m)))
  assert.ok(existsSync(join(dir, 'one.md')))
  assert.ok(!existsSync(join(dir, 'two.md')))
})

test('a topic file edited while the card was open is skipped through the full handler', async () => {
  const update = JSON.stringify({ changes: [{ op: 'update', file: 'testing.md', title: 'T', description: 'd', content: 'New text.', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] }] })
  const dir = tempDir()
  const store = createStore(dir)
  store.writeTopic('testing.md', 'Old text.\n')
  const rq = queueWith(() => { writeFileSync(join(dir, 'testing.md'), 'Edited by the user.\n'); return 'apply' })
  const { logs, log } = logger()
  const { def } = load({ ...goodServices(), llm: fakeLlm({ answer: update }), reviewQueue: rq }, { store, log })
  const r = await def.handler(invocation())
  assert.equal(r.kind, 'success')
  await drain()
  const done = logs.join('\n')
  assert.match(done, /Applied 0 of 1/)
  assert.match(done, /Skipped 1: testing\.md \(the file changed after the proposal was made\)/)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Edited by the user.\n')
  assert.equal(store.readState().lastDreamAt, undefined)
})

// ---- /dream auto and the idle scheduler ----
function loadAuto(services, config = {}) {
  const defs = []
  const handlers = {}
  const timers = []
  let clock = 1_000_000
  const dir = tempDir()
  const store = createStore(dir)
  apply({ commands: { register: (d) => defs.push(d) }, on: (n, fn) => { (handlers[n] ??= []).push(fn) }, get: (n) => services[n] },
    { store, now: () => NOW, schedulerOptions: { now: () => clock, setTimer: (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h }, clearTimer: (h) => { if (h) h.cleared = true } }, autoMinSessions: 1, ...config })
  return { def: defs[0], handlers, timers, store, dir, advance: (ms) => { clock += ms }, live: () => timers.filter((h) => !h.cleared) }
}

test('a bare /dream on|off|status means the auto setting, not a dream steered by that word', async () => {
  const a = loadAuto(goodServices())
  assert.match((await a.def.handler(invocation({ rawInput: 'status' }))).text, /Automatic dreaming is off/)
  assert.match((await a.def.handler(invocation({ rawInput: 'on' }))).text, /Automatic dreaming is on/)
  assert.match((await a.def.handler(invocation({ rawInput: 'OFF' }))).text, /is off/)
})

test('/dream auto on|off|status switches the setting, saves it and shows it', async () => {
  const a = loadAuto(goodServices())
  assert.match((await a.def.handler(invocation({ rawInput: 'auto status' }))).text, /Automatic dreaming is off/)
  assert.match((await a.def.handler(invocation({ rawInput: 'auto on' }))).text, /Automatic dreaming is on/)
  assert.equal(a.store.readState().autoDream, true)
  assert.equal(a.live().length, 1, 'switching on arms the idle timer')
  assert.match((await a.def.handler(invocation({ rawInput: 'AUTO' }))).text, /is on/)
  assert.match((await a.def.handler(invocation({ rawInput: 'auto off' }))).text, /is off/)
  assert.equal(a.store.readState().autoDream, false)
})

test('"auto" inside longer steering text is still steering, not the command', async () => {
  const services = goodServices()
  const a = loadAuto(services)
  const r = await a.def.handler(invocation({ rawInput: 'auto focus on testing' }))
  assert.match(services.llm.calls[0].messages[0].content[0].text, /auto focus on testing/)
  assert.equal(a.store.readState().autoDream, undefined)
  assert.equal(r.kind, 'success')
})

test('idle for the set time starts an automatic dream that offers the card in the background', async () => {
  const rq = queueWith('reject')
  const a = loadAuto({ ...goodServices(), reviewQueue: rq })
  await a.def.handler(invocation({ rawInput: 'auto on' }))
  a.advance(60_000)
  assert.equal(await a.live().at(-1).fn(), 'ran')
  await new Promise((r) => setImmediate(r))
  assert.equal(rq.offered.length, 1)
  assert.deepEqual(rq.offered[0].changes, [{ op: 'add', file: 'testing.md', title: 'T' }])
  assert.ok(!existsSync(join(a.dir, 'testing.md')), 'an automatic dream only proposes')
})

test('automatic dreaming is off by default: activity arms no timer and nothing runs', async () => {
  const rq = queueWith('apply')
  const a = loadAuto({ ...goodServices(), reviewQueue: rq })
  await a.handlers['agent/pre-step'][0]({ agent: { id: 's' } }, async () => undefined)
  assert.equal(a.live().length, 0)
  assert.equal(rq.offered.length, 0)
})

test('the setting config.autoDream: true turns it on without the command, state off wins', async () => {
  const a = loadAuto(goodServices(), { autoDream: true })
  assert.match((await a.def.handler(invocation({ rawInput: 'auto status' }))).text, /is on/)
  await a.def.handler(invocation({ rawInput: 'auto off' }))
  assert.match((await a.def.handler(invocation({ rawInput: 'auto status' }))).text, /is off/)
})

test('an automatic dream below the session gate is skipped without a model call', async () => {
  const services = goodServices()
  const a = loadAuto(services, { autoMinSessions: 5 })
  await a.def.handler(invocation({ rawInput: 'auto on' }))
  a.advance(60_000)
  assert.equal(await a.live().at(-1).fn(), 'ran')
  assert.equal(services.llm.calls.length, 0)
})
