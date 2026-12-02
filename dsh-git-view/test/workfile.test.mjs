import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, realpathSync, linkSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_BLOB_BYTES, withGitSignal } from '../git.js'
import { readWorkFile, saveWorkFile, createSaveLimiter, readTextSides, MAX_EDIT_BYTES } from '../workfile.js'

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
let tmp, repo
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gv-work-')))
  repo = join(tmp, 'r'); mkdirSync(repo)
  sh(repo, 'init', '-q', '-b', 'main'); sh(repo, 'config', 'user.email', 't@e.com'); sh(repo, 'config', 'user.name', 'T'); sh(repo, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(repo, 'crlf.txt'), 'a\r\nb\r\n')
  writeFileSync(join(repo, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi\n')]))
  writeFileSync(join(repo, 'bin.dat'), Buffer.from([1, 0, 2]))
  writeFileSync(join(repo, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))
  mkdirSync(join(repo, 'dir'))
  writeFileSync(join(repo, 'dir', 'x.txt'), 'x\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-qm', 'init')
  writeFileSync(join(repo, '.env'), 'SECRET=1\n')
})
after(() => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* windows locks */ } })

test('readWorkFile returns content, sha256, eol and bom', async () => {
  const r = await readWorkFile(repo, 'a.txt')
  assert.deepEqual({ ok: r.ok, content: r.content, eol: r.eol, bom: r.bom, size: r.size }, { ok: true, content: 'one\ntwo\n', eol: 'lf', bom: false, size: 8 })
  assert.match(r.sha256, /^[0-9a-f]{64}$/)
  assert.equal((await readWorkFile(repo, 'crlf.txt')).eol, 'crlf')
  const b = await readWorkFile(repo, 'bom.txt')
  assert.equal(b.bom, true); assert.equal(b.content, 'hi\n')
})

test('readWorkFile refuses what the write route must never touch', async () => {
  for (const p of ['../x', '..\\x', '.git/config', 'dir/../../x', 'C:\\Windows\\win.ini', '/etc/passwd', '//host/share/x', '.env', 'dir', 'missing.txt', 'bin.dat', 'latin.txt', '']) {
    const r = await readWorkFile(repo, p)
    assert.equal(r.ok, false, p)
  }
})

test('readWorkFile refuses a hard link', async (t) => {
  try { linkSync(join(repo, 'a.txt'), join(repo, 'hard.txt')) } catch (e) { return t.skip(`hard link not creatable here: ${e.code}`) }
  try { assert.equal((await readWorkFile(repo, 'hard.txt')).ok, false) } finally { rmSync(join(repo, 'hard.txt'), { force: true }) }
})

test('readWorkFile refuses a file over the size limit', async () => {
  writeFileSync(join(repo, 'big.txt'), 'x'.repeat(MAX_EDIT_BYTES + 1))
  try {
    const big = await readWorkFile(repo, 'big.txt')
    assert.equal(big.ok, false); assert.equal(big.reason, 'too-large')
  } finally { rmSync(join(repo, 'big.txt'), { force: true }) }
})

test('readWorkFile refuses a symlink', async (t) => {
  try { symlinkSync(join(repo, 'a.txt'), join(repo, 'sym.txt')) } catch (e) { return t.skip(`symlink not creatable here: ${e.code}`) }
  try { assert.equal((await readWorkFile(repo, 'sym.txt')).ok, false) } finally { rmSync(join(repo, 'sym.txt'), { force: true }) }
})

test('saveWorkFile writes the file, changes nothing in the index and leaves no temp file', async () => {
  const cur = await readWorkFile(repo, 'a.txt')
  const r = await saveWorkFile(repo, { path: 'a.txt', content: 'one\ntwo\nthree\n', expectedSha256: cur.sha256 })
  assert.equal(r.ok, true)
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n')
  assert.equal(sh(repo, 'diff', '--cached', '--name-only').trim(), '')
  assert.deepEqual(readdirSync(repo).filter((n) => n.includes('.dsh-tmp')), [])
  assert.equal(r.sha256, (await readWorkFile(repo, 'a.txt')).sha256)
})

test('saveWorkFile answers a conflict when the file changed on disk, and force overwrites', async () => {
  const cur = await readWorkFile(repo, 'a.txt')
  writeFileSync(join(repo, 'a.txt'), 'changed elsewhere\n')
  const r = await saveWorkFile(repo, { path: 'a.txt', content: 'mine\n', expectedSha256: cur.sha256 })
  assert.equal(r.ok, false); assert.equal(r.conflict, true); assert.equal(r.current.content, 'changed elsewhere\n')
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'changed elsewhere\n', 'nothing was written')
  assert.deepEqual(readdirSync(repo).filter((n) => n.includes('.dsh-tmp')), [], 'no temp file after a conflict')
  const f = await saveWorkFile(repo, { path: 'a.txt', content: 'mine\n', expectedSha256: cur.sha256, force: true })
  assert.equal(f.ok, true); assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'mine\n')
})

test('saveWorkFile keeps CRLF line endings and the BOM', async () => {
  const c = await readWorkFile(repo, 'crlf.txt')
  await saveWorkFile(repo, { path: 'crlf.txt', content: 'a\r\nb\r\nc\r\n', expectedSha256: c.sha256 })
  assert.equal(readFileSync(join(repo, 'crlf.txt'), 'utf8'), 'a\r\nb\r\nc\r\n')
  const b = await readWorkFile(repo, 'bom.txt')
  await saveWorkFile(repo, { path: 'bom.txt', content: 'hello\n', expectedSha256: b.sha256 })
  assert.deepEqual([...readFileSync(join(repo, 'bom.txt')).subarray(0, 3)], [0xef, 0xbb, 0xbf])
})

test('saveWorkFile never creates a file, and refuses bad input', async () => {
  assert.equal((await saveWorkFile(repo, { path: 'new.txt', content: 'x', expectedSha256: 'a'.repeat(64) })).ok, false)
  assert.throws(() => readFileSync(join(repo, 'new.txt')))
  const cur = await readWorkFile(repo, 'dir/x.txt')
  for (const bad of [{ path: '../x' }, { path: '.git/config' }, { path: 'dir/x.txt', content: 5 }, { path: 'dir/x.txt', content: 'x'.repeat(MAX_EDIT_BYTES + 1) }, { path: 'dir/x.txt', content: 'a\0b' }, { path: 'dir/x.txt', content: 'x', expectedSha256: 'nothex' }]) {
    const r = await saveWorkFile(repo, { content: 'x', expectedSha256: cur.sha256, ...bad })
    assert.equal(r.ok, false, JSON.stringify(bad).slice(0, 60))
  }
})

test('saveWorkFile on a file deleted after loading fails without recreating it', async () => {
  const cur = await readWorkFile(repo, 'dir/x.txt')
  rmSync(join(repo, 'dir', 'x.txt'))
  const r = await saveWorkFile(repo, { path: 'dir/x.txt', content: 'x\n', expectedSha256: cur.sha256 })
  assert.equal(r.ok, false)
  assert.throws(() => readFileSync(join(repo, 'dir', 'x.txt')))
  sh(repo, 'checkout', '--', 'dir/x.txt')
})

test('save limiter allows max per window per key, then refuses, then recovers', () => {
  let t = 0
  const l = createSaveLimiter({ max: 2, windowMs: 1000, now: () => t })
  assert.deepEqual([l.take('s'), l.take('s'), l.take('s'), l.take('other')], [true, true, false, true])
  t = 1001
  assert.equal(l.take('s'), true)
})

test('readTextSides gives both sides, sha256 and editable for working-tree scopes only', async () => {
  writeFileSync(join(repo, 'dir', 'x.txt'), 'x\ny\n')
  const w = await readTextSides(repo, { scope: 'unstaged', path: 'dir/x.txt' })
  assert.equal(w.ok, true); assert.equal(w.original.text, 'x\n'); assert.equal(w.modified.text, 'x\ny\n'); assert.equal(w.editable, true)
  const s = await readTextSides(repo, { scope: 'staged', path: 'dir/x.txt' })
  assert.equal(s.editable, false)
  writeFileSync(join(repo, 'u.txt'), 'new\n')
  const u = await readTextSides(repo, { scope: 'untracked', path: 'u.txt' })
  assert.equal(u.original.missing, true); assert.equal(u.modified.text, 'new\n'); assert.equal(u.editable, true)
  assert.equal((await readTextSides(repo, { scope: 'unstaged', path: 'bin.dat' })).reason, 'binary')
  assert.equal((await readTextSides(repo, { scope: 'unstaged', path: 'latin.txt' })).reason, 'not-utf8')
  assert.equal((await readTextSides(repo, { scope: 'unstaged', path: '../x' })).ok, false)
})
test('readTextSides modified.sha256 hashes the full on-disk bytes (BOM included), matching readWorkFile', async () => {
  const w = await readWorkFile(repo, 'bom.txt')
  const s = await readTextSides(repo, { scope: 'unstaged', path: 'bom.txt' })
  assert.equal(s.ok, true); assert.equal(s.modified.sha256, w.sha256)
  assert.equal(s.modified.text.charCodeAt(0) === 0xfeff, false, 'the BOM is not part of the text')
})

test('readTextSides strips the BOM from the original side exactly as from the modified side (no bogus line-1 diff)', async () => {
  // bom.txt is committed with a BOM ("hi"); an earlier test saved "hello" over it on disk, keeping the BOM there
  const s = await readTextSides(repo, { scope: 'unstaged', path: 'bom.txt' })
  assert.equal(s.ok, true)
  assert.equal(s.original.text, 'hi\n', 'the original text has no BOM')
  assert.equal(s.modified.text, 'hello\n', 'the modified text has no BOM')
  assert.deepEqual([s.original.text, s.modified.text].map((t) => t.charCodeAt(0) === 0xfeff), [false, false])
})

test('readTextSides reads the original side of a rename under the old name', async () => {
  writeFileSync(join(repo, 'old-name.txt'), 'orig\n')
  sh(repo, 'add', 'old-name.txt'); sh(repo, 'commit', '-qm', 'old-name')
  sh(repo, 'mv', 'old-name.txt', 'new-name.txt')
  const r = await readTextSides(repo, { scope: 'staged', path: 'new-name.txt', origPath: 'old-name.txt' })
  assert.equal(r.ok, true); assert.equal(r.original.text, 'orig\n'); assert.equal(r.modified.text, 'orig\n')
  assert.equal((await readTextSides(repo, { scope: 'staged', path: 'new-name.txt', origPath: '../x' })).ok, false)
})

test('readTextSides reports too-large for any oversize file, including one over the 12 MB blob cap', async () => {
  for (const [name, bytes] of [['big3.txt', 3 * 1024 * 1024], ['big13.txt', MAX_BLOB_BYTES + 1024]]) {
    writeFileSync(join(repo, name), Buffer.alloc(bytes, 0x61))
    const r = await readTextSides(repo, { scope: 'untracked', path: name })
    assert.equal(r.ok, false, name); assert.equal(r.reason, 'too-large', name)
  }
  // The committed side of a tracked file over the cap goes through the blob path (git cat-file) and must say the same.
  writeFileSync(join(repo, 'big-tracked.txt'), Buffer.alloc(MAX_BLOB_BYTES + 1024, 0x61))
  sh(repo, 'add', 'big-tracked.txt'); sh(repo, 'commit', '-qm', 'big')
  const s = await readTextSides(repo, { scope: 'staged', path: 'big-tracked.txt' })
  assert.equal(s.ok, false); assert.equal(s.reason, 'too-large')
})

test('readTextSides passes busy through when a git read is shed or cancelled', async () => {
  const ac = new AbortController(); ac.abort()
  const r = await withGitSignal(ac.signal, () => readTextSides(repo, { scope: 'staged', path: 'dir/x.txt' }))
  assert.equal(r.ok, false); assert.equal(r.busy, true)
  assert.equal(typeof r.error, 'string')
  // A normal failure is not busy.
  assert.equal((await readTextSides(repo, { scope: 'unstaged', path: 'bin.dat' })).busy, undefined)
})
