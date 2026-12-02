/** Read-only static server for the vendored Monaco files. Whitelisted extensions, real path must stay inside `root`. */
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

export const VENDOR_DIR_NAME = 'monaco-0.58.0'
export const VENDOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'vendor')
const MIME = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', ttf: 'font/ttf', json: 'application/json; charset=utf-8' }
const notFound = (res) => { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end(); return true }

export async function serveVendor(req, res, relPath, { root = VENDOR_ROOT } = {}) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; res.setHeader?.('Allow', 'GET, HEAD'); res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return true }
  try {
    if (typeof relPath !== 'string' || !relPath || relPath.includes('\0') || relPath.includes('\\') || relPath.includes('%')) return notFound(res)
    const parts = relPath.split('/')
    if (parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) return notFound(res)
    if (parts[0] !== VENDOR_DIR_NAME) return notFound(res)
    const ext = parts[parts.length - 1].split('.').pop().toLowerCase()
    if (!Object.hasOwn(MIME, ext)) return notFound(res)
    const full = join(root, ...parts)
    const st = await lstat(full)
    if (!st.isFile() || st.isSymbolicLink()) return notFound(res)
    const rel = relative(await realpath(root), await realpath(full))
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep)[0] !== VENDOR_DIR_NAME) return notFound(res)
    const data = await readFile(full)
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Content-Length': data.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=86400' })
    res.end(req.method === 'HEAD' ? undefined : data)
    return true
  } catch { return notFound(res) }
}
