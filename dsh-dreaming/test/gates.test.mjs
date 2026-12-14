import test from 'node:test'
import assert from 'node:assert/strict'
import { checkGates } from '../gates.js'

const H = 3_600_000

test('a first dream (no lastDreamAt) only needs enough sessions', () => {
  assert.equal(checkGates({ sessionsSince: 5, now: 1000 }).ok, true)
  const r = checkGates({ sessionsSince: 4, now: 1000 })
  assert.equal(r.ok, false)
  assert.equal(r.gate, 'sessions')
})

test('the time gate comes first and names the hours', () => {
  const r = checkGates({ lastDreamAt: 0, sessionsSince: 50, now: 3 * H })
  assert.equal(r.ok, false)
  assert.equal(r.gate, 'time')
  assert.match(r.reason, /3\.0 h/)
})

test('passes after the minimum hours with enough sessions; thresholds are tunable', () => {
  assert.equal(checkGates({ lastDreamAt: 0, sessionsSince: 5, now: 24 * H }).ok, true)
  assert.equal(checkGates({ lastDreamAt: 0, sessionsSince: 2, now: 2 * H, minHours: 1, minSessions: 2 }).ok, true)
})
