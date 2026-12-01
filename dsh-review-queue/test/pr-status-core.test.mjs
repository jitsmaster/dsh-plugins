import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prIdOfTitle, lastActivityOf, classify, buildDigest, agoText, isApproved } from '../pr-status.js'

const H = 3600_000
const now = 100 * H
const thread = (id, published, o = {}) => ({ id, status: 'active', comments: [{ id: 1, publishedDate: new Date(published).toISOString(), commentType: 'text', author: { id: 'rev' } }], ...o })
const pr = (o = {}) => ({ status: 'active', mergeStatus: 'succeeded', reviewers: [{ vote: 0, isRequired: true }], ...o })

test('prIdOfTitle: poll sessions only', () => {
  assert.equal(prIdOfTitle('PR 6863 - Task: AI-042 embeddings'), '6863')
  assert.equal(prIdOfTitle('PR #6554'), '6554')
  assert.equal(prIdOfTitle('Task: x - after PR 6863'), undefined)
  assert.equal(prIdOfTitle('Fix: thing - 25757'), undefined)
  assert.equal(prIdOfTitle(undefined), undefined)
})

test('lastActivityOf: newest human comment, ignores deleted; unknown dates give undefined', () => {
  const t = [thread(1, 10 * H), thread(2, 20 * H), thread(3, 30 * H, { isDeleted: true })]
  assert.equal(lastActivityOf(t), 20 * H)
  assert.equal(lastActivityOf([{ id: 1, comments: [{ id: 1, publishedDate: 'garbage' }] }]), undefined)
  assert.equal(lastActivityOf([]), undefined)
})

test('lastActivityOf: a vote-update system thread counts as activity', () => {
  const vote = { id: 9, comments: [{ id: 1, commentType: 'system', publishedDate: new Date(50 * H).toISOString() }], properties: { CodeReviewThreadType: { $value: 'VoteUpdate' } } }
  assert.equal(lastActivityOf([thread(1, 10 * H), vote]), 50 * H)
})

test('classify: states and the stale flag', () => {
  const stale = classify({ pr: pr(), threads: [thread(1, now - 9 * H, { status: 'closed' })], now, staleMs: 8 * H })
  assert.equal(stale.state, 'waiting-for-reviewer'); assert.ok(stale.flags.includes('stale')); assert.equal(stale.needsYou, false)
  const fresh = classify({ pr: pr(), threads: [thread(1, now - 2 * H, { status: 'closed' })], now, staleMs: 8 * H })
  assert.equal(fresh.stale, false)
  const pending = classify({ pr: pr(), threads: [thread(1, now - 1 * H)], now, staleMs: 8 * H })
  assert.equal(pending.state, 'comments-pending')
  const off = classify({ pr: pr(), threads: [thread(1, now - 99 * H, { status: 'closed' })], now, staleMs: 0 })
  assert.equal(off.stale, false)
  const unknown = classify({ pr: pr(), threads: [], now, staleMs: 8 * H })
  assert.equal(unknown.last, undefined); assert.equal(unknown.stale, false)
})

test('classify: approved PR is never stale', () => {
  const r = classify({ pr: pr({ reviewers: [{ vote: 10, isRequired: true }] }), threads: [thread(1, now - 99 * H, { status: 'closed' })], now, staleMs: 8 * H })
  assert.equal(r.state, 'approved'); assert.equal(r.stale, false)
  assert.equal(isApproved(pr({ reviewers: [{ vote: 10, isRequired: true }, { vote: 0, isRequired: true }] })), false)
})

test('classify: needs-you flags', () => {
  assert.ok(classify({ pr: pr({ mergeStatus: 'conflicts' }), threads: [], now, staleMs: 0 }).flags.includes('conflict'))
  assert.ok(classify({ pr: pr({ reviewers: [{ vote: -5 }] }), threads: [], now, staleMs: 0 }).flags.includes('rejected'))
  const q = classify({ pr: pr(), threads: [], blockedOnUser: true, now, staleMs: 0 })
  assert.equal(q.state, 'blocked-on-user'); assert.ok(q.flags.includes('question')); assert.equal(q.needsYou, true)
  const m = classify({ pr: pr(), threads: [], pollMissing: true, now, staleMs: 0 })
  assert.ok(m.flags.includes('poll-not-running')); assert.equal(m.needsYou, true)
  assert.ok(classify({ pr: undefined, threads: undefined, failedPasses: 2, now, staleMs: 0 }).flags.includes('poll-failed'))
  assert.equal(classify({ pr: undefined, threads: undefined, failedPasses: 1, now, staleMs: 0 }).needsYou, false)
})

test('classify: missing PR is unknown until two failed passes, then poll-failed', () => {
  for (const failedPasses of [0, 1]) {
    const r = classify({ pr: undefined, threads: undefined, failedPasses, now, staleMs: 0 })
    assert.equal(r.state, 'unknown'); assert.deepEqual(r.flags, []); assert.equal(r.needsYou, false); assert.equal(r.stale, false)
  }
  const failed = classify({ pr: undefined, threads: undefined, failedPasses: 2, now, staleMs: 0 })
  assert.equal(failed.state, 'poll-failed'); assert.deepEqual(failed.flags, ['poll-failed']); assert.equal(failed.needsYou, true)
  const missing = classify({ pr: undefined, threads: undefined, pollMissing: true, failedPasses: 0, now, staleMs: 0 })
  assert.equal(missing.state, 'poll-failed'); assert.deepEqual(missing.flags, ['poll-not-running']); assert.equal(missing.needsYou, true)
})

test('classify: a PR with a last good reading flags poll-failed after two failed passes, keeping its state; one failure changes nothing', () => {
  const base = classify({ pr: pr(), threads: [], now, staleMs: 0, failedPasses: 0 })
  const one = classify({ pr: pr(), threads: [], now, staleMs: 0, failedPasses: 1 })
  assert.deepEqual(one, base); assert.equal(one.needsYou, false)
  const two = classify({ pr: pr(), threads: [], now, staleMs: 0, failedPasses: 2 })
  assert.equal(two.state, 'waiting-for-reviewer'); assert.deepEqual(two.flags, ['poll-failed']); assert.equal(two.needsYou, true)
  const approvedTwo = classify({ pr: pr({ reviewers: [{ vote: 10, isRequired: true }] }), threads: [], now, staleMs: 0, failedPasses: 5 })
  assert.equal(approvedTwo.state, 'approved'); assert.ok(approvedTwo.flags.includes('poll-failed')); assert.equal(approvedTwo.needsYou, true)
})

test('classify and helpers survive malformed PR data: non-array reviewers, null comments, null threads', () => {
  for (const reviewers of ['x', 7, { vote: -5 }, null, [null, undefined, 3]]) {
    const r = classify({ pr: pr({ reviewers }), threads: [], now, staleMs: 0 })
    assert.equal(r.state, 'waiting-for-reviewer'); assert.ok(!r.flags.includes('rejected'))
  }
  assert.ok(classify({ pr: pr({ reviewers: [null, { vote: -5 }] }), threads: [], now, staleMs: 0 }).flags.includes('rejected'))
  const threads = [null, undefined, 'x', { id: 1, comments: null }, { id: 2, comments: 'x' }, { id: 3, status: 'active', comments: [null, undefined, 5, { id: 1, publishedDate: new Date(10 * H).toISOString() }] }]
  const r = classify({ pr: pr(), threads, now, staleMs: 8 * H })
  assert.equal(r.state, 'comments-pending'); assert.equal(r.last, 10 * H)
  assert.equal(classify({ pr: pr(), threads: { not: 'an array' }, now, staleMs: 0 }).state, 'waiting-for-reviewer')
  assert.equal(lastActivityOf([null, { comments: [null] }, { comments: 'x' }]), undefined)
  assert.equal(lastActivityOf('x'), undefined)
})

test('agoText and buildDigest: ordering, hash stability, 30-row cap', () => {
  assert.equal(agoText(now - 3 * H, now), '3 h ago'); assert.equal(agoText(now - 5 * 60_000, now), '5 min ago'); assert.equal(agoText(undefined, now), 'unknown')
  const rows = [{ prId: '2', state: 'waiting-for-reviewer', flags: [], needsYou: false, stale: false, last: 1 }, { prId: '1', state: 'blocked-on-user', flags: ['question'], needsYou: true, stale: false, last: 2 }]
  const d = buildDigest(rows)
  assert.deepEqual(d.rows.map((r) => r.prId), ['1', '2']); assert.equal(d.needsYou, 1)
  assert.equal(buildDigest([...rows].reverse()).hash, d.hash)
  assert.equal(buildDigest(Array.from({ length: 40 }, (_, i) => ({ prId: String(i), state: 'approved', flags: [], needsYou: false, stale: false }))).rows.length, 30)
})
