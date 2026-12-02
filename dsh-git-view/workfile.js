/**
 * Working-tree file read and save for the Monaco diff. The only write path of dsh-git-view, so it is deliberately narrow:
 * an existing, git-known, regular, UTF-8 text file inside the session's worktree, at most MAX_EDIT_BYTES, never a link.
 */
import { createHash, randomBytes } from 'node:crypto'
import { lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isTrackedOrUntracked, looksBinary, parentInsideRoot, readSide, safeRelPath } from './git.js'
import { isUncOrDevicePath } from './gitpath.js'

export const MAX_EDIT_BYTES = 2 * 1024 * 1024
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const fail = (error, reason) => ({ ok: false, error, ...(reason ? { reason } : {}) })

/** Validate and read the current bytes. Returns { path, full, st, buf } on success or `{ ok: false, ... }`. */
async function inspect(root, rawPath) {
  if (typeof rawPath !== 'string' || isUncOrDevicePath(rawPath)) return fail('invalid path')
  const path = safeRelPath(root, rawPath)
  if (!path) return fail('invalid path')
  try {
    if (!await isTrackedOrUntracked(root, rawPath, path)) return fail('not a tracked or untracked file')
    if (!await parentInsideRoot(root, path)) return fail('path leaves the repository')
    const full = join(root, path)
    // Security: lstat, never follow a link out of the repository.
    const st = await lstat(full)
    if (st.isSymbolicLink()) return fail('symlink: not edited')
    if (!st.isFile()) return fail('not a regular file')
    if (st.nlink > 1) return fail('hard link: not edited')
    if (st.size > MAX_EDIT_BYTES) return fail('too large to edit', 'too-large')
    const buf = await readFile(full)
    if (buf.length > MAX_EDIT_BYTES) return fail('too large to edit', 'too-large')
    if (looksBinary(buf)) return fail('binary file', 'binary')
    return { path, full, st, buf }
  } catch (error) { return fail(error?.code === 'ENOENT' ? 'file no longer exists' : String(error?.message ?? error)) }
}

/** Strict UTF-8 decode; the BOM is reported, not part of the text. Undefined when the bytes are not UTF-8. */
function decode(buf) {
  const bom = buf.subarray(0, 3).equals(BOM)
  try { return { bom, content: new TextDecoder('utf-8', { fatal: true }).decode(bom ? buf.subarray(3) : buf) } } catch { return undefined }
}
const eolOf = (text) => (text.includes('\r\n') ? 'crlf' : 'lf')

export async function readWorkFile(root, rawPath) {
  const f = await inspect(root, rawPath)
  if (f.ok === false) return f
  const d = decode(f.buf)
  if (!d) return fail('not valid UTF-8', 'not-utf8')
  return { ok: true, content: d.content, sha256: sha(f.buf), bom: d.bom, eol: eolOf(d.content), size: f.buf.length }
}

export async function saveWorkFile(root, { path, content, expectedSha256, force = false } = {}) {
  if (typeof content !== 'string' || content.includes('\0')) return fail('content must be text')
  if (Buffer.byteLength(content, 'utf8') > MAX_EDIT_BYTES) return fail('too large to edit', 'too-large')
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256)) return fail('expectedSha256 required')
  const f = await inspect(root, path)
  if (f.ok === false) return f
  const current = decode(f.buf)
  if (!current) return fail('not valid UTF-8', 'not-utf8')
  const conflict = (buf, text) => ({ ok: false, conflict: true, current: { content: text, sha256: sha(buf) } })
  if (!force && sha(f.buf) !== expectedSha256) return conflict(f.buf, current.content)
  const out = Buffer.concat([current.bom ? BOM : Buffer.alloc(0), Buffer.from(content, 'utf8')])
  const tmp = join(dirname(f.full), `.${basename(f.full)}.${randomBytes(6).toString('hex')}.dsh-tmp`)
  try {
    const fh = await open(tmp, 'wx', f.st.mode & 0o777)
    try { await fh.writeFile(out) } finally { await fh.close() }
    // Narrow the race: re-check just before the swap (the remaining window is accepted, see the spec).
    const again = await lstat(f.full)
    if (again.isSymbolicLink() || !again.isFile() || again.nlink > 1) throw new Error('file changed type while saving')
    const latest = await readFile(f.full)
    if (!force && sha(latest) !== expectedSha256) {
      await rm(tmp, { force: true })
      return conflict(latest, decode(latest)?.content ?? '')
    }
    await rename(tmp, f.full)
    return { ok: true, sha256: sha(out), size: out.length }
  } catch (error) {
    // Includes a rename refused because the target is open elsewhere (EPERM/EBUSY on Windows): the original is untouched.
    await rm(tmp, { force: true }).catch(() => {})
    return fail(error?.code === 'ENOENT' ? 'file no longer exists' : String(error?.message ?? error))
  }
}

/** Fixed-window limiter, one bucket per key (the session id). */
export function createSaveLimiter({ max = 30, windowMs = 10_000, now = Date.now } = {}) {
  const buckets = new Map()
  return {
    take(key) {
      const t = now()
      if (buckets.size > 500) for (const [k, b] of buckets) if (t - b.start >= windowMs) buckets.delete(k)
      const b = buckets.get(key)
      if (!b || t - b.start >= windowMs) { buckets.set(key, { start: t, n: 1 }); return true }
      if (b.n >= max) return false
      b.n++
      return true
    },
  }
}

const EDITABLE = new Set(['unstaged', 'untracked', 'all'])

/** Both sides of one file as text for the Monaco diff. */
export async function readTextSides(root, q) {
  const side = async (which) => {
    const r = await readSide(root, { ...q, side: which, text: true, oldPath: which === 'old' ? q.origPath : undefined })
    if (!r.ok) return { ...fail(r.error, r.reason), ...(r.busy ? { busy: true } : {}) }
    if (r.missing) return { ok: true, missing: true }
    if (r.data.length > MAX_EDIT_BYTES) return fail('too large to edit', 'too-large')
    if (looksBinary(r.data)) return fail('binary file', 'binary')
    const d = decode(r.data)
    if (!d) return fail('not valid UTF-8', 'not-utf8')
    // The hash covers the full on-disk bytes (BOM included), the same value readWorkFile and saveWorkFile compare.
    return { ok: true, text: d.content, sha256: sha(r.data) }
  }
  const [original, modified] = await Promise.all([side('old'), side('new')])
  const failed = [original, modified].filter((s) => !s.ok)
  // A shed side makes the whole read retryable, even when the other side failed for a different reason.
  if (failed.length) { const s = failed.find((f) => f.busy) ?? failed[0]; return { ok: false, ...(s.busy ? { busy: true } : {}), reason: s.reason ?? 'error', error: s.error } }
  const editable = EDITABLE.has(q.scope) && !modified.missing
  return { ok: true, original: { text: original.text, missing: !!original.missing }, modified: { text: modified.text, missing: !!modified.missing, sha256: modified.sha256 }, editable, eol: eolOf(modified.text ?? original.text ?? '') }
}
