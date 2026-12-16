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

// DSH keeps the composer locked and the command entry on screen until a command handler returns, and a dream takes minutes.
// So the manual /dream handler only starts the dream and returns at once; the outcome goes to the log, which these tests read after a drain.
const drain = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)) }
const logger = () => { const logs = []; return { logs, log: (m) => logs.push(String(m)) } }
const started = (r) => {
  assert.equal(r.kind, 'success')
  assert.match(r.text, /Dream started in the background/)
  assert.match(r.text, /nothing is applied until you press Apply/)
}
const logged = (logs, re) => logs.some((m) => re.test(m))

test('Apply on the question card writes the memory file, its index and lastDreamAt', async () => {
  const q = asking(['Apply'])
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), userQuestions: q }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /Applied 1 of 1 change\(s\)/))
  assert.equal(q.calls.length, 1)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
  assert.match(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), /testing\.md/)
  assert.equal(createStore(dir).readState().lastDreamAt, NOW)
})

test('Reject on the question card applies nothing', async () => {
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), userQuestions: asking(['Reject']) }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /Rejected: nothing was applied/))
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(createStore(dir).readState().lastDreamAt, undefined)
})

test('without a card service nothing is applied and the log says so', async () => {
  const { logs, log } = logger()
  const { def, dir } = load(goodServices(), { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /No approval card could be shown, so nothing was applied/))
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('a card service that throws leaves nothing applied', async () => {
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), userQuestions: { ask: async () => { throw new Error('boom') } } }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /nothing was applied/))
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('a dream with no proposed changes shows no card', async () => {
  const q = asking(['Apply'])
  const { logs, log } = logger()
  const services = { ...goodServices(), userQuestions: q, llm: fakeLlm({ answer: '{"changes":[]}' }) }
  started(await load(services, { log }).def.handler(invocation()))
  await drain()
  assert.equal(q.calls.length, 0)
  assert.ok(logged(logs, /dreaming: success/))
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

test('a dream runs, excludes the calling session, passes steering input and logs the report path', async () => {
  const services = goodServices()
  const { logs, log } = logger()
  const { def } = load(services, { log })
  started(await def.handler(invocation({ rawInput: '  focus on testing  ' })))
  await drain()
  assert.ok(logged(logs, /Report: /))
  assert.ok(logged(logs, /read 1 session/))
  assert.match(services.llm.calls[0].messages[0].content[0].text, /Steering instructions from the user: focus on testing/)
  assert.doesNotMatch(services.llm.calls[0].messages[0].content[0].text, /this very session/)
})

test('an error inside the dream is logged as an error, never thrown', async () => {
  const services = goodServices()
  services.llm = { ...fakeLlm(), prepareCall: async () => { throw new Error('model down') } }
  const { logs, log } = logger()
  started(await load(services, { log }).def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /dreaming: error: Dream failed: model down/))
})

test('the handler returns at once while the model call is still running, and a second dream is refused until it ends', async () => {
  const services = goodServices()
  let release
  let reach
  const gate = new Promise((res) => { release = res })
  const reached = new Promise((res) => { reach = res })
  const slow = { ...services.llm, prepareCall: async (s) => { reach(); await gate; return services.llm.prepareCall(s) } }
  const { logs, log } = logger()
  const { def } = load({ ...services, llm: slow }, { log })
  started(await def.handler(invocation())) // resolves although the model call has not finished
  await reached
  const second = await def.handler(invocation())
  assert.equal(second.kind, 'error')
  assert.match(second.text, /already running/)
  release()
  await drain()
  assert.ok(logged(logs, /dreaming: success/))
  started(await def.handler(invocation())) // free again
  await drain()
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

test('queue card: the handler returns at once, the command signal does not cancel the dream, a later Apply applies', async () => {
  let decide
  const rq = queueWith(() => new Promise((res) => { decide = res }))
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: rq }, { log })
  const ac = new AbortController()
  started(await def.handler(invocation({ signal: ac.signal }))) // resolves although nobody has decided, and before any card exists
  ac.abort() // the command is over: this must not cancel the dream or the pending card
  await drain()
  assert.equal(rq.offered.length, 1)
  assert.equal(rq.waited[0].opts.signal, undefined, 'the card wait is not tied to the command signal')
  assert.ok(!existsSync(join(dir, 'testing.md')))
  decide('apply')
  await drain()
  assert.ok(logged(logs, /Applied 1 of 1 change\(s\)/))
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
})

test('queue card: Apply applies, the card gets a short summary, the report path and the change list', async () => {
  const rq = queueWith('apply')
  const q = asking(['Reject'])
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: rq, userQuestions: q }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /Applied 1 of 1 change\(s\)/))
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
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /Rejected: nothing was applied/))
  assert.ok(!existsSync(join(dir, 'testing.md')))
  assert.equal(createStore(dir).readState().lastDreamAt, undefined)
})

test('queue card: a card closed another way applies nothing and says so', async () => {
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith('gone') }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /card was closed, nothing was applied/))
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('a queue without supports.dream falls back to the question card', async () => {
  const rq = queueWith('apply', { supports: {} })
  const q = asking(['Apply'])
  const { logs, log } = logger()
  const { def } = load({ ...goodServices(), reviewQueue: rq, userQuestions: q }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /Applied 1 of 1/))
  assert.equal(rq.offered.length, 0)
  assert.equal(q.calls.length, 1)
})

test('a queue with supports.dream but no offerDream or dreamDecision function falls back', async () => {
  for (const missing of ['offerDream', 'dreamDecision']) {
    const rq = queueWith('apply'); rq[missing] = undefined
    const q = asking(['Reject'])
    const { logs, log } = logger()
    started(await load({ ...goodServices(), reviewQueue: rq, userQuestions: q }, { log }).def.handler(invocation()))
    await drain()
    assert.ok(logged(logs, /Rejected: nothing was applied/), missing)
    assert.equal(q.calls.length, 1, missing)
  }
})

test('offerDream returning ok:false or throwing falls back to the question card', async () => {
  for (const offerDream of [() => ({ ok: false, error: 'bad-input' }), () => { throw new Error('boom') }, () => ({ ok: true })]) {
    const rq = queueWith('apply', { offerDream })
    const q = asking(['Apply'])
    const { logs, log } = logger()
    started(await load({ ...goodServices(), reviewQueue: rq, userQuestions: q }, { log }).def.handler(invocation()))
    await drain()
    assert.ok(logged(logs, /Applied 1 of 1/))
    assert.equal(rq.waited.length, 0)
    assert.equal(q.calls.length, 1)
  }
})

test('a dreamDecision that throws applies nothing', async () => {
  const { logs, log } = logger()
  const { def, dir } = load({ ...goodServices(), reviewQueue: queueWith(() => { throw new Error('boom') }) }, { log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /nothing was applied/))
  assert.ok(!existsSync(join(dir, 'testing.md')))
})

test('queue card: a dream with no proposed changes shows no card', async () => {
  const rq = queueWith('apply')
  started(await load({ ...goodServices(), reviewQueue: rq, llm: fakeLlm({ answer: '{"changes":[]}' }) }).def.handler(invocation()))
  await drain()
  assert.equal(rq.offered.length, 0)
})

test('queue card: more than 20 changes still offers (the queue caps the list), summary stays short', async () => {
  const many = JSON.stringify({ changes: Array.from({ length: 25 }, (_, i) => ({ op: 'add', file: `f${i}.md`, title: 'T'.repeat(200), description: 'd', content: 'x', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] })) })
  const rq = queueWith('reject')
  await load({ ...goodServices(), reviewQueue: rq, llm: fakeLlm({ answer: many }) }).def.handler(invocation())
  await drain()
  assert.ok(rq.offered[0].summary.length <= 300)
  assert.ok(rq.offered[0].changes.length >= 1)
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
  await drain()
  const prompt = services.llm.calls[0].messages[0].content[0].text
  assert.doesNotMatch(prompt, /header session secret text/)
  assert.doesNotMatch(prompt, /agent id session secret text/)
  assert.match(prompt, /always run the tests first/)
})

test('an apply that fails partway is logged as an error and keeps what was applied', async () => {
  const dir = tempDir()
  const real = createStore(dir)
  const many = JSON.stringify({ changes: ['one', 'two'].map((n) => ({ op: 'add', file: `${n}.md`, title: n, description: 'd', content: 'x', reason: 'r', evidence: [{ sessionId: 'a', quote: 'always run the tests' }] })) })
  let writes = 0
  const store = { ...real, writeTopic(file, content) { if (++writes === 2) throw new Error('disk full'); return real.writeTopic(file, content) } }
  const { logs, log } = logger()
  const { def } = load({ ...goodServices(), llm: fakeLlm({ answer: many }), reviewQueue: queueWith('apply') }, { store, log })
  started(await def.handler(invocation()))
  await drain()
  assert.ok(logged(logs, /dreaming: error: Applied 1 of 2 change\(s\) before a failure/))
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
  started(await def.handler(invocation()))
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
  await drain()
  assert.match(services.llm.calls[0].messages[0].content[0].text, /auto focus on testing/)
  assert.equal(a.store.readState().autoDream, undefined)
  started(r)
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

// ---- /dream auto idle <duration> and /dream auto every <duration>: saved runtime settings that win over the config ----
test('/dream auto idle and every are saved, validated, win over the config and survive a reload', async () => {
  const dir = tempDir()
  const mk = (config = {}) => { const defs = []; apply({ commands: { register: (d) => defs.push(d) }, on() {}, get: () => undefined }, { store: createStore(dir), now: () => NOW, idleSeconds: 60, autoMinHours: 1, ...config }); return defs[0] }
  const def = mk()
  const say = async (rawInput) => (await def.handler(invocation({ rawInput }))).text
  assert.match(await say('auto status'), /after 60 s/)
  assert.match(await say('auto idle 5m'), /after 5 min/)
  assert.equal(createStore(dir).readState().idleSeconds, 300)
  assert.match(await say('auto every 20h'), /20 h since the last dream/)
  assert.equal(createStore(dir).readState().minHours, 20)
  assert.match(await say('auto idle 90s'), /after 90 s/)
  for (const bad of ['auto idle abc', 'auto idle 5', 'auto idle 1s', 'auto idle 2d', 'auto every 10s', 'auto every 9999h']) {
    const text = await say(bad)
    assert.match(text, /Not changed/, bad)
  }
  assert.equal(createStore(dir).readState().idleSeconds, 90, 'a refused value changes nothing')
  assert.equal(createStore(dir).readState().minHours, 20)
  const reloaded = mk({ idleSeconds: 60, autoMinHours: 1 })
  assert.match((await reloaded.handler(invocation({ rawInput: 'auto status' }))).text, /after 90 s.*20 h since the last dream/)
  assert.match(await say('auto idle reset'), /after 60 s/)
  assert.match(await say('auto every reset'), /1 h since the last dream/)
  assert.equal(createStore(dir).readState().idleSeconds, undefined)
  assert.equal(createStore(dir).readState().minHours, undefined)
})

test('a saved idle time moves the idle timer without a restart', async () => {
  const a = loadAuto(goodServices())
  await a.def.handler(invocation({ rawInput: 'auto idle 5m' }))
  await a.def.handler(invocation({ rawInput: 'auto on' }))
  a.advance(60_000)
  assert.equal(await a.live().at(-1).fn(), 'not-idle')
  a.advance(240_000)
  assert.equal(await a.live().at(-1).fn(), 'ran')
})

test('a saved gap (auto every) gates an automatic dream, the config value is only the default', async () => {
  const gated = goodServices()
  const a = loadAuto(gated, { autoMinHours: 1 })
  a.store.writeState({ lastDryRunAt: 1_000_000 })
  await a.def.handler(invocation({ rawInput: 'auto every 20h' }))
  await a.def.handler(invocation({ rawInput: 'auto on' }))
  a.advance(60_000)
  assert.equal(await a.live().at(-1).fn(), 'ran')
  assert.equal(gated.llm.calls.length, 0, '2.5 h since the last proposal is below the saved 20 h')
  const open = goodServices()
  const b = loadAuto(open, { autoMinHours: 1 })
  b.store.writeState({ lastDryRunAt: 1_000_000 })
  await b.def.handler(invocation({ rawInput: 'auto on' }))
  b.advance(60_000)
  assert.equal(await b.live().at(-1).fn(), 'ran')
  assert.equal(open.llm.calls.length, 1, 'without the saved value the 1 h config passes')
})
