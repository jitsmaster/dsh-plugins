import { isTopLevel } from './userpause.js'

/**
 * PR status digest: pure helpers (title, classification, digest) and createPrStatus (see below).
 * Card text carries ids, states and ages only, never a PR title or a comment body.
 */
export const MAX_ROWS = 30
const VOTE_UPDATE = 'VoteUpdate'

/** "PR 6863", "PR 6863 - ...", "PR #6554": a polling session. "... - after PR n" is a waiter and does not match. */
export const prIdOfTitle = (title) => /^\s*PR\s*#?(\d+)\b/i.exec(String(title ?? ''))?.[1]

const when = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : undefined }

/** Newest human comment time, or vote-update time; undefined when no date can be read. */
export function lastActivityOf(threads) {
  let best
  for (const t of Array.isArray(threads) ? threads : []) {
    if (t?.isDeleted) continue
    const vote = t?.properties?.CodeReviewThreadType?.$value === VOTE_UPDATE
    for (const c of Array.isArray(t?.comments) ? t.comments : []) {
      if (c?.isDeleted || (c?.commentType === 'system' && !vote)) continue
      const at = when(c?.publishedDate)
      if (at !== undefined && (best === undefined || at > best)) best = at
    }
  }
  return best
}

/** Azure DevOps votes: 10 approved, 5 approved with suggestions, 0 none, -5 waiting for author, -10 rejected. */
export function isApproved(pr) {
  const rs = (Array.isArray(pr?.reviewers) ? pr.reviewers : []).filter((r) => r && !(r.isContainer && !Number(r.vote)))
  if (!rs.length || rs.some((r) => Number(r.vote) < 0) || rs.some((r) => r.isRequired && !(Number(r.vote) >= 5))) return false
  return rs.some((r) => Number(r.vote) >= 5)
}

const RESOLVED = new Set(['fixed', 'closed', 'wontFix', 'byDesign'])
const pendingCount = (threads, selfId) => (Array.isArray(threads) ? threads : []).filter((t) => {
  if (t?.isDeleted || RESOLVED.has(t?.status)) return false
  const human = (Array.isArray(t?.comments) ? t.comments : []).filter((c) => c && !c.isDeleted && c.commentType !== 'system')
  if (!human.length) return false
  const last = human.reduce((a, c) => ((Number(c.id) || 0) >= (Number(a.id) || 0) ? c : a))
  return !(selfId != null && last.author?.id != null && String(last.author.id) === String(selfId))
}).length

export function classify({ pr, threads, selfId, blockedOnUser = false, pollMissing = false, failedPasses = 0, now, staleMs = 0 }) {
  const flags = []
  const last = lastActivityOf(threads)
  if (!pr) {
    // States without a PR: 'unknown' until two failed passes (or a missing poll session), then 'poll-failed'.
    if (failedPasses >= 2) flags.push('poll-failed')
    if (pollMissing) flags.push('poll-not-running')
    const state = failedPasses >= 2 || pollMissing ? 'poll-failed' : 'unknown'
    return { state, last, flags, needsYou: flags.length > 0, stale: false }
  }
  if (pr.mergeStatus === 'conflicts') flags.push('conflict')
  if ((Array.isArray(pr.reviewers) ? pr.reviewers : []).some((r) => Number(r?.vote) < 0)) flags.push('rejected')
  if (blockedOnUser) flags.push('question')
  if (pollMissing) flags.push('poll-not-running')
  // Two failed passes in a row: keep the last good state but say the reading is stale (one transient failure changes nothing).
  if (failedPasses >= 2) flags.push('poll-failed')
  const approved = isApproved(pr)
  const pending = pendingCount(threads, selfId)
  const state = blockedOnUser ? 'blocked-on-user' : approved ? 'approved' : pending ? 'comments-pending' : 'waiting-for-reviewer'
  const stale = !approved && staleMs > 0 && last !== undefined && now - last > staleMs
  if (stale) flags.push('stale')
  return { state, last, flags, needsYou: flags.some((f) => f !== 'stale'), stale }
}

export function agoText(at, now) {
  if (!Number.isFinite(at)) return 'unknown'
  const min = Math.max(0, Math.round((now - at) / 60_000))
  return min < 90 ? min + ' min ago' : Math.round(min / 60) + ' h ago'
}

/** Rows ordered needs-you, stale, rest (PR number inside); capped; a stable hash of what the user would see (no times). */
export function buildDigest(rows) {
  const rank = (r) => (r.needsYou ? 0 : r.stale ? 1 : 2)
  const ordered = [...rows].sort((a, b) => rank(a) - rank(b) || Number(a.prId) - Number(b.prId)).slice(0, MAX_ROWS)
  const hash = ordered.map((r) => [r.prId, r.state, [...(r.flags ?? [])].sort().join('+')].join(':')).join('|')
  return { rows: ordered, needsYou: ordered.filter((r) => r.needsYou).length, stale: ordered.filter((r) => r.stale).length, hash }
}

const ADO_ORG = 'https://dev.azure.com/ingeniuxdev'
const SAFE_SEGMENT = /^[0-9A-Za-z-]{1,64}$/
const FINAL_STATUS = new Set(['completed', 'abandoned'])

export async function fetchPrInfo(prId, { env = process.env, fetchImpl = globalThis.fetch, log = () => {}, timeoutMs = 10_000 } = {}) {
  const pat = env?.AZURE_DEVOPS_EXT_PAT
  if (!pat || !/^\d{1,9}$/.test(String(prId))) return undefined
  const b64 = Buffer.from(':' + pat).toString('base64')
  const scrub = (v) => String(v?.message ?? v).split(pat).join('***').split(b64).join('***').replace(/\s+/g, ' ').slice(0, 200)
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: { Authorization: 'Basic ' + b64, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }
  try {
    const pr = await get(`${ADO_ORG}/_apis/git/pullrequests/${prId}?api-version=7.1`)
    if (!pr || FINAL_STATUS.has(pr.status)) return { missing: true }
    const repo = pr.repository?.id; const project = pr.repository?.project?.id
    if (!SAFE_SEGMENT.test(String(repo)) || !SAFE_SEGMENT.test(String(project))) { log('pr-status: PR ' + prId + ' has an unusable repository id'); return undefined }
    const data = await get(`${ADO_ORG}/${project}/_apis/git/repositories/${repo}/pullrequests/${prId}/threads?api-version=7.1`)
    return { pr, threads: Array.isArray(data?.value) ? data.value : [], selfId: pr.createdBy?.id }
  } catch (error) { log('pr-status: PR ' + prId + ' read failed: ' + scrub(error)); return undefined }
}

const LIST_TIMEOUT_MS = 10_000
const TASK_PAGE = 100
const MAX_TASK_PAGES = 50
const titleOf = (item) => { const v = item?.projections?.values?.title; return typeof v === 'string' ? v : (typeof item?.title === 'string' ? item.title : '') }
const CALL_TIMEOUT_MS = 15_000
const GONE_RECHECK_MS = 30 * 60_000
const TIMED_OUT = Symbol('timed-out')
// Race one external call against a timer; the call keeps running if it loses, but a hung call can no longer wedge a pass.
function withTimeout(call, ms) {
  let timer
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); timer.unref?.() })
  return Promise.race([Promise.resolve().then(call), guard]).finally(() => clearTimeout(timer))
}
const reasonOf = (e) => String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 200)

/**
 * Periodic PR status digest: one `pr-status` card for all PR-polling sessions (top-level, not archived, not held, titled "PR <n>").
 * check() reads at most maxReads PRs (oldest read first), classifies each, and keeps ONE open card: a new needs-you or stale flag, or a changed
 * digest after digestMs, raises a fresh card (the old one is superseded); anything else updates the open card silently. A card the user marked
 * reviewed stays away until the digest changes. Passes never overlap and never throw. The card holds ids, states, times and flags only.
 */
export function createPrStatus({ controllerOf, store, scheduleOf = () => undefined, registryOf = () => undefined, heldIds = () => new Set(), readPr = fetchPrInfo, env, now = Date.now,
  staleMs = 8 * 3600_000, digestMs = 120 * 60_000, maxReads = 20, callTimeoutMs = CALL_TIMEOUT_MS, goneRecheckMs = GONE_RECHECK_MS, io, log = () => {} }) {
  // hash: the digest last shown on the card; raisedHash: the digest last raised as a fresh card (drives the cadence re-raise).
  let state = { hash: undefined, raisedHash: undefined, ackedHash: undefined, raisedAt: undefined }
  const failed = new Map() // prId -> consecutive failed passes
  try {
    const d = JSON.parse(io?.read?.() ?? 'null')
    if (d?.v === 1) {
      const hash = typeof d.hash === 'string' ? d.hash : undefined
      state = { hash, raisedHash: typeof d.raisedHash === 'string' ? d.raisedHash : hash, ackedHash: typeof d.ackedHash === 'string' ? d.ackedHash : undefined, raisedAt: Number.isFinite(d.raisedAt) ? d.raisedAt : undefined }
      for (const [id, n] of Object.entries(d.failed && typeof d.failed === 'object' ? d.failed : {})) if (Number.isInteger(n) && n > 0 && n < 1000) failed.set(id, n)
    }
  } catch { /* start empty */ }
  const save = () => {
    const live = Object.fromEntries([...failed].filter(([, n]) => n > 0))
    try { io?.write?.(JSON.stringify({ v: 1, hash: state.hash, raisedHash: state.raisedHash, ackedHash: state.ackedHash, raisedAt: state.raisedAt, failed: live })) } catch { /* memory only */ }
  }
  const lastGood = new Map() // prId -> { pr, threads, selfId }
  const lastRead = new Map() // prId -> time of the last read attempt
  const goneAt = new Map() // prId -> time it was found completed/abandoned/404; not re-read for goneRecheckMs

  const openCards = () => store.list({ status: 'open' }).filter((i) => i.type === 'pr-status')
  const supersede = (cards) => { for (const c of cards) store.resolve(c.id, { kind: 'superseded', by: 'pr-status' }) }

  /** "PR <n> comment poll" tasks of the schedule: Set of "<n>:<sessionId>", or undefined when nothing is known (no service, or it threw). */
  async function pollTasks() {
    let service
    try { service = scheduleOf() } catch { return undefined }
    if (typeof service?.list !== 'function') return undefined
    const found = new Set()
    try {
      for (let offset = 0, pages = 0; ; pages++) {
        if (pages >= MAX_TASK_PAGES) return undefined
        const page = await withTimeout(() => service.list({ active: true, limit: TASK_PAGE, offset }), callTimeoutMs)
        if (page === TIMED_OUT) { log('pr-status: reading the poll tasks timed out'); return undefined }
        const items = Array.isArray(page?.items) ? page.items : []
        for (const r of items) {
          const m = r?.status === 'active' && r.target?.kind === 'session' ? /^PR (\d+) comment poll$/.exec(String(r.title ?? '')) : undefined
          if (m) found.add(m[1] + ':' + r.target.sessionId)
        }
        offset += items.length
        if (!items.length || (Number.isSafeInteger(page?.total) ? offset >= page.total : items.length < TASK_PAGE)) break
      }
    } catch (error) { log('pr-status: reading the poll tasks failed: ' + reasonOf(error)); return undefined }
    return found
  }

  async function run() {
    const controller = controllerOf()
    if (typeof controller?.list !== 'function') return { ok: false, error: 'no-controller' }
    let items
    try {
      const listed = await withTimeout(() => controller.list({}, AbortSignal.timeout(LIST_TIMEOUT_MS)), callTimeoutMs)
      if (listed === TIMED_OUT) { log('pr-status: listing the sessions timed out'); return { ok: false, error: 'list-failed' } }
      items = listed?.items
    } catch (error) { log('pr-status: listing the sessions failed: ' + reasonOf(error)); return { ok: false, error: 'list-failed' } }
    if (!Array.isArray(items)) return { ok: false, error: 'list-failed' }
    const archived = new Set((() => { try { return registryOf()?.archivedSessionIds ?? [] } catch { return [] } })().map(String))
    const held = heldIds()
    const sessionOf = new Map() // prId -> first polling session
    for (const i of items) {
      if (!i || typeof i.sessionId !== 'string' || !isTopLevel(i) || archived.has(i.sessionId) || held.has(i.sessionId)) continue
      const prId = prIdOfTitle(titleOf(i))
      if (prId && !sessionOf.has(prId)) sessionOf.set(prId, i.sessionId)
    }

    // Read the oldest-read PRs first, at most maxReads; the others keep their last good reading.
    for (const prId of [...goneAt.keys()]) if (!sessionOf.has(prId)) goneAt.delete(prId)
    // A gone PR stays out of the digest until a read succeeds; it is only due for a re-read once goneRecheckMs has passed.
    const isGone = (prId) => goneAt.has(prId)
    const due = (prId) => !goneAt.has(prId) || now() - goneAt.get(prId) >= goneRecheckMs
    const order = [...sessionOf.keys()].filter(due).sort((a, b) => (lastRead.get(a) ?? 0) - (lastRead.get(b) ?? 0))
    for (const prId of order.slice(0, Math.max(0, maxReads))) {
      lastRead.set(prId, now())
      let got
      try {
        got = await withTimeout(() => readPr(prId, { env, log }), callTimeoutMs)
        if (got === TIMED_OUT) { got = undefined; log('pr-status: PR ' + prId + ' read timed out') }
      } catch (error) { log('pr-status: PR ' + prId + ' read threw: ' + reasonOf(error)) }
      if (got?.missing) { goneAt.set(prId, now()); failed.delete(prId); lastGood.delete(prId); continue }
      if (got?.pr) { goneAt.delete(prId); lastGood.set(prId, got); failed.delete(prId) }
      else if (goneAt.has(prId)) goneAt.set(prId, now()) // failed recheck of a gone PR: still gone, retry after another window
      else failed.set(prId, (failed.get(prId) ?? 0) + 1)
    }
    for (const prId of new Set([...failed.keys(), ...lastGood.keys(), ...lastRead.keys()])) if (!sessionOf.has(prId)) { failed.delete(prId); lastGood.delete(prId); lastRead.delete(prId) }

    const waiting = new Set(store.list({ status: 'open' }).filter((i) => i.type === 'question' || i.type === 'permission').map((i) => i.sessionId))
    const tasks = await pollTasks()
    const t = now()
    const rows = []
    for (const [prId, sessionId] of sessionOf) {
      if (isGone(prId)) continue
      let c
      try {
        const got = lastGood.get(prId)
        c = classify({ pr: got?.pr, threads: got?.threads, selfId: got?.selfId, blockedOnUser: waiting.has(sessionId), pollMissing: !!tasks && !tasks.has(prId + ':' + sessionId),
          failedPasses: failed.get(prId) ?? 0, now: t, staleMs })
      } catch { log('pr-status: PR ' + prId + ' could not be classified'); c = { state: 'unknown', last: undefined, flags: [], needsYou: false, stale: false } }
      rows.push({ prId, sessionId, state: c.state, last: c.last, flags: c.flags, needsYou: c.needsYou, stale: c.stale })
    }
    const result = { ok: true, polled: rows.length, raised: false, updated: false }
    const open = openCards()
    if (!rows.length) { supersede(open); save(); return result }

    const digest = buildDigest(rows)
    const payload = { rows: digest.rows, needsYou: digest.needsYou, stale: digest.stale, generatedAt: t }
    const flagsOf = (rs) => new Set((rs ?? []).flatMap((r) => (r?.flags ?? []).map((f) => r.prId + ':' + f)))
    const raise = () => {
      supersede(open)
      store.add({ type: 'pr-status', payload })
      state = { ...state, hash: digest.hash, raisedHash: digest.hash, raisedAt: t }
      result.raised = true
    }
    if (!open.length) {
      // No open card: the user closing the last one (any resolution but our own 'superseded') acknowledges the digest it held.
      const last = store.list({ status: 'resolved' }).filter((i) => i.type === 'pr-status').sort((a, b) => b.resolvedAt - a.resolvedAt)[0]
      if (last && last.resolution?.kind !== 'superseded' && state.hash !== undefined) state.ackedHash = state.hash
      if (state.ackedHash === digest.hash) { state.hash = digest.hash; save(); return result }
      raise()
    } else {
      // Open card: raise a fresh one when the digest differs from the last raised one AND (a new flag appeared, or digestMs passed since that raise);
      // otherwise just refresh the card payload. Silent updates move hash (last shown) but never raisedHash.
      const before = flagsOf(open[0].payload?.rows)
      const newFlag = [...flagsOf(digest.rows)].some((f) => !before.has(f))
      if (digest.hash !== state.raisedHash && (newFlag || t - (state.raisedAt ?? 0) >= digestMs)) raise()
      else { store.update(open[0].id, { payload }); state.hash = digest.hash; result.updated = true }
    }
    save()
    return result
  }

  let running
  return {
    /** One pass: { ok: true, polled, raised, updated } | { ok: false, error }. Passes never overlap and never throw. */
    check() {
      running ??= run().catch((error) => { log('pr-status: check failed: ' + reasonOf(error)); return { ok: false, error: 'check-failed' } }).finally(() => { running = undefined })
      return running
    },
  }
}
