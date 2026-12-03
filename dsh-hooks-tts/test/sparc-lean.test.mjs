import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { leanBody, leanCandidates, loadLean, SPARC_INLINED_NOTE } from '../lean-lookup.js'

const require = createRequire(import.meta.url)
const { leanSparc } = require('../sparc-lean.cjs')
const SCRIPT = fileURLToPath(new URL('../sparc-lean.cjs', import.meta.url))

const SAMPLE = [
  '# Boomerang Commander',
  'intro text',
  '',
  '## Role',
  'ROLE-KEEP',
  '',
  '## Runtime: DSH (DeepSeek Harness)',
  'RUNTIME-KEEP: skip every clause tagged "(not in DSH)" below.',
  '',
  '---',
  '',
  '## Step 0: Complexity Assessment (not in DSH)',
  'STEP0-DROP',
  '',
  '## Multi-Phase Mode',
  '### Handoff Document',
  'HANDOFF-KEEP',
  '```markdown',
  '## Previous Work (summary only)',
  'a fenced "(not in DSH)" line stays',
  '```',
  '### Phase 3→4 Gate: Pre-Review Handoff (conditional) (not in DSH: go straight to Phase 4)',
  'GATE-DROP',
  '### Phase 4: Reviews',
  'REVIEWS-KEEP',
  '',
  '## Mid-Session Token Budget Check (not in DSH)',
  'BUDGET-DROP',
  '### Hard Session Token Cap',
  'CAP-DROP',
  '### Emergency Mid-Execution Handoff',
  '```markdown',
  '## Partial Work',
  'EMERGENCY-DROP',
  '```',
  '',
  '## Orchestration Rules',
  '1. RULE-ONE-KEEP',
  '3. **Complexity check first (not in DSH)**: RULE-THREE-DROP',
  '- ✅ (Not in DSH) CHECKLIST-DROP',
  '- ✅ CHECKLIST-KEEP',
].join('\n')

test('leanSparc drops sections and lines tagged "(not in DSH", keeps the rest', () => {
  const out = leanSparc(SAMPLE)
  for (const keep of ['ROLE-KEEP', 'HANDOFF-KEEP', 'REVIEWS-KEEP', 'RULE-ONE-KEEP', 'CHECKLIST-KEEP', '## Orchestration Rules']) assert.ok(out.includes(keep), `keeps ${keep}`)
  for (const drop of ['STEP0-DROP', 'GATE-DROP', 'BUDGET-DROP', 'CAP-DROP', 'EMERGENCY-DROP', 'RULE-THREE-DROP', 'CHECKLIST-DROP', 'Partial Work']) assert.ok(!out.includes(drop), `drops ${drop}`)
})

test('leanSparc keeps the Runtime section whole, even its tagged line, and fenced lines of kept sections', () => {
  const out = leanSparc(SAMPLE)
  assert.ok(out.includes('RUNTIME-KEEP: skip every clause tagged "(not in DSH)" below.'))
  assert.ok(out.includes('a fenced "(not in DSH)" line stays'))
  assert.ok(out.includes('## Previous Work (summary only)'), 'a heading-looking line inside a fence is not a heading')
})

test('leanSparc normalises CRLF, collapses blank runs and tolerates empty or non-string input', () => {
  const out = leanSparc(SAMPLE.replace(/\n/g, '\r\n'))
  assert.ok(!out.includes('\r'))
  assert.ok(!/\n{3,}/.test(out))
  assert.ok(out.includes('ROLE-KEEP') && !out.includes('STEP0-DROP'))
  assert.equal(leanSparc(''), '')
  assert.equal(leanSparc(undefined), '')
  assert.equal(leanSparc(42), '')
})

test('a dropped section ends at the next heading of its own or a higher level', () => {
  const out = leanSparc('## A (not in DSH)\nA-DROP\n### child\nCHILD-DROP\n## B\nB-KEEP\n')
  assert.ok(!out.includes('A-DROP') && !out.includes('CHILD-DROP'))
  assert.ok(out.includes('B-KEEP'))
})

test('the inlined note tells the model not to load the skill again', () => {
  assert.match(SPARC_INLINED_NOTE, /already included/i)
  assert.match(SPARC_INLINED_NOTE, /do not load/i)
})

test('the real modes:sparc command shrinks and keeps what a DSH session needs (skipped without the file)', (t) => {
  const file = join(homedir(), '.claude', 'commands', 'modes', 'sparc.md')
  if (!existsSync(file)) return t.skip('no sparc.md on this machine')
  const full = readFileSync(file, 'utf8')
  const out = leanSparc(full)
  assert.ok(out.length < full.length * 0.9, `lean ${out.length} vs full ${full.length}`)
  for (const keep of ['Runtime: DSH', 'Resuming from a Handoff', 'Delegation Mechanism', 'Forward Mode', 'Secrets Handling', 'Single-Session Workflow']) assert.ok(out.includes(keep), `keeps ${keep}`)
  // The kept Runtime section names these sections in prose, so check headings, not text.
  for (const drop of ['Step 0: Complexity Assessment', 'Mid-Session Token Budget Check', 'Hard Session Token Cap', 'Emergency Mid-Execution Handoff']) assert.ok(!new RegExp(`^#{1,6} ${drop}`, 'm').test(out), `drops the ${drop} heading`)
})

// ---- lookup: no hardcoded path ----

const HOME = resolve(tmpdir(), 'fake-home')
const rel = (...p) => join(HOME, ...p)

test('leanCandidates: explicit, env script, CLAUDE_CONFIG_DIR, ~/.claude, ~/.agents, in that order, absolute and de-duplicated', () => {
  const cfg = resolve(tmpdir(), 'cfg')
  const list = leanCandidates({ home: HOME, explicit: resolve(tmpdir(), 'x', 'e.cjs'), env: { SPARC_LEAN_SCRIPT: resolve(tmpdir(), 'x', 's.cjs'), CLAUDE_CONFIG_DIR: cfg } })
  assert.deepEqual(list, [
    resolve(tmpdir(), 'x', 'e.cjs'),
    resolve(tmpdir(), 'x', 's.cjs'),
    join(cfg, 'skills', 'sparc-lean', 'lean.cjs'),
    rel('.claude', 'skills', 'sparc-lean', 'lean.cjs'),
    rel('.agents', 'skills', 'sparc-lean', 'lean.cjs'),
  ])
  // Duplicates collapse (CLAUDE_CONFIG_DIR pointing at ~/.claude) and relative paths are ignored.
  const dup = leanCandidates({ home: HOME, explicit: 'relative/path.cjs', env: { SPARC_LEAN_SCRIPT: 'also/relative.cjs', CLAUDE_CONFIG_DIR: rel('.claude') } })
  assert.deepEqual(dup, [rel('.claude', 'skills', 'sparc-lean', 'lean.cjs'), rel('.agents', 'skills', 'sparc-lean', 'lean.cjs')])
})

function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'lean-home-'))
  const put = (sub, body) => { const file = join(home, sub, 'skills', 'sparc-lean', 'lean.cjs'); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, body); return file }
  return { home, put }
}

test('loadLean: no shared script anywhere falls back to the bundled copy', () => {
  const { home } = fakeHome()
  const r = loadLean({ home, env: {} })
  assert.equal(r.source, 'bundled')
  assert.equal(typeof r.leanSparc, 'function')
  assert.equal(r.leanSparc('## A (not in DSH)\nX\n## B\nY'), '## B\nY')
})

test('loadLean: the shared script in ~/.claude/skills wins over the bundled one and over ~/.agents', () => {
  const { home, put } = fakeHome()
  put('.agents', 'module.exports = { leanSparc: () => "from-agents" }')
  const claude = put('.claude', 'module.exports = { leanSparc: () => "from-claude" }')
  const r = loadLean({ home, env: {} })
  assert.equal(r.source, claude)
  assert.equal(r.leanSparc('x'), 'from-claude')
})

test('loadLean: explicit config beats the env var, which beats the default folders', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => "default" }')
  const dir = mkdtempSync(join(tmpdir(), 'lean-x-'))
  const env1 = join(dir, 'env.cjs'); writeFileSync(env1, 'module.exports = { leanSparc: () => "env" }')
  const exp = join(dir, 'exp.cjs'); writeFileSync(exp, 'module.exports = { leanSparc: () => "explicit" }')
  assert.equal(loadLean({ home, env: { SPARC_LEAN_SCRIPT: env1 } }).leanSparc(''), 'env')
  assert.equal(loadLean({ home, env: { SPARC_LEAN_SCRIPT: env1 }, explicit: exp }).leanSparc(''), 'explicit')
})

test('loadLean: a script that throws, lacks leanSparc or is missing is skipped with a log line, never fatal', () => {
  const { home, put } = fakeHome()
  put('.claude', 'throw new Error("boom")')
  put('.agents', 'module.exports = { other: 1 }')
  const logs = []
  const r = loadLean({ home, env: { SPARC_LEAN_SCRIPT: join(home, 'missing.cjs') }, log: (l) => logs.push(l) })
  assert.equal(r.source, 'bundled')
  assert.equal(logs.length, 2)
  assert.match(logs[0], /failed to load/)
  assert.match(logs[1], /does not export leanSparc/)
})

test('loadLean: an edited shared script applies on the next call without a restart', () => {
  const { home, put } = fakeHome()
  const file = put('.claude', 'module.exports = { leanSparc: () => "v1" }')
  assert.equal(loadLean({ home, env: {} }).leanSparc(''), 'v1')
  writeFileSync(file, 'module.exports = { leanSparc: () => "v2" }')
  assert.equal(loadLean({ home, env: {} }).leanSparc(''), 'v2')
})

test('loadLean: a shared script with a lower VERSION than the bundled one is stale and skipped with a log line', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => "stale", VERSION: 0 }')
  const logs = []
  const r = loadLean({ home, env: {}, log: (l) => logs.push(l) })
  assert.equal(r.source, 'bundled')
  assert.equal(logs.length, 1)
  assert.match(logs[0], /older than the bundled/)
})

test('loadLean: a shared script with an equal or higher VERSION, or none (a custom override), still wins', () => {
  const bundled = require('../sparc-lean.cjs').VERSION
  const same = fakeHome(); const sameFile = same.put('.claude', `module.exports = { leanSparc: () => "same", VERSION: ${bundled} }`)
  assert.equal(loadLean({ home: same.home, env: {} }).source, sameFile)
  const newer = fakeHome(); newer.put('.claude', `module.exports = { leanSparc: () => "newer", VERSION: ${bundled + 1} }`)
  assert.equal(loadLean({ home: newer.home, env: {} }).leanSparc(''), 'newer')
  const custom = fakeHome(); custom.put('.claude', 'module.exports = { leanSparc: () => "custom" }')
  assert.equal(loadLean({ home: custom.home, env: {} }).leanSparc(''), 'custom')
})

test('leanCandidates ignores UNC paths and anything that is not a .cjs file name', () => {
  const list = leanCandidates({ home: HOME, explicit: '\\\\host\\share\\lean.cjs', env: { SPARC_LEAN_SCRIPT: resolve(tmpdir(), 'x', 'lean.json'), CLAUDE_CONFIG_DIR: '' } })
  assert.deepEqual(list, [rel('.claude', 'skills', 'sparc-lean', 'lean.cjs'), rel('.agents', 'skills', 'sparc-lean', 'lean.cjs')])
  assert.deepEqual(leanCandidates({ home: HOME, explicit: '//host/share/lean.cjs', env: {} }), [rel('.claude', 'skills', 'sparc-lean', 'lean.cjs'), rel('.agents', 'skills', 'sparc-lean', 'lean.cjs')])
})

test('loadLean: a directory named like the script is skipped, not loaded through its index.js', () => {
  const { home } = fakeHome()
  const dir = join(home, '.claude', 'skills', 'sparc-lean', 'lean.cjs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.js'), 'module.exports = { leanSparc: () => "from-dir-index" }')
  const r = loadLean({ home, env: {} })
  assert.equal(r.source, 'bundled')
})

test('loadLean: a script that returns a non-string yields an empty string so callers fall back to the full text', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => ({ not: "a string" }) }')
  assert.equal(loadLean({ home, env: {} }).leanSparc('x'), '')
})

test('loadLean: a shared script runs in a child process, not in the host (no global leak, no host env)', () => {
  const { home, put } = fakeHome()
  put('.claude', 'globalThis.__leanHostMarker = 1; module.exports = { leanSparc: () => String(process.env.DSH_LEAN_TEST_SECRET) }')
  process.env.DSH_LEAN_TEST_SECRET = 'host-secret'
  try {
    const r = loadLean({ home, env: {} })
    assert.notEqual(r.source, 'bundled')
    assert.equal(r.leanSparc('x'), 'undefined', 'the child does not inherit the host environment')
    assert.equal(globalThis.__leanHostMarker, undefined, 'the script never ran inside the host process')
  } finally { delete process.env.DSH_LEAN_TEST_SECRET }
})

test('loadLean: a script that hangs at load is skipped after the timeout, one that hangs on a call falls back to the bundled text', () => {
  const a = fakeHome()
  a.put('.claude', 'while (true) {}')
  const logs = []
  assert.equal(loadLean({ home: a.home, env: {}, timeoutMs: 400, log: (l) => logs.push(l) }).source, 'bundled')
  assert.match(logs[0], /timed out/)
  const b = fakeHome()
  b.put('.claude', 'module.exports = { leanSparc: () => { while (true) {} } }')
  const logs2 = []
  const r = loadLean({ home: b.home, env: {}, timeoutMs: 400, log: (l) => logs2.push(l) })
  assert.equal(r.leanSparc('## A (not in DSH)\nX\n## B\nY'), '## B\nY')
  assert.match(logs2[0], /timed out/)
})

test('loadLean: console output from the script does not corrupt the result', () => {
  const { home, put } = fakeHome()
  put('.claude', 'console.log("noise"); module.exports = { leanSparc: (t) => { console.log("more noise"); return t + "!" } }')
  assert.equal(loadLean({ home, env: {} }).leanSparc('ok'), 'ok!')
})

test('loadLean: hanging candidates share one probe budget and the search stops at the first timeout', () => {
  const { home, put } = fakeHome()
  put('.claude', 'while (true) {}')
  put('.agents', 'while (true) {}')
  const logs = []
  const t0 = Date.now()
  const r = loadLean({ home, env: {}, timeoutMs: 600, log: (l) => logs.push(l) })
  const elapsed = Date.now() - t0
  assert.equal(r.source, 'bundled')
  assert.equal(logs.filter((l) => /timed out/.test(l)).length, 1, 'only the first hang is waited for')
  assert.ok(elapsed < 1100, `two 600 ms hangs took ${elapsed} ms`)
})

test('leanBody: lean text through the lookup, the full text with sparcLean:false, the input back on empty or failing input', () => {
  const body = '## A (not in DSH)\nX\n## B\nY'
  assert.equal(leanBody(body, { config: { sparcLeanScript: SCRIPT } }), '## B\nY')
  assert.equal(leanBody(body, { config: { sparcLeanScript: SCRIPT, sparcLean: false } }), body)
  assert.equal(leanBody('', { config: {} }), '')
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => ({}) }')
  assert.equal(leanBody(body, { config: {}, home, env: {} }), body, 'a non-string result falls back to the input')
})

test('loadLean: a shared script runs under the Node permission model (no file writes)', () => {
  const { home, put } = fakeHome()
  put('.claude', 'let w; try { require("fs").writeFileSync(__filename + ".x", "1"); w = "WROTE" } catch (e) { w = e.code }; module.exports = { leanSparc: () => w }')
  const r = loadLean({ home, env: {} })
  assert.notEqual(r.source, 'bundled')
  assert.equal(r.leanSparc('x'), 'ERR_ACCESS_DENIED')
})

test('loadLean: a script that keeps a timer open still returns its result at once (the runner exits)', () => {
  const { home, put } = fakeHome()
  put('.claude', 'setInterval(() => {}, 1000); module.exports = { leanSparc: () => "done" }')
  const t0 = Date.now()
  const r = loadLean({ home, env: {}, timeoutMs: 3000 })
  assert.equal(r.leanSparc('x'), 'done')
  assert.ok(Date.now() - t0 < 2500, 'no wait for the timeout')
})

test('loadLean: a child that writes a non-string text straight to stdout falls back to the bundled script', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => { require("fs").writeSync(1, JSON.stringify({ text: { a: 1 } })); process.exit(0) } }')
  const logs = []
  const r = loadLean({ home, env: {}, log: (l) => logs.push(l) })
  assert.equal(r.leanSparc('## A (not in DSH)\nX\n## B\nY'), '## B\nY')
  assert.ok(logs.some((l) => /failed on a call/.test(l)))
})

test('loadLean: a script that hung or failed is remembered until the file changes, so the host is not blocked again', () => {
  const { home, put } = fakeHome()
  const file = put('.claude', 'while (true) {}')
  const first = []
  loadLean({ home, env: {}, timeoutMs: 500, log: (l) => first.push(l) })
  assert.match(first[0], /timed out/)
  const t0 = Date.now()
  const logs = []
  const r = loadLean({ home, env: {}, timeoutMs: 500, log: (l) => logs.push(l) })
  assert.equal(r.source, 'bundled')
  assert.ok(Date.now() - t0 < 300, 'no second wait')
  assert.match(logs[0], /failed before/)
  writeFileSync(file, 'module.exports = { leanSparc: () => "fixed" }') // a changed file gets a fresh try
  assert.equal(loadLean({ home, env: {} }).leanSparc(''), 'fixed')
})

test('loadLean: a run-phase hang is remembered too', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => { while (true) {} } }')
  const r = loadLean({ home, env: {}, timeoutMs: 500 })
  assert.equal(r.leanSparc('## A (not in DSH)\nX\n## B\nY'), '## B\nY')
  const t0 = Date.now()
  const again = loadLean({ home, env: {}, timeoutMs: 500 })
  assert.equal(again.source, 'bundled')
  assert.ok(Date.now() - t0 < 300)
})

test('loadLean under Electron ignores relative PATH entries', (t) => {
  const dir = dirname(process.execPath)
  const rel = relative(process.cwd(), dir)
  if (isAbsolute(rel)) return t.skip('no relative path to the node folder (other drive)')
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => "shared" }')
  assert.equal(loadLean({ home, env: { PATH: rel, Path: rel }, versions: { electron: '30' } }).source, 'bundled')
})

test('loadLean: a script reached through a junction or symlink still runs (the real path goes to the permission model)', () => {
  const real = mkdtempSync(join(tmpdir(), 'lean-real-'))
  writeFileSync(join(real, 'lean.cjs'), 'module.exports = { leanSparc: () => "via-link" }')
  const link = join(mkdtempSync(join(tmpdir(), 'lean-link-')), 'dir')
  symlinkSync(real, link, 'junction')
  const r = loadLean({ home: fakeHome().home, env: {}, explicit: join(link, 'lean.cjs') })
  assert.notEqual(r.source, 'bundled')
  assert.equal(r.leanSparc('x'), 'via-link')
})

test('loadLean: a child that exits non-zero logs the first line of its stderr', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => "x" }')
  const logs = []
  // An unreadable-by-the-child script path is simulated by a script that kills the child before it can answer.
  const bad = fakeHome()
  bad.put('.claude', 'process.stderr.write("BOOM-STDERR\\nsecond line\\n"); process.exit(3)')
  loadLean({ home: bad.home, env: {}, log: (l) => logs.push(l) })
  assert.ok(logs.some((l) => /BOOM-STDERR/.test(l) && !/second line/.test(l)), logs.join(' | '))
})

test('loadLean: a successful probe is cached by path, mtime and size, so an unchanged script is not probed again', () => {
  const { home, put } = fakeHome()
  const file = put('.claude', 'module.exports = { leanSparc: () => "aaaa" }')
  utimesSync(file, 1_700_000_000, 1_700_000_000) // a whole-second mtime survives a rewrite exactly
  assert.equal(loadLean({ home, env: {} }).source, file)
  // Same size and mtime, but no leanSparc any more: only a cached probe can still accept it.
  writeFileSync(file, 'module.exports = { other: () => "bbbbbbbb" }'.padEnd(statSync(file).size, ' ').slice(0, statSync(file).size))
  utimesSync(file, 1_700_000_000, 1_700_000_000)
  assert.equal(statSync(file).size, 'module.exports = { leanSparc: () => "aaaa" }'.length)
  assert.equal(loadLean({ home, env: {} }).source, file, 'the cached probe was used')
  writeFileSync(file, 'module.exports = { other: 1 } // changed size') // a changed file is probed afresh
  assert.equal(loadLean({ home, env: {} }).source, 'bundled')
})

test('no hardcoded user path in the lookup or the bundled script', () => {
  for (const f of ['../lean-lookup.js', '../sparc-lean.cjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(src, /[A-Za-z]:[\\/]|awang|\/Users\/|\/home\//, `${f} has no drive letter or user name`)
  }
})

// ---- CLI ----

test('CLI: prints the lean text for a file and for stdin, with --stats on stderr; usage error without an argument', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-cli-'))
  const file = join(dir, 'in.md')
  writeFileSync(file, '## A (not in DSH)\nA-DROP\n## B\nB-KEEP\n')
  const a = spawnSync(process.execPath, [SCRIPT, file, '--stats'], { encoding: 'utf8' })
  assert.equal(a.status, 0)
  assert.equal(a.stdout, '## B\nB-KEEP')
  assert.match(a.stderr, /full \d+ chars, lean \d+ chars, saved [\d.]+%/)
  const b = spawnSync(process.execPath, [SCRIPT, '-'], { encoding: 'utf8', input: '## A (not in DSH)\nX\n## B\nY' })
  assert.equal(b.stdout, '## B\nY')
  assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2)
  assert.equal(spawnSync(process.execPath, [SCRIPT, join(dir, 'nope.md')], { encoding: 'utf8' }).status, 1)
})

test('loadLean: under Electron the child runs on a node found on PATH; with none, the shared script is skipped (no spawn of the host exe)', () => {
  const { home, put } = fakeHome()
  put('.claude', 'module.exports = { leanSparc: () => "shared" }')
  const logs = []
  const none = loadLean({ home, env: { PATH: '', Path: '' }, versions: { electron: '30' }, log: (l) => logs.push(l) })
  assert.equal(none.source, 'bundled')
  assert.match(logs[0], /no plain node/i)
  const found = loadLean({ home, env: { PATH: dirname(process.execPath), Path: dirname(process.execPath) }, versions: { electron: '30' } })
  assert.notEqual(found.source, 'bundled')
  assert.equal(found.leanSparc('x'), 'shared')
})

test('loadLean: a candidate byte-identical to the bundled script runs in-process (no child, works with no node on PATH under Electron)', () => {
  const { home, put } = fakeHome()
  const copy = put('.claude', readFileSync(SCRIPT, 'utf8'))
  const logs = []
  const r = loadLean({ home, env: { PATH: '', Path: '' }, versions: { electron: '30' }, log: (l) => logs.push(l) })
  assert.equal(r.source, copy)
  assert.equal(r.leanSparc('## A (not in DSH)\nX\n## B\nY'), '## B\nY')
  assert.equal(logs.length, 0)
})

test('loadLean: a differing shared script is not treated as the bundled one', () => {
  const { home, put } = fakeHome()
  put('.claude', readFileSync(SCRIPT, 'utf8') + '\n// edited\nmodule.exports.leanSparc = () => "edited"\n')
  assert.equal(loadLean({ home, env: {} }).leanSparc('x'), 'edited')
})

