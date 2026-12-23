import { join } from 'node:path'
import { decorate, compareRows, reviewSessionPrId, isApprovedVote, rereviewText } from './pr-follow.js'
import { REPO, isPrId, defaultSleep, defaultRun, minimalEnv, workspaceFor as workspaceIn } from './chase-shared.js'

const MAX_VOTE_IDS = 30 // votes.ps1 refuses more
const VOTE_BACKOFF_MS = 10 * 60_000 // a PR found unapproved is not asked about again for this long
const text = (v) => (typeof v === 'string' ? v : '')
const noop = () => {}
const defaultEvery = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return () => clearInterval(t) }

/** One scanned row reduced to the fields the tab shows, or undefined when it cannot be one (no integer id, no plain repo name, a vote that is not 0 or -5). */
function cleanRow(r) {
  if (!r || typeof r !== 'object' || !isPrId(r.id) || typeof r.repo !== 'string' || !REPO.test(r.repo) || (r.myVote !== 0 && r.myVote !== -5)) return undefined
  return {
    id: r.id, repo: r.repo, title: text(r.title), author: { name: text(r.author?.name) }, created: text(r.created),
    required: r.required === true, myVote: r.myVote,
  }
}

/** The "Review PR <id>" sessions of a session list: { sessionId, prId, running }. Junk entries are skipped. Only running === false is idle: a missing or non-boolean field counts as running (fail closed, nothing is archived). */
const reviewSessionsOf = (list) => list.flatMap((s) => {
  if (s?.titleUnread === true) return [] // the title fell back to the folder name: this is not known to be a review session
  const prId = reviewSessionPrId(s?.title)
  return prId !== undefined && typeof s.sessionId === 'string' && s.sessionId ? [{ sessionId: s.sessionId, prId, running: s.running !== false }] : []
})

export function createPrFollow({
  run = (script, args, o) => defaultRun(script, args, { ...o, env: minimalEnv(o?.env) }), env = process.env, scriptsDir, now = Date.now, log = noop, sessionsOf = async () => [], workspacesOf = () => [], todoStateOf, addTodo,
  sendPrompt = async () => { throw new Error('no controller') }, archiveSession, every = defaultEvery, sleep = defaultSleep, pollMs = 500, startWaitMs = 120_000,
  rereviewCooldownMs = 60_000, queuedCooldownMs = 30 * 60_000, scanTimeoutMs = 60_000, votesTimeoutMs = 90_000,
}) {
  const say = (line) => { try { log('pr-follow: ' + line) } catch { /* logging never breaks a scan or an action */ } }
  const script = (name) => join(scriptsDir, name)
  const hasPat = () => !!env?.AZURE_DEVOPS_EXT_PAT
  // The session list, or null when sessionsOf throws or answers something that is not an array. A failed read of the host's list normally comes back as [] (no session is listed, so no row gets a link and nothing is archived). fresh: a failed read is never answered from an older list (a session that has started running since would look idle and be archived).
  const sessionList = async (fresh = true) => { try { const l = await sessionsOf({ fresh }); return Array.isArray(l) ? l : null } catch { return null } }
  let lastSessionCount = 0 // the size of the session list the latest scan read (0 for an empty or unreadable one): an empty list cannot show that a PR has no session
  let lastTitleUnread = false // the latest scan's list held a row whose title could not be read (it fell back to the folder name): that row may be the PR's review session

  /** Runs a script with the PAT in the child's environment only. The answer is its parsed JSON array, or undefined for a failed, timed-out or unparsable run (logged without any output text). */
  async function runForArray(name, args, timeoutMs) {
    let res
    try { res = await run(script(name), args, { env, timeoutMs }) } catch { say(name + ' could not run'); return undefined }
    if (res?.code !== 0) { say(name + ' failed (exit ' + res?.code + (res?.timedOut ? ', timed out' : '') + ')'); return undefined }
    let out
    try { out = JSON.parse(res.stdout) } catch { say(name + ' printed no usable answer'); return undefined }
    if (!Array.isArray(out)) { say(name + ' printed no usable answer'); return undefined }
    return out
  }

  // ---- archive on approval ----
  let cursor = 0
  let archiveFlight

  /** The ids to ask about this pass: at most 30, rotating through the sessions so a PR that stays unapproved never starves the ones after it. */
  function nextBatch(ids) {
    const start = cursor % ids.length
    const batch = [...ids.slice(start), ...ids.slice(0, start)].slice(0, MAX_VOTE_IDS)
    cursor = start + batch.length
    return batch
  }

  const cooldowns = new Map() // prId -> time until which another re-review is refused (and the PR's session is not archived)
  const coolingDown = (prId) => now() < (cooldowns.get(prId) ?? -Infinity)
  const voteBackoff = new Map() // prId -> time before which the PR is not asked about again (it was found unapproved)
  let stopped = false // set by dispose(): no archive and no script run of the pass starts after it
  /** Archives the idle "Review PR <n>" sessions of the PRs the user approved (vote 5 or 10). Answers { archived: [prIds], sessionIds }; never rejects. skip: PR ids that need no lookup (the ones a fresh scan just listed). */
  async function archiveBody(given, skip) {
    const none = { archived: [], sessionIds: [] }
    if (typeof archiveSession !== 'function' || !hasPat()) return none
    if (stopped) return none
    // The candidates come from the normal (possibly cached) read; only the revalidation read after the votes is fresh.
    const list = given === undefined ? await sessionList(false) : given
    if (stopped) return none
    const reviews = list ? reviewSessionsOf(list) : []
    // The backoff map only keeps the PRs that are listed now. An empty list is a failed (unknown) read, not "nothing is listed": it prunes nothing.
    if (list?.length) {
      const listed = new Set(reviews.map((s) => s.prId))
      for (const id of voteBackoff.keys()) if (!listed.has(id)) voteBackoff.delete(id)
    }
    // A running session is skipped: the approval often comes from inside it, and it still has to print its summary. A PR found unapproved lately is not asked about again yet.
    const idle = reviews.filter((s) => !s.running && !skip?.has(s.prId) && !coolingDown(s.prId) && (voteBackoff.get(s.prId) ?? -Infinity) <= now())
    if (!idle.length) return none
    const batch = nextBatch([...new Set(idle.map((s) => s.prId))])
    const votes = await runForArray('votes.ps1', ['-Ids', batch.join(',')], votesTimeoutMs)
    if (!votes) return none
    const approved = new Set(votes.filter((v) => v && batch.includes(v.id) && isApprovedVote(v.myVote)).map((v) => v.id))
    for (const id of batch) if (!approved.has(id)) voteBackoff.set(id, now() + VOTE_BACKOFF_MS)
    const done = { archived: [], sessionIds: [] }
    const candidates = batch.filter((id) => approved.has(id))
    if (!candidates.length || stopped) return done
    // The list read at the start of the pass can be stale by now (the vote lookup takes a while): ONE fresh read serves every candidate, and a session must still be this exact review session and idle in it, or it is left alone. An unreadable read archives nothing.
    // A failed read normally comes back as [] (never null), and approved candidates exist, so an empty list is a failed read too: nothing is archived and the PRs are backed off like any other miss.
    const fresh = await sessionList()
    if (!fresh?.length) { for (const id of candidates) voteBackoff.set(id, now() + VOTE_BACKOFF_MS); return done }
    const stillIdle = reviewSessionsOf(fresh).filter((x) => !x.running)
    for (const prId of candidates) {
      if (coolingDown(prId)) { say('PR ' + prId + ' is in a re-review cooldown, kept'); continue } // a re-review may have been requested while the votes were read
      let tried = 0 // archives attempted for this PR this pass
      for (const s of idle.filter((x) => x.prId === prId)) {
        if (stopped) return done
        if (!stillIdle.some((x) => x.sessionId === s.sessionId && x.prId === s.prId)) { say('session of PR ' + prId + ' is no longer an idle review session, kept'); continue }
        tried++
        // the session was verified idle; stopActivity: true covers a queued prompt that started it since (the registry no-ops on an idle session)
        try { await archiveSession(s.sessionId, { stopActivity: true }) } catch { say('archiving the session of PR ' + prId + ' failed'); continue }
        done.sessionIds.push(s.sessionId)
        if (!done.archived.includes(prId)) done.archived.push(prId)
        say('archived session for PR ' + prId)
      }
      // Every archive failed or was refused (session-asking, pr-open, pr-guard-failed, no-registry): the PR is not asked about again every pass.
      if (tried && !done.archived.includes(prId)) voteBackoff.set(prId, now() + VOTE_BACKOFF_MS)
    }
    return done
  }
  const archivePass = (given, skip) => (archiveFlight ??= archiveBody(given, skip).catch(() => ({ archived: [], sessionIds: [] })).finally(() => { archiveFlight = undefined }))
  const archiveApproved = async () => ({ ok: true, archived: (await archivePass()).archived })

  // ---- scan ----
  async function scanBody() {
    if (!hasPat()) return { ok: false, error: 'no-pat' }
    const scanned = await runForArray('scan.ps1', [], scanTimeoutMs)
    if (!scanned) return { ok: false, error: 'scan-failed' }
    const sessions = await sessionList()
    lastSessionCount = sessions?.length ?? 0
    lastTitleUnread = !!sessions?.some((s) => s?.titleUnread === true)
    const listed = scanned.map(cleanRow).filter(Boolean)
    // The listed PRs have the vote 0 or -5 by construction, so they can never be approved: only the other review sessions are asked about.
    const { archived, sessionIds } = await archivePass(sessions, new Set(listed.map((r) => r.id)))
    const gone = new Set(sessionIds)
    const bySession = new Map()
    for (const s of sessions ? reviewSessionsOf(sessions).filter((x) => !gone.has(x.sessionId)) : []) if (!bySession.has(s.prId) || (!s.running && bySession.get(s.prId).running)) bySession.set(s.prId, s) // an idle session is the re-review target; a running one only when it is the only one
    const rows = listed.map((r) => decorate(r, bySession.get(r.id))).sort(compareRows)
    return { ok: true, scannedAt: now(), rows, ...(archived.length ? { archived } : {}) }
  }
  let scanFlight
  // Whatever goes wrong inside is a scan-failed: scan() never rejects.
  const doScan = async () => { try { return await scanBody() } catch { return { ok: false, error: 'scan-failed' } } }
  const scan = () => (scanFlight ??= doScan().finally(() => { scanFlight = undefined }))

  // ---- re-review ----
  /** Prompts the existing review session: steered in while it runs, queued while it is idle. */
  async function promptSession(row) {
    try { await sendPrompt(row.sessionId, rereviewText(row), row.sessionRunning ? 'steer' : 'queue', 'pr-follow-' + row.id + '-' + now()) } catch { return { result: 'failed' } }
    return { result: 'prompted', detail: row.sessionRunning ? 'session is running, prompt steered in' : 'prompt queued in the session' }
  }

  /** Waits until the todo that was added has really started (or failed); a todo in any other state leaves a card for the user. */
  async function waitForStart(todoId) {
    for (let i = 0; i < Math.ceil(startWaitMs / pollMs); i++) {
      let st
      try { st = todoStateOf(todoId) } catch { st = undefined }
      if (!st || st.state === 'started') return { result: 'session-started' }
      if (st.state === 'failed') return { result: 'failed' }
      if (st.state !== 'starting') return { result: 'session-queued', detail: 'the card waits for you in the queue' }
      await sleep(pollMs)
    }
    return { result: 'starting-slow', detail: 'the session is still starting' }
  }

  /** No session for the PR: a todo starts one. With a workspace named like the repo it starts at once; otherwise a card waits for the user to pick the workspace. */
  async function newSession(row) {
    const ws = workspaceIn(workspacesOf, row.repo)
    let res
    try { res = await addTodo(rereviewText(row, { fresh: true }), ws ? { workspaceId: ws.id } : {}) } catch { return { result: 'failed' } }
    if (!res?.ok) return { result: 'failed' }
    if (!ws) return { result: 'session-queued', detail: 'no workspace is named like the repo, pick one on the card' }
    return typeof todoStateOf === 'function' ? waitForStart(res.id) : { result: 'session-started' }
  }

  let rereviewing = false
  /** Refuses another re-review of the PR for `ms` (expired entries are dropped on the way). */
  function hold(prId, ms) {
    for (const [id, until] of cooldowns) if (until <= now()) cooldowns.delete(id)
    cooldowns.set(prId, now() + ms)
  }

  async function rereviewBody(prId) {
    if (coolingDown(prId)) return { ok: true, result: 'already-requested' }
    // The browser's rows are never trusted: the PR must still be in a fresh scan, and the prompt is built from that scan's row.
    const fresh = await scan()
    if (!fresh.ok) return fresh
    const row = fresh.rows.find((r) => r.id === prId)
    if (!row || rereviewText(row) === undefined) { hold(prId, rereviewCooldownMs); return { ok: true, result: 'changed' } } // a click per scan is the cost the short cooldown caps
    const linked = typeof row.sessionId === 'string'
    // Without a link the PR is taken to have no session; that is only believable from a list that holds sessions. An empty or unreadable list may be a failed read: no duplicate session is started (the user can retry).
    // Likewise a list with a row whose title could not be read: that row may be this PR's session, so no duplicate is started.
    const out = linked ? await promptSession(row) : !lastSessionCount ? { result: 'failed', detail: 'session list unavailable' } : lastTitleUnread ? { result: 'failed', detail: 'session titles unreadable' } : await newSession(row)
    say('re-review PR ' + prId + ' -> ' + out.result)
    // A queued card stays until the user picks a workspace: a second click must not add another card for the same PR. A failed try holds for the short cooldown too, so each click is not a full scan.
    hold(prId, out.result === 'session-queued' ? queuedCooldownMs : rereviewCooldownMs)
    return { ok: true, ...out }
  }

  /** Re-reviews one PR: the existing "Review PR <id>" session is prompted, or a new session is started. One at a time; never rejects. */
  async function rereview(prId) {
    if (!isPrId(prId)) return { ok: false, error: 'bad-input' }
    if (!hasPat()) return { ok: false, error: 'no-pat' }
    if (rereviewing) return { ok: false, error: 'busy' }
    rereviewing = true
    try { return await rereviewBody(prId) } catch { return { ok: true, result: 'failed' } } finally { rereviewing = false }
  }

  // ---- watcher ----
  let stopWatch
  /** Runs the archive pass every `minutes` minutes (a positive number; anything else schedules nothing). Starts once. Answers the function that stops it. */
  function startWatch(minutes) {
    if (stopWatch) return dispose
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return noop
    stopped = false
    stopWatch = every(() => archivePass(), minutes * 60_000)
    return dispose
  }
  function dispose() {
    stopped = true
    const stop = stopWatch
    stopWatch = undefined
    stop?.()
  }

  return { scan, rereview, archiveApproved, startWatch, dispose }
}
