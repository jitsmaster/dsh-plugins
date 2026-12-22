import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyLog, reasonText, scanSessionLogs, createPausedTracker, createDismissals, STALE_MS } from '../paused.js'
import { cutOff, finished, log, tmpRoot, writeLog } from './paused-helpers.mjs'

// Sessions stopped by an auth / token error of Claude Code are stopped exactly like a limit stop: kind 'limit', cause 'auth'.
const OAUTH_MSG = 'Claude Code failed (success: Failed to authenticate: OAuth session expired and could not be refreshed)'
const SESSION_MSG = "Claude Code failed (success: You've hit your session limit · resets 1pm (America/Los_Angeles))"
const errEnd = (message, code = 'PROVIDER_ERROR') => ({ kind: 'error', error: { code, message } })
const ended = (reason) => [log.head(), log.turnStart(1), log.user('hi'), log.assistant('hello'), log.turnEnd(1, reason)]

test('auth: the real OAuth-expired error (PROVIDER_ERROR) is a limit-kind stop with cause auth', () => {
  const c = classifyLog(ended(errEnd(OAUTH_MSG)))
  assert.deepEqual(c.kinds, ['limit'])
  assert.equal(c.limitCause, 'auth')
  assert.equal(c.limitResetText, undefined)
})

test('auth: the other login / token failures Claude Code can print are auth stops (code AUTH or PROVIDER_ERROR)', () => {
  const messages = [
    ['Claude Code failed (success: Invalid API key · Please run /login)', 'AUTH'],
    ['Claude Code failed (success: Not logged in · Please run /login)', 'AUTH'],
    ['Claude Code failed (success: OAuth token has expired. Please obtain a new token or refresh your existing token.)', 'AUTH'],
    ['Claude Code failed (success: OAuth token revoked · Please run /login)', 'PROVIDER_ERROR'],
    ['Claude Code failed (success: API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}})', 'AUTH'],
    ['Claude Code failed (error_during_execution: Failed to authenticate. API Error: 401)', 'PROVIDER_ERROR'],
    ['Claude Code exited with code 1: Invalid API key · Please run /login', 'PROVIDER_ERROR'],
    ['Claude Code failed (success: Your account does not have access to Claude Code. Please run /login.)', 'AUTH'],
  ]
  for (const [message, code] of messages) {
    const c = classifyLog(ended(errEnd(message, code)))
    assert.deepEqual(c.kinds, ['limit'], message)
    assert.equal(c.limitCause, 'auth', message)
  }
})

test('auth: the session-limit message stays a plain limit stop (no cause), and wins over auth words', () => {
  const c = classifyLog(ended(errEnd(SESSION_MSG)))
  assert.deepEqual(c.kinds, ['limit'])
  assert.equal(c.limitCause, undefined)
  assert.equal(c.limitResetText, '1pm (America/Los_Angeles)')
  const both = classifyLog(ended(errEnd("Claude Code failed (success: You've hit your session limit; please run /login)")))
  assert.equal(both.limitCause, undefined)
})

test('auth: transient 429 rate limits, overload, other providers and ordinary ends are not stops', () => {
  const none = [
    errEnd("Claude Code failed (success: API Error: 429 This request would exceed your account's rate limit. Please try again later.)", 'RATE_LIMIT'),
    errEnd('Claude Code failed (success: Overloaded)', 'SERVER'),
    errEnd('Claude Code timed out after 1800000ms', 'TIMEOUT'),
    errEnd('401 Unauthorized: the key for this other provider is wrong', 'AUTH'), // not Claude Code: switching the Claude account cannot fix it
    errEnd('authentication failed in my tool output'),
    { kind: 'completed' },
    { kind: 'interrupted' },
  ]
  for (const r of none) {
    const c = classifyLog(ended(r))
    assert.ok(!c.kinds.includes('limit'), JSON.stringify(r))
    assert.equal(c.limitCause, undefined)
  }
})

test('auth: only Claude Code\'s own sign-in phrases count: a /login path, "session expired", "not logged in", "authentication" or a 401 from a tool, MCP server or stderr is not a stop', () => {
  const none = [
    'Claude Code exited with code 1: GET https://example.com/login 404 Not Found',
    'Claude Code exited with code 1: MCP server "github": 401 Unauthorized',
    'Claude Code failed (success: the tool returned 401 Unauthorized for https://api.example.com)',
    'Claude Code exited with code 1: Your web session expired, please reload',
    'Claude Code exited with code 1: Not logged in to the Docker registry',
    'Claude Code exited with code 1: authentication failed for remote origin',
    'Claude Code failed (success: tool error: authentication_error from the staging API)',
    'Claude Code failed (success: Invalid authentication for npm publish)',
    'Claude Code exited with code 1: token has expired for the artifact feed',
  ]
  for (const message of none) {
    for (const code of ['PROVIDER_ERROR', 'AUTH']) {
      const c = classifyLog(ended(errEnd(message, code)))
      assert.ok(!c.kinds.includes('limit'), message)
    }
  }
})

test('auth: the turn end must carry a code Claude Code sets for these failures (AUTH or PROVIDER_ERROR), not a timeout, rate limit or abort', () => {
  for (const code of ['TIMEOUT', 'RATE_LIMIT', 'SERVER', 'ABORTED', 'CONTEXT_WINDOW_EXCEEDED']) {
    const c = classifyLog(ended(errEnd(OAUTH_MSG, code)))
    assert.ok(!c.kinds.includes('limit'), code)
  }
  assert.deepEqual(classifyLog(ended(errEnd(OAUTH_MSG, 'AUTH'))).kinds, ['limit'])
})

test('auth: an earlier auth error followed by a later successful turn, or an open turn, is not a stop', () => {
  const first = ended(errEnd(OAUTH_MSG))
  assert.deepEqual(classifyLog([...first, log.turnStart(2), log.turnEnd(2)]).kinds, [])
  assert.deepEqual(classifyLog([...first, log.turnStart(2)]).kinds, ['open-turn'])
})

test('reasonText: an auth stop says so, with no usage-limit wording', () => {
  assert.equal(reasonText({ kinds: ['limit'], pending: 0, limitCause: 'auth' }), 'Stopped by a Claude sign-in or token error')
  assert.equal(reasonText({ kinds: ['limit'], pending: 0 }), 'Stopped by the Claude usage limit')
})

// ---- live sessions ---------------------------------------------------------------------------------------------------

test('scan: a live session is listed when its last turn ended on a limit or auth error, never for the other kinds, never while running', async (t) => {
  const root = tmpRoot(t)
  const now = 10_000_000_000
  const old = { mtimeMs: now - STALE_MS - 5000 }
  writeLog(root, 'live-limit', [ended(errEnd(SESSION_MSG))], old)
  writeLog(root, 'live-auth', [ended(errEnd(OAUTH_MSG))], old)
  writeLog(root, 'live-running', [ended(errEnd(OAUTH_MSG))], old) // the app says it is working on a new turn now
  writeLog(root, 'live-fresh', [ended(errEnd(OAUTH_MSG))], { mtimeMs: now - 1000 })
  writeLog(root, 'live-open', cutOff(), old) // an open turn of a live session is live work
  writeLog(root, 'live-done', finished(), old)
  writeLog(root, 'live-inbox', [[...ended(errEnd(OAUTH_MSG)), log.splice('next-turn', 0, 0, [log.queued('later')])]], old)
  writeLog(root, 'live-sub', [[log.head({ origin: 'subagent' }), log.turnStart(1), log.turnEnd(1, errEnd(OAUTH_MSG))]], old)
  writeLog(root, 'live-archived', [ended(errEnd(OAUTH_MSG))], old)
  const ids = ['live-limit', 'live-auth', 'live-running', 'live-fresh', 'live-open', 'live-done', 'live-inbox', 'live-sub', 'live-archived']
  const r = await scanSessionLogs({
    root, now, startedAt: now - 3_600_000, liveIds: new Set(ids), runningIds: () => new Set(['live-running']), skipIds: new Set(['live-archived']),
  })
  assert.deepEqual(r.candidates.map((c) => c.sessionId).sort(), ['live-auth', 'live-fresh', 'live-inbox', 'live-limit'])
  const by = Object.fromEntries(r.candidates.map((c) => [c.sessionId, c]))
  assert.deepEqual(by['live-limit'].kinds, ['limit'])
  assert.equal(by['live-limit'].limitCause, undefined)
  assert.deepEqual(by['live-auth'].kinds, ['limit'])
  assert.equal(by['live-auth'].limitCause, 'auth')
  assert.match(by['live-auth'].reason, /sign-in or token error/)
  assert.deepEqual(by['live-inbox'].kinds, ['limit'], 'a live session is listed for the stop only, not for a queued message')
  assert.equal(by['live-inbox'].pending, 0)
})

test('scan: a live session that is not live (no liveIds) still keeps every kind as before', async (t) => {
  const root = tmpRoot(t)
  const now = 10_000_000_000
  writeLog(root, 'inbox', [[...ended(errEnd(OAUTH_MSG)), log.splice('next-turn', 0, 0, [log.queued('later')])]], { mtimeMs: now - STALE_MS - 5000 })
  const r = await scanSessionLogs({ root, now, startedAt: now - 3_600_000 })
  assert.deepEqual(r.candidates[0].kinds, ['limit', 'pending-inbox'])
})

test('scan: runningIds that throws or is missing lists no live session as running (the log decides)', async (t) => {
  const root = tmpRoot(t)
  const now = 10_000_000_000
  writeLog(root, 's1', [ended(errEnd(OAUTH_MSG))], { mtimeMs: now - STALE_MS - 5000 })
  const r = await scanSessionLogs({ root, now, startedAt: now - 3_600_000, liveIds: new Set(['s1']), runningIds: () => { throw new Error('boom') } })
  assert.deepEqual(r.candidates.map((c) => c.sessionId), ['s1'])
})

test('scan: a loaded session is decoded only up to maxLiveLogBytes (a huge log is not read at all); a normal one still is, and a log that is not loaded keeps the large cap', async (t) => {
  const { randomBytes } = await import('node:crypto')
  const { readFile } = await import('node:fs/promises')
  const root = tmpRoot(t)
  const now = 10_000_000_000
  const old = { mtimeMs: now - STALE_MS - 5000 }
  const big = [[log.head(), log.turnStart(1), log.user(randomBytes(30_000).toString('hex')), log.assistant('hello'), log.turnEnd(1, errEnd(OAUTH_MSG))]]
  writeLog(root, 'normal', [ended(errEnd(OAUTH_MSG))], old)
  writeLog(root, 'huge-live', big, old)
  writeLog(root, 'huge-idle', big, old)
  const reads = []
  const fs = { readFile: async (p) => { reads.push(p); return readFile(p) } }
  const r = await scanSessionLogs({ root, now, startedAt: now - 3_600_000, liveIds: new Set(['normal', 'huge-live']), maxLiveLogBytes: 20_000, fs })
  assert.deepEqual(r.candidates.map((c) => c.sessionId).sort(), ['huge-idle', 'normal'])
  assert.equal(reads.some((p) => p.includes('huge-live')), false, 'the huge loaded log is never read or decoded')
})

// ---- cheap rescans ---------------------------------------------------------------------------------------------------

test('scan cache: an unchanged log is not read or decoded again; a rewritten one is', async (t) => {
  const root = tmpRoot(t)
  const now = 10_000_000_000
  const file = writeLog(root, 'a', [ended(errEnd(OAUTH_MSG))], { mtimeMs: now - STALE_MS - 5000 })
  writeLog(root, 'b', [ended(errEnd(SESSION_MSG))], { mtimeMs: now - STALE_MS - 5000 })
  const cache = new Map()
  const reads = []
  const { readFile } = await import('node:fs/promises')
  const fs = { readFile: async (p) => { reads.push(p); return readFile(p) } }
  const scan = () => scanSessionLogs({ root, now, startedAt: now - 3_600_000, cache, fs })
  const first = await scan()
  assert.equal(reads.length, 2)
  const second = await scan()
  assert.equal(reads.length, 2, 'nothing read on the second scan')
  assert.deepEqual(second.candidates, first.candidates)
  const { utimesSync } = await import('node:fs')
  utimesSync(file, (now - STALE_MS - 1000) / 1000, (now - STALE_MS - 1000) / 1000)
  await scan()
  assert.equal(reads.length, 3, 'only the changed log is read again')
})

test('scan cache: forgets sessions that are gone from the folder', async (t) => {
  const root = tmpRoot(t)
  const now = 10_000_000_000
  const a = writeLog(root, 'a', [ended(errEnd(OAUTH_MSG))], { mtimeMs: now - STALE_MS - 5000 })
  writeLog(root, 'b', [ended(errEnd(OAUTH_MSG))], { mtimeMs: now - STALE_MS - 5000 })
  const cache = new Map()
  await scanSessionLogs({ root, now, startedAt: now - 3_600_000, cache })
  assert.equal(cache.size, 2)
  const { rmSync } = await import('node:fs')
  const { dirname } = await import('node:path')
  rmSync(dirname(a), { recursive: true, force: true })
  await scanSessionLogs({ root, now, startedAt: now - 3_600_000, cache })
  assert.equal(cache.size, 1)
})

// ---- the tracker -------------------------------------------------------------------------------------------------------

const memStore = () => {
  const items = []
  return {
    items,
    list: () => items.filter((i) => i.status === 'open'),
    add: (i) => { items.push({ ...i, id: 'i' + (items.length + 1), status: 'open' }) },
    update: (id, p) => { Object.assign(items.find((i) => i.id === id), p) },
    resolve: (id) => { items.find((i) => i.id === id).status = 'done'; return true },
  }
}
const cand = (id, over = {}) => ({ sessionId: id, cwd: 'D:/w', title: 'T', lastWrite: 5, kinds: ['limit'], reason: 'r', turn: 1, danglingCalls: [], pending: 0, lastUser: '', lastAssistant: '', ...over })

test('tracker: the item payload carries limitCause for an auth stop, and the pinned card counts the auth stops', async () => {
  const store = memStore()
  let cands = [cand('s1', { limitCause: 'auth' }), cand('s2', { limitResetText: '1pm' }), cand('s3', { limitCause: 'auth' })]
  const tracker = createPausedTracker({ store, scan: async () => ({ ok: true, candidates: cands }), dismissals: createDismissals() })
  await tracker.scan()
  const sessions = store.items.filter((i) => i.sessionId)
  assert.equal(sessions.find((i) => i.sessionId === 's1').payload.limitCause, 'auth')
  assert.equal('limitCause' in sessions.find((i) => i.sessionId === 's2').payload, false)
  const pinned = store.items.find((i) => !i.sessionId)
  assert.equal(pinned.payload.count, 3)
  assert.equal(pinned.payload.authCount, 2)
  cands = [cand('s2', { limitResetText: '1pm' })]
  await tracker.scan()
  assert.equal(store.items.find((i) => !i.sessionId).payload.authCount, 0)
})

test('tracker: the pinned card is titled for what stopped the sessions (usage limit, sign-in error, both), and the title follows the counts', async () => {
  const store = memStore()
  let cands = [cand('s1', { limitCause: 'auth' }), cand('s3', { limitCause: 'auth' })]
  const tracker = createPausedTracker({ store, scan: async () => ({ ok: true, candidates: cands }), dismissals: createDismissals() })
  const title = () => store.items.find((i) => !i.sessionId).sessionTitle
  await tracker.scan()
  assert.equal(title(), 'Sign-in expired')
  cands = [cand('s1', { limitCause: 'auth' }), cand('s2', { limitResetText: '1pm' })]
  await tracker.scan()
  assert.equal(title(), 'Session limit or sign-in expired')
  cands = [cand('s2', { limitResetText: '1pm' })]
  await tracker.scan()
  assert.equal(title(), 'Session limit reached')
})

// ---- a stop just before an account switch ----------------------------------------------------------------------------

test('scan: a turn that just ended on a limit or sign-in error is listed at once (it is over); other fresh logs still wait', async (t) => {
  const root = tmpRoot(t)
  const now = 10_000_000_000
  const fresh = { mtimeMs: now - 1000 }
  writeLog(root, 'limit', [ended(errEnd(SESSION_MSG))], fresh)
  writeLog(root, 'auth-queued', [[...ended(errEnd(OAUTH_MSG)), log.splice('next-turn', 0, 0, [log.queued('later')])]], fresh)
  writeLog(root, 'open', cutOff(), fresh)
  writeLog(root, 'inbox', [[log.head(), log.turnStart(1), log.turnEnd(1), log.splice('next-turn', 0, 0, [log.queued('x')])]], fresh)
  const r = await scanSessionLogs({ root, now, startedAt: now - 3_600_000 })
  assert.deepEqual(r.candidates.map((c) => c.sessionId).sort(), ['auth-queued', 'limit'])
  for (const c of r.candidates) { assert.deepEqual(c.kinds, ['limit']); assert.equal(c.pending, 0) }
})

test('auth: a low credit balance and Claude Code\'s organization refusals are account stops too', () => {
  const messages = [
    ['Claude Code failed (success: Credit balance is too low)', 'PROVIDER_ERROR'],
    ['Claude Code failed (success: API Error: 400 {"type":"error","error":{"message":"Your credit balance is too low to access the Anthropic API."}})', 'PROVIDER_ERROR'],
    ['Claude Code failed (success: API Error: 403 OAuth authentication is currently not allowed for this organization)', 'AUTH'],
    ['Claude Code failed (success: Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead)', 'PROVIDER_ERROR'],
    ['Claude Code failed (success: Your organization has disabled API key authentication · Sign in again with your claude.ai account)', 'AUTH'],
    ['Claude Code failed (success: API Error: 400 This organization has been disabled.)', 'PROVIDER_ERROR'],
    ['Claude Code failed (success: API Error: 403 {"error":{"type":"permission_error","message":"Your organization does not have access to Claude."}})', 'AUTH'],
  ]
  for (const [message, code] of messages) {
    const c = classifyLog(ended(errEnd(message, code)))
    assert.deepEqual(c.kinds, ['limit'], message)
    assert.equal(c.limitCause, 'auth', message)
  }
  for (const message of ['Claude Code failed (success: API Error: 403 Forbidden)', 'Claude Code exited with code 1: GET https://api.github.com/orgs/x 403: organization SSO required', '403: your organization has been disabled']) {
    assert.ok(!classifyLog(ended(errEnd(message, 'AUTH'))).kinds.includes('limit'), message)
  }
})
