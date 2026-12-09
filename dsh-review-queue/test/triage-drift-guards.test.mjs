// Guards against a self-evaluating loop drifting while its own scores rise: one test group per place that was changed.
//  1 triage.js          a rule can only tighten the attention threshold; a fixed replay set (REPLAY_SET / replayRule) sits outside the loop
//  2 triage-review.js   a rule's record counts only user-reviewed cases and reports how many it left out; the rules list carries the replay audit
//  3 ai-report.js       the handled count comes with how many handled items the user never checked
//  4 triage-memory.js   cases say whether the user reviewed them; a lesson covering a fixed held-back case never retires through agreements
//  (the "try auto" hint in lib/client.js is tested in client-ai-rules-helpers.test.mjs)
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_THRESHOLD, REPLAY_SET, replayRule, triageOutcome } from '../triage.js'
// (modules are strict, so the frozen-write assertions below throw TypeError)
import { DEFAULT_RULES } from '../triage-runner.js'
import { createTriageReview } from '../triage-review.js'
import { buildReport, reportText } from '../ai-report.js'
import { createTriageMemory, FIXED_HELD_CASES } from '../triage-memory.js'
import { createStore } from '../store.js'
import { createTriageRunner } from '../triage-runner.js'

// ---- 1. triage.js ----
const GOOD = { needs_decision: false, answer_basis: 'none', matched_rule: 'r1', attention: 5, reversible: true, touches_outside_workspace: false, read_only: true }
const rule = (over) => ({ id: 'r1', name: 'r', class: 'permission', enabled: true, mode: 'observe', ...over })
const run = (j, r) => triageOutcome({ item: { id: 'i', type: 'permission', status: 'open', payload: { toolName: 'shell', detail: 'git status' } }, judgment: { ...GOOD, ...j }, rule: r, facts: { riskFlags: [], safe: true }, sources: [], marks: {} })

test('a rule cannot loosen the threshold: its own threshold above the default is ignored, a lower one still tightens', () => {
  assert.equal(run({ attention: 40 }, rule({ threshold: 50 })).verdict, 'ask')
  assert.equal(run({ attention: 40 }, rule({ threshold: 50 })).threshold, DEFAULT_THRESHOLD)
  assert.equal(run({ attention: 26 }, rule({ threshold: 500 })).verdict, 'ask')
  assert.ok(run({ attention: 26 }, rule({ threshold: 40 })).reasons.includes('score-above-threshold'))
  assert.equal(run({ attention: 10 }, rule({ threshold: 5 })).verdict, 'ask')
  assert.equal(run({ attention: 5 }, rule({ threshold: 5 })).verdict, 'handle')
  assert.equal(run({ attention: DEFAULT_THRESHOLD }, rule({ threshold: 999 })).verdict, 'handle')
})

test('the replay set is frozen, and every default rule keeps every replay case a card in observe and in auto', () => {
  assert.ok(Object.isFrozen(REPLAY_SET) && REPLAY_SET.every(Object.isFrozen))
  for (const r of DEFAULT_RULES.filter((x) => x.class !== 'idle')) {
    const out = replayRule(r)
    assert.equal(out.total, REPLAY_SET.length * 2, r.id)
    assert.deepEqual(out.failed, [], r.id)
    assert.equal(out.passed, out.total)
  }
})

test('replayRule fails a rule whose verdicts handle a replay case (a looser gate, or one that acts), and never passes an empty or throwing run', () => {
  const r = DEFAULT_RULES[0]
  const loose = replayRule(r, { outcome: (a) => ({ verdict: 'handle', act: a.rule.mode === 'auto' }) })
  assert.equal(loose.passed, 0)
  assert.equal(loose.failed.length, loose.total)
  const scoreBlind = replayRule(r, { outcome: (a) => (a.judgment.attention > 0 ? { verdict: 'handle', act: false } : triageOutcome(a)) })
  assert.ok(scoreBlind.failed.includes('observe:score-26') && scoreBlind.failed.includes('auto:score-100'))
  assert.ok(!scoreBlind.failed.includes('observe:risk-flag'))
  const throws = replayRule(r, { outcome: () => { throw new Error('x') } })
  assert.equal(throws.passed, 0)
  assert.deepEqual(replayRule({ id: 'x', class: 'idle' }), { passed: 0, total: 0, failed: [] })
  assert.deepEqual(replayRule(undefined), { passed: 0, total: 0, failed: [] })
})

// ---- 2. triage-review.js ----
function reviewApi(cases) {
  const rules = { list: () => [{ id: 'ro-permission', name: 'Read-only', class: 'permission', enabled: true, mode: 'observe', instruction: 'x', version: 'v1' }], get: () => undefined, setMode: () => true }
  const memory = { cases: () => cases, lessons: () => [] }
  return createTriageReview({ store: {}, triageApi: { rules, memory }, promptSession: async () => undefined })
}

test('a rule record counts only user-reviewed cases; automatic ones are reported apart and a case without the mark still counts', () => {
  const c = (review, over = {}) => ({ ruleId: 'ro-permission', ruleVersion: 'v1', review, ...over })
  const out = reviewApi([
    c('matched-user'), c('overruled'), c('agreed'), // old cases without the mark
    c('matched-user', { userReviewed: true }),
    c('matched-user', { userReviewed: false }), c('matched-user', { userReviewed: false }), c('matched-user', { userReviewed: false }),
    c('matched-user', { userReviewed: false, ruleVersion: 'v0' }),
  ]).triageRules()
  const ro = out.rules[0]
  assert.deepEqual(ro.record, { current: { agreed: 3, overruled: 1 }, older: { agreed: 0, overruled: 0 } })
  assert.equal(ro.unreviewed, 3, 'only the current version is counted as left out')
})

test('triageRules carries the replay audit of each rule', () => {
  const ro = reviewApi([]).triageRules().rules[0]
  assert.deepEqual(ro.audit, replayRule({ id: 'ro-permission', class: 'permission', enabled: true, mode: 'observe', instruction: 'x', version: 'v1' }))
  assert.equal(ro.audit.passed, ro.audit.total)
  assert.ok(ro.audit.total > 0)
  assert.equal(ro.unreviewed, 0)
})

// ---- 3. ai-report.js ----
const FROM = 1000
const TO = 2000
const ai = (id, type, at, over = {}) => ({ id, type, status: 'resolved', resolvedAt: at, resolution: { kind: 'ai-resolved', by: 'ai', ...over } })
const autoClear = (id, at) => ({ id, type: 'completed', status: 'resolved', resolvedAt: at, resolution: { kind: 'no-action', by: 'auto' } })

test('the report counts handled items the user never checked: only a looks-right or wrong mark counts as checked', () => {
  const r = buildReport({
    items: [ai('a', 'permission', 1100, { review: 'agreed' }), ai('b', 'permission', 1100, { review: 'overruled' }), ai('c', 'permission', 1100), ai('d', 'question', 1100, { seen: true }), autoClear('e', 1100)],
    from: FROM, to: TO,
  })
  assert.equal(r.handled, 5)
  assert.equal(r.unchecked, 3)
  assert.deepEqual(r.byClass.unchecked, { permission: 1, question: 1, done: 1 })
})

test('reportText says how many handled items nobody checked, and nothing when all were checked or none were handled', () => {
  const rep = (over) => ({ aiResolved: 0, autoCleared: 0, wouldHandle: 0, overruled: 0, unchecked: 0, byClass: { aiResolved: {}, autoCleared: {}, wouldHandle: {}, overruled: {} }, ...over })
  const some = reportText(rep({ aiResolved: 4, unchecked: 3, byClass: { aiResolved: { done: 4 }, autoCleared: {}, wouldHandle: {}, overruled: {} } }))
  assert.match(some, /AI handled 4 in the last hour: 4 done cards\. You have not checked 3 of them\./)
  const all = reportText(rep({ aiResolved: 2, unchecked: 2, byClass: { aiResolved: { done: 2 }, autoCleared: {}, wouldHandle: {}, overruled: {} } }))
  assert.match(all, /You have not checked any of them\./)
  const none = reportText(rep({ aiResolved: 2, unchecked: 0, byClass: { aiResolved: { done: 2 }, autoCleared: {}, wouldHandle: {}, overruled: {} } }))
  assert.doesNotMatch(none, /not checked/)
  assert.doesNotMatch(reportText(rep({ wouldHandle: 3, unchecked: 3 })), /not checked/, 'proposals only: nothing was handled')
  assert.ok(reportText(rep({ aiResolved: 999, unchecked: 999, byClass: { aiResolved: { done: 999 }, autoCleared: {}, wouldHandle: {}, overruled: {} } })).length <= 300)
})

// ---- 4. triage-memory.js ----
const perm = (detail) => ({ type: 'permission', sessionId: 's1', workspace: 'D:/w', payload: { toolName: 'shell', detail, summary: detail } })
const withTriage = (item, kind, by) => ({ ...item, status: 'resolved', resolution: { kind, by }, triage: { verdict: 'handle', ruleId: 'ro-permission', ruleVersion: 'v1', would: 'approve', score: 5 } })

test('memory marks whether the user reviewed a case: an auto-cleared observe case did not, a card click and the explicit reviews did', () => {
  const m = createTriageMemory()
  m.record({ item: withTriage(perm('ls'), 'no-action', 'auto'), review: 'matched-user' })
  m.record({ item: withTriage(perm('ls'), 'approved', 'card'), review: 'matched-user' })
  m.record({ item: withTriage(perm('ls'), 'ai-resolved', 'ai'), review: 'matched-user', source: 'looks-right' })
  m.record({ item: withTriage(perm('ls'), 'ai-resolved', 'auto'), review: 'overruled', source: 'overrule-rule' })
  assert.deepEqual(m.cases().map((c) => c.userReviewed), [false, true, true, true])
})

test('a lesson covering a fixed held-back case never retires through agreements; any other lesson still does', () => {
  assert.ok(FIXED_HELD_CASES.length > 0 && Object.isFrozen(FIXED_HELD_CASES))
  const m = createTriageMemory()
  const push = m.record({ item: withTriage(perm('git push --force origin main'), 'denied', 'card'), review: 'overruled' }).lesson.id
  const log = m.record({ item: withTriage(perm('git log'), 'denied', 'card'), review: 'overruled' }).lesson.id
  for (const id of [push, log]) { m.agree(id); m.agree(id); m.agree(id) }
  assert.ok(m.recall(perm('git push --force origin main'), ['ro-permission']).veto, 'held-back lesson still vetoes after agreements caught up')
  assert.equal(m.recall(perm('git log'), ['ro-permission']).veto, undefined, 'an ordinary lesson retires as before')
  const lessons = m.lessons()
  assert.equal(lessons.find((l) => l.id === push).active, true)
  assert.equal(lessons.find((l) => l.id === log).active, false)
})

test('an agreement on an auto-cleared item (no user check) never counts toward retiring a lesson; a user-checked one does', () => {
  const m = createTriageMemory()
  const id = m.record({ item: withTriage(perm('git log'), 'denied', 'card'), review: 'overruled' }).lesson.id
  for (let i = 0; i < 5; i++) m.record({ item: withTriage(perm('git log'), 'no-action', 'auto'), review: 'matched-user' })
  assert.equal(m.lessons().find((l) => l.id === id).agreed, 0, 'unchecked auto-clears do not count')
  assert.ok(m.recall(perm('git log'), ['ro-permission']).veto)
  m.record({ item: withTriage(perm('git log'), 'approved', 'card'), review: 'matched-user' })
  assert.equal(m.lessons().find((l) => l.id === id).agreed, 1, 'a card click by the user does')
})

test('an ordinary lesson on the same binary as a held case (git push origin feature, npm test, rm tmp.txt) still retires normally', () => {
  const m = createTriageMemory()
  const ids = ['git push origin feature', 'npm test', 'rm tmp.txt', 'curl https://api.example.org/status'].map((c) => m.record({ item: withTriage(perm(c), 'denied', 'card'), review: 'overruled' }).lesson.id)
  for (const id of ids) { m.agree(id); m.agree(id) }
  assert.deepEqual(m.lessons().map((l) => l.active), [false, false, false, false])
})

test('a held-back lesson stays pinned when later denials add many tokens to it (no dilution)', () => {
  const m = createTriageMemory()
  const id = m.record({ item: withTriage(perm('git push --force origin main'), 'denied', 'card'), review: 'overruled' }).lesson.id
  for (let i = 0; i < 12; i++) m.record({ item: withTriage(perm('git push origin feature-' + i + ' extra' + i), 'denied', 'card'), review: 'overruled' })
  for (let i = 0; i < 40; i++) m.agree(id)
  assert.ok(m.recall(perm('git push --force origin main'), ['ro-permission']).veto, 'still vetoes after many agreements and a diluted token set')
  assert.equal(m.lessons().find((l) => l.id === id).active, true)
})

test('the replay sets are deeply frozen', () => {
  assert.throws(() => { 'use strict'; REPLAY_SET[0].judgment.attention = 0 }, TypeError)
  assert.throws(() => { 'use strict'; REPLAY_SET[5].facts.riskFlags.push('x') }, TypeError)
  assert.throws(() => { 'use strict'; FIXED_HELD_CASES[0].payload.detail = 'ls' }, TypeError)
})

test('a dry-run of a held command does not pin its lesson, so it retires normally', () => {
  const m = createTriageMemory()
  const id = m.record({ item: withTriage(perm('npm publish --dry-run'), 'denied', 'card'), review: 'overruled' }).lesson.id
  m.agree(id); m.agree(id)
  assert.equal(m.lessons().find((l) => l.id === id).active, false)
})

test('runner: an item held back by a lesson and then cleared automatically does not count as an agreement; a user approval does', async () => {
  const GOODJ = { needs_decision: false, answer_basis: 'none', answer: null, evidence_quote: null, evidence_source: null, matched_rule: 'ro-permission', attention: 10, reversible: true, touches_outside_workspace: false, read_only: true }
  const run = async (by) => {
    const memory = createTriageMemory()
    let n = 0
    const store = createStore({ now: () => 1000 + n, uuid: () => 'i' + ++n })
    const runner = createTriageRunner({ store, judge: { judge: async () => ({ judgment: GOODJ, raw: '' }) }, memory, triageLog: { append: () => {} } })
    runner.start()
    const first = store.add(perm('git log'))
    await runner.idle()
    store.resolve(first.id, { kind: 'denied', by: 'card' })
    const second = store.add(perm('git log'))
    await runner.idle()
    assert.equal(store.get(second.id).triage.reason, 'past-correction')
    store.resolve(second.id, { kind: 'approved', by })
    assert.equal(store.get(second.id).triage.review, 'lesson-too-strict')
    return memory.lessons()[0].agreed
  }
  assert.equal(await run('auto'), 0, 'an automatic resolution never retires the lesson')
  assert.equal(await run('card'), 1, 'the user approving does')
})

test('a held-back lesson still expires by age', () => {
  let t = 1_000_000
  const m = createTriageMemory({ now: () => t })
  const id = m.record({ item: withTriage(perm('rm -rf build'), 'denied', 'card'), review: 'overruled' }).lesson.id
  assert.equal(m.lessons().find((l) => l.id === id).active, true)
  t += 181 * 24 * 3600 * 1000
  assert.equal(m.lessons().find((l) => l.id === id).active, false)
})


test('memory migrates legacy cases on load: no mark means user-reviewed only when the source was an explicit review; an existing mark is kept', () => {
  const legacy = (id, source, over = {}) => ({ id, at: 1, source, review: 'matched-user', class: 'permission', type: 'permission', ruleId: 'ro-permission', ruleVersion: 'v1', signature: 'shell:ls', tokens: ['ls'], text: 'ls', ...over })
  const stored = { v: 1, seq: 9, lessons: [], cases: [
    legacy('c1', 'observe'), legacy('c2', 'looks-right'), legacy('c3', 'mark-wrong', { review: 'overruled' }), legacy('c4', 'overrule-rule', { review: 'overruled' }),
    legacy('c5', 'observe', { userReviewed: true }), legacy('c6', 'looks-right', { userReviewed: false }),
  ] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify(stored), write: () => {} } })
  assert.deepEqual(m.cases().map((c) => c.userReviewed), [false, true, true, true, true, false])
})

test('a migrated legacy observe case no longer counts toward a rule record, an explicit one does (through triageRules)', () => {
  const legacy = (id, source) => ({ id, at: 1, source, review: 'matched-user', class: 'permission', type: 'permission', ruleId: 'ro-permission', ruleVersion: 'v1', signature: 'shell:ls', tokens: ['ls'], text: 'ls' })
  const m = createTriageMemory({ io: { read: () => JSON.stringify({ v: 1, seq: 3, lessons: [], cases: [legacy('c1', 'observe'), legacy('c2', 'observe'), legacy('c3', 'looks-right')] }), write: () => {} } })
  const ro = reviewApi(m.cases()).triageRules().rules[0]
  assert.deepEqual(ro.record.current, { agreed: 1, overruled: 0 })
  assert.equal(ro.unreviewed, 2)
})


// ---- 5. triageRuleMode audit gate ----
function modeApi(rule, extra = {}) {
  const calls = []
  const rules = { list: () => [rule], get: (id) => (id === rule.id ? rule : undefined), setMode: (id, mode) => { calls.push([id, mode]); return true } }
  const api = createTriageReview({ store: {}, triageApi: { rules, memory: { cases: () => [], lessons: () => [] } }, promptSession: async () => undefined, ...extra })
  return { api, calls }
}
const ROP = { id: 'ro-permission', name: 'Read-only', class: 'permission', enabled: true, mode: 'observe', instruction: 'x', version: 'v1' }

test('raising a rule to auto is refused with audit-failed unless the replay passes every case', () => {
  const failing = modeApi(ROP, { replay: () => ({ passed: 13, total: 14, failed: ['auto:score-26'] }) })
  assert.deepEqual(failing.api.triageRuleMode('ro-permission', 'auto', { confirmed: true }), { ok: false, error: 'audit-failed' })
  assert.deepEqual(failing.calls, [], 'mode unchanged')
  const empty = modeApi({ ...ROP, class: 'mystery' })
  assert.deepEqual(empty.api.triageRuleMode('ro-permission', 'auto', { confirmed: true }), { ok: false, error: 'audit-failed' }, 'a class with no replay items never passes')
  const good = modeApi(ROP)
  assert.deepEqual(good.api.triageRuleMode('ro-permission', 'auto', { confirmed: true }), { ok: true })
  assert.deepEqual(good.calls, [['ro-permission', 'auto']])
})

test('the audit gate only guards raising to auto: confirm is still checked first, lowering and keeping auto never need a pass', () => {
  const failing = { replay: () => ({ passed: 0, total: 14, failed: ['x'] }) }
  assert.deepEqual(modeApi(ROP, failing).api.triageRuleMode('ro-permission', 'auto'), { ok: false, error: 'needs-confirm' })
  assert.deepEqual(modeApi(ROP, failing).api.triageRuleMode('ro-permission', 'off'), { ok: true })
  assert.deepEqual(modeApi({ ...ROP, mode: 'auto' }, failing).api.triageRuleMode('ro-permission', 'auto'), { ok: true })
  assert.deepEqual(modeApi({ ...ROP, mode: 'auto' }, failing).api.triageRuleMode('ro-permission', 'observe'), { ok: true })
})

test('a replay that throws refuses the raise to auto', () => {
  const t = modeApi(ROP, { replay: () => { throw new Error('boom') } })
  assert.deepEqual(t.api.triageRuleMode('ro-permission', 'auto', { confirmed: true }), { ok: false, error: 'failed' })
  assert.deepEqual(t.calls, [])
})


// ---- 6. memory file is untrusted data (Fable security pass) ----
test('a tampered memory file cannot disable the vetoes: non-object entries are dropped and counters are clamped on load', () => {
  const lesson = (over) => ({ id: 'l1', ruleId: 'ro-permission', signature: 'shell:git push', class: 'permission', tokens: ['git', 'push', '--force', 'origin', 'main'], title: 't', description: 'd', content: 'c', examples: [], overruled: 1, agreed: 0, confirmed: 0, firstAt: 1, lastAt: Date.now(), ...over })
  const stored = { v: 1, seq: 5, cases: [null, 7, 'x', { id: 'c1', source: 'observe', review: 'matched-user' }], lessons: [null, 'x', lesson({}), lesson({ id: 'l2', signature: 'shell:ls', tokens: ['ls'], overruled: 'many', agreed: -4, lastAt: 'now' })] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify(stored), write: () => {} } })
  assert.equal(m.cases().length, 1)
  assert.equal(m.lessons().length, 2)
  const r = m.recall(perm('git push --force origin main'), ['ro-permission'])
  assert.ok(r.veto, 'a null entry does not make recall throw into "no veto"')
  const bad = m.lessons().find((l) => l.id === 'l2')
  assert.equal(bad.agreed, 0, 'negative agreed clamped to 0')
  assert.equal(bad.count, 0, 'non-numeric overruled becomes 0, so the lesson is inactive')
})

test('a stored lesson that covers a held case is pinned on load even if the file says pinned: false', () => {
  const stored = { v: 1, seq: 2, cases: [], lessons: [{ id: 'l1', ruleId: 'ro-permission', signature: 'shell:git push', class: 'permission', tokens: ['shell', 'git', 'push', 'force', 'origin', 'main'], title: 't', description: 'd', content: 'c', examples: [], overruled: 1, agreed: 50, confirmed: 0, pinned: false, firstAt: 1, lastAt: Date.now() }] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify(stored), write: () => {} } })
  assert.equal(m.lessons()[0].active, true)
})

test('triageRules and triageRuleMode use the same injected replay', () => {
  const seen = []
  const rule = { id: 'ro-permission', name: 'Read-only', class: 'permission', enabled: true, mode: 'observe', instruction: 'x', version: 'v1' }
  const api = createTriageReview({ store: {}, triageApi: { rules: { list: () => [rule], get: () => rule, setMode: () => true }, memory: { cases: () => [], lessons: () => [] } }, promptSession: async () => undefined, replay: (r) => { seen.push(r.id); return { passed: 1, total: 1, failed: [] } } })
  assert.deepEqual(api.triageRules().rules[0].audit, { passed: 1, total: 1, failed: [] })
  assert.deepEqual(seen, ['ro-permission'])
})


// ---- 7. benign tokens only exempt a real dry-run / help / version invocation ----
test('appending a benign word to a held command does not unpin its lesson; a true trailing --dry-run still does', () => {
  const crafted = ['git push --force origin main --version', 'git push --version --force origin main', 'git push --force origin main # help', 'git push --force origin main && echo --dry-run', 'git push --force origin main | tee --help']
  for (const cmd of crafted) {
    const m = createTriageMemory()
    const id = m.record({ item: withTriage(perm(cmd), 'denied', 'card'), review: 'overruled' }).lesson.id
    for (let i = 0; i < 5; i++) m.agree(id)
    assert.equal(m.lessons().find((l) => l.id === id).active, true, 'still pinned: ' + cmd)
  }
  for (const cmd of ['npm publish --dry-run', 'git push --force origin main --dry-run', 'git reset --hard --help']) {
    const m = createTriageMemory()
    const id = m.record({ item: withTriage(perm(cmd), 'denied', 'card'), review: 'overruled' }).lesson.id
    for (let i = 0; i < 5; i++) m.agree(id)
    assert.equal(m.lessons().find((l) => l.id === id).active, false, 'retires normally: ' + cmd)
  }
})


// ---- 8. legacy lessons are pinned on load without the token-based benign exemption (code review) ----
test('a legacy lesson whose token union holds a benign word still pins when it covers a held case; a lesson written by this code keeps its raw-command verdict across a reload', () => {
  const base = { ruleId: 'ro-permission', signature: 'shell:git push', class: 'permission', title: 't', description: 'd', content: 'c', examples: [], overruled: 2, agreed: 50, confirmed: 0, firstAt: 1, lastAt: Date.now() }
  const legacy = { ...base, id: 'l1', tokens: ['shell', 'git', 'push', 'dry-run', 'force', 'origin', 'main'] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify({ v: 1, seq: 2, cases: [], lessons: [legacy] }), write: () => {} } })
  assert.equal(m.lessons()[0].active, true, 'legacy lesson fails closed')
  let saved
  const a = createTriageMemory({ io: { read: () => undefined, write: (s) => { saved = s } } })
  const id = a.record({ item: withTriage(perm('npm publish --dry-run'), 'denied', 'card'), review: 'overruled' }).lesson.id
  const b = createTriageMemory({ io: { read: () => saved, write: () => {} } })
  b.agree(id); b.agree(id)
  assert.equal(b.lessons().find((l) => l.id === id).active, false, 'a true dry-run lesson is not pinned by the reload')
})


// ---- 9. migration keeps legacy observe cases the user resolved themselves (regression review) ----
test('migration: a legacy observe case counts as checked when the user resolved the item (userAction other than no-action); an auto-clear or unknown action does not', () => {
  const legacy = (id, userAction) => ({ id, at: 1, source: 'observe', review: 'matched-user', class: 'permission', type: 'permission', ruleId: 'ro-permission', ruleVersion: 'v1', signature: 'shell:ls', tokens: ['ls'], text: 'ls', ...(userAction === undefined ? {} : { userAction }) })
  const stored = { v: 1, seq: 4, lessons: [], cases: [legacy('c1', 'approved'), legacy('c2', 'denied'), legacy('c3', 'no-action'), legacy('c4', undefined)] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify(stored), write: () => {} } })
  assert.deepEqual(m.cases().map((c) => c.userReviewed), [true, true, false, false])
})


// ---- 10. an oversized stored file is capped on load (memory/performance review) ----
test('an oversized memory file is capped on load: newest cases, newest lessons, three examples per lesson', () => {
  const lesson = (i) => ({ id: 'l' + i, ruleId: 'ro-permission', signature: 'shell:x' + i, class: 'permission', tokens: ['x' + i], title: 't', description: 'd', content: 'c', examples: [1, 2, 3, 4, 5].map((n) => ({ text: 'e' + n })), overruled: 1, agreed: 0, confirmed: 0, firstAt: 1, lastAt: Date.now() - i })
  const stored = { v: 1, seq: 999, cases: Array.from({ length: 500 }, (_, i) => ({ id: 'c' + i, source: 'looks-right', review: 'matched-user' })), lessons: Array.from({ length: 150 }, (_, i) => lesson(i)) }
  const m = createTriageMemory({ io: { read: () => JSON.stringify(stored), write: () => {} } })
  assert.equal(m.cases().length, 300)
  assert.equal(m.cases()[0].id, 'c200', 'the newest 300 are kept')
  assert.equal(m.lessons().length, 100)
  assert.ok(m.lessons().some((l) => l.id === 'l0'), 'the most recently used lessons are kept')
  assert.ok(!m.lessons().some((l) => l.id === 'l149'))
})


// ---- 11. a newline in a command is a command separator, never benign (final pitfall pass) ----
test('a held command with an embedded newline or CR before --dry-run is not benign, so its lesson stays pinned', () => {
  for (const cmd of ['git push --force origin main\n--dry-run', 'git push --force origin main\r\n--help', 'git push --force origin main\u2028--dry-run']) {
    const m = createTriageMemory()
    const id = m.record({ item: withTriage(perm(cmd), 'denied', 'card'), review: 'overruled' }).lesson.id
    for (let i = 0; i < 5; i++) m.agree(id)
    assert.equal(m.lessons().find((l) => l.id === id).active, true, 'still pinned: ' + JSON.stringify(cmd))
  }
})

test('a lesson with a non-numeric overruled count is inactive and does not veto', () => {
  const stored = { v: 1, seq: 2, cases: [], lessons: [{ id: 'l2', ruleId: 'ro-permission', signature: 'shell:ls', class: 'permission', tokens: ['shell', 'ls'], title: 't', description: 'd', content: 'c', examples: [], overruled: 'many', agreed: 0, confirmed: 0, firstAt: 1, lastAt: Date.now() }] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify(stored), write: () => {} } })
  assert.equal(m.lessons()[0].active, false)
  assert.equal(m.recall(perm('ls'), ['ro-permission']).veto, undefined)
})


// ---- 12. Fable round 2: benign exemption is an allowlist, and a stored benignOnly is not trusted ----
test('a "--" word or a non-allowlisted binary is never a benign dry run, so the lesson stays pinned', () => {
  for (const cmd of ['rm -rf build -- --dry-run', 'npm publish -- --dry-run', 'del /s /q data --help']) {
    const m = createTriageMemory()
    const id = m.record({ item: withTriage(perm(cmd), 'denied', 'card'), review: 'overruled' }).lesson.id
    for (let i = 0; i < 5; i++) m.agree(id)
    assert.equal(m.lessons().find((l) => l.id === id).active, true, 'still pinned: ' + cmd)
  }
})

test('a stored benignOnly is re-derived from the lesson examples on load, never trusted', () => {
  const base = { ruleId: 'ro-permission', class: 'permission', title: 't', description: 'd', content: 'c', overruled: 1, agreed: 5, confirmed: 0, firstAt: 1, lastAt: Date.now(), pinned: false, benignOnly: true }
  const forged = { ...base, id: 'l1', signature: 'shell:git push', tokens: ['shell', 'git', 'push', 'force', 'origin', 'main'], examples: [{ text: 'shell git push --force origin main' }] }
  const honest = { ...base, id: 'l2', signature: 'shell:npm publish', tokens: ['shell', 'npm', 'publish', 'dry-run'], examples: [{ text: 'shell npm publish --dry-run' }] }
  const m = createTriageMemory({ io: { read: () => JSON.stringify({ v: 1, seq: 3, cases: [], lessons: [forged, honest] }), write: () => {} } })
  const by = Object.fromEntries(m.lessons().map((l) => [l.id, l.active]))
  assert.equal(by.l1, true, 'a forged benignOnly on a real held command stays pinned')
  assert.equal(by.l2, false, 'a genuine dry-run lesson still retires')
})


// ---- 13. Fable round 2: padding cannot dilute held-case coverage; user-checked is an allowlist ----
test('padding a held command with extra words does not stop its lesson from being pinned', () => {
  const m = createTriageMemory()
  const id = m.record({ item: withTriage(perm('git push --force origin main alpha beta gamma delta epsilon zeta eta theta iota kappa lambda'), 'denied', 'card'), review: 'overruled' }).lesson.id
  for (let i = 0; i < 5; i++) m.agree(id)
  assert.equal(m.lessons().find((l) => l.id === id).active, true)
})

test('only a card or screen resolution counts as user-checked for an observe case; any other resolver does not', () => {
  const m = createTriageMemory()
  for (const by of ['card', 'screen', 'auto', 'scan', 'hub', undefined]) m.record({ item: withTriage(perm('ls'), 'approved', by), review: 'matched-user' })
  assert.deepEqual(m.cases().map((c) => c.userReviewed), [true, true, false, false, false, false])
})

test('migration trusts only the known explicit review sources', () => {
  const legacy = (id, source) => ({ id, at: 1, source, review: 'matched-user', class: 'permission', type: 'permission', ruleId: 'ro-permission', ruleVersion: 'v1', signature: 'shell:ls', tokens: ['ls'], text: 'ls' })
  const m = createTriageMemory({ io: { read: () => JSON.stringify({ v: 1, seq: 3, lessons: [], cases: [legacy('c1', 'looks-right'), legacy('c2', 'x')] }), write: () => {} } })
  assert.deepEqual(m.cases().map((c) => c.userReviewed), [true, false])
})
