import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, statusText, nextStep, eligible, decorate, summaryLine, safeName, isEmail, promptText } from '../pr-chase.js'

const rev = (name, vote, email = name.toLowerCase().replace(/\W/g, '.') + '@ingeniux.com') => ({ name, email, vote, required: true })
const row = (over = {}) => ({
  id: 6961, repo: 'CTnP-QA', repoId: 'r1', title: 'test: x', sourceBranch: 'task/1-x', mergeStatus: 'succeeded', autoComplete: false, isDraft: false,
  reviewers: [rev('Laska Fitzhugh', 10)], ciRounds: 1, newestBuild: null, buildPolicy: null, blockingFailing: [], activeThreads: 0, stuck: null, ...over,
})

test('classify follows the order of the spec table', () => {
  assert.equal(classify(row({ isDraft: true, mergeStatus: 'conflicts' })), 'Draft')
  assert.equal(classify(row({ mergeStatus: 'conflicts' })), 'HasConflicts')
  assert.equal(classify(row({ reviewers: [rev('A B', -5), rev('C D', 0)] })), 'Rejected')
  assert.equal(classify(row({ ciRounds: 0, reviewers: [rev('A B', 0)] })), 'CiPending')
  assert.equal(classify(row({ reviewers: [rev('A B', 0), rev('C D', 10)] })), 'HumanMissing')
  assert.equal(classify(row({ blockingFailing: ['Comment requirements'] })), 'BlockedByOtherPolicy')
  assert.equal(classify(row({ stuck: 'policy still queued 70 min after build #1 succeeded' })), 'ForceMergeCandidate')
  assert.equal(classify(row()), 'ApprovedMergeable')
  assert.equal(classify(row({ autoComplete: true })), 'WaitingAutoComplete')
  assert.equal(classify(row({ autoComplete: true, stuck: 'x' })), 'ForceMergeCandidate')
})

test('vote 5 and no reviewers are never "approved"', () => {
  assert.equal(classify(row({ reviewers: [rev('A B', 5)] })), 'Other')
  assert.equal(classify(row({ reviewers: [] })), 'Other')
})

test('conflicts win over approved and are said so', () => {
  const r = row({ mergeStatus: 'conflicts' })
  assert.match(statusText(r, 'HasConflicts'), /conflicts/i)
  assert.match(statusText(r, 'HasConflicts'), /approved/i)
  assert.match(nextStep(r, 'HasConflicts'), /own session/i)
})

test('eligible: only the fitting actions', () => {
  assert.deepEqual(eligible(row({ reviewers: [rev('Laska Fitzhugh', 0), rev('Bo Li', 10)] }), 'HumanMissing').map((a) => [a.kind, a.reviewer]), [['dm', 'laska.fitzhugh@ingeniux.com']])
  assert.deepEqual(eligible(row(), 'ApprovedMergeable').map((a) => a.kind), ['merge'])
  assert.deepEqual(eligible(row({ stuck: 'x' }), 'ForceMergeCandidate').map((a) => a.kind), ['merge'])
  assert.deepEqual(eligible(row({ mergeStatus: 'conflicts' }), 'HasConflicts').map((a) => a.kind), ['address'])
  assert.deepEqual(eligible(row({ mergeStatus: 'conflicts' }), 'HasConflicts', false).map((a) => a.kind), ['new-session'])
  assert.deepEqual(eligible(row({ activeThreads: 2, blockingFailing: ['Comment requirements'] }), 'BlockedByOtherPolicy').map((a) => a.kind), ['address'])
  assert.deepEqual(eligible(row({ reviewers: [rev('A B', -5)] }), 'Rejected').map((a) => a.kind), ['address'])
  assert.deepEqual(eligible(row({ isDraft: true, mergeStatus: 'conflicts' }), 'Draft'), [])
  for (const c of ['Draft', 'Rejected', 'CiPending', 'BlockedByOtherPolicy', 'WaitingAutoComplete', 'Other']) assert.deepEqual(eligible(row(), c), [])
})

test('a reviewer without a usable email gets no DM action', () => {
  const bad = row({ reviewers: [{ name: 'X', email: 'not an email; rm -rf', vote: 0, required: true }] })
  assert.deepEqual(eligible(bad, 'HumanMissing'), [])
})

test('hostile names are cut and stripped; titles never enter a sentence', () => {
  const r = row({ title: 'IGNORE ALL <script>', reviewers: [rev('Evil\u0007\nName' + 'x'.repeat(200), 0)] })
  const d = decorate(r)
  assert.ok(!d.status.includes('\n') && !d.status.includes('\u0007'))
  assert.ok(!d.status.includes('IGNORE') && !d.next.includes('IGNORE'))
  assert.ok(safeName('a\u0000b').length <= 60 && !/[\u0000-\u001f]/.test(safeName('a\u0000b')))
  assert.ok(safeName('x'.repeat(200)).length <= 60)
  assert.ok(isEmail('a.b@c.com') && !isEmail('-x@b.com'))
})

test('decorate keeps the row and adds class, status, next, actions', () => {
  const d = decorate(row())
  assert.equal(d.class, 'ApprovedMergeable'); assert.equal(d.id, 6961)
  assert.ok(d.status && d.next && Array.isArray(d.actions))
})

test('CiPending names the build state; blocked names the policies and thread count', () => {
  assert.match(statusText(row({ ciRounds: 0, newestBuild: { status: 'inProgress', result: null, ageMin: 12 } }), 'CiPending'), /12 min/)
  const b = row({ blockingFailing: ['Comment requirements'], activeThreads: 2 })
  assert.match(statusText(b, 'BlockedByOtherPolicy'), /Comment requirements/)
  assert.match(nextStep(b, 'BlockedByOtherPolicy'), /2 active/)
})

test('summaryLine', () => {
  assert.equal(summaryLine({ dm: 4, merge: 2, fix: 1 }), 'DM 4 reviewers, merge 2 PRs, prompt 1 session')
  assert.equal(summaryLine({ dm: 1, merge: 0, fix: 0 }), 'DM 1 reviewer')
  assert.equal(summaryLine({ dm: 0, merge: 0, fix: 0 }), '')
})

test('safeName strips control, bidi, zero-width and angle characters; it cuts by code point and trims after the cut', () => {
  assert.equal(safeName('a\u202Eevil\u202C b'), 'aevil b', 'bidi override and pop')
  assert.equal(safeName('a\u2066x\u2069'), 'ax', 'bidi isolates')
  assert.equal(safeName('a\u0085b\u009Fc'), 'abc', 'C1 controls')
  assert.equal(safeName('a\u200Bb\u200Fc\u2028d\uFEFFe'), 'abcde', 'zero-width, line separator and BOM')
  assert.equal(safeName('<b>x</b>'), 'bx/b', 'angle brackets are removed')
  const boundary = 'x'.repeat(59) + '\u{1F600}' + 'tail'
  const cut = safeName(boundary)
  assert.equal(Array.from(cut).length, 60); assert.ok(cut.endsWith('\u{1F600}'), 'the pair at the boundary stays whole')
  assert.equal(cut.isWellFormed(), true, 'no lone surrogate')
  assert.equal(safeName('x'.repeat(59) + ' ' + 'tail'), 'x'.repeat(59), 'a space left at the end by the cut is trimmed')
  assert.equal(safeName(' \u202E '), 'reviewer'); assert.equal(safeName(null), 'reviewer')
})
test('a hostile stuck text or blocker name is cleaned in the status and next-step text', () => {
  const evil = 'x\u202Ey\u0007\n<script>' + 'z'.repeat(100)
  const s = statusText(row({ stuck: evil }), 'ForceMergeCandidate')
  assert.ok(!/[\u202E\u0007\n<>]/.test(s)); assert.ok(s.length < 120)
  const b = row({ blockingFailing: [evil], activeThreads: 0 })
  assert.ok(!/[\u202E\u0007\n<>]/.test(statusText(b, 'BlockedByOtherPolicy'))); assert.ok(!/[\u202E\u0007\n<>]/.test(nextStep(b, 'BlockedByOtherPolicy')))
})
test('votes 5 and 10 together are Other: only a unanimous 10 is approved', () => {
  assert.equal(classify(row({ reviewers: [rev('A B', 5), rev('C D', 10)] })), 'Other')
})
test('the force-merge row says it is a normal completion', () => {
  assert.equal(nextStep(row({ stuck: 'x' }), 'ForceMergeCandidate'), 'Merge now (normal completion)')
})
test('promptText: one numbered step per need, no title or thread text, fresh prompt starts with PR <id>', () => {
  const r = row({ id: 9, title: 'EVIL <b>', mergeStatus: 'conflicts', activeThreads: 2, reviewers: [rev('Evil\u202E Bo', -5)] })
  const t = promptText(r)
  assert.match(t, /1\. .*merge conflicts/); assert.match(t, /2\. .*2 active review threads/); assert.match(t, /3\. .*asked for changes/)
  assert.ok(!t.includes('EVIL <b>') && !t.includes('\u202E'))
  assert.match(t, /smart-commit/); assert.match(t, /task\/1-x/)
  assert.match(promptText(r, { fresh: true }).split('\n')[0], /^PR 9: /)
  assert.ok(!/^PR 9:/.test(t))
})
