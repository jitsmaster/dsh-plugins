import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrChase, defaultRun } from '../pr-chase-run.js'

const rev = (name, vote, email) => ({ name, email: email ?? name.toLowerCase().replace(/\W/g, '.') + '@ingeniux.com', vote, required: true })
const base = (id, over = {}) => ({ id, repo: 'CTnP-QA', repoId: 'r', title: 't', sourceBranch: 'task/1-x', mergeStatus: 'succeeded', autoComplete: false, isDraft: false, reviewers: [rev('Laska Fitzhugh', 10)], ciRounds: 1, newestBuild: null, buildPolicy: null, blockingFailing: [], activeThreads: 0, stuck: null, ...over })

function setup({ rows = [], complete = {}, dmFail = false, sessions = [], now = () => 1_000_000, env = { AZURE_DEVOPS_EXT_PAT: 'secret-pat' } } = {}) {
  const calls = []
  const state = {}
  const todos = []
  const run = async (script, args, opts) => {
    calls.push({ script: script.split(/[\\/]/).pop(), args, env: opts.env, input: opts.input })
    if (script.endsWith('scan.ps1')) return { code: 0, stdout: JSON.stringify(typeof rows === 'function' ? rows() : rows) }
    if (script.endsWith('complete.ps1')) { const id = Number(args[args.indexOf('-PrId') + 1]); return { code: 0, stdout: JSON.stringify(complete[id] ?? { id, status: 'completed', mergeCommit: 'abc1234', mergeStatus: 'succeeded', error: null }) } }
    if (script.endsWith('dm.ps1')) return dmFail ? { code: 1, stdout: '' } : { code: 0, stdout: '{"ok":true}' }
    throw new Error('unexpected ' + script)
  }
  const p = createPrChase({ run, env, scriptsDir: 'S', rcEnvFile: 'E', now, log: () => {}, io: { read: () => state.v, write: (v) => { state.v = v } }, sessionsOf: async () => sessions, addTodo: async (text, o) => { todos.push({ text, o }); return { ok: true, id: 't1' } } })
  return { p, calls, todos, state }
}

test('scan: no PAT gives no-pat and runs nothing', async () => {
  const { p, calls } = setup({ env: {} })
  assert.deepEqual(await p.scan(), { ok: false, error: 'no-pat' }); assert.equal(calls.length, 0)
})
test('scan: rows come back decorated; bad JSON and a failing script give scan-failed', async () => {
  const s = setup({ rows: [base(1)] })
  const r = await s.p.scan(); assert.equal(r.ok, true); assert.equal(r.rows[0].class, 'ApprovedMergeable')
  const bad = createPrChase({ run: async () => ({ code: 0, stdout: 'nope' }), env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log() {} })
  assert.deepEqual(await bad.scan(), { ok: false, error: 'scan-failed' })
  const crash = createPrChase({ run: async () => ({ code: 1, stdout: '' }), env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log() {} })
  assert.deepEqual(await crash.scan(), { ok: false, error: 'scan-failed' })
})
test('scan: single flight, one script run for two overlapping calls', async () => {
  const s = setup({ rows: [base(1)] })
  await Promise.all([s.p.scan(), s.p.scan()])
  assert.equal(s.calls.filter((c) => c.script === 'scan.ps1').length, 1)
})
test('scan arguments are fixed switches and integers; the PAT is only in env', async () => {
  const s = setup({ rows: [] }); await s.p.scan()
  assert.deepEqual(s.calls[0].args, ['-StuckMinutes', '60']); assert.equal(s.calls[0].env.AZURE_DEVOPS_EXT_PAT, 'secret-pat')
  assert.ok(!JSON.stringify(s.calls[0].args).includes('secret-pat'))
})

test('act validates the body: too many, unknown kind, non-integer id, bad email', async () => {
  const { p, calls } = setup({ rows: [base(1)] })
  assert.deepEqual(await p.act(Array.from({ length: 31 }, () => ({ prId: 1, kind: 'merge' }))), { ok: false, error: 'too-many' })
  assert.deepEqual(await p.act([{ prId: 1, kind: 'rm' }]), { ok: false, error: 'bad-input' })
  assert.deepEqual(await p.act([{ prId: '1; calc', kind: 'merge' }]), { ok: false, error: 'bad-input' })
  assert.deepEqual(await p.act([{ prId: 1, kind: 'dm', reviewer: 'a b; x' }]), { ok: false, error: 'bad-input' })
  assert.equal(calls.length, 0, 'nothing ran')
})
test('act decides from a fresh scan: a PR that no longer fits is refused with changed', async () => {
  const { p, calls } = setup({ rows: [base(1, { mergeStatus: 'conflicts' })] })
  const r = await p.act([{ prId: 1, kind: 'merge' }])
  assert.equal(r.results[0].result, 'changed'); assert.match(r.results[0].detail, /conflicts/i)
  assert.ok(!calls.some((c) => c.script === 'complete.ps1'))
})
test('act: a PR missing from the fresh scan (merged meanwhile) is changed', async () => {
  const { p } = setup({ rows: [] }); assert.equal((await p.act([{ prId: 9, kind: 'merge' }])).results[0].result, 'changed')
})
test('merges run one after another and report the commit', async () => {
  const order = []
  const s = setup({ rows: [base(1), base(2)] })
  const inner = s.p
  const r = await inner.act([{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'merge' }])
  assert.deepEqual(r.results.map((x) => [x.prId, x.result, x.detail]), [[1, 'merged', 'abc1234'], [2, 'merged', 'abc1234']])
  const ids = s.calls.filter((c) => c.script === 'complete.ps1').map((c) => c.args[c.args.indexOf('-PrId') + 1]); assert.deepEqual(ids, ['1', '2']); void order
})
test('a PR that flips to conflicts at completion is reported, not retried', async () => {
  const s = setup({ rows: [base(1)], complete: { 1: { id: 1, status: 'active', mergeCommit: '', mergeStatus: 'conflicts', error: null } } })
  const r = await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.equal(r.results[0].result, 'merge-rejected'); assert.match(r.results[0].detail, /conflicts/)
  assert.equal(s.calls.filter((c) => c.script === 'complete.ps1').length, 1)
})
test('merge never passes a bypass switch', async () => {
  const s = setup({ rows: [base(1)] }); await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.ok(!JSON.stringify(s.calls).toLowerCase().includes('bypass'))
})

test('dm: sent once, then refused inside the window; a failure is not retried', async () => {
  const rows = [base(1, { reviewers: [rev('Laska Fitzhugh', 0)] })]
  let t = 1_000_000
  const s = setup({ rows, now: () => t })
  const a = { prId: 1, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  assert.equal((await s.p.act([a])).results[0].result, 'done')
  assert.equal((await s.p.act([a])).results[0].result, 'already-pinged')
  t += 5 * 3600_000
  assert.equal((await s.p.act([a])).results[0].result, 'done')
  const f = setup({ rows, dmFail: true })
  assert.equal((await f.p.act([a])).results[0].result, 'dm-failed')
  assert.equal(f.calls.filter((c) => c.script === 'dm.ps1').length, 1)
})
test('dm: only a reviewer who really has not voted; the text has no title and the URL is last', async () => {
  const rows = [base(1, { title: 'EVIL TITLE', reviewers: [rev('Laska Fitzhugh', 0), rev('Bo Li', 10)] })]
  const s = setup({ rows })
  assert.equal((await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'bo.li@ingeniux.com' }])).results[0].result, 'changed')
  assert.equal((await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }])).results[0].result, 'done')
  const dm = s.calls.find((c) => c.script === 'dm.ps1'); const text = JSON.parse(dm.input).text
  assert.ok(!text.includes('EVIL')); assert.match(text.trim().split('\n').pop(), /^https:\/\/ingeniuxdev\.visualstudio\.com\/DefaultCollection\/Ingeniux\/_git\/CTnP-QA\/pullrequest\/1$/)
  assert.deepEqual(dm.args, ['-EnvFile', 'E', '-To', 'laska.fitzhugh@ingeniux.com'])
})

test('fix-conflicts: queues a follow-up to the exact PR session, steer when it runs', async () => {
  const rows = [base(1, { mergeStatus: 'conflicts' }), base(2, { mergeStatus: 'conflicts' })]
  const sessions = [{ sessionId: 'old', title: 'PR 1', running: false }, { sessionId: 'run', title: 'PR 1', running: true }, { sessionId: 'x', title: 'PR 10 other', running: true }]
  const s = setup({ rows, sessions })
  const r = await s.p.act([{ prId: 1, kind: 'fix-conflicts' }, { prId: 2, kind: 'fix-conflicts' }])
  assert.equal(r.results[0].result, 'queued'); assert.equal(s.todos[0].o.followUp, 'run'); assert.equal(s.todos[0].o.mode, 'steer')
  assert.match(s.todos[0].text, /PR 1\b/); assert.match(s.todos[0].text, /smart-commit/); assert.match(s.todos[0].text, /task\/1-x/)
  assert.equal(r.results[1].result, 'no-session'); assert.equal(s.todos.length, 1)
})
test('fix-conflicts refuses a branch name that is not a plain ref', async () => {
  const s = setup({ rows: [base(1, { mergeStatus: 'conflicts', sourceBranch: 'x; calc' })], sessions: [{ sessionId: 'a', title: 'PR 1', running: true }] })
  assert.equal((await s.p.act([{ prId: 1, kind: 'fix-conflicts' }])).results[0].result, 'changed')
})
test('act is single flight: a second act while one runs is busy', async () => {
  let release; const gate = new Promise((r) => { release = r })
  const p = createPrChase({ run: async (script) => { if (script.endsWith('scan.ps1')) { await gate; return { code: 0, stdout: '[]' } } return { code: 0, stdout: '{}' } }, env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log() {} })
  const first = p.act([{ prId: 1, kind: 'merge' }])
  assert.deepEqual(await p.act([{ prId: 1, kind: 'merge' }]), { ok: false, error: 'busy' }); release(); await first
})
test('logs carry kind, id and result only', async () => {
  const lines = []; const s = setup({ rows: [base(1)] })
  const p = createPrChase({ run: async (sc, a, o) => (sc.endsWith('scan.ps1') ? { code: 0, stdout: JSON.stringify([base(1)]) } : { code: 0, stdout: JSON.stringify({ id: 1, status: 'completed', mergeCommit: 'c', mergeStatus: 'succeeded' }) }), env: { AZURE_DEVOPS_EXT_PAT: 'secret-pat' }, scriptsDir: 'S', log: (l) => lines.push(l) })
  await p.act([{ prId: 1, kind: 'merge' }]); void s
  assert.ok(lines.length && lines.every((l) => !l.includes('secret-pat') && /pr-chase/.test(l)))
})

test('defaultRun: a child that dies at once with a 2 MB input resolves a nonzero code and never throws', async () => {
  const errors = []; const on = (e) => errors.push(e); process.on('uncaughtException', on)
  try {
    const r = await defaultRun(join(tmpdir(), 'rq-no-such-script-' + process.pid + '.ps1'), [], { input: 'x'.repeat(2 * 1024 * 1024), timeoutMs: 30_000 })
    await new Promise((res) => setTimeout(res, 100))
    assert.notEqual(r.code, 0); assert.equal(typeof r.stdout, 'string'); assert.deepEqual(errors, []) // pwsh itself prints its usage to stdout for a missing script, so the text is not asserted
  } finally { process.off('uncaughtException', on) }
})
test('scan and act never reject: a malformed row gives scan-failed', async () => {
  const s = setup({ rows: [base(1, { reviewers: [null] })] })
  assert.deepEqual(await s.p.scan(), { ok: false, error: 'scan-failed' })
  assert.deepEqual(await s.p.act([{ prId: 1, kind: 'merge' }]), { ok: false, error: 'scan-failed' })
  const lg = createPrChase({ run: async () => ({ code: 0, stdout: JSON.stringify([base(1)]) }), env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log: () => { throw new Error('boom') } })
  assert.equal((await lg.scan()).ok, true, 'a throwing log on the success path is harmless')
  const bad = createPrChase({ run: async () => ({ code: 1, stdout: '' }), env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log: () => { throw new Error('boom') } })
  assert.deepEqual(await bad.scan(), { ok: false, error: 'scan-failed' }, 'a throwing log never turns into a rejection')
})
test('act: a repeated (prId, kind, reviewer) runs once and is returned once', async () => {
  const s = setup({ rows: [base(1), base(2)] })
  const r = await s.p.act([{ prId: 1, kind: 'merge' }, { prId: 1, kind: 'merge' }, { prId: 2, kind: 'merge' }])
  assert.equal(s.calls.filter((c) => c.script === 'complete.ps1').length, 2)
  assert.deepEqual(r.results.map((x) => [x.prId, x.kind]), [[1, 'merge'], [2, 'merge']])
  const one = await setup({ rows: [base(1)] }).p.act([{ prId: 1, kind: 'merge' }, { prId: 1, kind: 'merge' }])
  assert.equal(one.results.length, 1)
})
test('act: the same PR with two different reviewers is two actions', async () => {
  const rows = [base(1, { reviewers: [rev('Laska Fitzhugh', 0), rev('Bo Li', 0)] })]
  const s = setup({ rows })
  const r = await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }, { prId: 1, kind: 'dm', reviewer: 'bo.li@ingeniux.com' }])
  assert.deepEqual(r.results.map((x) => x.reviewer), ['laska.fitzhugh@ingeniux.com', 'bo.li@ingeniux.com'])
})
test('act: results echo reviewer for a dm only', async () => {
  const s = setup({ rows: [base(1), base(2, { reviewers: [rev('Laska Fitzhugh', 0)] })] })
  const r = await s.p.act([{ prId: 1, kind: 'merge', reviewer: 'bogus' }, { prId: 2, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }])
  assert.ok(!('reviewer' in r.results[0])); assert.equal(r.results[1].reviewer, 'laska.fitzhugh@ingeniux.com')
})