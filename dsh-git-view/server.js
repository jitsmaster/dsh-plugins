/**
 * Loopback HTTP API consumed by lib/client.js.
 *
 * Security model (the API exposes source code, so it is deliberately narrow):
 *  - binds 127.0.0.1 only;
 *  - every request must carry the DSH web page's Origin and a loopback Host (blocks other web pages and
 *    DNS rebinding);
 *  - the browser names a *session*, never a path. Directories come from SessionRegistry.resolve();
 *  - file paths are repo-relative, validated, and only ever passed to git after `--`;
 *  - read-only except `POST /v1/save`, which writes one validated working-tree file (see workfile.js); nothing stages, commits or changes branches,
 *    and the browser cannot choose the branch or worktree.
 */
import { createServer } from 'node:http'
import {
  gitSaturated, readBranchCompare, readBranchName, readCommit, readDiff, readHistory, readSide, readStatus, resolveBaseRef, withGitSignal,
} from './git.js'
import { createPrLookup } from './pr.js'
import { serveVendor } from './vendor.js'
import { createSaveLimiter, readTextSides, readWorkFile, saveWorkFile } from './workfile.js'

export const GIT_VIEW_PORT = 3082 // standalone server only (tests, tooling); the plugin mounts under GIT_VIEW_PREFIX instead
export const GIT_VIEW_PREFIX = '/git-view'
const STATUS_TTL_MS = 700

/** Collapse concurrent identical reads and keep the answer for a moment: the UI polls, several tabs may too. */
export function memo(fn) {
  const cache = new Map()
  const call = (key, ...args) => {
    const hit = cache.get(key)
    // `at` stays undefined while the load is pending (concurrent callers share it however slow git is) and is
    // stamped on success, so the answer is reused for one TTL after it arrived.
    if (hit && (hit.at === undefined || Date.now() - hit.at < STATUS_TTL_MS)) return hit.promise
    // A synchronous throw from `fn` becomes a rejection like any other failure.
    const promise = (async () => fn(...args))()
    const entry = { at: undefined, promise }
    cache.set(key, entry)
    const evict = () => { if (cache.get(key) === entry) cache.delete(key) }
    // then(a, b) with both handlers: no derived promise is left to reject unhandled (finally() would leave one
    // that crashes the host). A failure is evicted at once so the next poll retries; a success lingers for the TTL.
    // A busy / aborted answer is load shedding, not a result: it is never kept, so the next request asks git again.
    promise.then((value) => { if (value?.busy) return evict(); entry.at = Date.now(); setTimeout(evict, STATUS_TTL_MS + 50).unref?.() }, evict)
    return promise
  }
  return call
}

const BUSY_ERROR = 'busy: too many concurrent git requests'
const json = (res, code, body) => {
  if (res.destroyed) return // the client went away; nothing to answer
  const data = JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(data)
}

/**
 * @param {{ registry: ReturnType<import('./sessions.js').createSessionRegistry>, logger: { warn: Function }, signal?: AbortSignal,
 *   port?: number, webUrl?: string, embedded?: boolean }} opts
 * `embedded` returns `{ serve }` for mounting on the Host web server (which owns the Host / Origin / cookie fence) instead of opening a port.
 */
export function startServer({ registry, logger, signal, port = GIT_VIEW_PORT, webUrl = process.env.DSH_WEB_URL || 'http://127.0.0.1:3080', deps = {}, embedded = false }) {
  const { readBranchCompare: compareFn = readBranchCompare, prDeps } = deps // injectable for tests
  const web = new URL(webUrl)
  const allowedOrigins = new Set([...['127.0.0.1', 'localhost'].map(h => `${web.protocol}//${h}:${web.port}`), web.origin])
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])

  // Memoised reads are shared between requests, so they must never be bound to one client's abort signal.
  const shared = (fn) => (...a) => withGitSignal(undefined, () => fn(...a))
  const statusOf = memo(shared((root, home) => readStatus(root, { home })))
  const compareOf = memo(shared((root, branch) => compareFn(root, branch)))

  // Every route resolves the session (rev-parse, and a worktree list for snapshots): share that across the
  // burst of requests one UI refresh makes. Separate entries because only the snapshot needs the list.
  const resolveOf = memo(shared((id, opts) => registry.resolve(id, opts)))
  const resolveCached = (id, cwdHint, worktrees) => resolveOf(`${worktrees ? 'w' : 'l'}\0${id}\0${cwdHint ?? ''}`, id, { cwdHint, worktrees })

  /** Branch compare for a status; the one memoised read both the snapshot and the base-derived routes use. */
  const compareFor = (target, status) =>
    compareOf(`c:${target.root}:${status.branch.name ?? ''}`, target.root, status.branch.name)

  /** Last base ref the snapshot's compare found, per root AND branch (bounded): a checkout must not reuse the old branch's base. */
  const baseRefs = new Map()
  const baseKey = (root, branch) => `${root}\0${branch ?? ''}`
  const branchOf = memo(shared((root) => readBranchName(root)))
  const prLookup = createPrLookup(prDeps)
  const saveLimiter = createSaveLimiter()
  const prOf = shared((root, branch) => prLookup(root, branch))
  const baseOf = memo(shared((root, branch) => resolveBaseRef(root, { branch })))
  /** The base ref diffs are taken against: always the server's own choice, never a client-supplied ref. */
  async function serverBase(target) {
    const head = await branchOf(`h:${target.root}`, target.root)
    if (head.busy) return undefined
    return baseRefs.get(baseKey(target.root, head.name)) ?? baseOf(`b:${target.root}\0${head.name ?? ''}`, target.root, head.name)
  }

  /** Everything the Source Control tab shows, in one round trip. */
  async function snapshot(target) {
    const status = await statusOf(`s:${target.root}`, target.root, target.home)
    if (status.busy) return { busy: true }
    // The worktree list is only used server-side (to validate the recorded worktree), so it is not sent.
    const view = { ok: status.ok, error: status.error, sessionCwd: target.cwd, source: target.source, status }
    if (status.ok && !status.branch.unborn) {
      view.compare = await compareFor(target, status)
      // A busy / aborted compare is load shedding: answer "retry later" and leave the remembered base untouched.
      if (view.compare.busy) return { busy: true }
      const key = baseKey(target.root, status.branch.name)
      if (view.compare.ok) {
        if (baseRefs.size >= 100) baseRefs.delete(baseRefs.keys().next().value)
        baseRefs.set(key, view.compare.baseRef)
      } else baseRefs.delete(key)
    }
    return view
  }

  const busy429 = (res) => { res.setHeader('Retry-After', '1'); return json(res, 429, { ok: false, busy: true, error: BUSY_ERROR }) }

  async function handle(req, res, url) {
    const q = url.searchParams
    // DoS guard: the git process queue is full, so shed load instead of piling up more work.
    if (gitSaturated()) return busy429(res)
    // View-only: the tree shown is decided by the session alone (recorded worktree, else its folder).
    const target = await resolveCached(q.get('session'), q.get('cwd') ?? undefined, url.pathname === '/v1/snapshot')
    if (target.busy) return busy429(res)
    if (!target.ok) return json(res, 200, { ok: false, error: target.error, sessionCwd: target.cwd })
    const root = target.root

    switch (url.pathname) {
      case '/v1/snapshot': {
        const view = await snapshot(target)
        return view.busy ? busy429(res) : json(res, 200, view)
      }

      case '/v1/pr': {
        // The PR (if any) of the checked-out branch; any lookup failure is just "no PR" (see pr.js).
        const head = await branchOf(`h:${root}`, root)
        if (head.busy) return busy429(res)
        const out = await prOf(root, head.name)
        return out.busy ? busy429(res) : json(res, 200, out)
      }

      case '/v1/commit':
        return json(res, 200, await readCommit(root, q.get('sha') ?? ''))

      case '/v1/diff': {
        const context = q.has('context') ? Number(q.get('context')) : undefined
        const scope = q.get('scope') ?? ''
        const out = await readDiff(root, {
          // `base` from the query string is deliberately ignored: the compare base is the server's.
          scope, path: q.get('path') ?? undefined, origPath: q.get('origPath') ?? undefined, base: scope === 'branch' ? await serverBase(target) : undefined, sha: q.get('sha') ?? undefined, context,
          ignoreWs: q.get('ws') === '1',
        })
        // Busy is a load-shedding signal for the client to retry, not a content error.
        if (out.busy || (!out.ok && gitSaturated())) return busy429(res)
        return json(res, 200, out)
      }

      case '/v1/history':
        return json(res, 200, await readHistory(root, Number(q.get('limit') ?? 50)))

      case '/v1/blob': {
        const scope = q.get('scope') ?? ''
        const out = await readSide(root, {
          scope, path: q.get('path') ?? '', side: q.get('side') === 'old' ? 'old' : 'new', base: scope === 'branch' ? await serverBase(target) : undefined, sha: q.get('sha') ?? undefined,
        })
        if (out.busy) return busy429(res) // retryable; never a 204 "no such side"
        if (!out.ok) return json(res, 200, out)
        if (out.missing) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end() }
        res.writeHead(200, { 'Content-Type': out.mime, 'Cache-Control': 'no-store', 'Content-Length': out.data.length, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" })
        return res.end(out.data)
      }

      case '/v1/sides': {
        // `q` is built from the whitelisted parameters only, never the raw query (the compare base is the server's).
        const scope = q.get('scope') ?? ''
        const out = await readTextSides(root, { scope, path: q.get('path') ?? '', origPath: q.get('origPath') ?? undefined, base: scope === 'branch' ? await serverBase(target) : undefined, sha: q.get('sha') ?? undefined })
        if (out.busy) return busy429(res) // retryable; checked before `reason`
        return json(res, 200, out)
      }

      case '/v1/file':
        return json(res, 200, await readWorkFile(root, q.get('path') ?? ''))

      default:
        return json(res, 404, { ok: false, error: 'not found' })
    }
  }

  const MAX_SAVE_BODY = 8 * 1024 * 1024
  /** The one write route: same-origin JSON only, size capped before and while reading, rate limited per session. */
  async function handleSave(req, res, url) {
    const origin = req.headers.origin
    const sameHost = (() => { try { return origin && new URL(origin).host === req.headers.host } catch { return false } })()
    if ((origin && !sameHost && !allowedOrigins.has(origin)) || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return json(res, 403, { ok: false, error: 'forbidden origin' })
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return json(res, 415, { ok: false, error: 'application/json required' })
    if (Number(req.headers['content-length'] ?? 0) > MAX_SAVE_BODY) { req.resume(); return json(res, 413, { ok: false, error: 'body too large' }) }
    const session = url.searchParams.get('session')
    if (!saveLimiter.take(String(session))) return busy429(res)
    const chunks = []; let size = 0
    for await (const c of req) { size += c.length; if (size > MAX_SAVE_BODY) return json(res, 413, { ok: false, error: 'body too large' }); chunks.push(c) }
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return json(res, 400, { ok: false, error: 'invalid JSON' }) }
    const target = await resolveCached(session, undefined, false)
    if (target.busy) return busy429(res)
    if (!target.ok) return json(res, 200, { ok: false, error: target.error })
    const out = await saveWorkFile(target.root, { path: body?.path, content: body?.content, expectedSha256: body?.expectedSha256, force: body?.force === true })
    return json(res, out.ok ? 200 : out.conflict ? 409 : 400, out)
  }

  /** Serve one request that already passed the caller's origin / authentication fence. */
  const serve = (req, res) => {
    let url
    try { url = new URL(req.url ?? '/', `http://${req.headers.host}`) } catch { res.statusCode = 400; return res.end() }
    // The vendored Monaco files are static and need no session; serveVendor answers 405 to anything but GET / HEAD.
    // The raw (URL-normalised) path is passed on undecoded: serveVendor refuses any `%`, so `%2f` and malformed escapes (`%80`) both answer 404 and nothing here can throw.
    if (url.pathname.startsWith('/vendor/')) { serveVendor(req, res, url.pathname.slice('/vendor/'.length)).catch(() => { if (!res.headersSent) { res.statusCode = 500 } res.end() }); return }
    // Method gate: only POST /v1/save may write; anything else that could be read as a mutation is refused before routing.
    const isSave = req.method === 'POST' && url.pathname === '/v1/save'
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isSave) { res.setHeader('Allow', 'GET, HEAD, OPTIONS'); res.statusCode = 405; return res.end() }
    // Abort git work (queued jobs are skipped, running children killed) when the client disconnects early.
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableFinished) abort.abort() })
    withGitSignal(abort.signal, () => (isSave ? handleSave(req, res, url) : handle(req, res, url))).catch((error) => {
      logger.warn(`git-view: ${url.pathname} failed: ${String(error?.stack ?? error)}`)
      if (!res.headersSent) json(res, 500, { ok: false, error: String(error?.message ?? error) })
      else res.end()
    })
  }
  if (embedded) return { serve, allowedOrigins }

  // Standalone loopback server: the Origin / Host fence is the only gate, so it runs before serve().
  const server = createServer((req, res) => {
    const origin = req.headers.origin
    if (!origin || !allowedOrigins.has(origin) || !allowedHosts.has(String(req.headers.host ?? '').toLowerCase())) {
      res.statusCode = 403
      return res.end()
    }
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end() }
    serve(req, res)
  })
  server.on('error', error => logger.warn(`git-view: server failed on 127.0.0.1:${port}: ${String(error)}`))
  server.listen(port, '127.0.0.1')
  signal?.addEventListener('abort', () => { server.close(); server.closeAllConnections?.() }, { once: true })
  return { server, close: () => server.close(), allowedOrigins }
}
