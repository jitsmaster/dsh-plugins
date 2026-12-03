import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSparcText } from '../sparc-text.js'

const SCRIPT = fileURLToPath(new URL('../sparc-lean.cjs', import.meta.url))
const FILE_TEXT = '---\ndescription: x\n---\n# Boomerang\nKEEP-ME\n\n## Step 0: Complexity (not in DSH)\nDROP-ME\n\n## Rules\nKEEP-TOO\n'
const commandFile = () => {
  const file = join(mkdtempSync(join(tmpdir(), 'rq-sparc-')), 'sparc.md')
  writeFileSync(file, FILE_TEXT)
  return file
}

test('sparcText: the command file without its frontmatter, DSH-lean by default', () => {
  const text = createSparcText({ config: { sparcCommandPath: commandFile(), sparcLeanScript: SCRIPT } })()
  assert.ok(text.includes('KEEP-ME') && text.includes('KEEP-TOO'))
  assert.ok(!text.includes('DROP-ME'), 'the tagged section is dropped')
  assert.ok(!text.includes('description: x'), 'the frontmatter is stripped')
})

test('sparcText: sparcLean:false keeps the full text (frontmatter still stripped)', () => {
  const text = createSparcText({ config: { sparcCommandPath: commandFile(), sparcLean: false } })()
  assert.ok(text.includes('DROP-ME') && text.includes('KEEP-ME'))
  assert.ok(!text.includes('description: x'))
})

test('sparcText: an unreadable command file gives an empty string', () => {
  assert.equal(createSparcText({ config: { sparcCommandPath: join(tmpdir(), 'no-such-dir', 'sparc.md') } })(), '')
})
