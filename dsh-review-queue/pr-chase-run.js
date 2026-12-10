import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { decorate, isEmail, safeName } from './pr-chase.js'

const MAX_ACTIONS = 30
const KINDS = new Set(['dm', 'merge', 'fix-conflicts', 'new-session'])
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const REPO = /^[A-Za-z0-9._-]{1,64}$/
const SHA1 = /^[0-9a-f]{40}$/
const GREETING_NAME = /^[\p{L}][\p{L}'’.-]{0,29}$/u
const withoutPat = (env) => Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => k.toUpperCase() !== 'AZURE_DEVOPS_EXT_PAT'))
const PR_URL = 'https://ingeniuxdev.visualstudio.com/DefaultCollection/Ingeniux/_git/'
const isPrId = (v) => Number.isInteger(v) && v > 0 && v < 1_000_000_000

/** Runs a PowerShell script with no shell; the child is killed at the timeout. Resolves { code, stdout } and never rejects. */
export function defaultRun(script, args, { env = process.env, timeoutMs = 90_000, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile('pwsh', ['-NoProfile', '-File', script, ...args], { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? '') })
    })
    child.stdin?.on('error', () => {}) // a child that dies first must not crash the host with EPIPE/EOF
    if (input !== undefined) child.stdin?.end(input, 'utf8'); else child.stdin?.end()
  })
}

export function createPrChase({ run = defaultRun, env = process.env, scriptsDir, rcEnvFile, now = Date.now, log = () => {}, io, sessionsOf = async () => [], addTodo, stuckMinutes = 60, dmWindowMs = 4 * 3600_000, scanTimeoutMs = 90_000, mergeTimeoutMs = 150_000 }) {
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
    if (res?.code !== 0) { log('pr-chase: scan failed (exit ' + res?.code + ')'); return { ok: false, error: 'scan-failed' } }
    let rows
    try { rows = JSON.parse(res.stdout) } catch { return { ok: false, error: 'scan-failed' } }
    if (!Array.isArray(rows)) return { ok: false, error: 'scan-failed' }
    // Rows that offer an action come first; within each group the newest PR id first.
    const sessions = await sessionList()
    const clean = rows.filter((r) => r && isPrId(r.id) && REPO.test(String(r.repo ?? ''))).map((r) => { const s = sessions ? sessionFor(sessions, r.id) : undefined; return decorate(r, sessions ? !!s : true, s) }).sort((a, b) => (b.actions.length > 0) - (a.actions.length > 0) || b.id - a.id)
    return { ok: true, scannedAt: now(), rows: clean }
  }
  // Whatever goes wrong inside (a malformed row, decorate, log) is a scan-failed: scan() and act() never reject.
  const doScan = async () => { try { return await scanBody() } catch { return { ok: false, error: 'scan-failed' } } }
  const scan = () => (flight ??= doScan().finally(() => { flight = undefined }))

  const dmState = () => { try { const v = io?.read?.(); return v && typeof v === 'object' ? { ...v } : {} } catch { return {} } }

  async function sendDm(row, email) {
    const st = dmState(); const key = row.id + '|' + email
    if (now() - (st[key] ?? -Infinity) < dmWindowMs) return { result: 'already-pinged' }
    const rawName = row.reviewers.find((x) => x.email === email)?.name
    const token = typeof rawName === 'string' ? safeName(rawName).split(' ')[0] : ''
    const greeting = GREETING_NAME.test(token) ? 'Hi ' + token + ',' : 'Hi,' // anything that is not a plain name (@everyone, a URL, markup) is never echoed
    const text = greeting + ' the CI review is done on one of my PRs and it is waiting for your review whenever you have a minute.\n' + PR_URL + row.repo + '/pullrequest/' + row.id
    let res
    try { res = await run(script('dm.ps1'), ['-EnvFile', String(rcEnvFile), '-To', email], { env: withoutPat(env), timeoutMs: 60_000, input: JSON.stringify({ text }) }) } catch { return { result: 'dm-failed' } }
    if (res?.code !== 0) return { result: 'dm-failed' }
    st[key] = now(); try { io?.write?.(st) } catch { /* the window just is not remembered */ }
    return { result: 'done' }
  }

  // The merge is pinned to the commit the scan saw: complete.ps1 refuses (source-moved) when the branch has moved since.
  async function merge(row) {
    if (typeof row.sourceCommit !== 'string' || !SHA1.test(row.sourceCommit)) return { result: 'changed', detail: 'no commit to pin' }
    let res
    try { res = await run(script('complete.ps1'), ['-PrId', String(row.id), '-Commit', row.sourceCommit], { env, timeoutMs: mergeTimeoutMs }) } catch { return { result: 'merge-rejected', detail: 'failed' } }
    let j; try { j = JSON.parse(String(res?.stdout ?? '').trim().split('\n').pop()) } catch { return { result: 'merge-rejected', detail: 'no answer from the script; check the PR' } }
    if (j?.status === 'completed') return { result: 'merged', detail: String(j.mergeCommit ?? '').slice(0, 12) }
    const why = j?.error ? String(j.error) + (j.detail ? ': ' + String(j.detail) : '') : 'still active, mergeStatus ' + String(j?.mergeStatus ?? 'unknown')
    return { result: 'merge-rejected', detail: why.replace(/\s+/g, ' ').slice(0, 200) }
  }

  const fixText = (r) => 'From the PR chase tab of the review queue: PR ' + r.id + ' (repo ' + r.repo + ', project Ingeniux, org ingeniuxdev) now has merge conflicts with develop. Branch: ' + r.sourceBranch + '. Please do this now: find your worktree for this branch, fetch origin develop, merge it into the branch, resolve the conflicts keeping both sides\' intent (shared files such as trackers: keep every other ticket\'s rows and re-add yours; a binary xlsx: take develop\'s version and re-add your row), run only the affected specs, push, confirm mergeStatus=succeeded on ADO, and report the new head and whether the reviewer vote is still 10. No git commit except via smart-commit. Do not merge the PR yourself.'

  // The first line becomes the session title ("PR <id> ..."), so the PR's session is found again by that number. Only the id, repo, branch and counts go in: never ADO text.
  const newSessionText = (r) => 'PR ' + r.id + ': handle the open review threads and merge conflicts (repo ' + r.repo + ')\n\nFrom the PR chase tab of the review queue. Azure DevOps PR ' + r.id + ' (repo ' + r.repo + ', project Ingeniux, org ingeniuxdev), branch ' + r.sourceBranch + ', status: ' + r.status + '. Use the ado-pr-implement skill to evaluate and resolve its active review threads, and if it has merge conflicts with develop, merge develop into the branch and resolve them keeping both sides\' intent. Run only the affected specs, push, and report the new head. No git commit except via smart-commit. Do not merge the PR yourself.'

  async function newSession(row) {
    if (!BRANCH.test(String(row.sourceBranch))) return { result: 'changed', detail: 'unusable branch name' }
    let res; try { res = await addTodo(newSessionText(row), {}) } catch { return { result: 'failed' } }
    return res?.ok ? { result: 'session-queued' } : { result: 'failed', detail: String(res?.error ?? 'failed').slice(0, 60) }
  }

  async function fix(row) {
    if (!BRANCH.test(String(row.sourceBranch))) return { result: 'changed', detail: 'unusable branch name' }
    const target = sessionFor((await sessionList()) ?? [], row.id)
    if (!target) return { result: 'no-session' }
    let res; try { res = await addTodo(fixText(row), { followUp: target.sessionId, ...(target.running ? { mode: 'steer' } : {}) }) } catch { return { result: 'failed' } }
    return res?.ok ? { result: 'queued' } : { result: 'failed', detail: String(res?.error ?? 'failed').slice(0, 60) }
  }

  async function act(actions) {
    if (!Array.isArray(actions) || !actions.length) return { ok: false, error: 'bad-input' }
    if (actions.length > MAX_ACTIONS) return { ok: false, error: 'too-many' }
    for (const a of actions) {
      if (!a || !KINDS.has(a.kind) || !isPrId(a.prId)) return { ok: false, error: 'bad-input' }
      if (a.kind === 'dm' && !isEmail(a.reviewer)) return { ok: false, error: 'bad-input' }
    }
    if (acting) return { ok: false, error: 'busy' }
    acting = true
    try {
      const fresh = await scan()
      if (!fresh.ok) return fresh
      const byId = new Map(fresh.rows.map((r) => [r.id, r]))
      const results = []
      const seen = new Set()
      for (const a of actions) {
        const dup = a.prId + '|' + a.kind + '|' + (a.kind === 'dm' ? a.reviewer : '')
        if (seen.has(dup)) continue // a repeat of the same action is skipped silently
        seen.add(dup)
        const row = byId.get(a.prId)
        const fits = row?.actions.find((x) => x.kind === a.kind && (a.kind !== 'dm' || x.reviewer === a.reviewer))
        let out
        if (!row || !fits) out = { result: 'changed', detail: row ? row.status : 'no longer an active PR of yours' }
        else if (a.kind === 'dm') out = await sendDm(row, a.reviewer)
        else if (a.kind === 'merge') out = await merge(row)
        else if (a.kind === 'new-session') out = await newSession(row)
        else out = await fix(row)
        say(a.kind, a.prId, out.result)
        results.push({ prId: a.prId, kind: a.kind, ...(a.kind === 'dm' ? { reviewer: a.reviewer } : {}), ...out })
      }
      return { ok: true, results }
    } finally { acting = false }
  }

  return { scan, act }
}
