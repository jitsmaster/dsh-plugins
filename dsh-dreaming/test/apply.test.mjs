import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { applyChanges, renderIndex, MAX_INDEX_LINES } from '../apply.js'
import { createStore } from '../store.js'
import { tempDir } from './fakes.mjs'

const RUN = 'dream-20261214-100000'
const evidence = [{ sessionId: 'a', role: 'user', quote: 'always run the tests', extra: 'dropped' }]
const add = (file, content = 'Body', over = {}) => ({ op: 'add', file, title: `T ${file}`, description: `d ${file}`, content, evidence, ...over })
const setup = () => {
  const dir = tempDir()
  return { dir, store: createStore(dir) }
}

test('add writes the file with a trailing newline, a provenance entry and a regenerated index', () => {
  const { dir, store } = setup()
  const r = applyChanges({ store, changes: [add('testing.md', 'Run tests.')], runId: RUN, now: () => 5000 })
  assert.deepEqual(r.applied, [{ op: 'add', file: 'testing.md' }])
  assert.deepEqual(r.skipped, [])
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'Run tests.\n')
  const p = store.readProvenance()['testing.md']
  assert.equal(p.title, 'T testing.md')
  assert.equal(p.updatedAt, 5000)
  assert.equal(p.run, RUN)
  assert.deepEqual(p.evidence, [{ sessionId: 'a', role: 'user', quote: 'always run the tests' }])
  assert.match(store.readIndex(), /\[T testing\.md\]\(testing\.md\): d testing\.md/)
})

test('add of a new file makes no backup; the first index makes none either', () => {
  const { dir, store } = setup()
  applyChanges({ store, changes: [add('a-b.md')], runId: RUN })
  assert.ok(!existsSync(join(dir, 'backups')))
})

test('update backs up the old content before it writes the new one', () => {
  const { dir, store } = setup()
  store.writeTopic('testing.md', 'old\n')
  const r = applyChanges({
    store, changes: [add('testing.md', 'new', { op: 'update' })], existing: [{ file: 'testing.md', content: 'old\n' }], runId: RUN,
  })
  assert.equal(r.applied.length, 1)
  assert.equal(readFileSync(join(dir, 'backups', RUN, 'testing.md.bak'), 'utf8'), 'old\n')
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'new\n')
})

test('a file edited since the proposal is skipped and left untouched', () => {
  const { dir, store } = setup()
  store.writeTopic('testing.md', 'edited by the user\n')
  const r = applyChanges({
    store, changes: [add('testing.md', 'new', { op: 'update' })], existing: [{ file: 'testing.md', content: 'old\n' }], runId: RUN,
  })
  assert.deepEqual(r.applied, [])
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /changed after the proposal/)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'edited by the user\n')
  assert.ok(!existsSync(join(dir, 'backups')))
  assert.ok(!existsSync(join(dir, 'MEMORY.md')), 'nothing applied: the index is not regenerated')
  assert.ok(!existsSync(join(dir, 'provenance.json')))
})

test('an add whose file appeared after the proposal is skipped, never overwritten', () => {
  const { dir, store } = setup()
  store.writeTopic('testing.md', 'appeared\n')
  const r = applyChanges({ store, changes: [add('testing.md')], runId: RUN })
  assert.deepEqual(r.applied, [])
  assert.match(r.skipped[0].reason, /appeared after the proposal/)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'appeared\n')
})

test('update and delete of a file that vanished are skipped', () => {
  const { store } = setup()
  const existing = [{ file: 'gone.md', content: 'x' }]
  const r = applyChanges({ store, changes: [add('gone.md', 'n', { op: 'update' }), { op: 'delete', file: 'gone.md' }], existing, runId: RUN })
  assert.deepEqual(r.applied, [])
  assert.equal(r.skipped.length, 2)
  assert.match(r.skipped[0].reason, /no longer exists/)
})

test('delete backs the file up, removes it, drops its provenance and its index line', () => {
  const { dir, store } = setup()
  applyChanges({ store, changes: [add('keep.md'), add('drop.md')], runId: 'dream-20261214-090000', now: () => 1 })
  const existing = store.listFiles()
  const r = applyChanges({ store, changes: [{ op: 'delete', file: 'drop.md' }], existing, runId: RUN, now: () => 2 })
  assert.deepEqual(r.applied, [{ op: 'delete', file: 'drop.md' }])
  assert.ok(!existsSync(join(dir, 'drop.md')))
  assert.equal(readFileSync(join(dir, 'backups', RUN, 'drop.md.bak'), 'utf8'), 'Body\n')
  assert.equal(store.readProvenance()['drop.md'], undefined)
  assert.ok(store.readProvenance()['keep.md'])
  assert.doesNotMatch(store.readIndex(), /drop\.md/)
  assert.match(store.readIndex(), /keep\.md/)
})

test('the previous MEMORY.md is backed up before it is regenerated', () => {
  const { dir, store } = setup()
  applyChanges({ store, changes: [add('one.md')], runId: 'dream-20261214-090000' })
  const before = store.readIndex()
  applyChanges({ store, changes: [add('two.md')], runId: RUN })
  assert.equal(readFileSync(join(dir, 'backups', RUN, 'MEMORY.md.bak'), 'utf8'), before)
  assert.match(store.readIndex(), /two\.md/)
})

test('an unsafe file name throws and writes nothing outside the store directory', () => {
  const parent = tempDir()
  const dir = join(parent, 'store')
  const store = createStore(dir)
  const before = readdirSync(parent).sort()
  assert.throws(() => applyChanges({ store, changes: [add('../escape.md')], runId: RUN }), /unsafe file name/)
  assert.throws(() => applyChanges({ store, changes: [add('MEMORY.md')], runId: RUN }), /unsafe file name/)
  assert.deepEqual(readdirSync(parent).sort(), before)
  assert.ok(!existsSync(join(dir, 'MEMORY.md')))
})

test('everything an apply writes stays inside the store directory', () => {
  const { dir, store } = setup()
  writeFileSync(join(dir, 'state.json'), '{}')
  applyChanges({ store, changes: [add('x.md')], runId: RUN })
  const names = readdirSync(dir).sort()
  assert.deepEqual(names, ['MEMORY.md', 'provenance.json', 'state.json', 'x.md'])
})

test('renderIndex lists newest first and caps the line count', () => {
  const files = ['a.md', 'b.md', 'c.md'].map((file) => ({ file, content: `# Head ${file}\n` }))
  const prov = { 'a.md': { updatedAt: 1 }, 'b.md': { updatedAt: 3, title: 'Bee', description: 'about [b]\nnewline' }, 'c.md': { updatedAt: 2 } }
  const text = renderIndex(files, prov)
  const lines = text.split('\n').filter((l) => l.startsWith('- '))
  assert.deepEqual(lines, ['- [Bee](b.md): about b newline', '- [Head c.md](c.md)', '- [Head a.md](a.md)'])
  const capped = renderIndex(files, prov, { maxLines: 2 })
  assert.equal(capped.split('\n').filter((l) => l.startsWith('- ')).length, 2)
  assert.match(capped, /1 more topic file\(s\) not listed/)
  assert.ok(MAX_INDEX_LINES > 0)
})

test('renderIndex falls back to the file stem when there is no heading or provenance', () => {
  assert.match(renderIndex([{ file: 'my-topic.md', content: 'no heading' }]), /\[my topic\]\(my-topic\.md\)/)
})
