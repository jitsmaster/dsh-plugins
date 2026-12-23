import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Static checks of scripts/pr-follow/votes.ps1 (no network, nothing is run): the read-only vote lookup for the PRs that have a "Review PR <id>" session.
const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'pr-follow', 'votes.ps1')
const raw = () => readFileSync(file, 'utf8')
/** The script without comment lines, so a word in a comment never satisfies or breaks a check. */
const code = () => raw().replace(/^\s*#.*$/gm, '')

test('votes.ps1 exists', () => { assert.ok(existsSync(file), file) })

test('votes.ps1 takes the ids as a string parameter -Ids', () => {
  assert.match(code(), /param\s*\([^)]*\[string\]\s*\$Ids\b/is)
})

test('votes.ps1 stops on any error and wraps the work in try/catch', () => {
  const s = code()
  assert.match(s, /\$ErrorActionPreference = 'Stop'/)
  assert.match(s, /\btry\s*\{/); assert.match(s, /\bcatch\s*\{/)
})

test('a failure writes one fixed stderr line "pr-follow votes: failed" and exits 1 (no exception text)', () => {
  const s = code()
  const catchBlock = s.slice(s.lastIndexOf('catch'))
  assert.match(catchBlock, /\[Console\]::Error\.WriteLine\('pr-follow votes: failed/)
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

test('the ids are validated as integers only (^\\d+$ or an [int] cast) and capped at 30', () => {
  const s = code()
  assert.ok(/\^\\d\+\$/.test(s) || /\[int\]/i.test(s), 'an integer check on every id')
  assert.match(s, /\b30\b/, 'the cap of 30 ids')
  assert.match(s, /-split\s*['"],['"]|\.Split\(\s*['"],['"]/i, 'the ids are comma separated')
})

test('an id is never pasted into a URL before it passed the integer check', () => {
  const s = code()
  const check = Math.min(...[s.search(/\^\\d\+\$/), s.search(/\[int\]/i)].filter((i) => i >= 0))
  const firstCall = s.search(/Invoke-(RestMethod|WebRequest)/)
  assert.ok(Number.isFinite(check) && firstCall >= 0, 'an integer check and a web call exist')
  assert.ok(check < firstCall, 'the check comes before the first web call')
})

test('the PRs are read with the pullrequests API of project Ingeniux', () => {
  const s = code()
  assert.match(s, /_apis\/git\/pullrequests/)
  assert.match(s, /Ingeniux/)
  assert.match(s, /foreach\b/i, 'a loop over the ids')
})

test('ONE list call reads the active PRs the user reviews (status, escaped reviewerId, $top=100); the loop asks per PR only for the ids it did not find there', () => {
  const s = code()
  const lists = s.split('\n').filter((l) => /pullrequests\?/.test(l))
  assert.equal(lists.length, 1, 'exactly one list call')
  assert.match(lists[0], /searchCriteria\.status=active/)
  assert.match(lists[0], /searchCriteria\.reviewerId=\$reviewer\b/)
  assert.match(lists[0], /`\$top=100/)
  assert.match(lists[0], /api-version=7\.1/)
  assert.match(s, /\$reviewer\s*=\s*\[Uri\]::EscapeDataString\(/, 'the user id is escaped before it is put in the URL')
  const loop = s.slice(s.search(/foreach\s*\(\s*\$n\s+in\s+\$list\s*\)/))
  assert.match(loop, /\$votes\.ContainsKey\(/, 'an id found in the list is answered from it')
  assert.ok(loop.search(/\$votes\.ContainsKey\(/) < loop.search(/pullrequests\/\$\(/), 'the per-PR GET comes after the lookup in the list')
  assert.equal(s.split('\n').filter((l) => /pullrequests\/\$\(/.test(l)).length, 1, 'one per-PR GET, in that loop only')
})

test('a time budget of 60 seconds is checked before every per-PR GET and stops the loop (the rows so far are printed); a retry does not outlive it either', () => {
  const s = code()
  assert.match(s, /\$deadline\s*=\s*\[DateTime\]::UtcNow\.AddSeconds\(60\)/)
  const loop = s.slice(s.search(/foreach\s*\(\s*\$n\s+in\s+\$list\s*\)/))
  const check = loop.search(/\[DateTime\]::UtcNow\s+-ge\s+\$deadline\)\s*\{\s*break\s*\}/)
  assert.ok(check >= 0, 'a break once the deadline has passed')
  assert.ok(check < loop.search(/pullrequests\/\$\(/), 'checked before the per-PR GET')
  assert.match(s, /\$try -ge 3 -or -not \$transient -or \[DateTime\]::UtcNow -ge \$deadline/, 'no retry after the deadline')
})

test('the signed-in user is learned from connectionData and compared with the reviewer id', () => {
  const s = code()
  assert.match(s, /connectionData/)
  assert.match(s, /\breviewers\b/)
  assert.match(s, /\.id\s+-eq\s+\$me\.id|\$me\.id\s+-eq\s+\S*\.id|-eq\s+\$me\.id/, 'the reviewer id is compared with the id of the signed-in user')
})

test('a row carries id and myVote', () => {
  const s = code()
  for (const f of ['id', 'myVote']) assert.match(s, new RegExp('\\b' + f + '\\s*=', 'i'), f)
})

test('the output is ONE JSON array, written last: ConvertTo-Json -InputObject @($rows)', () => {
  const s = code()
  assert.match(s, /ConvertTo-Json -InputObject @\(\$rows\)/)
  assert.equal((s.match(/ConvertTo-Json/g) || []).length, 1)
  assert.ok(!/Format-Table|Out-String/.test(s))
  const tryBody = s.slice(0, s.lastIndexOf('catch'))
  assert.ok(tryBody.lastIndexOf('ConvertTo-Json') > tryBody.lastIndexOf('foreach'), 'the JSON comes after the loop over the ids')
})

test('votes.ps1 has no Write-Host, no Invoke-Expression and no az CLI call', () => {
  const s = code()
  assert.ok(!/Write-Host/i.test(s)); assert.ok(!/Invoke-Expression|\biex\b/i.test(s)); assert.ok(!/(^|[\s;&|(])az\s/m.test(s))
})

test('votes.ps1 is read-only: only GET calls, nothing that completes, votes, patches or posts', () => {
  const s = code()
  assert.ok(!/-Method\s+(?!Get\b)\w+/i.test(s), 'no -Method other than Get')
  assert.ok(!/\b(PATCH|PUT|POST|DELETE)\b/i.test(raw()), 'no write verb anywhere, comments included')
  assert.ok(!/autoComplet|completionOptions|\bmerge\b/i.test(raw()), 'nothing that completes or merges a PR is mentioned')
  assert.ok(!/_apis\/git\/repositories\/[^\n]*\/reviewers/i.test(s), 'no reviewer endpoint (that is the vote route)')
})

test('every web call refuses redirects (-MaximumRedirection 0), so the Authorization header is never sent to another URL', () => {
  const calls = code().split('\n').filter((l) => /Invoke-(RestMethod|WebRequest)/.test(l))
  assert.ok(calls.length >= 1, 'at least one web call')
  for (const l of calls) assert.match(l, /-MaximumRedirection 0\b/, l.trim())
})
