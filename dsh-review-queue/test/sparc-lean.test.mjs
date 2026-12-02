import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { loadLean, SPARC_INLINED_NOTE } from '../lean-lookup.js'

const require = createRequire(import.meta.url)
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

// Plugins are separate packages and cannot import each other, so each carries copies; the shared script lives in
// ~/.claude/skills/sparc-lean/lean.cjs. All copies must stay identical (dsh-hooks-tts is the source).
test('sparc-lean.cjs and lean-lookup.js are identical in dsh-review-queue and dsh-hooks-tts', () => {
  assert.equal(read('../sparc-lean.cjs'), read('../../dsh-hooks-tts/sparc-lean.cjs'))
  assert.equal(read('../lean-lookup.js'), read('../../dsh-hooks-tts/lean-lookup.js'))
})

test('this copy drops the sections tagged "(not in DSH" and keeps the others', () => {
  const { leanSparc } = require('../sparc-lean.cjs')
  const out = leanSparc('## Role\nROLE-KEEP\n\n## Step 0 (not in DSH)\nSTEP0-DROP\n\n## Runtime: DSH\nRUNTIME-KEEP "(not in DSH)"\n')
  assert.ok(out.includes('ROLE-KEEP') && out.includes('RUNTIME-KEEP') && !out.includes('STEP0-DROP'))
  assert.match(SPARC_INLINED_NOTE, /already included/i)
})

test('loadLean falls back to the bundled copy when no shared script exists', () => {
  assert.equal(loadLean({ home: 'Z:\\no-such-home', env: {} }).source, 'bundled')
})
