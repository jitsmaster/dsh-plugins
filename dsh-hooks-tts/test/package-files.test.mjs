import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// package.json "files" is what an installed plugin contains: modules cap.js loads for the lean sparc text must be listed, or the plugin fails to import once installed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('the lean sparc modules are part of the published files', () => {
  for (const f of ['lean-lookup.js', 'sparc-lean.cjs']) {
    assert.ok(fs.existsSync(path.join(root, f)), f + ' exists')
    assert.ok(pkg.files.includes(f), f + ' is listed in package.json files')
  }
})
