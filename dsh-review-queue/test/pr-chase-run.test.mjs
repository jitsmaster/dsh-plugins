import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrChase, defaultRun } from '../pr-chase-run.js'

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

const rev = (name, vote, email) => ({ name, email: email ?? name.toLowerCase().replace(/\W/g, '.') + '@ingeniux.com', vote, required: true })
const SHA = 'a'.repeat(40)
const base = (id, over = {}) => ({ id, repo: 'CTnP-QA', repoId: 'r', title: 't', sourceBranch: 'task/1-x', sourceCommit: SHA, mergeStatus: 'succeeded', autoComplete: false, isDraft: false, reviewers: [rev('Laska Fitzhugh', 10)], ciRounds: 1, newestBuild: null, buildPolicy: null, blockingFailing: [], activeThreads: 0, stuck: null, ...over })

function setup({ rows = [], complete = {}, dmFail = false, sessions = [], workspaces = [], sendFails = false, todoStateOf, now = () => 1_000_000, env = { AZURE_DEVOPS_EXT_PAT: 'secret-pat' }, completeRaw, onComplete, log = () => {} } = {}) {
  const calls = []
  const state = {}
  const todos = []
  const prompts = []
  const run = async (script, args, opts) => {
    calls.push({ script: script.split(/[\\/]/).pop(), args, env: opts.env, input: opts.input, timeoutMs: opts.timeoutMs })
    if (script.endsWith('scan.ps1')) return { code: 0, stdout: JSON.stringify(typeof rows === 'function' ? rows() : rows) }
    if (script.endsWith('complete.ps1')) {
      const id = Number(args[args.indexOf('-PrId') + 1])
      if (onComplete) await onComplete(id)
      if (completeRaw !== undefined) return { code: 0, stdout: completeRaw }
      return { code: 0, stdout: JSON.stringify(complete[id] ?? { id, status: 'completed', mergeCommit: 'abc1234', mergeStatus: 'succeeded', error: null }) }
    }
    if (script.endsWith('dm.ps1')) return dmFail ? { code: 1, stdout: '' } : { code: 0, stdout: '{"ok":true}' }
    throw new Error('unexpected ' + script)
  }
  const p = createPrChase({ run, env, scriptsDir: 'S', rcEnvFile: 'E', now, log, io: { read: () => state.v, write: (v) => { state.v = v } }, sessionsOf: async () => sessions, workspacesOf: () => workspaces, todoStateOf, sleep: async () => {}, pollMs: 1, startWaitMs: 5, sendPrompt: async (sessionId, text, mode, requestId) => { if (sendFails) throw new Error('x'); prompts.push({ sessionId, text, mode, requestId }) }, addTodo: async (text, o) => { todos.push({ text, o }); return { ok: true, id: 't1' } } })
  return { p, calls, todos, state, prompts }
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
test('scan: PRs with an action to take come first; each group is newest id first', async () => {
  const s = setup({ rows: [base(1), base(2, { isDraft: true }), base(3, { mergeStatus: 'conflicts' }), base(4, { isDraft: true }), base(5)] })
  const r = await s.p.scan()
  assert.deepEqual(r.rows.map((x) => x.id), [5, 3, 1, 4, 2])
  assert.deepEqual(r.rows.map((x) => x.actions.length > 0), [true, true, true, false, false])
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
  const gate = deferred()
  const s = setup({ rows: [base(1), base(2)], onComplete: async (id) => { if (id === 1) await gate.promise } })
  const done = s.p.act([{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'merge' }])
  const completes = () => s.calls.filter((c) => c.script === 'complete.ps1').map((c) => c.args[c.args.indexOf('-PrId') + 1])
  for (let i = 0; i < 20; i++) await new Promise((res) => setImmediate(res))
  assert.deepEqual(completes(), ['1'], 'PR 2 does not start while PR 1 is still completing')
  gate.resolve()
  const r = await done
  assert.deepEqual(r.results.map((x) => [x.prId, x.result, x.detail]), [[1, 'merged', 'abc1234'], [2, 'merged', 'abc1234']])
  assert.deepEqual(completes(), ['1', '2'])
})
test('merge is pinned to the scanned commit: complete.ps1 gets -Commit <sha>', async () => {
  const s = setup({ rows: [base(1, { sourceCommit: 'b'.repeat(40) })] })
  await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.deepEqual(s.calls.find((c) => c.script === 'complete.ps1').args, ['-PrId', '1', '-Commit', 'b'.repeat(40)])
})
test('a merge without a usable scanned commit is refused as changed and complete.ps1 is not run', async () => {
  for (const sourceCommit of [undefined, null, '', 'abc', 'A'.repeat(40), 'a'.repeat(41), 'a'.repeat(39) + ';', 42]) {
    const s = setup({ rows: [base(1, { sourceCommit })] })
    const r = await s.p.act([{ prId: 1, kind: 'merge' }])
    assert.equal(r.results[0].result, 'changed', String(sourceCommit)); assert.equal(r.results[0].detail, 'no commit to pin')
    assert.ok(!s.calls.some((c) => c.script === 'complete.ps1'))
  }
})
test('a source-moved answer is a rejected merge that says so', async () => {
  const s = setup({ rows: [base(1)], complete: { 1: { id: 1, status: 'active', mergeCommit: '', mergeStatus: '', error: 'source-moved' } } })
  const r = await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.equal(r.results[0].result, 'merge-rejected'); assert.match(r.results[0].detail, /source-moved/)
})
test('a merge with no or unparseable script output is rejected with a check-the-PR detail', async () => {
  for (const completeRaw of ['', 'not json', '\n']) {
    const s = setup({ rows: [base(1)], completeRaw })
    const r = await s.p.act([{ prId: 1, kind: 'merge' }])
    assert.deepEqual([r.results[0].result, r.results[0].detail], ['merge-rejected', 'no answer from the script; check the PR'], JSON.stringify(completeRaw))
  }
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

test('address: prompts the exact PR session straight away (steer when it runs), no card, no second confirm', async () => {
  const rows = [base(1, { mergeStatus: 'conflicts', activeThreads: 2 }), base(2, { mergeStatus: 'conflicts' })]
  const sessions = [{ sessionId: 'old', title: 'PR 1', running: false }, { sessionId: 'run', title: 'PR 1', running: true }, { sessionId: 'x', title: 'PR 10 other', running: true }]
  const s = setup({ rows, sessions })
  const r = await s.p.act([{ prId: 1, kind: 'address' }, { prId: 2, kind: 'address' }])
  assert.equal(r.results[0].result, 'prompted'); assert.equal(s.prompts.length, 1); assert.equal(s.prompts[0].sessionId, 'run'); assert.equal(s.prompts[0].mode, 'steer')
  assert.match(s.prompts[0].text, /PR 1\b/); assert.match(s.prompts[0].text, /smart-commit/); assert.match(s.prompts[0].text, /task\/1-x/)
  assert.match(s.prompts[0].text, /1\. .*merge conflicts/); assert.match(s.prompts[0].text, /2\. .*2 active review threads/, 'one step per need of THIS PR')
  assert.equal(r.results[1].result, 'changed', 'no session: the action is not offered, a stale request is refused')
  assert.equal(s.todos.length, 0, 'no card is queued')
})
test('address: a quiet session gets the prompt queued; a failing send is reported failed', async () => {
  const q = setup({ rows: [base(1, { activeThreads: 1, blockingFailing: ['Comment requirements'] })], sessions: [{ sessionId: 'a', title: 'PR 1', running: false }] })
  assert.equal((await q.p.act([{ prId: 1, kind: 'address' }])).results[0].result, 'prompted'); assert.equal(q.prompts[0].mode, 'queue')
  const f = setup({ rows: [base(1, { activeThreads: 1 })], sessions: [{ sessionId: 'a', title: 'PR 1', running: false }], sendFails: true })
  assert.equal((await f.p.act([{ prId: 1, kind: 'address' }])).results[0].result, 'failed')
})
test('scan: a row carries the id and running flag of its "PR <n>" session (running first, never PR 10 for PR 1)', async () => {
  const sessions = [{ sessionId: 'old', title: 'PR 1', running: false }, { sessionId: 'run', title: 'PR 1: fix', running: true }, { sessionId: 'x', title: 'PR 10 other', running: true }]
  const r = await setup({ rows: [base(1), base(2), base(10)], sessions }).p.scan()
  const by = Object.fromEntries(r.rows.map((x) => [x.id, x]))
  assert.deepEqual([by[1].sessionId, by[1].sessionRunning], ['run', true])
  assert.equal(by[2].sessionId, undefined)
  assert.equal(by[10].sessionId, 'x')
})
test('new-session: with a workspace named like the repo the session starts at once; the text starts with "PR <n>" and carries no ADO text', async () => {
  const s = setup({ rows: [base(5, { mergeStatus: 'conflicts', title: 'EVIL <b>title</b>' })], sessions: [], workspaces: [{ id: 'w1', title: 'CTnP-QA', path: 'D:\\dev\\CTnP-QA' }] })
  assert.deepEqual((await s.p.scan()).rows[0].actions.map((a) => a.kind), ['new-session'])
  const r = await s.p.act([{ prId: 5, kind: 'new-session' }])
  assert.equal(r.results[0].result, 'session-started')
  assert.equal(s.todos.length, 1); assert.equal(s.todos[0].o.workspaceId, 'w1'); assert.equal(s.todos[0].o.followUp, undefined)
  assert.match(s.todos[0].text.split('\n')[0], /^PR 5\b/)
  assert.ok(!s.todos[0].text.includes('EVIL')); assert.match(s.todos[0].text, /task\/1-x/); assert.match(s.todos[0].text, /smart-commit/)
})
test('new-session: with no workspace named like the repo (or several) a card waits for the user to pick one', async () => {
  const none = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], sessions: [], workspaces: [{ id: 'w9', title: 'other', path: 'D:\\x' }] })
  const r = await none.p.act([{ prId: 5, kind: 'new-session' }])
  assert.equal(r.results[0].result, 'session-queued'); assert.deepEqual(none.todos[0].o, {})
  const two = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], sessions: [], workspaces: [{ id: 'a', title: 'CTnP-QA', path: 'D:\\a' }, { id: 'b', title: 'x', path: 'D:\\CTnP-QA' }] })
  assert.equal((await two.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'session-queued')
})
test('new-session: not offered when the PR already has a session, or for a PR with nothing to handle', async () => {
  const withSession = await setup({ rows: [base(5, { mergeStatus: 'conflicts' })], sessions: [{ sessionId: 'a', title: 'PR 5', running: false }] }).p.scan()
  assert.deepEqual(withSession.rows[0].actions.map((a) => a.kind), ['address'])
  const clean = await setup({ rows: [base(6, { reviewers: [rev('Laska Fitzhugh', 0)] })], sessions: [] }).p.scan()
  assert.ok(!clean.rows[0].actions.some((a) => a.kind === 'new-session' || a.kind === 'address'))
  const s = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], sessions: [{ sessionId: 'a', title: 'PR 5', running: false }] })
  assert.equal((await s.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'changed')
  assert.equal(s.todos.length, 0)
})
test('a failing session list never offers new-session (no duplicate sessions); the address action stays', async () => {
  const p = createPrChase({ run: async () => ({ code: 0, stdout: JSON.stringify([base(5, { mergeStatus: 'conflicts' })]) }), env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log() {}, sessionsOf: async () => { throw new Error('boom') }, addTodo: async () => ({ ok: true }) })
  const r = await p.scan()
  assert.equal(r.ok, true)
  assert.deepEqual(r.rows[0].actions.map((a) => a.kind), ['address'])
})
test('address refuses a branch name that is not a plain ref', async () => {
  const s = setup({ rows: [base(1, { mergeStatus: 'conflicts', sourceBranch: 'x; calc' })], sessions: [{ sessionId: 'a', title: 'PR 1', running: true }] })
  assert.equal((await s.p.act([{ prId: 1, kind: 'address' }])).results[0].result, 'changed')
  assert.equal(s.prompts.length, 0)
})
test('act is single flight: a second act while one runs is busy', async () => {
  let release; const gate = new Promise((r) => { release = r })
  const p = createPrChase({ run: async (script) => { if (script.endsWith('scan.ps1')) { await gate; return { code: 0, stdout: '[]' } } return { code: 0, stdout: '{}' } }, env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', log() {} })
  const first = p.act([{ prId: 1, kind: 'merge' }])
  assert.deepEqual(await p.act([{ prId: 1, kind: 'merge' }]), { ok: false, error: 'busy' }); release(); await first
})
test('logs carry kind, id and result only', async () => {
  const lines = []
  const s = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 10)] })], log: (l) => lines.push(l) })
  await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.deepEqual(lines, ['pr-chase: merge PR 1 -> merged'])
  const dmLines = []
  const d = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 0)] })], log: (l) => dmLines.push(l) })
  await d.p.act([{ prId: 1, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }])
  assert.deepEqual(dmLines, ['pr-chase: dm PR 1 -> done'])
  assert.ok(dmLines.every((l) => !l.includes('laska') && !l.includes('Laska') && !l.includes('ingeniux.com') && !l.includes('secret-pat')))
})

test('dm: the greeting uses the first name only when it is a plain name; anything else gets "Hi,"', async () => {
  const dmText = async (name) => {
    const s = setup({ rows: [base(1, { reviewers: [rev(name, 0, 'x.y@ingeniux.com')] })] })
    await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'x.y@ingeniux.com' }])
    return JSON.parse(s.calls.find((c) => c.script === 'dm.ps1').input).text
  }
  assert.match(await dmText('Laska Fitzhugh'), /^Hi Laska, /)
  assert.match(await dmText("Zoë O'Neil-Smith"), /^Hi Zoë, /)
  assert.match(await dmText('@everyone please'), /^Hi, /)
  assert.match(await dmText('http://x/evil now'), /^Hi, /)
  assert.match(await dmText('<b>Bob</b> X'), /^Hi, /)
  assert.match(await dmText('1337 hax'), /^Hi, /)
})
test('dm: runs with a 60 second timeout and without the Azure DevOps PAT in its environment; scan and merge keep the PAT', async () => {
  const s = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 0)] }), base(2)], env: { AZURE_DEVOPS_EXT_PAT: 'secret-pat', azure_devops_ext_pat: 'lower', KEEP: 'yes' } })
  await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }, { prId: 2, kind: 'merge' }])
  const dm = s.calls.find((c) => c.script === 'dm.ps1')
  assert.equal(dm.timeoutMs, 60000)
  assert.ok(!Object.keys(dm.env).some((k) => k.toUpperCase() === 'AZURE_DEVOPS_EXT_PAT'), 'no PAT for the DM script')
  assert.equal(dm.env.KEEP, 'yes')
  for (const c of s.calls.filter((x) => x.script !== 'dm.ps1')) assert.equal(c.env.AZURE_DEVOPS_EXT_PAT, 'secret-pat', c.script)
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

test('start: answers at once with every step pending, then progress shows running and done steps and the live message', async () => {
  const gate = deferred()
  const s = setup({ rows: [base(1), base(2)], onComplete: async (id) => { if (id === 1) await gate.promise } })
  const first = s.p.start([{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'merge' }, { prId: 1, kind: 'merge' }])
  assert.equal(first.ok, true); assert.deepEqual(first.job.steps.map((x) => [x.prId, x.status]), [[1, 'pending'], [2, 'pending']], 'the repeat is dropped')
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
  const mid = s.p.progress().job
  assert.equal(mid.state, 'running'); assert.equal(mid.steps[0].status, 'running'); assert.equal(mid.steps[1].status, 'pending')
  assert.match(mid.message, /PR 1: merging \(1 of 2\)/)
  assert.deepEqual(await s.p.start([{ prId: 1, kind: 'merge' }]), { ok: false, error: 'busy' }, 'one job at a time')
  gate.resolve()
  for (let i = 0; i < 50 && s.p.progress().job.state !== 'done'; i++) await new Promise((r) => setImmediate(r))
  const end = s.p.progress().job
  assert.equal(end.state, 'done'); assert.deepEqual(end.steps.map((x) => [x.status, x.result]), [['done', 'merged'], ['done', 'merged']]); assert.equal(end.message, 'Done')
  assert.equal(s.p.start([{ prId: 1, kind: 'merge' }]).ok, true, 'free again after the job ended')
})
test('start validates like act and a scan failure ends the job with its error', async () => {
  const s = setup({ rows: [], env: {} })
  assert.deepEqual(s.p.start([]), { ok: false, error: 'bad-input' })
  assert.deepEqual(s.p.start([{ prId: 1, kind: 'rm' }]), { ok: false, error: 'bad-input' })
  assert.equal(s.p.start([{ prId: 1, kind: 'merge' }]).ok, true)
  for (let i = 0; i < 30 && s.p.progress().job.state !== 'done'; i++) await new Promise((r) => setImmediate(r))
  const j = s.p.progress().job; assert.equal(j.error, 'no-pat'); assert.match(j.message, /no-pat/)
})
test('progress before any job is { ok, job: undefined }', () => { assert.deepEqual(setup().p.progress(), { ok: true, job: undefined }) })
test('new-session with a workspace waits until the session really started; a failed start is reported', async () => {
  const ws = [{ id: 'w1', title: 'CTnP-QA', path: 'D:\\x' }]
  let n = 0
  const ok = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], workspaces: ws, todoStateOf: () => ({ state: ++n < 3 ? 'starting' : 'started' }) })
  assert.equal((await ok.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'session-started'); assert.ok(n >= 3, 'polled until started')
  const bad = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], workspaces: ws, todoStateOf: () => ({ state: 'failed', error: 'no controller' }) })
  const r = (await bad.p.act([{ prId: 5, kind: 'new-session' }])).results[0]; assert.equal(r.result, 'failed'); assert.match(r.detail, /no controller/)
  const slow = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], workspaces: ws, todoStateOf: () => ({ state: 'starting' }) })
  assert.equal((await slow.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'starting-slow')
})