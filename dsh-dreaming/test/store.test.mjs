import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createStore, SAFE_FILE } from '../store.js'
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
