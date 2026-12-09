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

test('scan.ps1 emits the commit the PR was scanned at (sourceCommit) from lastMergeSourceCommit', () => {
  const s = read('scan.ps1')
  assert.match(s, /sourceCommit\s*=/); assert.match(s, /lastMergeSourceCommit\.commitId/)
})
test('complete.ps1 is pinned to the scanned commit: a validated 40-hex -Commit, source-moved without a PATCH, no bypass', () => {
  const s = read('complete.ps1')
  assert.match(s, /\[Parameter\(Mandatory\)\]\[ValidatePattern\('\^\[0-9a-f\]\{40\}\$'\)\]\[string\]\$Commit/)
  assert.match(s, /source-moved/)
  assert.ok(s.indexOf("'source-moved'") < s.indexOf('-Method Patch'), 'the moved-branch check comes before the PATCH')
  assert.match(s, /commitId = \$Commit/); assert.ok(!/commitId = \$pr\.lastMergeSourceCommit/.test(s), 'the PATCH never uses the live commit')
  assert.match(s, /-cne\s+\$Commit/)
})
test('every web call of scan.ps1 and complete.ps1 has a 20 second timeout', () => {
  for (const n of ['scan.ps1', 'complete.ps1']) {
    const calls = read(n).replace(/^\s*#.*$/gm, '').split('\n').filter((l) => /Invoke-(RestMethod|WebRequest)/.test(l))
    assert.ok(calls.length >= 1, n)
    for (const l of calls) assert.match(l, /-TimeoutSec 20\b/, n + ': ' + l.trim())
  }
})
test('complete.ps1 separates a failed PATCH (patch-rejected) from a failed poll after it (poll-failed, still active)', () => {
  const s = read('complete.ps1')
  assert.match(s, /patch-rejected/); assert.match(s, /poll-failed/)
  assert.ok(s.indexOf('patch-rejected') < s.indexOf('poll-failed'))
  assert.match(s, /New-Answer 'active' '' '' 'poll-failed'/)
})
test('dm.ps1 anchors the recipient pattern with \\z so a trailing newline cannot pass', () => {
  const s = read('dm.ps1')
  assert.match(s, /\[A-Za-z\]\{2,24\}\\z'/); assert.ok(!/\[A-Za-z\]\{2,24\}\$'/.test(s))
  assert.match(s, /'\^\[A-Za-z0-9\]\[A-Za-z0-9\._%\+-\]\{0,63\}@/)
})