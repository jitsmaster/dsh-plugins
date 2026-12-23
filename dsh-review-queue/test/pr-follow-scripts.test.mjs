import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Static checks of scripts/pr-follow/scan.ps1 (no network, nothing is run): the read-only scan of the PRs the signed-in user must or may review.
const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'pr-follow', 'scan.ps1')
const raw = () => readFileSync(file, 'utf8')
/** The script without comment lines, so a word in a comment never satisfies or breaks a check. */
const code = () => raw().replace(/^\s*#.*$/gm, '')

test('scan.ps1 exists', () => { assert.ok(existsSync(file), file) })

test('scan.ps1 stops on any error and wraps the work in try/catch', () => {
  const s = code()
  assert.match(s, /\$ErrorActionPreference = 'Stop'/)
  assert.match(s, /\btry\s*\{/); assert.match(s, /\bcatch\s*\{/)
})

test('a failure writes one fixed stderr line "pr-follow scan: failed" and exits 1 (no exception text)', () => {
  const s = code()
  const catchBlock = s.slice(s.lastIndexOf('catch'))
  assert.match(catchBlock, /\[Console\]::Error\.WriteLine\('pr-follow scan: failed/)
  assert.match(catchBlock, /exit 1/)
  assert.ok(!/\.Message\b|\.ToString\(\)|Write-Error|\bthrow\b/.test(catchBlock), 'the message of the exception is never printed')
})

test('the PAT is read only from $env:AZURE_DEVOPS_EXT_PAT and is never printed or logged', () => {
  const s = code()
  assert.match(s, /\$env:AZURE_DEVOPS_EXT_PAT/)
  assert.ok(!/\bparam\s*\([^)]*\bPat\b/i.test(s), 'no PAT parameter')
  assert.ok(!/Write-(Host|Output|Verbose|Debug|Warning)/i.test(s))
  assert.ok(!/(Out-File|Set-Content|Add-Content|Tee-Object)/i.test(s), 'nothing is written to a file')
  for (const line of s.split('\n').filter((l) => /AZURE_DEVOPS_EXT_PAT/.test(l))) {
    assert.ok(!/(Write-|Out-|WriteLine|Error\.)/i.test(line), 'the PAT line does not print: ' + line.trim())
  }
  assert.ok(!/WriteLine\([^)]*(PAT|\$h\b|Authorization)/i.test(s), 'stderr never carries the PAT or the auth header')
})

test('every web call has a 20 second timeout', () => {
  const calls = code().split('\n').filter((l) => /Invoke-(RestMethod|WebRequest)/.test(l))
  assert.ok(calls.length >= 1, 'at least one web call')
  for (const l of calls) assert.match(l, /-TimeoutSec 20\b/, l.trim())
})

test('the list call asks for the active PRs the user reviews: reviewerId, status=active, $top=100', () => {
  const s = code()
  assert.match(s, /searchCriteria\.reviewerId=/)
  assert.match(s, /searchCriteria\.status=active/)
  assert.match(s, /`?\$top=100\b/)
  assert.match(s, /_apis\/git\/pullrequests\?/)
  assert.match(s, /Ingeniux/)
})

test('rows are filtered: no drafts, not the user\'s own PRs, and only the votes 0 and -5', () => {
  const s = code()
  assert.match(s, /isDraft/)
  assert.match(s, /createdBy/)
  assert.match(s, /-ne\s+\$me\.id|-eq\s+\$me\.id/, 'the author is compared with the signed-in user')
  assert.match(s, /\b0\b[^\n]*-5|-5[^\n]*\b0\b/, 'the two votes that are kept')
})

test('a row carries id, repo, title, author (name), created, required, myVote, and no source branch (nothing reads it)', () => {
  const s = code()
  for (const f of ['id', 'repo', 'title', 'author', 'created', 'required', 'myVote']) {
    assert.match(s, new RegExp('\\b' + f + '\\s*=', 'i'), f)
  }
  assert.match(s, /name\s*=/)
  assert.doesNotMatch(s, /sourceBranch|sourceRefName/i)
})

test('the signed-in user\'s id is URL-encoded before it goes into the query string', () => {
  const s = code()
  assert.match(s, /reviewerId=\$\(\[uri\]::EscapeDataString\(\[string\]\$me\.id\)\)/)
  assert.doesNotMatch(s, /reviewerId=\$\(\$me\.id\)/)
})

test('the output is ONE JSON array, written last: ConvertTo-Json -InputObject @($rows)', () => {
  const s = code()
  assert.match(s, /ConvertTo-Json -InputObject @\(\$rows\)/)
  assert.equal((s.match(/ConvertTo-Json/g) || []).length, 1)
  assert.ok(!/Format-Table|Out-String/.test(s))
  const tryBody = s.slice(0, s.lastIndexOf('catch'))
  assert.ok(tryBody.lastIndexOf('ConvertTo-Json') > tryBody.lastIndexOf('foreach'), 'the JSON comes after the loop over the PRs')
})

test('scan.ps1 has no Write-Host, no Invoke-Expression and no az CLI call', () => {
  const s = code()
  assert.ok(!/Write-Host/i.test(s)); assert.ok(!/Invoke-Expression|\biex\b/i.test(s)); assert.ok(!/(^|[\s;&|(])az\s/m.test(s))
})

test('scan.ps1 is read-only: only GET calls, nothing that completes, votes, patches or posts', () => {
  const s = code()
  assert.ok(!/-Method\s+(?!Get\b)\w+/i.test(s), 'no -Method other than Get')
  assert.ok(!/\b(PATCH|PUT|POST|DELETE)\b/i.test(raw()), 'no write verb anywhere, comments included')
  assert.ok(!/complet/i.test(raw()), 'nothing that completes a PR is mentioned')
  assert.ok(!/\bvoting\b/i.test(raw()), 'nothing that votes is mentioned')
  assert.ok(!/_apis\/git\/repositories\/[^\n]*\/reviewers/i.test(s), 'no reviewer endpoint (that is the vote route)')
})

test('every web call refuses redirects (-MaximumRedirection 0), so the Authorization header is never sent to another URL', () => {
  const calls = code().split('\n').filter((l) => /Invoke-(RestMethod|WebRequest)/.test(l))
  assert.ok(calls.length >= 1, 'at least one web call')
  for (const l of calls) assert.match(l, /-MaximumRedirection 0\b/, l.trim())
})
