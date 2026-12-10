/** Pure rules of the PR chase tab: which class a scanned PR is, what to say about it, which actions fit. No I/O. */
const APPROVED = 10
const EMAIL = /^[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,24}$/
export const isEmail = (s) => typeof s === 'string' && EMAIL.test(s)
// Display text of ADO origin: control, bidi, zero-width and angle characters are removed, the cut is by code point (no split surrogate pair) and the trim comes after the cut.
const STRIP = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff<>]/g
export const safeName = (s) => Array.from(String(s ?? '').replace(/[\t\n\v\f\r]+/g, ' ').replace(STRIP, '').replace(/\s+/g, ' ')).slice(0, 60).join('').trim() || 'reviewer'

const humans = (r) => (Array.isArray(r.reviewers) ? r.reviewers : [])
const allApproved = (r) => humans(r).length >= 1 && humans(r).every((x) => x.vote >= APPROVED)
const blockers = (r) => (Array.isArray(r.blockingFailing) ? r.blockingFailing : [])
const missing = (r) => humans(r).filter((x) => x.vote === 0)
const names = (list) => list.map((x) => safeName(x.name)).join(', ')

export function classify(r) {
  if (r.isDraft) return 'Draft'
  if (r.mergeStatus === 'conflicts') return 'HasConflicts'
  if (humans(r).some((x) => x.vote < 0)) return 'Rejected'
  if (!(r.ciRounds >= 1)) return 'CiPending'
  if (missing(r).length) return 'HumanMissing'
  if (allApproved(r)) {
    if (blockers(r).length) return 'BlockedByOtherPolicy'
    if (r.mergeStatus === 'succeeded' && r.stuck) return 'ForceMergeCandidate'
    if (r.autoComplete) return 'WaitingAutoComplete'
    if (r.mergeStatus === 'succeeded') return 'ApprovedMergeable'
  }
  return 'Other'
}

export function statusText(r, cls = classify(r)) {
  const lowVote = humans(r).filter((x) => x.vote < 0)
  switch (cls) {
    case 'Draft': return 'Draft PR'
    case 'HasConflicts': return 'Merge conflicts with develop' + (allApproved(r) ? ' (approved by every reviewer)' : '')
    case 'Rejected': return names(lowVote) + ' asked for changes or rejected'
    case 'CiPending': return 'CI review has not finished yet' + (r.newestBuild ? ' (build ' + String(r.newestBuild.status).slice(0, 20) + ', ' + Math.round(r.newestBuild.ageMin ?? 0) + ' min)' : ' (no build yet)')
    case 'HumanMissing': return 'CI review done, ' + names(missing(r)) + ' ' + (missing(r).length === 1 ? 'has' : 'have') + ' not voted'
    case 'BlockedByOtherPolicy': return 'Approved, blocked by ' + blockers(r).map(safeName).join(', ') + (r.activeThreads > 0 ? ' (' + r.activeThreads + ' active thread' + (r.activeThreads === 1 ? '' : 's') + ')' : '')
    case 'ForceMergeCandidate': return 'Approved, CI policy stuck: ' + safeName(r.stuck)
    case 'ApprovedMergeable': return 'Approved, nothing blocks it, auto-complete is off'
    case 'WaitingAutoComplete': return 'Approved, auto-complete is on and waiting for the CI policy'
    default: return 'Needs a look: ' + humans(r).map((x) => safeName(x.name) + ' ' + x.vote).join(', ')
  }
}

export function nextStep(r, cls = classify(r)) {
  switch (cls) {
    case 'Draft': return 'Publish it when ready'
    case 'HasConflicts': return "Merge develop into the branch in the PR's own session, then re-check"
    case 'Rejected': return 'Address ' + names(humans(r).filter((x) => x.vote < 0)) + "'s feedback"
    case 'CiPending': return 'Wait for the AI PR Review build'
    case 'HumanMissing': return names(missing(r)) + ' to review'
    case 'BlockedByOtherPolicy': return r.activeThreads > 0 ? 'Resolve ' + r.activeThreads + ' active CI thread' + (r.activeThreads === 1 ? '' : 's') : 'Satisfy ' + blockers(r).map(safeName).join(', ')
    case 'ForceMergeCandidate': return 'Merge now (normal completion)'
    case 'ApprovedMergeable': return 'Merge now'
    case 'WaitingAutoComplete': return 'Wait; nothing needed'
    default: return 'Check the PR'
  }
}

/**
 * hasSession: whether a "PR <id>" session exists (true when unknown, so a failed session lookup never offers a duplicate).
 * Without one, a PR with conflicts, a reject vote or active threads offers 'new-session' (a todo card that starts a session for it).
 */
export function eligible(r, cls = classify(r), hasSession = true) {
  const out = []
  if (cls === 'HumanMissing') out.push(...missing(r).filter((x) => isEmail(x.email)).map((x) => ({ kind: 'dm', reviewer: x.email, label: 'DM ' + safeName(x.name) })))
  if (cls === 'ForceMergeCandidate' || cls === 'ApprovedMergeable') out.push({ kind: 'merge', label: 'Merge now' })
  if (cls === 'HasConflicts' && hasSession) out.push({ kind: 'fix-conflicts', label: "Ask the PR's session to fix conflicts" })
  if (!hasSession && cls !== 'Draft' && (cls === 'HasConflicts' || cls === 'Rejected' || r.activeThreads > 0)) out.push({ kind: 'new-session', label: 'Create a session to handle this PR' })
  return out
}

/** session: the "PR <id>" session found for the row, { sessionId, running }; hasSession false means the lookup worked and found none. */
export function decorate(r, hasSession = true, session) {
  const cls = classify(r)
  return { ...r, class: cls, status: statusText(r, cls), next: nextStep(r, cls), actions: eligible(r, cls, hasSession), ...(session ? { sessionId: session.sessionId, sessionRunning: session.running === true } : {}) }
}

export function summaryLine({ dm = 0, merge = 0, fix = 0, create = 0 }) {
  const parts = []
  if (dm) parts.push('DM ' + dm + (dm === 1 ? ' reviewer' : ' reviewers'))
  if (merge) parts.push('merge ' + merge + (merge === 1 ? ' PR' : ' PRs'))
  if (fix) parts.push('ask ' + fix + (fix === 1 ? ' session' : ' sessions') + ' to fix conflicts')
  if (create) parts.push('create ' + create + (create === 1 ? ' session' : ' sessions') + ' for PRs')
  return parts.join(', ')
}
