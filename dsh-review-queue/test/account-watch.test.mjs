import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAccountWatch, effectiveAccount } from '../account-watch.js'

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
    ...over,
  }
  const io = { read: () => env.file, write: (text) => { env.file = text } }
  const build = () => createAccountWatch({
    statusOf: async () => env.status,
    credentialsMtime: async () => env.credAt,
    stopsOf: () => env.stops,
    rescan: async () => { env.scans++; return env.rescan },
    resume: async (ids) => { env.resumeCalls.push([...ids]); return { ok: true, resumed: ids.length, failed: 0 } },
    busy: () => env.busy,
    enabled: () => env.enabled,
    io, now: () => env.clock, log: (l) => env.logs.push(l),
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

test('a failed rescan resumes nothing and is not retried every tick', async () => {
  const t = make()
  await t.watch.check()
  t.clock += 1000
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 500)]
  t.rescan = { ok: false, error: 'scan-failed' }
  assert.equal((await t.watch.check()).action, 'rescan-failed')
  assert.match(t.logs.join('\n'), /rescan failed/)
  t.clock += 30_000
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.scans, 1)
  assert.equal(t.resumeCalls.length, 0)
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
  assert.equal(t.resumeCalls.length, 1)
  t.clock += 60_000 // s1 stopped again right after, then the user flips back at once
  t.status = { accounts: [], defaultAccount: { email: A } }
  t.stops = [stop('s1', t.clock - 30_000)]
  assert.equal((await t.watch.check()).action, 'none')
  assert.equal(t.resumeCalls.length, 1)
  t.clock += 30 * 60_000 // long after: a new switch is a new chance
  t.status = { accounts: [], defaultAccount: { email: B } }
  t.stops = [stop('s1', t.clock - 5 * 60_000)]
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
  assert.deepEqual(Object.keys(saved).sort(), ['changedAt', 'email', 'handledAt', 'resumed', 'v'])
})
