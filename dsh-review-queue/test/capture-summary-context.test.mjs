import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStore } from '../store.js'
import { installCapture } from '../capture.js'

// A card's summary is written from the finished turn AND the messages before it: capture gives the summarizer the last N earlier
// chat messages (option summaryContextMessages, config summaryContextMessages, default 5, 0 = none) as `history`, oldest first.
const text = (t) => [{ type: 'text', text: t }]
function run({ messages, options = {} }) {
  const seen = []
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn }, get: () => undefined, logger: { warn() {}, info() {} } }
  const store = createStore({ now: () => 1, uuid: () => 'z1' })
  installCapture(ctx, { store, summarizer: { summarize: async (reply, opts) => { seen.push({ reply, ...opts }); return { text: 's', source: 'llm' } } }, ...options })
  const agent = { id: 'a', session: { deriveMessages: () => messages } }
  return handlers['agent/turn-stopping']({ agent }).then(() => new Promise((r) => setTimeout(r, 10))).then(() => seen)
}

const CONVO = (n) => {
  const out = []
  for (let i = 1; i <= n; i++) {
    out.push({ role: 'user', content: text('question ' + i) })
    out.push({ role: 'assistant', content: text('answer ' + i) })
  }
  return out
}

test('by default the 5 messages before the finished turn are given as history, oldest first', async () => {
  const [call] = await run({ messages: CONVO(6) })
  assert.equal(call.reply, 'answer 6')
  assert.equal(call.request, 'question 6')
  assert.deepEqual(call.history, [
    { role: 'assistant', text: 'answer 3' }, { role: 'user', text: 'question 4' }, { role: 'assistant', text: 'answer 4' },
    { role: 'user', text: 'question 5' }, { role: 'assistant', text: 'answer 5' },
  ])
})

test('summaryContextMessages sets how many earlier messages are given; 0 gives none', async () => {
  const [two] = await run({ messages: CONVO(6), options: { summaryContextMessages: 2 } })
  assert.deepEqual(two.history.map((m) => m.text), ['question 5', 'answer 5'])
  const [zero] = await run({ messages: CONVO(6), options: { summaryContextMessages: 0 } })
  assert.deepEqual(zero.history, [])
})

test('an invalid summaryContextMessages falls back to 5', async () => {
  for (const bad of [-1, 1.5, 'x', Number.NaN, null]) {
    const [call] = await run({ messages: CONVO(6), options: { summaryContextMessages: bad } })
    assert.equal(call.history.length, 5, String(bad))
  }
})

test('a short conversation gives what there is; a first turn gives an empty history', async () => {
  const [short] = await run({ messages: CONVO(2) })
  assert.deepEqual(short.history.map((m) => m.text), ['question 1', 'answer 1'])
  const [first] = await run({ messages: CONVO(1) })
  assert.deepEqual(first.history, [])
})

test('only chat text counts: tool messages, injected context and system reminders are left out', async () => {
  const messages = [
    { role: 'user', content: text('<system-reminder>secret rules</system-reminder>Real question') },
    { role: 'user', content: text('injected hook note'), source: { kind: 'hook' } },
    { role: 'assistant', content: [{ type: 'tool-call', name: 'shell' }] },
    { role: 'tool', content: text('tool output') },
    { role: 'assistant', content: text('Looked into it.') },
    { role: 'user', content: text('Now do the thing') },
    { role: 'assistant', content: text('Done.') },
  ]
  const [call] = await run({ messages })
  assert.deepEqual(call.history, [{ role: 'user', text: 'Real question' }, { role: 'assistant', text: 'Looked into it.' }])
})

test('history is only what came before the turn: the interim assistant text is not history and does not push earlier messages out', async () => {
  const messages = [
    { role: 'user', content: text('Earlier question') },
    { role: 'assistant', content: text('Earlier answer') },
    { role: 'user', content: text('Do the thing') },
    ...Array.from({ length: 6 }, (_, i) => ({ role: 'assistant', content: text('Narration ' + i) })),
    { role: 'assistant', content: text('All finished.') },
  ]
  const [call] = await run({ messages })
  assert.equal(call.request, 'Do the thing')
  assert.equal(call.reply, 'All finished.')
  assert.deepEqual(call.history, [{ role: 'user', text: 'Earlier question' }, { role: 'assistant', text: 'Earlier answer' }])
})
test('a history message is capped in length', async () => {
  const messages = [{ role: 'user', content: text('x'.repeat(50000)) }, { role: 'assistant', content: text('ok') }, { role: 'user', content: text('go') }, { role: 'assistant', content: text('done') }]
  const [call] = await run({ messages })
  assert.ok(call.history[0].text.length <= 3100, 'length ' + call.history[0].text.length)
})

test('a session that cannot give its messages adds no card and never calls the summarizer', async () => {
  const seen = []
  const handlers = {}
  const ctx = { on: (name, fn) => { handlers[name] = fn }, get: () => undefined, logger: { warn() {}, info() {} } }
  const store = createStore({ now: () => 1, uuid: () => 'z1' })
  installCapture(ctx, { store, summarizer: { summarize: async (reply, opts) => { seen.push(opts); return { text: 's', source: 'llm' } } } })
  await handlers['agent/turn-stopping']({ agent: { id: 'a', session: { deriveMessages: () => { throw new Error('boom') } } } })
  assert.equal(store.snapshot().open.length, 0, 'no reply, no card (unchanged behaviour)')
  assert.deepEqual(seen, [])
})

test('a user message queued after the last assistant message does not put the reply into history', async () => {
  const messages = [
    { role: 'user', content: text('first') },
    { role: 'assistant', content: text('first answer') },
    { role: 'user', content: text('second') },
    { role: 'assistant', content: text('second answer') },
    { role: 'user', content: text('queued while it ran') },
  ]
  const [call] = await run({ messages })
  assert.equal(call.reply, 'second answer')
  assert.ok(!call.history.some((m) => m.text === 'second answer'), JSON.stringify(call.history))
})
