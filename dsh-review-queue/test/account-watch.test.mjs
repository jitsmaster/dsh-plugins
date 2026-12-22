import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAccountWatch, credentialsMtimeReader, effectiveAccount } from '../account-watch.js'

// The switch trigger of the auto-resume: which Claude account runs now (the effective one), and which stops that a switch or a renewed login frees.
const A = 'a@x.com'
const B = 'b@x.com'

function make(over = {}) {
  const env = {
    clock: 1_000_000,
    status: { accounts: [], defaultAccount: { email: A } },
    credAt: undefined, // mtime of the effective login's credentials file
    stops: [], // open limit-kind items: { id, sessionId, lastWrite, cause }
    rescan: { ok: true },
    busy: false,
    enabled: true,
    resumeCalls: [],
    scans: 0,
    logs: [],
    file: undefined,
    statusFn: undefined, // replaces statusOf
    rescanFn: undefined, // replaces rescan
    resumeFn: undefined, // (ids) -> result, replaces the default that succeeds for every id
    timeoutMs: undefined,
    ...over,
  }
  const io = { read: () => env.file, write: (text) => { env.file = text } }
  const build = () => createAccountWatch({
    statusOf: async () => (env.statusFn ? env.statusFn() : env.status),
    credentialsMtime: async () => env.credAt,
    stopsOf: () => env.stops,
    rescan: async () => { env.scans++; return env.rescanFn ? env.rescanFn() : env.rescan },
    resume: async (ids) => { env.resumeCalls.push([...ids]); return env.resumeFn ? env.resumeFn(ids) : { ok: true, resumed: ids.length, failed: 0 } },
    busy: () => env.busy,
    enabled: () => env.enabled,
    io, now: () => env.clock, log: (l) => env.logs.push(l),
    ...(env.timeoutMs === undefined ? {} : { timeoutMs: env.timeoutMs }),
  })
  env.watch = build()
  env.restart = () => { env.watch = build() }
  return env
}
const stop = (id, lastWrite, cause = 'limit') => ({ id: 'item-' + id, sessionId: id, lastWrite, cause })

test('effectiveAccount: the active account when it has a login, else the default ~/.claude login', () => {
  const acct = (email, signedIn = true) => ({ email, id: email.replace('@', '-at-'), signedIn, active: true, signedInAt: 5 })
  assert.deepEqual(effectiveAccount({ accounts: [acct(B)], defaultAccount: { email: A }, activeAccount: B }), { email: B, source: 'account', id: 'b-at-x.com' })
  // the real case: activeAccount is set but has no login folder, so calls fall back to the default login
  assert.deepEqual(effectiveAccount({ accounts: [acct(B, false)], defaultAccount: { email: A }, activeAccount: B }), { email: A, source: 'default' })
  assert.deepEqual(effectiveAccount({ accounts: [], defaultAccount: { email: 'A@X.com ' }, activeAccount: B }), { email: A, source: 'default' })
  assert.deepEqual(effectiveAccount({ accounts: [], defaultAccount: { email: A } }), { email: A, source: 'default' })
  assert.equal(effectiveAccount({ accounts: [], defaultAccount: {} }), undefined)
  assert.equal(effectiveAccount(undefined), undefined)
  assert.equal(effectiveAccount({}), undefined)
})

test('first look is a baseline: a limit stop is not resumed, there is no known switch', async () => {
  const t = make({ stops: [stop('s1', 500)] })
  assert.deepEqual((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 0)
  assert.equal(t.scans, 0)
})

test('a switch to another account resumes the stops that predate it, once; stops after it are left', async () => {
  const t = make({ stops: [] })
  await t.watch.check() // baseline: account A
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: B } } // switched by any route
  t.stops = [stop('old', t.clock - 500), stop('older-auth', t.clock - 900, 'auth'), stop('after', t.clock + 1)]
  assert.equal((await t.watch.check()).action, 'none', 'the new email must be seen on a second look')
  const r = await t.watch.check()
  assert.equal(r.action, 'resumed')
  assert.equal(t.scans, 1, 'a fresh scan first')
  assert.deepEqual(t.resumeCalls, [['item-old', 'item-older-auth']])
  assert.match(t.logs.join('\n'), /account in use changed/i)
  // nothing new: no second scan, no second prompt
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.scans, 1)
  assert.equal(t.resumeCalls.length, 1)
})

test('a stop caused by the account that is in use now is not resumed (no loop): it stopped after the switch', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 500)]
  await t.watch.check()
  await t.watch.check()
  assert.equal(t.resumeCalls.length, 1)
  // s1 resumes, hits the limit of B too: its log is written after the switch
  t.clock += 60_000
  t.stops = [stop('s1', t.clock - 1000)]
  for (let i = 0; i < 3; i++) { t.clock += 30_000; assert.equal((await t.watch.check()).action, 'none') }
  assert.equal(t.resumeCalls.length, 1)
})

test('a routine token refresh (credentials rewritten, same account) does not resume limit stops, only auth stops', async () => {
  const t = make({ credAt: 100 })
  t.stops = [stop('lim', 500), stop('auth', 500, 'auth')]
  await t.watch.check() // baseline: the credentials (mtime 100) are older than both stops
  assert.equal(t.resumeCalls.length, 0)
  t.clock += 5000
  t.credAt = t.clock // refreshed / renewed after both stops
  const r = await t.watch.check()
  assert.equal(r.action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-auth']])
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 1)
})

test('an auth stop is resumed when the same account signs in again after it (login newer than the stop), once', async () => {
  const t = make({ credAt: 100, stops: [stop('auth', 1_000_500, 'auth')] })
  t.clock = 1_001_000
  await t.watch.check()
  assert.equal(t.resumeCalls.length, 0, 'the login is older than the stop: it was the login that failed')
  t.clock += 10_000
  t.credAt = t.clock - 1000 // `claude auth login` in a terminal
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-auth']])
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
})

test('the real case today: no state yet, an auth stop older than the login written at the switch is resumed at the first look', async () => {
  const t = make({ credAt: 2000, stops: [stop('oauth', 1500, 'auth'), stop('lim', 1500)] })
  t.clock = 3000
  const r = await t.watch.check()
  assert.equal(r.action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-oauth']])
})

test('a switch made while the app was closed is seen at the next start (persisted state)', async () => {
  const t = make({ stops: [] })
  await t.watch.check() // account A is remembered on disk
  assert.ok(t.file)
  t.restart()
  t.clock += 3_600_000
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', 1_000_100), stop('s2', 1_000_200, 'auth')]
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-s1', 'item-s2']])
  // and a restart after that sees nothing new
  t.restart()
  t.clock += 3_600_000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 1)
})

test('an unreadable state file is a baseline, never a crash or a resume', async () => {
  const t = make({ file: '{not json', stops: [stop('s1', 10)] })
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 0)
  assert.ok(JSON.parse(t.file).email)
})

test('while a card sign-in run is live nothing happens and nothing is marked handled; it resumes once the run is over', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 500)]
  t.busy = true
  assert.equal((await t.watch.check()).action, 'busy')
  assert.equal(t.resumeCalls.length, 0)
  assert.equal(t.scans, 0)
  t.busy = false
  t.clock += 1000
  await t.watch.check() // the second look of the new account
  t.clock += 1000
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-s1']])
})

test('a run that starts during the rescan stops the resume (checked again right before prompting) and is retried later', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 500)]
  const watch = createAccountWatch({
    statusOf: async () => t.status, credentialsMtime: async () => undefined, stopsOf: () => t.stops,
    rescan: async () => { t.busy = true; return { ok: true } },
    resume: async (ids) => { t.resumeCalls.push(ids); return { ok: true, resumed: ids.length, failed: 0 } },
    busy: () => t.busy, enabled: () => true, io: { read: () => t.file, write: (x) => { t.file = x } }, now: () => t.clock, log: () => {},
  })
  assert.equal((await watch.check()).action, 'busy')
  assert.equal(t.resumeCalls.length, 0)
  t.busy = false
  const again = createAccountWatch({
    statusOf: async () => t.status, credentialsMtime: async () => undefined, stopsOf: () => t.stops,
    rescan: async () => ({ ok: true }), resume: async (ids) => { t.resumeCalls.push(ids); return { ok: true, resumed: ids.length, failed: 0 } },
    busy: () => false, enabled: () => true, io: { read: () => t.file, write: (x) => { t.file = x } }, now: () => t.clock, log: () => {},
  })
  assert.equal((await again.check()).action, 'resumed')
})

test('disabled (autoResumeAfterSignIn false / plugin stopping): nothing is read or resumed', async () => {
  const t = make({ enabled: false })
  assert.equal((await t.watch.check()).action, 'off')
  assert.equal(t.scans, 0)
  assert.equal(t.file, undefined)
})

test('an account that cannot be read (no login at all, service throws) changes nothing', async () => {
  const t = make()
  await t.watch.check()
  t.status = { accounts: [], defaultAccount: {} }
  assert.equal((await t.watch.check()).action, 'unknown')
  const thrower = createAccountWatch({ statusOf: async () => { throw new Error('boom') }, credentialsMtime: async () => 0, stopsOf: () => [], rescan: async () => ({ ok: true }), resume: async () => ({ ok: true }), busy: () => false, enabled: () => true, io: { read: () => t.file, write: () => {} }, now: () => t.clock, log: () => {} })
  assert.equal((await thrower.check()).action, 'unknown')
  // coming back as the same account is not a switch
  t.status = { accounts: [], defaultAccount: { email: A } }
  t.stops = [stop('s1', 10)]
  assert.equal((await t.watch.check()).action, 'none')
})

test('a signed-out gap between two accounts is one switch; back to the same account later is not', async () => {
  const t = make()
  await t.watch.check()
  t.status = { accounts: [], defaultAccount: {} } // logged out in the middle of a sign-in
  await t.watch.check()
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: A } }
  t.stops = [stop('s1', 10)]
  assert.equal((await t.watch.check()).action, 'none')
})

test('the same session is not resumed twice within the cooldown even when the account changes again', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 500)]
  await t.watch.check()
  await t.watch.check()
  assert.equal(t.resumeCalls.length, 1)
  t.clock += 60_000 // s1 stopped again right after, then the user flips back at once
  t.status = { accounts: [], defaultAccount: { email: A } }
  t.stops = [stop('s1', t.clock - 30_000)]
  await t.watch.check()
  t.clock += 1000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 1)
  t.clock += 30 * 60_000 // long after: a new switch is a new chance
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 5 * 60_000)]
  await t.watch.check()
  t.clock += 1000
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.equal(t.resumeCalls.length, 2)
})

test('overlapping checks do not run twice', async () => {
  const t = make()
  const [a, b] = await Promise.all([t.watch.check(), t.watch.check()])
  assert.deepEqual([a.action, b.action].sort(), ['none', 'overlap'])
})

test('state on disk holds the account email and times only, nothing else', async () => {
  const t = make({ credAt: 5 })
  await t.watch.check()
  const saved = JSON.parse(t.file)
  assert.deepEqual(Object.keys(saved).sort(), ['changedAt', 'credentialsHandled', 'email', 'handledChangeAt', 'resumed', 'v'])
})

// ---- review fixes: retries, separate triggers, one resume per stop, flicker, deadline, no email in logs --------------------------------------------------

const withB = (t) => { t.status = { accounts: [], defaultAccount: { email: B } } }
/** The account in use became B and has been seen on two looks; the first look and the stops are made at the current clock. */
async function switchedToB(t, stops) {
  await t.watch.check() // baseline A
  t.clock += 1000
  withB(t)
  t.stops = stops(t.clock)
  assert.equal((await t.watch.check()).action, 'none', 'one look of a new email is not yet a change')
  t.clock += 30_000
}

test('a failed resume ({ ok: false }) keeps the trigger open: the next look prompts again, and nothing is recorded as resumed meanwhile', async () => {
  const t = make({ resumeFn: () => ({ ok: false, error: 'sign-in-running' }) })
  await switchedToB(t, (c) => [stop('s1', c - 500)])
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(JSON.parse(t.file).resumed, {}, 'a session that was not prompted is not recorded as resumed')
  t.resumeFn = undefined
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.equal(t.resumeCalls.length, 2)
  assert.deepEqual(t.resumeCalls[1], ['item-s1'])
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 2)
})

test('a resume that throws is retried on a later look', async () => {
  let n = 0
  const t = make({ resumeFn: () => { if (n++ === 0) throw new Error('boom'); return { ok: true, resumed: 1, failed: 0 } } })
  await switchedToB(t, (c) => [stop('s1', c - 500)])
  await t.watch.check()
  assert.deepEqual(JSON.parse(t.file).resumed, {})
  t.clock += 30_000
  await t.watch.check()
  assert.equal(t.resumeCalls.length, 2)
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
})

test('prompts that failed for some sessions are retried for those only; a session that was prompted is never prompted twice', async () => {
  const t = make()
  t.resumeFn = (ids) => { // s1 is prompted (its card closes), s2 fails and stays open
    t.stops = t.stops.filter((s) => s.id !== 'item-s1')
    return { ok: true, resumed: 1, failed: ids.length - 1 }
  }
  await switchedToB(t, (c) => [stop('s1', c - 500), stop('s2', c - 400)])
  await t.watch.check()
  assert.deepEqual(Object.keys(JSON.parse(t.file).resumed), ['s1'])
  t.resumeFn = (ids) => { t.stops = []; return { ok: true, resumed: ids.length, failed: 0 } }
  t.clock += 30_000
  await t.watch.check()
  assert.deepEqual(t.resumeCalls, [['item-s1', 'item-s2'], ['item-s2']])
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
})

test('a failed rescan is retried on later looks, up to a small cap, then left to Resume all', async () => {
  const t = make({ rescan: { ok: false, error: 'scan-failed' } })
  await switchedToB(t, (c) => [stop('s1', c - 500)])
  const actions = []
  for (let i = 0; i < 6; i++) { actions.push((await t.watch.check()).action); t.clock += 30_000 }
  assert.deepEqual(actions.slice(0, 3), ['rescan-failed', 'rescan-failed', 'rescan-failed'])
  assert.deepEqual(actions.slice(3), ['none', 'none', 'none'])
  assert.equal(t.scans, 3)
  assert.match(t.logs.join('\n'), /rescan failed/)
  assert.equal(t.resumeCalls.length, 0)
})

test('a rescan that works after a failed one resumes (the trigger was kept open)', async () => {
  let n = 0
  const t = make({ rescanFn: () => (n++ === 0 ? { ok: false, error: 'x' } : { ok: true }) })
  await switchedToB(t, (c) => [stop('s1', c - 500)])
  assert.equal((await t.watch.check()).action, 'rescan-failed')
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-s1']])
})

test('a rescan that throws is a failed rescan, retried', async () => {
  let n = 0
  const t = make({ rescanFn: () => { if (n++ === 0) throw new Error('disk'); return { ok: true } } })
  await switchedToB(t, (c) => [stop('s1', c - 500)])
  assert.equal((await t.watch.check()).action, 'rescan-failed')
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'resumed')
})

test('a credentials time in the future (clock skew, restored folder) fires once, not on every look', async () => {
  const t = make({ credAt: 2_000_000_000, stops: [stop('auth', 500, 'auth')] })
  assert.equal((await t.watch.check()).action, 'resumed') // the credentials time is new: one trigger
  assert.deepEqual(t.resumeCalls, [['item-auth']])
  t.clock += 30_000
  t.stops = [stop('auth-later', t.clock - 100, 'auth')] // stopped after: the same file time is not a new trigger
  assert.equal((await t.watch.check()).action, 'none')
  t.restart()
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 1)
})

test('a switch after a future credentials time is still seen, also after a restart (the two triggers are tracked apart)', async () => {
  const t = make({ credAt: 2_000_000_000 })
  await t.watch.check()
  t.restart()
  t.clock += 3_600_000
  withB(t)
  t.stops = [stop('lim', t.clock - 5000)]
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-lim']])
})

test('an old state file (one handledAt for both triggers) with a future handledAt does not block a later switch', async () => {
  const t = make({ file: JSON.stringify({ v: 1, email: A, changedAt: 0, handledAt: 4_000_000_000_000, resumed: { old: 5 } }) })
  t.clock += 3_600_000
  withB(t)
  t.stops = [stop('lim', t.clock - 5000)]
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-lim']])
  const saved = JSON.parse(t.file)
  assert.equal(saved.email, B)
  assert.ok(saved.resumed.lim)
})

test('an old state file whose handledAt already covers the changed account and the credentials stays handled (no resume at the first look)', async () => {
  const t = make({ credAt: 700, stops: [stop('auth', 500, 'auth')], file: JSON.stringify({ v: 1, email: A, changedAt: 600, handledAt: 800, resumed: {} }) })
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 0)
})

test('credentials are compared for being different, not newer: an older file time (a restored login) is a trigger too', async () => {
  const t = make({ credAt: 5000, stops: [stop('auth', 3000, 'auth')] })
  t.clock = 10_000
  assert.equal((await t.watch.check()).action, 'resumed')
  t.stops = [stop('auth2', 1000, 'auth')]
  t.credAt = 2000 // restored from a backup: older than before, newer than the stop
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-auth'], ['item-auth2']])
})

test('at most one automatic resume per stop: a stop already prompted (resumed time >= its last write) is skipped even after the cooldown', async () => {
  const t = make({ file: JSON.stringify({ v: 1, email: A, changedAt: 0, handledChangeAt: 0, credentialsHandled: 0, resumed: { s1: 900_000 } }) })
  t.clock = 1_000_000_000
  withB(t)
  t.stops = [stop('s1', 800_000), stop('s2', 800_000)] // s1 was prompted at 900000 for this very stop; long ago (past the cooldown)
  assert.equal((await t.watch.check()).action, 'resumed')
  assert.deepEqual(t.resumeCalls, [['item-s2']])
})

test('one odd status read does not fake an account change: the new email must show on two looks in a row', async () => {
  const t = make({ stops: [stop('s1', 10)] })
  await t.watch.check() // A
  t.clock += 30_000
  withB(t) // a flicker
  assert.equal((await t.watch.check()).action, 'none')
  t.clock += 30_000
  t.status = { accounts: [], defaultAccount: { email: A } } // back
  assert.equal((await t.watch.check()).action, 'none')
  t.clock += 30_000
  withB(t) // and again: still one look at a time
  assert.equal((await t.watch.check()).action, 'none')
  t.clock += 30_000
  t.status = { accounts: [], defaultAccount: { email: A } }
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 0)
  assert.equal(JSON.parse(t.file).email, A)
})

test('an unreadable look between two looks of the new email does not reset the count', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  withB(t)
  t.stops = [stop('s1', t.clock - 500)]
  await t.watch.check()
  t.status = { accounts: [], defaultAccount: {} }
  assert.equal((await t.watch.check()).action, 'unknown')
  withB(t)
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'resumed')
})

test('a stop that stopped between the first and the second look of a new account counts as before the switch', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  withB(t)
  await t.watch.check() // first look at the new account: the switch happened at about now
  const switchAt = t.clock
  t.clock += 30_000
  t.stops = [stop('before', switchAt - 10), stop('after', switchAt + 10_000)]
  await t.watch.check()
  assert.deepEqual(t.resumeCalls, [['item-before']])
})

test('a check that never settles is cut off with a log line, and the next check runs', async () => {
  const t = make({ timeoutMs: 20, statusFn: () => new Promise(() => {}) })
  const r = await t.watch.check()
  assert.equal(r.action, 'timeout')
  assert.match(t.logs.join('\n'), /timed out/)
  t.statusFn = undefined
  assert.equal((await t.watch.check()).action, 'none') // not stuck on running
})

test('a rescan that never settles is cut off too, and a late answer does not prompt anything', async () => {
  let release
  const t = make({ timeoutMs: 20, rescanFn: () => new Promise((resolve) => { release = () => resolve({ ok: true }) }) })
  await t.watch.check()
  t.clock += 1000
  withB(t)
  t.stops = [stop('s1', t.clock - 500)]
  await t.watch.check() // first look
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'timeout')
  release()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(t.resumeCalls.length, 0)
})

test('the logs never carry an account email', async () => {
  const t = make({ rescan: { ok: false, error: 'x' } })
  await switchedToB(t, (c) => [stop('s1', c - 500)])
  await t.watch.check()
  t.rescan = { ok: true }
  t.clock += 30_000
  await t.watch.check()
  const text = t.logs.join('\n')
  assert.ok(text.length > 0)
  assert.doesNotMatch(text, /a@x\.com|b@x\.com|@/)
})

test('a new account seen on one look only prompts nothing, not even an auth stop its login file is newer than', async () => {
  const t = make({ credAt: 100 })
  await t.watch.check() // baseline: account A
  t.clock += 1000
  t.stops = [stop('auth', 500, 'auth')]
  t.status = { accounts: [], defaultAccount: { email: B } } // one odd read
  t.credAt = t.clock
  assert.equal((await t.watch.check()).action, 'none')
  t.status = { accounts: [], defaultAccount: { email: A } }
  t.credAt = 100
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 0)
})

test('an account that cannot be read is logged once, and again only after it was readable in between', async () => {
  const t = make({ status: { accounts: [], defaultAccount: {} } })
  const lines = () => t.logs.filter((l) => /no Claude login can be read/.test(l)).length
  await t.watch.check()
  await t.watch.check()
  assert.equal(lines(), 1)
  t.status = { accounts: [], defaultAccount: { email: A } }
  await t.watch.check()
  t.status = undefined
  await t.watch.check()
  assert.equal(lines(), 2)
})

test('credentialsMtimeReader: the effective login file time; undefined for a missing file or an unsafe account id', async () => {
  const seen = []
  const read = credentialsMtimeReader({ accountsDir: 'acc', defaultCredentials: 'def', stat: async (f) => { seen.push(f); if (f === 'def') return { mtimeMs: 12.6 }; if (f.includes('ok-1')) return { mtimeMs: 7 }; throw new Error('ENOENT') } })
  assert.equal(await read({ source: 'default' }), 13)
  assert.equal(await read({ source: 'account', id: 'ok-1' }), 7)
  assert.equal(await read({ source: 'account', id: 'gone' }), undefined)
  for (const id of ['..', '../x', 'a\\b', undefined]) assert.equal(await read({ source: 'account', id }), undefined)
  assert.equal(seen.length, 3, 'an unsafe id is never looked up')
})
