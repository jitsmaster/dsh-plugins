import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createStore, SAFE_FILE, sha256 } from '../store.js'
import { tempDir } from './fakes.mjs'

test('listFiles returns only safe topic files, never MEMORY.md; a missing dir is empty', () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'MEMORY.md'), 'index')
  writeFileSync(join(dir, 'a-topic.md'), 'A')
  writeFileSync(join(dir, 'Bad Name.md'), 'x')
  writeFileSync(join(dir, 'state.json'), '{}')
  const s = createStore(dir)
  assert.deepEqual(s.listFiles(), [{ file: 'a-topic.md', content: 'A' }])
  assert.equal(s.readIndex(), 'index')
  assert.deepEqual(createStore(join(dir, 'nope')).listFiles(), [])
  assert.equal(createStore(join(dir, 'nope')).readIndex(), '')
})

test('state merges patches and survives a corrupt file', () => {
  const dir = tempDir()
  const s = createStore(dir)
  assert.deepEqual(s.readState(), {})
  s.writeState({ a: 1 })
  s.writeState({ b: 2 })
  assert.deepEqual(s.readState(), { a: 1, b: 2 })
  writeFileSync(join(dir, 'state.json'), '{corrupt')
  assert.deepEqual(s.readState(), {})
  writeFileSync(join(dir, 'state.json'), '[1]')
  assert.deepEqual(s.readState(), {})
})

test('reports and runs go into their folders; unsafe names throw and nothing is written outside', () => {
  const dir = tempDir()
  const s = createStore(dir)
  const p = s.writeReport('dream-1.md', '# r')
  assert.equal(p, join(dir, 'reports', 'dream-1.md'))
  assert.equal(readFileSync(p, 'utf8'), '# r')
  s.writeRun('dream-1.json', { ok: true })
  assert.ok(existsSync(join(dir, 'runs', 'dream-1.json')))
  for (const bad of ['../x.md', 'a/b.md', '.hidden.md', 'x.exe', '']) assert.throws(() => s.writeReport(bad, 'x'), /unsafe file name/)
  mkdirSync(join(dir, 'reports'), { recursive: true })
})

test('SAFE_FILE accepts kebab-case .md only', () => {
  assert.ok(SAFE_FILE.test('user-preferences.md'))
  assert.ok(SAFE_FILE.test('a1.md'))
  assert.ok(!SAFE_FILE.test('Upper.md'))
  assert.ok(!SAFE_FILE.test('double--dash.md'))
  assert.ok(!SAFE_FILE.test('../a.md'))
})

test('SAFE_FILE rejects Windows reserved device names, in any case, but not names that merely start with one', () => {
  for (const base of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'CON', 'Nul']) assert.ok(!SAFE_FILE.test(`${base}.md`), base)
  for (const ok of ['con-notes.md', 'console.md', 'com10.md', 'aux2.md', 'lpt.md']) assert.ok(SAFE_FILE.test(ok), ok)
})

test('every topic accessor validates the name before touching the filesystem', () => {
  const parent = tempDir()
  const dir = join(parent, 'store')
  const s = createStore(dir)
  for (const bad of ['con.md', '../escape.md', 'MEMORY.md', 'nul.md']) {
    assert.throws(() => s.readTopic(bad), /unsafe file name/, bad)
    assert.throws(() => s.writeTopic(bad, 'x'), /unsafe file name/, bad)
    assert.throws(() => s.deleteTopic(bad), /unsafe file name/, bad)
  }
  assert.ok(!existsSync(dir), 'no directory was created by a rejected name')
})

test('sha256 is the hex digest of the text', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

test('SAFE_RUN-style run ids with a millisecond suffix are accepted by backup', () => {
  const s = createStore(tempDir())
  assert.doesNotThrow(() => s.backup('dream-20261214-090807-123', 'a-topic.md', 'x'))
  assert.throws(() => s.backup('dream-../x', 'a-topic.md', 'x'), /unsafe run id/)
})
