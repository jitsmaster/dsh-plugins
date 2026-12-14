import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import * as plugin from '../index.js'

const pkg = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('the plugin has a name, injects commands and exports apply', () => {
  assert.equal(plugin.name, 'dreaming')
  assert.deepEqual(plugin.inject, ['commands'])
  assert.equal(typeof plugin.apply, 'function')
})

test('package.json points at the patch and every listed file exists', () => {
  const p = pkg()
  assert.equal(p.dsh.bundle.patch, './cordis.patch.yml')
  for (const f of ['index.js', 'dream.js', 'gates.js', 'lock.js', 'redact.js', 'gather.js', 'prompt.js', 'propose.js', 'store.js', 'report.js', 'apply.js', 'approval.js', 'inject.js', 'cordis.patch.yml', 'README.md']) {
    assert.ok(p.files.includes(f), `${f} is listed`)
    assert.ok(existsSync(new URL(`../${f}`, import.meta.url)), `${f} exists`)
  }
})

test('every local import of a runtime file is listed in package.json files', () => {
  const p = pkg()
  for (const f of p.files.filter((n) => n.endsWith('.js'))) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    for (const m of src.matchAll(/from '\.\/([\w-]+\.js)'/g)) assert.ok(p.files.includes(m[1]), `${f} imports ${m[1]}`)
    assert.doesNotMatch(src, /from '@deepseek-ai/, `${f} must not import a bare DSH package (no node_modules when linked)`)
  }
})

test('the patch inserts the dreaming plugin', () => {
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(yml, /id: dreaming/)
  assert.match(yml, /name: dsh-dreaming/)
})
