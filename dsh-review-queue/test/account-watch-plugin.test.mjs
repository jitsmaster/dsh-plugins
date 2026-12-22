import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewQueuePlugin } from '../index.js'
import { spawnProcess } from '../limit-signin.js'
import { RESUME_PROMPT } from '../paused.js'

// Plugin wiring of the account watch: the auto-resume also fires when the Claude account is switched (or the login renewed) outside the limit card.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout waiting'); await sleep(10) } }
const cand = (id, over = {}) => ({ sessionId: id, cwd: 'D:/w', title: 'T ' + id, lastWrite: 1000, kinds: ['limit'], reason: 'Stopped by the Claude usage limit', turn: 1, danglingCalls: [], pending: 0, lastUser: '', lastAssistant: '', ...over })
const A = 'a@x.com'
const B = 'b@x.com'

const FAKE = `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
const cred = path.join(process.env.FAKE_DEFAULT_DIR, '.credentials.json')
if (args[0] === 'auth' && args[1] === 'logout') { fs.rmSync(cred, { force: true }); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify(fs.existsSync(cred) ? { loggedIn: true, email: JSON.parse(fs.readFileSync(cred, 'utf8')).email } : { loggedIn: false })); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'login') {
  const email = (args.find((a) => a.startsWith('--email=')) || '').slice(8)
  console.log('Opening browser to sign in\\nhttps://claude.com/cai/oauth/authorize?code=true&state=ST&login_hint=' + email + '\\n')
  process.stdin.on('data', () => { fs.writeFileSync(cred, JSON.stringify({ email })); console.log('Login successful'); process.exit(0) })
} else process.exit(2)
`

function setup(config = {}, { port, profile } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'rq-watch-'))
  const script = join(tmp, 'fake-claude.js')
  writeFileSync(script, FAKE)
  const home = join(tmp, 'home')
  const defaultDir = join(home, '.claude')
  mkdirSync(defaultDir, { recursive: true })
  writeFileSync(join(defaultDir, '.credentials.json'), JSON.stringify({ email: A }))
  writeFileSync(join(home, '.claude.json'), '{"default":1}')
  const env = { email: A, active: undefined, credAt: 100, cands: [cand('lim-1'), cand('auth-1', { limitCause: 'auth', reason: 'Stopped by a Claude sign-in or token error' })], scans: 0, prompts: [], logs: [], effects: [], handles: [] }
  const ctx = {
    on: () => {},
    get: (name) => {
      if (name === 'webServer') return port ? { port } : undefined
      if (name === 'profileContext') return profile ? { name: profile } : undefined
      if (name === 'sessionController') return { prompt: async (r) => { env.prompts.push(r) } }
      if (name === 'claudeAccounts') return { status: async () => ({ accounts: [], defaultAccount: { email: env.email }, ...(env.active ? { activeAccount: env.active } : {}) }), makeDefault: async () => ({ ok: true }) }
      return undefined
    },
    effect: (fn) => { const d = fn(); if (typeof d === 'function') env.effects.push(d) }, provide() {}, logger: { warn() {}, info: (l) => env.logs.push(String(l)) }, inject: () => {},
  }
  const spawn = (spec) => {
    const h = spawnProcess({ ...spec, file: process.execPath, args: [script, ...spec.args], env: { ...spec.env, FAKE_DEFAULT_DIR: defaultDir } })
    env.handles.push(h)
    return h
  }
  const plugin = createReviewQueuePlugin(ctx, {
    hub: false, stateDir: join(tmp, 'state'), taskbarBadge: false, pausedStartMs: 5, pausedRescanMs: 0,
    pausedScan: async () => { env.scans++; return { ok: true, candidates: env.cands } },
    accountWatchMs: 30, accountWatchStartMs: 5, accountWatchDeps: { credentialsMtime: async () => env.credAt },
    ...config,
    limitSignInDeps: {
      spawn, claudeExecutable: 'claude', dshHome: join(tmp, 'dsh'), homeDir: home, pidAlive: () => false,
      defaultPaths: { credentials: join(defaultDir, '.credentials.json'), settings: join(home, '.claude.json') },
      baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, platform: 'win32', launcherEnv: { ProgramFiles: 'C:\\Program Files' }, browserExists: () => false,
    },
  })
  const stateFile = () => { const dir = join(tmp, 'state'); return readdirSync(dir).find((f) => f.startsWith('account-watch-') && f.endsWith('.json')) }
  const cleanup = async () => { for (const d of env.effects) await d(); env.handles.forEach((h) => h.kill()); rmSync(tmp, { recursive: true, force: true }) }
  return { plugin, env, tmp, stateFile, cleanup }
}

test('switching the account outside the card prompts the stopped sessions (limit and auth), once, with the usual prompt', async () => {
  const t = setup()
  try {
    await until(() => t.stateFile()) // the first look remembers account A
    assert.equal(t.env.prompts.length, 0)
    t.env.email = B // a switch by any route
    await until(() => t.env.prompts.length === 2)
    assert.deepEqual(t.env.prompts.map((p) => p.sessionId).sort(), ['auth-1', 'lim-1'])
    for (const p of t.env.prompts) { assert.equal(p.content[0].text, RESUME_PROMPT); assert.equal(p.mode, 'queue') }
    await sleep(200) // several more looks: nothing again
    assert.equal(t.env.prompts.length, 2)
    assert.ok(t.env.logs.some((l) => /account watch: the Claude account in use changed/.test(l)))
    assert.ok(t.env.logs.some((l) => /account watch: 2 stopped session\(s\).*2 resumed, 0 failed/.test(l)), t.env.logs.join('\n'))
    const state = readdirSync(join(t.tmp, 'state')).filter((f) => f.startsWith('account-watch-'))
    assert.equal(state.length, 1)
  } finally { await t.cleanup() }
})

const pinnedOf = (t) => t.plugin.store.list({ status: 'open' }).find((i) => i.payload?.kinds?.includes('limit-signin'))

test('the pinned card gets the "Resumed N sessions" note only when the watch resumed or failed something; a run that prompted nothing leaves a card sign-in note alone', async () => {
  const t = setup({ accountWatchDeps: { credentialsMtime: async () => 100, stopsOf: () => [{ id: 'gone', sessionId: 'gone', lastWrite: 1, cause: 'limit' }] } }) // the item closed meanwhile: limitResume finds nothing
  try {
    await until(() => t.stateFile())
    await until(() => pinnedOf(t))
    const note = 'Signed in as someone. Pick up where you left off.'
    t.plugin.store.update(pinnedOf(t).id, { payload: { ...pinnedOf(t).payload, note } })
    t.env.email = B
    await until(() => t.env.logs.some((l) => /account watch: 1 stopped session\(s\).*0 resumed, 0 failed/.test(l)))
    assert.equal(pinnedOf(t).payload.note, note)
  } finally { await t.cleanup() }
})

test('after a watch resume of two sessions the pinned card says so', async () => {
  const t = setup()
  try {
    await until(() => t.stateFile())
    await until(() => pinnedOf(t))
    t.env.email = B
    await until(() => t.env.prompts.length === 2)
    await until(() => pinnedOf(t)?.payload.note === 'Resumed 2 sessions.')
  } finally { await t.cleanup() }
})

test('a change of the active account that has a login counts, and one without a login does not (the default login is what runs)', async () => {
  const t = setup()
  try {
    await until(() => t.stateFile())
    t.env.active = B // activeAccount set, but the status has no B login folder: calls still run as the default login A
    await sleep(200)
    assert.equal(t.env.prompts.length, 0)
  } finally { await t.cleanup() }
})

test('a routine token refresh of the same account prompts the auth stop only, never the usage-limit stop', async () => {
  const u = setup()
  try {
    u.env.cands = [cand('lim-1', { lastWrite: 1000 }), cand('auth-1', { lastWrite: 1000, limitCause: 'auth' })]
    u.env.credAt = 100 // older than both stops
    await until(() => u.stateFile())
    await sleep(100)
    assert.equal(u.env.prompts.length, 0)
    u.env.credAt = Date.now() + 1000 // the login file is rewritten
    await until(() => u.env.prompts.length === 1)
    assert.deepEqual(u.env.prompts.map((p) => p.sessionId), ['auth-1'])
    await sleep(150)
    assert.equal(u.env.prompts.length, 1)
  } finally { await u.cleanup() }
})

test('autoResumeAfterSignIn: false turns the watch off', async () => {
  const t = setup({ autoResumeAfterSignIn: false })
  try {
    await sleep(80)
    t.env.email = B
    await sleep(250)
    assert.equal(t.env.prompts.length, 0)
    assert.equal(readdirSync(join(t.tmp, 'state')).some((f) => f.startsWith('account-watch-')), false)
  } finally { await t.cleanup() }
})

test('off in node --test runs unless accountWatchMs is set', async () => {
  const t = setup({ accountWatchMs: undefined })
  try {
    await sleep(80)
    t.env.email = B
    await sleep(150)
    assert.equal(t.env.prompts.length, 0)
  } finally { await t.cleanup() }
})

test('while a limit-card sign-in run is live nothing is prompted; it is prompted once the run ends', async () => {
  const t = setup()
  try {
    await until(() => t.stateFile())
    await until(() => t.plugin.store.list({ status: 'open' }).some((i) => i.payload?.kinds?.includes('limit-signin'))) // the pinned card exists
    assert.equal((await t.plugin.queue.limitSignInStart({ email: 'new@x.com' })).ok, true)
    await until(() => t.plugin.limitSignIn.state().state === 'awaiting-code')
    t.env.email = B
    await sleep(250)
    assert.equal(t.env.prompts.length, 0, 'the run changes the login itself: no prompt while it runs')
    await t.plugin.queue.limitSignInCancel()
    await t.plugin.limitSignIn.whenDone()
    await until(() => t.env.prompts.length === 2)
  } finally { await t.cleanup() }
})

test('the plugin stop clears the watch timers (nothing is prompted after it)', async () => {
  const t = setup()
  try {
    await until(() => t.stateFile())
    for (const d of t.env.effects) await d()
    t.env.email = B
    await sleep(200)
    assert.equal(t.env.prompts.length, 0)
  } finally { await t.cleanup() }
})

test('the state file path is per app and sits in the plugin state folder', async () => {
  const t = setup()
  try {
    await until(() => t.stateFile())
    assert.ok(existsSync(join(t.tmp, 'state', t.stateFile())))
  } finally { await t.cleanup() }
})

test('the state file is named by the profile, never by the web port (which changes at every DSH start)', async () => {
  for (const [profile, file] of [['web', 'account-watch-web.json'], ['desktop', 'account-watch-desktop.json'], ['..\\od/d', 'account-watch-.._od_d.json'], [undefined, 'account-watch-default.json']]) {
    const t = setup({}, { port: 51625, profile })
    try {
      await until(() => t.stateFile())
      assert.equal(t.stateFile(), file)
    } finally { await t.cleanup() }
  }
})