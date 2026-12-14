import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHubStore } from '../hub/hub-store.js'
import { createCommands } from '../hub/commands.js'
import { createInstances, AWAY_MS, GRACE_MS } from '../hub/instances.js'
import { migrateLegacy } from '../hub/migrate.js'
import { fakeClock } from './hub-helpers.mjs'

// A dream card lives and dies with the app that holds the waiting /dream: a gone or restarted owner ends it, no other app is handed it.
const A = 'aaaa1111'
const B = 'bbbb2222'
let n = 0
function make() {
  const clock = fakeClock()
  const store = createHubStore({ now: clock.now, uuid: () => 'd' + ++n, timers: clock })
  const commands = createCommands({ now: clock.now, timers: clock })
  const instances = createInstances({ store, commands, now: clock.now })
  return { clock, store, instances }
}
const reg = (instances, id = A, over = {}) => instances.register({ key: 'k1', id, label: 'DSH :1', ...over })
const addDream = (store, owner) => store.applyOp({ op: 'add', item: { type: 'dream', payload: { summary: 's', reportPath: 'r.md', changes: [] } } }, { owner }).id

test('a dream card of an owner that goes gone ends as session-ended (owner-gone)', () => {
  const { clock, store, instances } = make()
  reg(instances)
  const d = addDream(store, A)
  clock.advance(AWAY_MS + 1000); instances.tick()
  assert.equal(store.get(d).status, 'open', 'away is not gone')
  clock.advance(GRACE_MS); instances.tick()
  assert.equal(instances.get(A).state, 'gone')
  assert.deepEqual(store.get(d).resolution, { kind: 'session-ended', by: 'hub', reason: 'owner-gone' })
})

test('a dream card of a restarted app (same key, new id) is ended and is not re-owned by the new instance', () => {
  const { store, instances } = make()
  reg(instances, A)
  const d = addDream(store, A)
  const done = store.applyOp({ op: 'add', item: { type: 'completed', sessionId: 's1', payload: {} } }, { owner: A }).id
  const r = reg(instances, B)
  assert.equal(r.ok, true)
  assert.deepEqual(store.get(d).resolution, { kind: 'session-ended', by: 'hub', reason: 'restarted' })
  assert.equal(store.get(d).owner, A, 'never handed to the new instance')
  assert.ok(!r.adoptedItems.some((i) => i.id === d))
  assert.equal(r.adopted, 1, 'only the completed item moved')
  assert.equal(store.get(done).owner, B)
})

test('a graceful bye of the owner ends its dream card at once', () => {
  const { store, instances } = make()
  reg(instances)
  const d = addDream(store, A)
  instances.bye(A)
  assert.equal(store.get(d).status, 'resolved')
  assert.equal(store.get(d).resolution.reason, 'owner-gone')
})

test('a gone owner\'s dream card is not adopted by a session another app reports (it has no session and no adopter)', () => {
  const { store, instances } = make()
  reg(instances, A)
  const d = addDream(store, A)
  instances.bye(A)
  reg(instances, B, { key: 'k2', sync: { n: 0, openItems: [], resolvedItems: [], workspaces: [], sessionIds: ['s1'] } })
  assert.equal(store.get(d).status, 'resolved')
  assert.equal(store.get(d).owner, A)
})

test('the legacy import ends an open dream card like a question or a permission (its waiting /dream died with the old process)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dream-migrate-'))
  try {
    const hubDir = join(dir, 'hub')
    mkdirSync(hubDir, { recursive: true })
    const base = { status: 'open', createdAt: 1, payload: {} }
    writeFileSync(join(dir, 'queue.json'), JSON.stringify({ v: 1, seq: 3, items: [{ ...base, id: 'd1', seq: 1, type: 'dream' }, { ...base, id: 'c1', seq: 2, type: 'completed', sessionId: 's' }] }))
    const result = migrateLegacy({ stateDir: dir, hubDir, now: () => 1000 })
    assert.equal(result.ended, 1)
    const items = JSON.parse(readFileSync(join(hubDir, 'queue.json'), 'utf8')).items
    assert.deepEqual(items.map((i) => [i.id, i.status]), [['d1', 'resolved'], ['c1', 'open']])
    assert.equal(items[0].resolution.reason, 'migration')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
