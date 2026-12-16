import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { decorate, isEmail, safeName, promptText } from './pr-chase.js'

const MAX_ACTIONS = 30
const KINDS = new Set(['dm', 'merge', 'address', 'new-session'])
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const REPO = /^[A-Za-z0-9._-]{1,64}$/
const SHA1 = /^[0-9a-f]{40}$/
const GREETING_NAME = /^[\p{L}][\p{L}'’.-]{0,29}$/u
const withoutPat = (env) => Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => k.toUpperCase() !== 'AZURE_DEVOPS_EXT_PAT'))
const PR_URL = 'https://ingeniuxdev.visualstudio.com/DefaultCollection/Ingeniux/_git/'
const isPrId = (v) => Number.isInteger(v) && v > 0 && v < 1_000_000_000
// An action that was taken is remembered per PR + kind (+ reviewer) with the state it was taken in (class + scanned commit): it stays flagged across rescans and restarts until the PR's state changes or the PR is gone.
const MARK_KEY = /^\d{1,9}\|(?:dm|merge|address|new-session)\|[^|]{0,256}$/
const MAX_MARKS = 500
const MAX_SCANNED_KEYS = 10_000
const TAKEN = new Set(['done', 'prompted', 'session-started', 'starting-slow', 'session-queued'])
// A started or queued new-session creates the PR's session (then address is the offered action) and a gone session flips it back: either mark covers both.
const COVERS = { 'new-session': 'address', address: 'new-session' }
// What afterMerge may answer: done (PR sessions archived, follow-up started), offered (a PR session could not be archived: its Archive card is in the queue), retrying (a follow-up could not be reached yet, retried by dsh-hooks-tts). Anything else is failed.
const HANDOVER_OUTCOMES = new Set(['done', 'offered', 'retrying', 'failed', 'slow'])
const SCAN_PAGE = 100 // scan.ps1 reads at most this many PRs: a PR missing from a full page may only have fallen off it
const markKey = (id, kind, reviewer) => id + '|' + kind + '|' + (kind === 'dm' ? String(reviewer) : '')
// The commit part is bounded (a 40 hex sha, else empty) so the stored sig always passes the load-side length check in marksOf.
const sigOf = (r) => String(r.class).slice(0, 50) + '|' + (SHA1.test(String(r.sourceCommit ?? '')) ? r.sourceCommit : '')
/** The valid marks of a state object (validated first, then capped at MAX_MARKS); anything malformed is dropped (the file is untrusted data). */
function marksOf(st) {
  const out = {}
  const raw = st && typeof st === 'object' ? st.actioned : undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  let n = 0
  for (const k of Object.keys(raw).slice(0, MAX_SCANNED_KEYS)) {
    const m = raw[k]
    if (MARK_KEY.test(k) && m && typeof m === 'object' && Number.isFinite(m.at) && typeof m.sig === 'string' && m.sig.length <= 100) { out[k] = { at: m.at, sig: m.sig }; if (++n >= MAX_MARKS) break }
  }
  return out
}

/** Runs a PowerShell script with no shell; the child is killed at the timeout. Resolves { code, stdout } and never rejects. */
export function defaultRun(script, args, { env = process.env, timeoutMs = 90_000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile('pwsh', ['-NoProfile', '-File', script, ...args], { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '').slice(0, 200), timedOut: !!error?.killed })
    })
    child.stdin?.on('error', () => {}) // a child that dies first must not crash the host with EPIPE/EOF
    if (input !== undefined) child.stdin?.end(input, 'utf8'); else child.stdin?.end()
  })
}

export function createPrChase({ run = defaultRun, env = process.env, scriptsDir, rcEnvFile, now = Date.now, log = () => {}, io, sessionsOf = async () => [], workspacesOf = () => [], todoStateOf, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 500, startWaitMs = 120_000, sendPrompt = async () => { throw new Error('no controller') }, addTodo, afterMerge, afterMergeTimeoutMs = 60_000, stuckMinutes = 60, dmWindowMs = 4 * 3600_000, scanTimeoutMs = 90_000, mergeTimeoutMs = 150_000 }) {
  const say = (kind, prId, result) => { try { log('pr-chase: ' + kind + ' PR ' + prId + ' -> ' + result) } catch { /* logging never breaks an action */ } }
  const script = (n) => join(scriptsDir, n)
  let flight
  let acting = false

  /** The "PR <id>" session of a row (the running one first), from this app's sessions; undefined when there is none or the list cannot be read. */
  const sessionFor = (list, id) => {
    const mine = list.filter((s) => typeof s?.sessionId === 'string' && s.sessionId && new RegExp('^PR\\s+' + id + '(?!\\d)', 'i').test(String(s.title ?? '')))
    return mine.find((s) => s.running) ?? mine[0]
  }
  // null = the list could not be read: the scan then treats every row as "has a session" so no duplicate-prone create action is offered.
  const sessionList = async () => { try { const l = await sessionsOf(); return Array.isArray(l) ? l : null } catch { return null } }

  async function scanBody() {
    if (!env?.AZURE_DEVOPS_EXT_PAT) return { ok: false, error: 'no-pat' }
    let res
    try { res = await run(script('scan.ps1'), ['-StuckMinutes', String(Math.max(1, Math.floor(stuckMinutes)))], { env, timeoutMs: scanTimeoutMs }) } catch { return { ok: false, error: 'scan-failed' } }
    if (res?.code !== 0) { log('pr-chase: scan failed (exit ' + res?.code + (res?.timedOut ? ', timed out' : '') + (res?.stderr ? ', ' + String(res.stderr).replace(/\s+/g, ' ').trim() : '') + ')'); return { ok: false, error: 'scan-failed' } }
    let rows
    try { rows = JSON.parse(res.stdout) } catch { return { ok: false, error: 'scan-failed' } }
    if (!Array.isArray(rows)) return { ok: false, error: 'scan-failed' }
    // Rows that offer an action come first; within each group the newest PR id first.
    const sessions = await sessionList()
    const full = rows.length >= SCAN_PAGE
    const clean = applyMarks(full, rows.filter((r) => r && isPrId(r.id) && REPO.test(String(r.repo ?? ''))).map((r) => { const s = sessions ? sessionFor(sessions, r.id) : undefined; return decorate(r, sessions ? !!s : true, s) })).sort((a, b) => takeable(b) - takeable(a) || b.id - a.id)
    return { ok: true, scannedAt: now(), rows: clean }
  }
  // Whatever goes wrong inside (a malformed row, decorate, log) is a scan-failed: scan() and act() never reject.
  const doScan = async () => { try { return await scanBody() } catch { return { ok: false, error: 'scan-failed' } } }
  const scan = () => (flight ??= doScan().finally(() => { flight = undefined }))

  // mem is the in-process copy: the state when there is no state file, the last good state read or written otherwise. It is the fallback when the file exists but cannot be read (then the file is never written over, so a locked or damaged file is not wiped) and the source of truth while the last write failed (stale), until a write succeeds again.
  let mem = {}
  let unreadable = false
  let stale = false
  // Only what the runner understands is kept: the validated marks and the DM window entries (unknown keys of a damaged or hand-edited file are not carried along).
  const cleanState = (v) => {
    const out = {}
    if (!v || typeof v !== 'object' || Array.isArray(v)) return out
    for (const k of Object.keys(v).slice(0, MAX_SCANNED_KEYS)) if (k.length <= 300 && /^\d{1,9}\|/.test(k) && Number.isFinite(v[k])) out[k] = v[k]
    const marks = marksOf(v)
    if (Object.keys(marks).length) out.actioned = marks
    return out
  }
  const readState = () => {
    if (!io) return { ...mem }
    let v
    try { v = io.read?.(); unreadable = false } catch { unreadable = true; return { ...mem } } // the probe runs even while a write is pending, so an unreadable file is never written over
    if (stale) return { ...mem }
    mem = cleanState(v); return { ...mem }
  }
  const saveState = (st) => { mem = st; if (!io || unreadable) return; try { io.write?.(st); stale = false } catch { stale = true /* kept in memory, written again on the next save */ } }
  /** Read-modify-write on a fresh read, so a scan's pruning and an action's mark never overwrite each other. */
  const update = (fn) => { const st = readState(); fn(st); saveState(st) }
  /** Marks an action as taken; a DM's window entry (windowKey) goes into the same write, and DM window entries older than the window are dropped. */
  const markTaken = (row, a, windowKey) => update((st) => {
    const at = now()
    const marks = marksOf(st)
    const key = markKey(row.id, a.kind, a.reviewer)
    delete marks[key]
    while (Object.keys(marks).length >= MAX_MARKS) { const oldest = Object.keys(marks).reduce((x, y) => (marks[y].at < marks[x].at ? y : x)); delete marks[oldest] } // at the cap the oldest mark goes, never the one just written
    marks[key] = { at, sig: sigOf(row) }
    st.actioned = marks
    for (const k of Object.keys(st)) if (/^\d{1,9}\|/.test(k) && typeof st[k] === 'number' && at - st[k] >= dmWindowMs) delete st[k]
    if (windowKey) st[windowKey] = at
  })
  /** Drops the marks whose PR is gone or whose state changed (a successful scan only), then flags the offered actions that are still marked. */
  function applyMarks(fullPage, rows) {
    const marks = marksOf(readState())
    const byId = new Map(rows.map((r) => [r.id, r]))
    let dirty = false
    for (const k of Object.keys(marks)) { const r = byId.get(Number(k.split('|')[0])); if (r ? sigOf(r) !== marks[k].sig : !fullPage) { delete marks[k]; dirty = true } }
    if (dirty) update((s) => { if (Object.keys(marks).length) s.actioned = marks; else delete s.actioned })
    return rows.map((r) => ({ ...r, actions: r.actions.map((a) => { const m = marks[markKey(r.id, a.kind, a.reviewer)] ?? (COVERS[a.kind] ? marks[markKey(r.id, COVERS[a.kind])] : undefined); return m ? { ...a, actioned: { at: m.at } } : a }) }))
  }
  const takeable = (r) => r.actions.some((a) => !a.actioned)

  async function sendDm(row, email) {
    const key = row.id + '|' + email
    const last = readState()[key]
    if (now() - (typeof last === 'number' ? last : -Infinity) < dmWindowMs) return { result: 'already-pinged' }
    const rawName = row.reviewers.find((x) => x.email === email)?.name
    const token = typeof rawName === 'string' ? safeName(rawName).split(' ')[0] : ''
    const greeting = GREETING_NAME.test(token) ? 'Hi ' + token + ',' : 'Hi,' // anything that is not a plain name (@everyone, a URL, markup) is never echoed
    const text = greeting + ' the CI review is done on one of my PRs and it is waiting for your review whenever you have a minute.\n' + PR_URL + row.repo + '/pullrequest/' + row.id
    let res
    try { res = await run(script('dm.ps1'), ['-EnvFile', String(rcEnvFile), '-To', email], { env: withoutPat(env), timeoutMs: 60_000, input: JSON.stringify({ text }) }) } catch { return { result: 'dm-failed' } }
    if (res?.code !== 0) return { result: 'dm-failed' }
    return { result: 'done', windowKey: key } // act() records the window and the mark in one write
  }

  /** After a merge: hands the PR to afterMerge (dsh-hooks-tts: archives the "PR <id>" sessions, starts the "after PR <id>" session). Answers its outcome; 'failed' when it throws or answers anything unknown; 'slow' when it takes longer than afterMergeTimeoutMs (it keeps running). Never rejects. */
  async function handOver(prId) {
    let timer
    try {
      const answer = await Promise.race([Promise.resolve().then(() => afterMerge(prId)), new Promise((resolve) => { timer = setTimeout(() => resolve('slow'), afterMergeTimeoutMs); timer.unref?.() })])
      const out = HANDOVER_OUTCOMES.has(answer) ? answer : 'failed'
      if (out === 'failed' || out === 'slow') say('merge-handover', prId, out)
      return out
    } catch { say('merge-handover', prId, 'failed'); return 'failed' } finally { clearTimeout(timer) }
  }

  // The merge is pinned to the commit the scan saw: complete.ps1 refuses (source-moved) when the branch has moved since.
  async function merge(row) {
    if (typeof row.sourceCommit !== 'string' || !SHA1.test(row.sourceCommit)) return { result: 'changed', detail: 'no commit to pin' }
    let res
    try { res = await run(script('complete.ps1'), ['-PrId', String(row.id), '-Commit', row.sourceCommit], { env, timeoutMs: mergeTimeoutMs }) } catch { return { result: 'merge-rejected', detail: 'failed' } }
    let j; try { j = JSON.parse(String(res?.stdout ?? '').trim().split('\n').pop()) } catch { return { result: 'merge-rejected', detail: 'no answer from the script; check the PR' } }
    if (j?.status === 'completed') return { result: 'merged', detail: String(j.mergeCommit ?? '').slice(0, 12), ...(typeof afterMerge === 'function' ? { handover: await handOver(row.id) } : {}) }
    const why = j?.error ? String(j.error) + (j.detail ? ': ' + String(j.detail) : '') : 'still active, mergeStatus ' + String(j?.mergeStatus ?? 'unknown')
    return { result: 'merge-rejected', detail: why.replace(/\s+/g, ' ').slice(0, 200) }
  }

  /** The workspace a repo belongs to: the one whose title or folder is the repo name (whole word, any case); undefined when none or several. */
  const workspaceFor = (repo) => {
    let list = []; try { list = workspacesOf() ?? [] } catch { return undefined }
    const want = String(repo).toLowerCase()
    const hits = list.filter((w) => [w.title, String(w.path ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()].some((n) => String(n ?? '').toLowerCase() === want))
    return hits.length === 1 ? hits[0] : undefined
  }

  /** Prompts the PR's own session with the steps this PR needs. Sent at once: the user's Confirm in the PR chase dialog is the approval. */
  async function address(row) {
    if (!BRANCH.test(String(row.sourceBranch))) return { result: 'changed', detail: 'unusable branch name' }
    const target = sessionFor((await sessionList()) ?? [], row.id)
    if (!target) return { result: 'no-session' }
    try { await sendPrompt(target.sessionId, promptText(row), target.running ? 'steer' : 'queue', 'pr-chase-' + row.id + '-' + now()) } catch { return { result: 'failed' } }
    return { result: 'prompted', detail: target.running ? 'session is running, prompt steered in' : 'prompt queued in the session' }
  }

  /** No session for the PR: starts one. The workspace is the one named like the repo, so the task starts at once (and we wait here until it has really started or failed); otherwise a card waits for the user to pick the workspace. */
  async function newSession(row, step, j) {
    if (!BRANCH.test(String(row.sourceBranch))) return { result: 'changed', detail: 'unusable branch name' }
    const ws = workspaceFor(row.repo)
    let res; try { res = await addTodo(promptText(row, { fresh: true }), ws ? { workspaceId: ws.id } : {}) } catch { return { result: 'failed' } }
    if (!res?.ok) return { result: 'failed', detail: String(res?.error ?? 'failed').slice(0, 60) }
    if (!ws) return { result: 'session-queued', detail: 'no workspace is named ' + safeName(row.repo) + ', pick one on the card', todoId: res.id }
    if (typeof todoStateOf !== 'function') return { result: 'session-started', detail: ws.title }
    if (step) { step.result = 'starting'; step.detail = ws.title }
    const waitText = 'PR ' + row.id + ': waiting for the session to start in ' + safeName(ws.title)
    if (j) addEvent(j, waitText)
    for (let i = 0; i < Math.ceil(startWaitMs / pollMs); i++) {
      if (j) j.message = waitText + ' (' + Math.max(0, Math.round((now() - (step?.startedAt ?? now())) / 1000)) + ' s)'
      let st; try { st = todoStateOf(res.id) } catch { st = undefined }
      if (!st || st.state === 'started') return { result: 'session-started', detail: ws.title }
      if (st.state === 'failed') return { result: 'failed', detail: String(st.error ?? 'the session did not start').slice(0, 120) }
      if (st.state !== 'starting') return { result: 'session-queued', detail: 'the card waits for you in the queue', todoId: res.id }
      await sleep(pollMs)
    }
    return { result: 'starting-slow', detail: ws.title }
  }

  const dupKey = (a) => markKey(a.prId, a.kind, a.reviewer)
  const uniqueOf = (actions) => { const seen = new Set(); return actions.filter((a) => { const k = dupKey(a); if (seen.has(k)) return false; seen.add(k); return true }) } // a repeat of the same action is skipped silently
  const WORDS = { dm: 'sending the DM', merge: 'merging', address: 'prompting the session', 'new-session': 'starting a session' }
  const LABELS = { dm: 'DM', merge: 'merge', address: 'prompt', 'new-session': 'new session' }
  const MAX_EVENTS = 60
  const oneLine = (s) => String(s ?? '').replace(/[^\s@]*@[^\s@]*/g, '…').replace(/\s+/g, ' ').trim().slice(0, 160) // any token with an @ is cut out: no address reaches the log or the live message, whatever the source text
  /** Appends a line to the job's log (oldest dropped past MAX_EVENTS). */
  function addEvent(j, text) { j.events.push({ at: now(), text: oneLine(text) }); while (j.events.length > MAX_EVENTS) j.events.shift() }
  /** What the step is doing now: a DM names the reviewer's first name when it is a plain name (never the address). */
  const doingText = (a, row) => {
    let who = ''
    if (a.kind === 'dm') { const tok = safeName(row?.reviewers?.find((x) => x.email === a.reviewer)?.name ?? '').split(' ')[0]; who = ' to ' + (GREETING_NAME.test(tok) ? tok : 'the reviewer') }
    return 'PR ' + a.prId + ': ' + WORDS[a.kind] + who
  }
  const validate = (actions) => {
    if (!Array.isArray(actions) || !actions.length) return { ok: false, error: 'bad-input' }
    if (actions.length > MAX_ACTIONS) return { ok: false, error: 'too-many' }
    for (const a of actions) {
      if (!a || !KINDS.has(a.kind) || !isPrId(a.prId)) return { ok: false, error: 'bad-input' }
      if (a.kind === 'dm' && !isEmail(a.reviewer)) return { ok: false, error: 'bad-input' }
    }
    return undefined
  }

  /** The re-validated run. With a job (start()), each step reports pending -> running -> done and the job carries a one-line message, so the dialog can show what is going on. */
  async function execute(actions, j) {
    if (j) { j.message = 'Re-scanning your PRs before acting…'; addEvent(j, 'Re-scanning your PRs before acting') }
    const fresh = await scan()
    if (!fresh.ok) return fresh
    const byId = new Map(fresh.rows.map((r) => [r.id, r]))
    const results = []
    for (const [n, a] of uniqueOf(actions).entries()) {
      const row = byId.get(a.prId)
      const step = j?.steps[n]
      if (step) { step.status = 'running'; step.startedAt = now(); const doing = doingText(a, row) + ' (' + (n + 1) + ' of ' + j.steps.length + ')'; j.message = doing + '…'; addEvent(j, doing) }
      const fits = row?.actions.find((x) => x.kind === a.kind && (a.kind !== 'dm' || x.reviewer === a.reviewer))
      let raw
      if (!row || !fits) raw = { result: 'changed', detail: row ? row.status : 'no longer an active PR of yours' }
      else if (fits.actioned) raw = { result: 'already-actioned' }
      else if (a.kind === 'dm') raw = await sendDm(row, a.reviewer)
      else if (a.kind === 'merge') raw = await merge(row)
      else if (a.kind === 'new-session') raw = await newSession(row, step, j)
      else raw = await address(row)
      const { windowKey, ...out } = raw
      if (row && fits && TAKEN.has(out.result)) markTaken(row, a, windowKey)
      say(a.kind, a.prId, out.result)
      if (step) { Object.assign(step, out, { status: 'done', endedAt: now() }); addEvent(j, 'PR ' + a.prId + ' ' + LABELS[a.kind] + ': ' + out.result + (out.detail && a.kind !== 'dm' ? ' ' + out.detail : '')); j.message = 'PR ' + a.prId + ' ' + LABELS[a.kind] + ': ' + out.result }
      results.push({ prId: a.prId, kind: a.kind, ...(a.kind === 'dm' ? { reviewer: a.reviewer } : {}), ...out })
    }
    return { ok: true, results }
  }

  async function act(actions) {
    const bad = validate(actions); if (bad) return bad
    if (acting) return { ok: false, error: 'busy' }
    acting = true
    try { return await execute(actions) } finally { acting = false }
  }

  let job
  let jobSeq = 0
  const snapshot = (j) => (j ? { id: j.id, state: j.state, message: oneLine(j.message), startedAt: j.startedAt, now: now(), events: j.events.map((e) => ({ ...e })), ...(j.error ? { error: j.error } : {}), steps: j.steps.map((s) => ({ ...s })) } : undefined)
  /** Starts the same run in the background and answers at once with the job: { ok, job } (the steps all pending). progress() reads it while it runs and after it ended (until the next start). */
  function start(actions) {
    const bad = validate(actions); if (bad) return bad
    if (acting) return { ok: false, error: 'busy' }
    acting = true
    const j = { id: ++jobSeq, state: 'running', message: 'Starting…', startedAt: now(), events: [], steps: uniqueOf(actions).map((a) => ({ prId: a.prId, kind: a.kind, ...(a.kind === 'dm' ? { reviewer: a.reviewer } : {}), status: 'pending' })) }
    job = j
    execute(actions, j).then((r) => { if (!r.ok) j.error = r.error }, () => { j.error = 'failed' }).finally(() => { j.state = 'done'; j.message = j.error ? 'Stopped: ' + j.error : 'Done'; addEvent(j, j.message); acting = false })
    return { ok: true, job: snapshot(j) }
  }
  const progress = () => ({ ok: true, job: snapshot(job) })

  return { scan, act, start, progress }
}
