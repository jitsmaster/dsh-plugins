import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveVendor } from '../vendor.js'

const root = mkdtempSync(join(tmpdir(), 'gv-vendor-'))
mkdirSync(join(root, 'monaco-0.58.0', 'vs'), { recursive: true })
writeFileSync(join(root, 'monaco-0.58.0', 'vs', 'loader.js'), 'x=1')
writeFileSync(join(root, 'monaco-0.58.0', 'vs', 'a.css'), 'b{}')
writeFileSync(join(root, 'monaco-0.58.0', 'vs', 'secret.txt'), 'no')
writeFileSync(join(root, 'outside.js'), 'out')

function run(rel) {
  const res = { code: 0, headers: {}, body: undefined, writeHead(c, h) { this.code = c; this.headers = h }, end(b) { this.body = b }, setHeader() {} }
  const handled = serveVendor({ method: 'GET' }, res, rel, { root })
  return handled.then ? handled.then(() => res) : res
}

test('serves a whitelisted file with its mime type, nosniff and a long cache', async () => {
  const r = await run('monaco-0.58.0/vs/loader.js')
  assert.equal(r.code, 200)
  assert.match(r.headers['Content-Type'], /^text\/javascript/)
  assert.equal(r.headers['X-Content-Type-Options'], 'nosniff')
  assert.match(r.headers['Cache-Control'], /max-age=\d+/)
  assert.equal((await run('monaco-0.58.0/vs/a.css')).headers['Content-Type'].startsWith('text/css'), true)
})

test('refuses traversal, encoded traversal, backslashes, NUL, unknown extensions, directories and symlinks', async () => {
  for (const rel of ['../outside.js', 'monaco-0.58.0/../outside.js', 'monaco-0.58.0/vs/..%2f..%2foutside.js', 'monaco-0.58.0\\vs\\loader.js', 'monaco-0.58.0/vs/loader.js\0.png', 'monaco-0.58.0/vs/secret.txt', 'monaco-0.58.0/vs', '', 'monaco-0.58.0/vs/missing.js']) {
    assert.equal((await run(rel)).code, 404, JSON.stringify(rel))
  }
})

// Creating links can fail without privilege (EPERM on Windows); report that as a skip, never a silent pass.
function tryLink(target, path, type) {
  try { symlinkSync(target, path, type); return null } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') return e; throw e }
}

test('refuses a symlinked file inside the vendor tree', async (t) => {
  if (tryLink(join(root, 'outside.js'), join(root, 'monaco-0.58.0', 'vs', 'link.js'), 'file')) return t.skip('symlink privilege unavailable')
  assert.equal((await run('monaco-0.58.0/vs/link.js')).code, 404)
})

test('refuses a file reached through a directory link that points outside the vendor tree', async (t) => {
  const outsideDir = join(root, 'outside-dir')
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(outsideDir, 'evil.js'), 'evil')
  // junction needs no privilege on Windows; on POSIX the type argument is ignored and a normal dir symlink is created
  if (tryLink(outsideDir, join(root, 'monaco-0.58.0', 'vs', 'linkdir'), 'junction')) return t.skip('directory link privilege unavailable')
  // lstat on the final path is a regular file, so only the realpath containment check can reject this
  assert.equal((await run('monaco-0.58.0/vs/linkdir/evil.js')).code, 404)
})

test('only GET and HEAD are served', async () => {
  const res = { code: 0, headers: {}, writeHead(c) { this.code = c }, end() {}, setHeader() {} }
  await serveVendor({ method: 'POST' }, res, 'monaco-0.58.0/vs/loader.js', { root })
  assert.equal(res.code, 405)
})

test.after(() => rmSync(root, { recursive: true, force: true }))
