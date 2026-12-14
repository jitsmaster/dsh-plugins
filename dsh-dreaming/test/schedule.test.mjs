import test from 'node:test'
import assert from 'node:assert/strict'
import { createIdleScheduler, installIdleScheduler } from '../schedule.js'

const IDLE = 60_000
const RECHECK = 3_600_000
const RETRY = 1_800_000

function harness(over = {}) {
  let t = 1_000_000
  const timers = []
  const state = { enabled: true }
  const runs = []
  const logs = []
  const sched = createIdleScheduler({
    idleMs: IDLE, recheckMs: RECHECK, retryMs: RETRY, staleMs: 600_000,
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, ms, cleared: false }; timers.push(h); return h },
    clearTimer: (h) => { if (h) h.cleared = true },
    enabled: () => state.enabled,
    log: (m) => logs.push(m),
    run: async ({ signal }) => { runs.push(signal); if (harnessRun.fn) return harnessRun.fn({ signal }) },
    ...over,
  })
  const harnessRun = { fn: undefined }
  return { sched, state, timers, runs, logs, run: harnessRun, advance: (ms) => { t += ms }, now: () => t, live: () => timers.filter((h) => !h.cleared) }
}

test('idle for idleMs with nothing in flight starts one dream', async () => {
  const h = harness()
  h.sched.noteActivity()
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'ran')
  assert.equal(h.runs.length, 1)
})

test('before idleMs nothing runs and the timer is re-armed for the rest', async () => {
  const h = harness()
  h.sched.noteActivity()
  h.advance(20_000)
  assert.equal(await h.sched.tick(), 'not-idle')
  assert.equal(h.runs.length, 0)
  assert.equal(h.live().at(-1).ms, IDLE - 20_000)
})

test('a model call in flight keeps it busy; the idle clock restarts when the call ends', async () => {
  const h = harness()
  h.sched.noteStart('a')
  h.advance(5 * 60_000)
  assert.equal(await h.sched.tick(), 'busy')
  h.sched.noteEnd('a')
  h.advance(30_000)
  assert.equal(await h.sched.tick(), 'not-idle')
  h.advance(30_000)
  assert.equal(await h.sched.tick(), 'ran')
})

test('a call that never reports its end stops counting as busy after staleMs', async () => {
  const h = harness()
  h.sched.noteStart('lost')
  h.advance(11 * 60_000)
  assert.equal(await h.sched.tick(), 'ran')
})

test('switched off: no timer, no run', async () => {
  const h = harness()
  h.state.enabled = false
  h.sched.noteActivity()
  assert.equal(h.live().length, 0)
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'off')
  assert.equal(h.runs.length, 0)
})

test('poke arms the timer after it was switched on', () => {
  const h = harness()
  h.state.enabled = false
  h.sched.noteActivity()
  h.state.enabled = true
  h.sched.poke()
  assert.equal(h.live().length, 1)
  assert.equal(h.live()[0].ms, IDLE)
})

test('activity re-arms: the earlier timer is cleared, only one is live', () => {
  const h = harness()
  h.sched.noteActivity()
  h.sched.noteActivity()
  h.sched.noteStart('a')
  assert.equal(h.live().length, 1)
})

test('the timer callback runs the check', async () => {
  const h = harness()
  h.sched.noteActivity()
  h.advance(IDLE)
  const fired = await h.live()[0].fn()
  assert.equal(fired, 'ran')
})

test('activity during a dream aborts it, and the next idle window tries again at once', async () => {
  const h = harness()
  h.run.fn = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
  h.sched.noteActivity()
  h.advance(IDLE)
  const first = h.sched.tick()
  await new Promise((r) => setImmediate(r))
  assert.equal(h.runs[0].aborted, false)
  h.sched.noteStart('a')
  assert.equal(h.runs[0].aborted, true)
  assert.equal(await first, 'aborted')
  h.sched.noteEnd('a')
  h.run.fn = undefined
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'ran', 'an aborted try does not count against the cooldown')
  assert.equal(h.runs.length, 2)
})

test('after a finished dream the next one waits for recheckMs', async () => {
  const h = harness()
  h.sched.noteActivity()
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'ran')
  h.sched.noteActivity()
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'cooldown')
  assert.equal(h.runs.length, 1)
  h.advance(RECHECK)
  h.sched.noteActivity()
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'ran')
})

test('a failing dream is logged without its message text and retried only after retryMs', async () => {
  const h = harness()
  h.run.fn = async () => { throw new Error('secret detail') }
  h.sched.noteActivity()
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'failed')
  assert.ok(h.logs.length === 1)
  assert.doesNotMatch(h.logs[0], /secret detail/)
  h.run.fn = undefined
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'cooldown')
  h.advance(RETRY)
  assert.equal(await h.sched.tick(), 'ran')
})

test('while a dream (or its approval card) is still pending no second one starts', async () => {
  const h = harness()
  let release
  h.run.fn = () => new Promise((res) => { release = res })
  h.sched.noteActivity()
  h.advance(IDLE)
  const first = h.sched.tick()
  await new Promise((r) => setImmediate(r))
  assert.equal(await h.sched.tick(), 'running')
  assert.equal(h.runs.length, 1)
  release()
  assert.equal(await first, 'ran')
})

// ---- the hooks ----
function fakeCtx() {
  const handlers = {}
  return { handlers, on: (name, fn) => { (handlers[name] ??= []).push(fn) } }
}
const agent = (id) => ({ id, session: { header: { id } } })

test('pre-step marks a call in flight and passes through, assistant/message ends it', async () => {
  const h = harness()
  const ctx = fakeCtx()
  installIdleScheduler(ctx, h.sched)
  const next = async () => ({ kind: 'enter' })
  assert.deepEqual(await ctx.handlers['agent/pre-step'][0]({ agent: agent('s1') }, next), { kind: 'enter' })
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'busy')
  ctx.handlers['session/event'][0]({ header: { id: 's1' } }, { type: 'assistant/message' })
  h.advance(IDLE)
  assert.equal(await h.sched.tick(), 'ran')
})

test('turn-stopping and disposed also end the call; user messages and tool results count as activity only', async () => {
  const h = harness()
  const ctx = fakeCtx()
  installIdleScheduler(ctx, h.sched)
  const next = async () => undefined
  await ctx.handlers['agent/pre-step'][0]({ agent: agent('a') }, next)
  await ctx.handlers['agent/pre-step'][0]({ agent: agent('b') }, next)
  ctx.handlers['agent/turn-stopping'][0]({ agent: agent('a') })
  ctx.handlers['agent/disposed'][0]({ agent: agent('b') })
  h.advance(30_000)
  ctx.handlers['session/event'][0]({ header: { id: 'c' } }, { type: 'user/message' })
  let toolNext = 0
  await ctx.handlers['tools/post-execute'][0]({}, {}, async () => { toolNext++; return 'r' })
  assert.equal(toolNext, 1)
  h.advance(30_000)
  assert.equal(await h.sched.tick(), 'not-idle', 'the tool result restarted the idle clock')
  h.advance(30_000)
  assert.equal(await h.sched.tick(), 'ran')
})

test('a throwing scheduler never breaks the host event', async () => {
  const ctx = fakeCtx()
  const boom = { noteStart() { throw new Error('x') }, noteEnd() { throw new Error('x') }, noteActivity() { throw new Error('x') } }
  installIdleScheduler(ctx, boom)
  assert.equal(await ctx.handlers['agent/pre-step'][0]({ agent: agent('a') }, async () => 'ok'), 'ok')
  ctx.handlers['session/event'][0]({}, { type: 'assistant/message' })
  ctx.handlers['agent/turn-stopping'][0]({ agent: agent('a') })
  ctx.handlers['agent/disposed'][0]({ id: 'a' })
  assert.equal(await ctx.handlers['tools/post-execute'][0]({}, {}, async () => 'r'), 'r')
})
