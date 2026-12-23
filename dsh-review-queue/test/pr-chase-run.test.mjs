import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPrChase, defaultRun } from '../pr-chase-run.js'

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

const rev = (name, vote, email) => ({ name, email: email ?? name.toLowerCase().replace(/\W/g, '.') + '@ingeniux.com', vote, required: true })
const SHA = 'a'.repeat(40)
const base = (id, over = {}) => ({ id, repo: 'CTnP-QA', repoId: 'r', title: 't', sourceBranch: 'task/1-x', sourceCommit: SHA, mergeStatus: 'succeeded', autoComplete: false, isDraft: false, reviewers: [rev('Laska Fitzhugh', 10)], ciRounds: 1, newestBuild: null, buildPolicy: null, blockingFailing: [], activeThreads: 0, stuck: null, ...over })

function setup({ rows = [], complete = {}, dmFail = false, sessions = [], workspaces = [], sendFails = false, todoStateOf, now = () => 1_000_000, env = { AZURE_DEVOPS_EXT_PAT: 'secret-pat' }, completeRaw, onComplete, log = () => {}, state = {}, io, afterMerge, afterMergeTimeoutMs } = {}) {
  const calls = []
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
  const p = createPrChase({ run, env, scriptsDir: 'S', rcEnvFile: 'E', now, log, io: io ?? { read: () => state.v, write: (v) => { state.v = v } }, sessionsOf: async () => sessions, workspacesOf: () => workspaces, todoStateOf, sleep: async () => {}, pollMs: 1, startWaitMs: 5, sendPrompt: async (sessionId, text, mode, requestId) => { if (sendFails) throw new Error('x'); prompts.push({ sessionId, text, mode, requestId }) }, addTodo: async (text, o) => { todos.push({ text, o }); return { ok: true, id: 't1' } }, ...(afterMerge ? { afterMerge } : {}), ...(afterMergeTimeoutMs ? { afterMergeTimeoutMs } : {}) })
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
test('scan: PRs with an action to take come first; each group is oldest id first', async () => {
  const s = setup({ rows: [base(1), base(2, { isDraft: true }), base(3, { mergeStatus: 'conflicts' }), base(4, { isDraft: true }), base(5)] })
  const r = await s.p.scan()
  assert.deepEqual(r.rows.map((x) => x.id), [1, 3, 5, 2, 4])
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

test('dm: sent once, then refused (already-actioned); after a state change the DM window still applies; a failure is not retried', async () => {
  let rows = [base(1, { reviewers: [rev('Laska Fitzhugh', 0)] })]
  let t = 1_000_000
  const s = setup({ rows: () => rows, now: () => t })
  const a = { prId: 1, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }
  assert.equal((await s.p.act([a])).results[0].result, 'done')
  assert.equal((await s.p.act([a])).results[0].result, 'already-actioned')
  rows = [base(1, { sourceCommit: 'c'.repeat(40), reviewers: [rev('Laska Fitzhugh', 0)] })] // the branch moved: the mark is gone, the 4 h window is not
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
test('defaultRun lives in chase-shared.js and pr-chase-run.js re-exports the same function', async () => {
  const shared = await import('../chase-shared.js')
  assert.equal(typeof shared.defaultRun, 'function')
  assert.equal(shared.defaultRun, defaultRun)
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

test('PR chase default sleep is a ref\'d timer (not the unref\'d PR Follow sleep)', async () => {
  const ws = [{ id: 'w1', title: 'CTnP-QA', path: 'D:\\x' }]
  const run = async (script) => ({ code: 0, stdout: script.endsWith('scan.ps1') ? JSON.stringify([base(5, { mergeStatus: 'conflicts' })]) : '{}' })
  const p = createPrChase({ run, env: { AZURE_DEVOPS_EXT_PAT: 'x' }, scriptsDir: 'S', rcEnvFile: 'E', log() {}, io: { read: () => undefined, write() {} }, workspacesOf: () => ws, todoStateOf: () => ({ state: 'starting' }), pollMs: 1, startWaitMs: 3, addTodo: async () => ({ ok: true, id: 't1' }) })
  const real = globalThis.setTimeout; const timers = []
  globalThis.setTimeout = (...a) => { const t = real(...a); timers.push(t); return t }
  try { await p.act([{ prId: 5, kind: 'new-session' }]) } finally { globalThis.setTimeout = real }
  const sleeps = timers.filter((t) => t.hasRef !== undefined)
  assert.ok(sleeps.length > 0, 'the poll loop slept')
  assert.ok(sleeps.every((t) => t.hasRef()), 'every default-sleep timer keeps the process alive')
})
// ---- actioned marks: an action that was taken is flagged on the row, cannot be taken again, and the flag survives a rescan until the PR's state changes or the PR is gone ----
const LASKA = 'laska.fitzhugh@ingeniux.com'
const dmRow = (over = {}) => base(1, { reviewers: [rev('Laska Fitzhugh', 0)], ...over })
const dmAct = { prId: 1, kind: 'dm', reviewer: LASKA }
const actionOf = (scan, id, kind, reviewer) => scan.rows.find((r) => r.id === id).actions.find((a) => a.kind === kind && (kind !== 'dm' || a.reviewer === reviewer))

test('actioned: a DM that was sent is flagged on its action after a rescan, and a second try does nothing (even after the 4 h DM window)', async () => {
  let t = 1_000_000
  const s = setup({ rows: [dmRow()], now: () => t })
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, undefined)
  assert.equal((await s.p.act([dmAct])).results[0].result, 'done')
  const a = actionOf(await s.p.scan(), 1, 'dm', LASKA)
  assert.equal(a.actioned.at, t); assert.equal(typeof a.actioned.at, 'number')
  t += 9 * 3600_000
  const again = await s.p.act([dmAct])
  assert.equal(again.results[0].result, 'already-actioned')
  assert.equal(s.calls.filter((c) => c.script === 'dm.ps1').length, 1, 'no second DM')
})
test('actioned: only the reviewer that was DMed is flagged, the other one can still be DMed', async () => {
  const s = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 0), rev('Bo Li', 0)] })] })
  await s.p.act([dmAct])
  const scan = await s.p.scan()
  assert.ok(actionOf(scan, 1, 'dm', LASKA).actioned); assert.equal(actionOf(scan, 1, 'dm', 'bo.li@ingeniux.com').actioned, undefined)
  assert.equal((await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'bo.li@ingeniux.com' }])).results[0].result, 'done')
})
test('actioned: a prompted PR session marks address; a queued new session marks new-session', async () => {
  const s = setup({ rows: [base(1, { mergeStatus: 'conflicts' })], sessions: [{ sessionId: 'a', title: 'PR 1', running: false }] })
  assert.equal((await s.p.act([{ prId: 1, kind: 'address' }])).results[0].result, 'prompted')
  assert.ok(actionOf(await s.p.scan(), 1, 'address').actioned)
  assert.equal((await s.p.act([{ prId: 1, kind: 'address' }])).results[0].result, 'already-actioned')
  assert.equal(s.prompts.length, 1, 'one prompt, none for the refused repeat')
  const n = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], sessions: [] })
  assert.equal((await n.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'session-queued')
  assert.ok(actionOf(await n.p.scan(), 5, 'new-session').actioned)
  assert.equal((await n.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'already-actioned')
  assert.equal(n.todos.length, 1)
})
test('actioned: a failed or refused action is not marked and can be tried again', async () => {
  const f = setup({ rows: [dmRow()], dmFail: true })
  assert.equal((await f.p.act([dmAct])).results[0].result, 'dm-failed')
  assert.equal(actionOf(await f.p.scan(), 1, 'dm', LASKA).actioned, undefined)
  assert.equal((await f.p.act([dmAct])).results[0].result, 'dm-failed', 'tried again, not refused')
  const m = setup({ rows: [base(1)], complete: { 1: { id: 1, status: 'active', mergeCommit: '', mergeStatus: 'conflicts', error: null } } })
  assert.equal((await m.p.act([{ prId: 1, kind: 'merge' }])).results[0].result, 'merge-rejected')
  assert.equal(actionOf(await m.p.scan(), 1, 'merge').actioned, undefined)
})
test('actioned: a changed state clears the mark (new commit, or another class)', async () => {
  let rows = [dmRow()]
  const s = setup({ rows: () => rows })
  await s.p.act([dmAct])
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned)
  rows = [dmRow({ sourceCommit: 'c'.repeat(40) })]
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, undefined, 'the branch moved')
  rows = [dmRow()] // back to the old state: the mark was dropped for good, not hidden
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, undefined)
  let rows2 = [base(2, { mergeStatus: 'conflicts' })]
  const cs = setup({ rows: () => rows2, sessions: [{ sessionId: 'a', title: 'PR 2', running: false }] })
  await cs.p.act([{ prId: 2, kind: 'address' }])
  rows2 = [base(2, { mergeStatus: 'succeeded' })]; await cs.p.scan() // no longer conflicted
  rows2 = [base(2, { mergeStatus: 'conflicts' })] // conflicted again later: a new situation
  assert.equal(actionOf(await cs.p.scan(), 2, 'address').actioned, undefined)
  assert.equal((await cs.p.act([{ prId: 2, kind: 'address' }])).results[0].result, 'prompted')
})
test('actioned: the mark goes when the PR is gone (work done) and does not come back with the PR', async () => {
  let rows = [dmRow()]
  const s = setup({ rows: () => rows })
  await s.p.act([dmAct])
  rows = []; await s.p.scan()
  rows = [dmRow()]
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, undefined)
})
test('actioned: a failed scan keeps the marks', async () => {
  let fail = false
  const s = setup({ rows: () => { if (fail) throw new Error('boom'); return [dmRow()] } })
  await s.p.act([dmAct])
  fail = true; assert.deepEqual(await s.p.scan(), { ok: false, error: 'scan-failed' })
  fail = false; assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned)
})
test('actioned: the marks are kept in the state file, so a restart still has them, and the DM window stays in it too', async () => {
  const state = {}
  const a = setup({ rows: [dmRow()], state })
  await a.p.act([dmAct])
  const b = setup({ rows: [dmRow()], state }) // a new instance on the same file: DSH was restarted
  assert.ok(actionOf(await b.p.scan(), 1, 'dm', LASKA).actioned)
  assert.equal((await b.p.act([dmAct])).results[0].result, 'already-actioned')
  assert.equal(typeof state.v['1|' + LASKA], 'number', 'the DM window entry is still there')
  assert.ok(JSON.stringify(state.v).length < 1000, 'small state')
})
test('actioned: a corrupt state file is ignored, not fatal', async () => {
  for (const bad of [null, 'x', 5, [], { actioned: 'x' }, { actioned: { ['1|dm|' + LASKA]: 'nope' } }, { actioned: { ['1|dm|' + LASKA]: { at: 'x', sig: 5 } } }]) {
    const s = setup({ rows: [dmRow()], state: { v: bad } })
    const scan = await s.p.scan(); assert.equal(scan.ok, true)
    assert.equal(actionOf(scan, 1, 'dm', LASKA).actioned, undefined)
  }
})
test('actioned: rows whose actions are all actioned sort like rows with nothing to do', async () => {
  const s = setup({ rows: [dmRow(), base(2), base(3, { isDraft: true })] })
  await s.p.act([dmAct])
  assert.deepEqual((await s.p.scan()).rows.map((r) => r.id), [2, 1, 3])
})
test('actioned: a second try is refused as already-actioned and the log line carries no address', async () => {
  const lines = []
  const s = setup({ rows: [dmRow()], log: (l) => lines.push(l) })
  await s.p.act([dmAct]); await s.p.act([dmAct])
  assert.deepEqual(lines, ['pr-chase: dm PR 1 -> done', 'pr-chase: dm PR 1 -> already-actioned'])
})
test('actioned: a state file that cannot be read is never overwritten; marks and the DM window still hold for this process', async () => {
  const writes = []
  const s = setup({ rows: [dmRow()], io: { read: () => { throw new Error('locked') }, write: (v) => writes.push(v) } })
  assert.equal((await s.p.act([dmAct])).results[0].result, 'done')
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, 'kept in memory')
  assert.equal((await s.p.act([dmAct])).results[0].result, 'already-actioned')
  assert.deepEqual(writes, [], 'the unreadable file was not written over')
  assert.equal(s.calls.filter((c) => c.script === 'dm.ps1').length, 1)
})
test('actioned: the longest address isEmail accepts can be marked and is still flagged after a rescan', async () => {
  const email = 'a'.repeat(64) + '@' + 'b'.repeat(120) + '.' + 'c'.repeat(24)
  const s = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 0, email)] })] })
  assert.equal((await s.p.act([{ prId: 1, kind: 'dm', reviewer: email }])).results[0].result, 'done')
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', email).actioned)
})
test('actioned: junk entries ahead of a valid mark do not push it out (validate first, then cap)', async () => {
  const junk = {}
  for (let i = 0; i < 600; i++) junk['bad' + i] = { at: 1, sig: 'x' }
  junk['1|dm|' + LASKA] = { at: 5, sig: 'HumanMissing|' + SHA }
  const s = setup({ rows: [dmRow()], state: { v: { actioned: junk } } })
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned.at, 5)
})
test('actioned: an oversized or odd scanned commit still gives a mark that survives a rescan', async () => {
  for (const sourceCommit of ['x'.repeat(300), 'a|b', undefined]) {
    const s = setup({ rows: [dmRow({ sourceCommit })] })
    assert.equal((await s.p.act([dmAct])).results[0].result, 'done')
    assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, String(sourceCommit).slice(0, 10))
  }
})
test('actioned: a queued new-session also locks address (its session now exists), and a prompted address locks new-session', async () => {
  const sessions = []
  const s = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], sessions })
  assert.equal((await s.p.act([{ prId: 5, kind: 'new-session' }])).results[0].result, 'session-queued')
  sessions.push({ sessionId: 'a', title: 'PR 5: handle', running: true }) // the card was confirmed and the session exists
  const scan = await s.p.scan()
  assert.deepEqual(scan.rows[0].actions.map((a) => a.kind), ['address'])
  assert.ok(actionOf(scan, 5, 'address').actioned)
  assert.equal((await s.p.act([{ prId: 5, kind: 'address' }])).results[0].result, 'already-actioned')
  assert.equal(s.todos.length, 1)
  const sessions2 = [{ sessionId: 'b', title: 'PR 6', running: false }]
  const t = setup({ rows: [base(6, { mergeStatus: 'conflicts' })], sessions: sessions2 })
  assert.equal((await t.p.act([{ prId: 6, kind: 'address' }])).results[0].result, 'prompted')
  sessions2.length = 0 // the session is gone
  assert.ok(actionOf(await t.p.scan(), 6, 'new-session').actioned)
})
test('actioned: a PR missing from a full page of 100 rows keeps its mark (it may only have fallen off the list); from a short list it loses it', async () => {
  let rows = [dmRow()]
  const s = setup({ rows: () => rows })
  await s.p.act([dmAct])
  rows = Array.from({ length: 100 }, (_, i) => base(200 + i))
  assert.equal((await s.p.scan()).ok, true)
  rows = [dmRow()]
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, 'kept')
  rows = []; await s.p.scan(); rows = [dmRow()]
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, undefined, 'dropped after a short scan')
})
test('actioned: a transient read failure falls back to the last state that was read, not to an empty one', async () => {
  const state = { v: { actioned: { ['1|dm|' + LASKA]: { at: 5, sig: 'HumanMissing|' + SHA } } } }
  let fail = false
  const s = setup({ rows: [dmRow()], io: { read: () => { if (fail) throw new Error('EBUSY'); return state.v }, write: (v) => { state.v = v } } })
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, 'read fine')
  fail = true
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned, 'still flagged while the file is locked')
  assert.equal((await s.p.act([dmAct])).results[0].result, 'already-actioned')
  assert.equal(s.calls.filter((c) => c.script === 'dm.ps1').length, 0)
})
test('actioned: when a state write fails the newest state is kept in memory and used by the next read', async () => {
  const s = setup({ rows: [dmRow()], io: { read: () => undefined, write: () => { throw new Error('ENOSPC') } } })
  assert.equal((await s.p.act([dmAct])).results[0].result, 'done')
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned)
  assert.equal((await s.p.act([dmAct])).results[0].result, 'already-actioned')
  assert.equal(s.calls.filter((c) => c.script === 'dm.ps1').length, 1)
})
test('actioned: at the 500-mark cap the oldest mark is evicted, never the one just written', async () => {
  const actioned = {}
  for (let i = 1; i <= 500; i++) actioned[(1000 + i) + '|merge|'] = { at: i, sig: 'ApprovedMergeable|' + SHA }
  const state = { v: { actioned } }
  const filler = Array.from({ length: 100 }, (_, i) => base(2000 + i, { isDraft: true })) // a full page, so the marks of PRs that are not listed are kept
  const s = setup({ rows: [dmRow(), ...filler], state })
  assert.equal((await s.p.act([dmAct])).results[0].result, 'done')
  const keys = Object.keys(state.v.actioned)
  assert.equal(keys.length, 500)
  assert.ok(keys.includes('1|dm|' + LASKA)); assert.ok(!keys.includes('1001|merge|'), 'the oldest (at 1) went')
  assert.equal(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned.at, 1_000_000)
})
test('actioned: unknown keys of the state file are not carried into what is written back', async () => {
  const state = { v: { junk: 'x'.repeat(500), nested: { a: 1 }, 'bad key': 3, actioned: {} } }
  const s = setup({ rows: [dmRow()], state })
  await s.p.act([dmAct])
  assert.deepEqual(Object.keys(state.v).sort(), ['1|' + LASKA, 'actioned'])
})
test('actioned: a file that turns unreadable while an earlier write is pending is not written over', async () => {
  let writes = 0; let failWrite = true; let failRead = false
  const state = { v: undefined }
  const s = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 0), rev('Bo Li', 0)] })], io: { read: () => { if (failRead) throw new Error('EACCES'); return state.v }, write: (v) => { writes++; if (failWrite) throw new Error('ENOSPC'); state.v = v } } })
  assert.equal((await s.p.act([dmAct])).results[0].result, 'done')
  assert.equal(writes, 1)
  failWrite = false; failRead = true
  assert.equal((await s.p.act([{ prId: 1, kind: 'dm', reviewer: 'bo.li@ingeniux.com' }])).results[0].result, 'done')
  assert.equal(writes, 1, 'no write while the file cannot be read')
  assert.equal(state.v, undefined)
})
test('actioned: a DM records its window and its mark in one state write', async () => {
  const writes = []
  const state = {}
  const s = setup({ rows: [dmRow()], io: { read: () => state.v, write: (v) => { writes.push(1); state.v = v } } })
  await s.p.act([dmAct])
  assert.equal(writes.length, 1)
  assert.ok(state.v['1|' + LASKA] && state.v.actioned['1|dm|' + LASKA])
})
test('actioned: a background job (start) marks a taken action, and a later job step reports already-actioned without a second DM', async () => {
  const s = setup({ rows: [dmRow()] })
  const finish = async () => { for (let i = 0; i < 100 && s.p.progress().job.state !== 'done'; i++) await new Promise((r) => setImmediate(r)); return s.p.progress().job }
  assert.equal(s.p.start([dmAct]).ok, true)
  assert.equal((await finish()).steps[0].result, 'done')
  assert.ok(actionOf(await s.p.scan(), 1, 'dm', LASKA).actioned)
  assert.equal(s.p.start([dmAct]).ok, true)
  const job = await finish()
  assert.equal(job.steps[0].result, 'already-actioned')
  assert.equal(s.calls.filter((c) => c.script === 'dm.ps1').length, 1)
})

// ---- detailed job status: start time, step time range, a log of what happened, live waiting lines ----
const waitDone = async (s) => { for (let i = 0; i < 300 && s.p.progress().job.state !== 'done'; i++) await new Promise((r) => setImmediate(r)); return s.p.progress().job }

test('job status: the job has startedAt and the server clock, each step a time range, and an ordered event log', async () => {
  const s = setup({ rows: [dmRow(), base(2)] })
  const first = s.p.start([dmAct, { prId: 2, kind: 'merge' }])
  assert.equal(first.job.startedAt, 1_000_000); assert.equal(first.job.now, 1_000_000); assert.ok(Array.isArray(first.job.events))
  const job = await waitDone(s)
  assert.ok(job.steps.every((x) => x.startedAt === 1_000_000 && x.endedAt === 1_000_000), JSON.stringify(job.steps))
  const texts = job.events.map((e) => e.text)
  assert.match(texts[0], /Re-scanning your PRs/)
  const at = (re) => texts.findIndex((x) => re.test(x))
  assert.ok(at(/PR 1: sending the DM to Laska \(1 of 2\)/) > 0, texts.join(' | '))
  assert.ok(at(/PR 1 DM: done/) > at(/PR 1: sending the DM/))
  assert.ok(at(/PR 2: merging.*\(2 of 2\)/) > at(/PR 1 DM: done/))
  assert.ok(at(/PR 2 merge: merged abc1234/) > at(/PR 2: merging/), texts.join(' | '))
  assert.equal(texts.at(-1), 'Done')
  assert.ok(job.events.every((e) => e.at === 1_000_000))
})

test('job status: events never carry an email address, and a hostile reviewer name is cleaned', async () => {
  const s = setup({ rows: [base(1, { reviewers: [rev('Laska Fitzhugh', 0)] })] })
  s.p.start([dmAct]); const job = await waitDone(s)
  assert.ok(job.events.length > 1)
  assert.ok(!JSON.stringify(job.events).includes('@') && !JSON.stringify(job.message).includes('@'), 'no address in the log or the live message')
})

test('job status: a new session that is starting reports a waiting line with the seconds waited on every poll', async () => {
  let t = 1_000_000; let n = 0; let s; const seen = []
  s = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], workspaces: [{ id: 'w1', title: 'CTnP-QA', path: 'D:\\x' }], now: () => t, todoStateOf: () => { t += 2000; seen.push(s.p.progress().job.message); return { state: ++n < 3 ? 'starting' : 'started' } } })
  s.p.start([{ prId: 5, kind: 'new-session' }]); const job = await waitDone(s)
  assert.match(seen[0], /PR 5: waiting for the session to start in CTnP-QA \(0 s\)/); assert.match(seen[2], /\(4 s\)/)
  assert.equal(job.steps[0].result, 'session-started')
  assert.equal(job.events.filter((e) => /waiting for the session/.test(e.text)).length, 1, 'one event line, the seconds live in the message only')
  assert.equal(job.steps[0].endedAt - job.steps[0].startedAt, 6000)
})

test('job status: the event log is capped so a long job cannot grow it without bound', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => base(i + 1, { reviewers: [rev('Laska Fitzhugh', 0)] }))
  const s = setup({ rows })
  s.p.start(rows.map((r) => ({ prId: r.id, kind: 'dm', reviewer: LASKA })))
  const job = await waitDone(s)
  assert.ok(job.events.length <= 60 && job.events.length >= 30, String(job.events.length))
  assert.equal(job.events.at(-1).text, 'Done')
})

test('job status: an address inside any detail (merge error, workspace title, odd reviewer name) never reaches the log or the live message', async () => {
  const s = setup({ rows: [base(1), base(2, { reviewers: [rev('x@evil.com', 0)] })], complete: { 1: { id: 1, status: 'active', mergeCommit: '', mergeStatus: 'conflicts', error: 'rejected', detail: 'user bob@corp.com has no rights' } } })
  s.p.start([{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'dm', reviewer: 'x@evil.com' }]); const job = await waitDone(s)
  assert.match(job.events.map((e) => e.text).join(' | '), /PR 1 merge: merge-rejected/)
  assert.ok(!/@/.test(JSON.stringify(job.events) + job.message), JSON.stringify(job.events))
  const w = setup({ rows: [base(5, { mergeStatus: 'conflicts' })], workspaces: [{ id: 'w1', title: 'me@x.com', path: 'D:\\CTnP-QA' }], todoStateOf: () => ({ state: 'started' }) })
  w.p.start([{ prId: 5, kind: 'new-session' }]); const wj = await waitDone(w)
  assert.ok(!/@/.test(JSON.stringify(wj.events)), JSON.stringify(wj.events))
})

// ---- after a merge: the PR session is archived and the "after PR n" session started (handed to the PR poller of dsh-hooks-tts) ----

test('a merge hands over to the follow-up/archive step once per merged PR, with the PR id', async () => {
  const afterMerge = []
  const s = setup({ rows: [base(1), base(2)], afterMerge: async (id) => { afterMerge.push(id); return 'done' } })
  const r = await s.p.act([{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'merge' }])
  assert.deepEqual(afterMerge, [1, 2])
  assert.deepEqual(r.results.map((x) => [x.result, x.handover]), [['merged', 'done'], ['merged', 'done']])
})
test('no hand-over for a rejected, changed or already-actioned merge, a DM or a prompt', async () => {
  const afterMerge = []
  const s = setup({ rows: [base(1), base(2, { mergeStatus: 'conflicts' }), base(3, { reviewers: [rev('Laska Fitzhugh', 0)] })], complete: { 1: { id: 1, status: 'active', mergeCommit: '', mergeStatus: 'conflicts', error: null } }, afterMerge: async (id) => { afterMerge.push(id); return 'done' } })
  await s.p.act([{ prId: 1, kind: 'merge' }, { prId: 2, kind: 'merge' }, { prId: 3, kind: 'dm', reviewer: 'laska.fitzhugh@ingeniux.com' }])
  assert.deepEqual(afterMerge, [])
})
test('a hand-over that throws or answers false leaves the merge reported as merged and says so', async () => {
  for (const afterMerge of [async () => { throw new Error('boom') }, async () => false, async () => true, async () => 'weird']) {
    const s = setup({ rows: [base(1)], afterMerge })
    const r = await s.p.act([{ prId: 1, kind: 'merge' }])
    assert.deepEqual([r.results[0].result, r.results[0].detail, r.results[0].handover], ['merged', 'abc1234', 'failed'])
  }
})
test('without a hand-over service the merge works and no handover field is reported', async () => {
  const s = setup({ rows: [base(1)] })
  const r = await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.equal(r.results[0].result, 'merged'); assert.equal(r.results[0].handover, undefined)
})
test('a slow hand-over does not hold the job past its timeout: the merge is reported with handover failed', async () => {
  const s = setup({ rows: [base(1)], afterMerge: () => new Promise(() => {}), afterMergeTimeoutMs: 20 })
  const r = await s.p.act([{ prId: 1, kind: 'merge' }])
  assert.deepEqual([r.results[0].result, r.results[0].handover], ['merged', 'slow'])
})
test('a hand-over that throws, times out or answers failed is logged', async () => {
  for (const afterMerge of [async () => { throw new Error('boom') }, () => new Promise(() => {}), async () => 'failed']) {
    const lines = []
    const s = setup({ rows: [base(1)], afterMerge, afterMergeTimeoutMs: 20, log: (l) => lines.push(l) })
    await s.p.act([{ prId: 1, kind: 'merge' }])
    assert.ok(lines.some((l) => /merge-handover PR 1 -> (failed|slow)/.test(l)), lines.join('\n'))
  }
})
test('the hand-over outcome (done, offered, retrying, failed) is passed through to the merge result', async () => {
  for (const outcome of ['done', 'offered', 'retrying', 'failed', 'slow']) {
    const s = setup({ rows: [base(1)], afterMerge: async () => outcome })
    const r = await s.p.act([{ prId: 1, kind: 'merge' }])
    assert.deepEqual([r.results[0].result, r.results[0].handover], ['merged', outcome])
  }
})
