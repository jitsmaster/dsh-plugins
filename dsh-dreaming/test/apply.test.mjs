import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { applyChanges, renderIndex, MAX_INDEX_LINES } from '../apply.js'
import { createStore, sha256 } from '../store.js'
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
  for (const file of ['../escape.md', 'MEMORY.md', 'con.md']) {
    const r = applyChanges({ store, changes: [add(file)], runId: RUN })
    assert.deepEqual(r.applied, [], file)
    assert.match(r.failed.message, /unsafe file name/, file)
  }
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

test('renderIndex strips control characters and caps the title at 120 and the description at 240 characters', () => {
  const prov = { 'a.md': { updatedAt: 1, title: 'Ti\u0000tle\u001b[31m‮' + 'T'.repeat(300), description: 'de\u0007sc​' + 'D'.repeat(500) } }
  const line = renderIndex([{ file: 'a.md', content: '' }], prov).split('\n').find((l) => l.startsWith('- '))
  assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f​‮]/)
  const title = /^- \[(.*)\]\(a\.md\)/.exec(line)[1]
  const description = /\): (.*)$/.exec(line)[1]
  assert.equal(title.length, 120)
  assert.equal(description.length, 240)
  assert.match(title, /^Title 31m/)
  assert.match(description, /^desc/)
})

test('applying records the sha256 of the written index in state.json and keeps the other state', () => {
  const { store } = setup()
  store.writeState({ lastDryRunAt: 7 })
  applyChanges({ store, changes: [add('one.md')], runId: RUN })
  assert.equal(store.readState().indexSha, sha256(store.readIndex()))
  assert.equal(store.readState().lastDryRunAt, 7)
  const first = store.readState().indexSha
  applyChanges({ store, changes: [add('two.md')], runId: 'dream-20261214-110000' })
  assert.notEqual(store.readState().indexSha, first)
  assert.equal(store.readState().indexSha, sha256(store.readIndex()))
})

test('nothing applied leaves the recorded index hash alone', () => {
  const { store } = setup()
  store.writeTopic('testing.md', 'appeared\n')
  applyChanges({ store, changes: [add('testing.md')], runId: RUN })
  assert.equal(store.readState().indexSha, undefined)
})

test('a write that fails midway still records provenance, index and hash for what was applied before it', () => {
  const { dir, store } = setup()
  let writes = 0
  const flaky = { ...store, writeTopic(file, content) { if (++writes === 2) throw new Error('disk full'); return store.writeTopic(file, content) } }
  const r = applyChanges({ store: flaky, changes: [add('one.md'), add('two.md'), add('three.md')], runId: RUN, now: () => 9 })
  assert.deepEqual(r.applied, [{ op: 'add', file: 'one.md' }])
  assert.equal(r.failed.file, 'two.md')
  assert.match(r.failed.message, /disk full/)
  assert.deepEqual(r.notAttempted, ['three.md'])
  assert.ok(existsSync(join(dir, 'one.md')))
  assert.ok(!existsSync(join(dir, 'two.md')))
  assert.ok(!existsSync(join(dir, 'three.md')))
  assert.deepEqual(Object.keys(store.readProvenance()), ['one.md'])
  assert.match(store.readIndex(), /one\.md/)
  assert.doesNotMatch(store.readIndex(), /two\.md/)
  assert.equal(store.readState().indexSha, sha256(store.readIndex()))
})

test('a failing backup stops the batch before that file is touched', () => {
  const { dir, store } = setup()
  store.writeTopic('a-one.md', 'old1\n')
  store.writeTopic('b-two.md', 'old2\n')
  const flaky = { ...store, backup(run, file, content) { if (file === 'b-two.md') throw new Error('no space'); return store.backup(run, file, content) } }
  const existing = store.listFiles()
  const r = applyChanges({ store: flaky, changes: [add('a-one.md', 'new1', { op: 'update' }), add('b-two.md', 'new2', { op: 'update' })], existing, runId: RUN })
  assert.deepEqual(r.applied, [{ op: 'update', file: 'a-one.md' }])
  assert.equal(r.failed.file, 'b-two.md')
  assert.equal(readFileSync(join(dir, 'b-two.md'), 'utf8'), 'old2\n')
  assert.equal(readFileSync(join(dir, 'a-one.md'), 'utf8'), 'new1\n')
})

test('a mixed batch updates provenance and the index only for what was applied', () => {
  const { dir, store } = setup()
  store.writeTopic('edited.md', 'edited by the user\n')
  const r = applyChanges({
    store, changes: [add('fresh.md'), add('edited.md', 'new', { op: 'update' })], existing: [{ file: 'edited.md', content: 'old\n' }], runId: RUN, now: () => 3,
  })
  assert.deepEqual(r.applied, [{ op: 'add', file: 'fresh.md' }])
  assert.equal(r.skipped.length, 1)
  assert.equal(r.failed, undefined)
  assert.deepEqual(Object.keys(store.readProvenance()), ['fresh.md'])
  assert.match(store.readIndex(), /fresh\.md/)
  assert.equal(readFileSync(join(dir, 'edited.md'), 'utf8'), 'edited by the user\n')
  assert.ok(!existsSync(join(dir, 'backups', RUN, 'edited.md.bak')))
})

test('a delete of a file that changed after the proposal is skipped and the file stays', () => {
  const { dir, store } = setup()
  store.writeTopic('testing.md', 'edited by the user\n')
  const r = applyChanges({ store, changes: [{ op: 'delete', file: 'testing.md' }], existing: [{ file: 'testing.md', content: 'old\n' }], runId: RUN })
  assert.deepEqual(r.applied, [])
  assert.match(r.skipped[0].reason, /changed after the proposal/)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'edited by the user\n')
})

test('an update whose file is missing from the proposal snapshot is skipped, not overwritten', () => {
  const { dir, store } = setup()
  store.writeTopic('testing.md', 'on disk\n')
  const r = applyChanges({ store, changes: [add('testing.md', 'new', { op: 'update' })], existing: [], runId: RUN })
  assert.deepEqual(r.applied, [])
  assert.equal(r.skipped.length, 1)
  assert.equal(readFileSync(join(dir, 'testing.md'), 'utf8'), 'on disk\n')
})
