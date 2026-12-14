import test from 'node:test'
import assert from 'node:assert/strict'
import { approvalText, askApproval, APPLY, REJECT } from '../approval.js'

const change = (i, over = {}) => ({ op: 'add', file: `topic-${i}.md`, title: `Title ${i}`, ...over })
const proposal = (n = 2) => ({ changes: Array.from({ length: n }, (_, i) => change(i)) })
const reportPath = 'C:\\x\\reports\\dream-1.md'
const agent = { id: 'me' }
const answering = (selected, calls = []) => ({
  calls,
  ask: async (req) => { calls.push(req); return { answers: [{ id: 'dream', selected }] } },
})

test('the card text names each change, the report path and the backup promise', () => {
  const text = approvalText({ changes: proposal(2).changes, reportPath })
  assert.match(text, /Apply 2 memory change\(s\)/)
  assert.match(text, /- ADD topic-0\.md: Title 0/)
  assert.ok(text.includes(reportPath))
  assert.match(text, /backed up first/)
})

test('more than eight changes are summarised, not listed', () => {
  const text = approvalText({ changes: proposal(11).changes, reportPath })
  assert.equal((text.match(/^- (ADD|UPDATE|DELETE)/gm) ?? []).length, 8)
  assert.match(text, /- and 3 more/)
})

test('the card text is capped at 1500 characters plus an ellipsis', () => {
  const long = [change(1, { title: 'x'.repeat(5000) })]
  const text = approvalText({ changes: long, reportPath })
  assert.equal(text.length, 1501)
  assert.ok(text.endsWith('…'))
})

test('Apply answers apply and asks one two-option question for the calling agent', async () => {
  const q = answering([APPLY])
  const v = await askApproval({ questions: q, agent, proposal: proposal(), reportPath })
  assert.equal(v, 'apply')
  assert.equal(q.calls.length, 1)
  assert.equal(q.calls[0].agent, agent)
  assert.equal(q.calls[0].questions.length, 1)
  assert.deepEqual(q.calls[0].questions[0].options.map((o) => o.label), [APPLY, REJECT])
})

test('Reject, an empty answer and a missing answer all mean reject', async () => {
  assert.equal(await askApproval({ questions: answering([REJECT]), agent, proposal: proposal(), reportPath }), 'reject')
  assert.equal(await askApproval({ questions: answering([]), agent, proposal: proposal(), reportPath }), 'reject')
  assert.equal(await askApproval({ questions: { ask: async () => ({}) }, agent, proposal: proposal(), reportPath }), 'reject')
  assert.equal(await askApproval({ questions: { ask: async () => ({ answers: [{ id: 'other', selected: [APPLY] }] }) }, agent, proposal: proposal(), reportPath }), 'reject')
})

test('no question service, no agent or a failing service is unavailable, never apply', async () => {
  assert.equal(await askApproval({ questions: undefined, agent, proposal: proposal(), reportPath }), 'unavailable')
  assert.equal(await askApproval({ questions: {}, agent, proposal: proposal(), reportPath }), 'unavailable')
  assert.equal(await askApproval({ questions: answering([APPLY]), agent: undefined, proposal: proposal(), reportPath }), 'unavailable')
  const failing = { ask: async () => { throw new Error('no card') } }
  assert.equal(await askApproval({ questions: failing, agent, proposal: proposal(), reportPath }), 'unavailable')
})

test('the abort signal is passed through only when there is one', async () => {
  const q = answering([APPLY])
  const signal = new AbortController().signal
  await askApproval({ questions: q, agent, proposal: proposal(), reportPath, signal })
  assert.equal(q.calls[0].signal, signal)
  await askApproval({ questions: q, agent, proposal: proposal(), reportPath })
  assert.ok(!('signal' in q.calls[1]))
})
