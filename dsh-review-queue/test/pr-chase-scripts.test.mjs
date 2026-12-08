import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'pr-chase')
const read = (n) => readFileSync(join(dir, n), 'utf8')

test('the three scripts exist', () => { for (const n of ['scan.ps1', 'complete.ps1', 'dm.ps1']) assert.ok(existsSync(join(dir, n)), n) })
test('complete.ps1 has no bypass', () => { const s = read('complete.ps1'); assert.ok(!/bypass/i.test(s.replace(/#.*$/gm, ''))) ; assert.match(s, /\[int\]\$PrId/) })
test('no script prints or logs a secret', () => {
  for (const n of ['scan.ps1', 'complete.ps1', 'dm.ps1']) {
    const s = read(n)
    assert.ok(!/Write-(Host|Output)[^\n]*(PAT|JWT|SECRET)/i.test(s), n)
    assert.ok(!/\$\(?\$?env:AZURE_DEVOPS_EXT_PAT[^\n]*(Write-|Out-)/i.test(s), n)
  }
})
test('scan.ps1 outputs JSON only and reads the PAT from the environment', () => {
  const s = read('scan.ps1')
  assert.match(s, /AZURE_DEVOPS_EXT_PAT/); assert.match(s, /ConvertTo-Json/); assert.ok(!/Format-Table/.test(s))
  for (const f of ['reviewers', 'activeThreads', 'blockingFailing', 'autoComplete', 'isDraft', 'sourceBranch', 'repoId']) assert.match(s, new RegExp(f))
})
test('dm.ps1 resolves the DM by email and takes the text from stdin', () => {
  const s = read('dm.ps1')
  assert.match(s, /conversations/); assert.match(s, /OpenStandardInput/); assert.match(s, /param\(\[Parameter\(Mandatory = \$true\)\]\[string\]\$EnvFile/)
})
