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
  const human = (t?.comments ?? []).filter((c) => !c?.isDeleted && c?.commentType !== 'system')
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
  if ((pr.reviewers ?? []).some((r) => Number(r?.vote) < 0)) flags.push('rejected')
  if (blockedOnUser) flags.push('question')
  if (pollMissing) flags.push('poll-not-running')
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
