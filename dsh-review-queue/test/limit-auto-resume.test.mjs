import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewQueuePlugin } from '../index.js'
import { spawnProcess } from '../limit-signin.js'
import { LIMIT_SIGNIN, RESUME_PROMPT } from '../paused.js'

const cand = (id, over = {}) => ({ sessionId: id, cwd: 'D:/w', title: 'T ' + id, lastWrite: 1000, kinds: ['limit'], reason: 'Stopped by the Claude usage limit', turn: 1, danglingCalls: [], pending: 0, lastUser: '', lastAssistant: '', ...over })

// Plugin wiring: a verified limit sign-in resumes the sessions the limit stopped (the same path as the card's Resume all), by itself.
// `autoResumeAfterSignIn: false` keeps it manual. A failed sign-in resumes nothing.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout waiting'); await sleep(10) } }

const FAKE = `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
const cred = path.join(process.env.FAKE_DEFAULT_DIR, '.credentials.json')
if (args[0] === 'auth' && args[1] === 'logout') { fs.rmSync(cred, { force: true }); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify(fs.existsSync(cred) ? { loggedIn: true, email: JSON.parse(fs.readFileSync(cred, 'utf8')).email } : { loggedIn: false })); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'login') {
  const email = (args.find((a) => a.startsWith('--email=')) || '').slice(8)
  console.log('Opening browser to sign in\\nhttps://claude.com/cai/oauth/authorize?code=true&state=ST&login_hint=' + email + '\\n')
  let buf = ''
  process.stdin.on('data', (d) => {
    buf += d
    if (!buf.includes('\\n')) return
    if (buf.startsWith('GOOD')) { fs.writeFileSync(cred, JSON.stringify({ email })); console.log('Login successful'); process.exit(0) }
    console.error('Invalid code'); process.exit(1)
  })
} else process.exit(2)
`

function setup(config = {}, { accounts = true } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'rq-autoresume-'))
  const script = join(tmp, 'fake-claude.js')
  writeFileSync(script, FAKE)
  const home = join(tmp, 'home')
  const defaultDir = join(home, '.claude')
  mkdirSync(defaultDir, { recursive: true })
  writeFileSync(join(defaultDir, '.credentials.json'), JSON.stringify({ email: 'old@x.com' }))
  writeFileSync(join(home, '.claude.json'), '{"default":1}')
  const prompts = []
  const handles = []
  const logs = []
  const effects = []
  const ctx = {
    on: () => {},
    get: (name) => (name === 'sessionController' ? { prompt: async (r) => { prompts.push(r) } } : name === 'claudeAccounts' && accounts ? { status: async () => ({ accounts: [], defaultAccount: { email: 'old@x.com' } }), makeDefault: async () => ({ ok: true }) } : undefined),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') effects.push(d) }, provide() {}, logger: { warn() {}, info: (l) => logs.push(String(l)) }, inject: () => {},
  }
  const spawn = (spec) => {
    const h = spawnProcess({ ...spec, file: process.execPath, args: [script, ...spec.args], env: { ...spec.env, FAKE_DEFAULT_DIR: defaultDir } })
    handles.push(h)
    return h
  }
  const plugin = createReviewQueuePlugin(ctx, {
    hub: false, stateDir: join(tmp, 'state'), taskbarBadge: false, pausedScan: async () => ({ ok: true, candidates: [cand('lim-1'), cand('lim-2')] }), pausedStartMs: 100_000_000, pausedRescanMs: 0, ...config,
    limitSignInDeps: {
      spawn, claudeExecutable: 'claude', dshHome: join(tmp, 'dsh'), homeDir: home, pidAlive: () => false,
      defaultPaths: { credentials: join(defaultDir, '.credentials.json'), settings: join(home, '.claude.json') },
      baseEnv: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, platform: 'win32', launcherEnv: { ProgramFiles: 'C:\\Program Files' }, browserExists: () => false,
    },
  })
  const add = (sessionId, kinds) => plugin.store.add({ type: 'paused', sessionId, sessionTitle: sessionId, workspace: 'w', payload: { kinds, reason: 'r' } })
  add('', [LIMIT_SIGNIN]) // the pinned card (its payload carries state/count; the run only needs it to exist)
  add('lim-1', ['limit']); add('lim-2', ['limit']); add('rst-1', ['disposed'])
  const cleanup = () => { handles.forEach((h) => h.kill()); rmSync(tmp, { recursive: true, force: true }) }
  return { plugin, prompts, logs, effects, cleanup }
}

async function signIn(t, code) {
  assert.equal((await t.plugin.queue.limitSignInStart({ email: 'new@x.com' })).ok, true)
  await until(() => t.plugin.limitSignIn.state().state === 'awaiting-code')
  assert.deepEqual(await t.plugin.queue.limitSignInCode({ code }), { ok: true })
  await t.plugin.limitSignIn.whenDone()
}

test('a verified limit sign-in resumes only the limit sessions by itself, with the usual prompt', async () => {
  const t = setup()
  try {
    await signIn(t, 'GOOD-code')
    await until(() => t.logs.some((l) => /auto-resume after sign-in/.test(l)))
    assert.deepEqual(t.prompts.map((p) => p.sessionId).sort(), ['lim-1', 'lim-2'])
    for (const p of t.prompts) assert.equal(p.content[0].text, RESUME_PROMPT)
    assert.ok(t.logs.some((l) => /auto-resume after sign-in as new@x\.com: 2 resumed, 0 failed/.test(l)), t.logs.join('\n'))
  } finally { t.cleanup() }
})

test('autoResumeAfterSignIn: false resumes nothing by itself (the card keeps Resume all)', async () => {
  const t = setup({ autoResumeAfterSignIn: false })
  try {
    await signIn(t, 'GOOD-code')
    await sleep(150)
    assert.equal(t.prompts.length, 0)
  } finally { t.cleanup() }
})

test('a failed sign-in resumes nothing', async () => {
  const t = setup()
  try {
    await signIn(t, 'BAD-code')
    await sleep(150)
    assert.equal(t.plugin.limitSignIn.state().state, 'failed')
    assert.equal(t.prompts.length, 0)
  } finally { t.cleanup() }
})

test('the paused scan runs before the auto-resume: a card of a session that already recovered is closed, not prompted again', async () => {
  let scans = 0
  // by the time of the sign-in only lim-1 is still stopped by the limit; lim-2 was continued by hand and rst-1 is not a limit stop
  const pausedScan = async () => { scans++; return { ok: true, candidates: [cand('lim-1')] } }
  const t = setup({ pausedScan, pausedStartMs: 100_000_000, pausedRescanMs: 0 })
  try {
    await signIn(t, 'GOOD-code')
    await until(() => t.logs.some((l) => /auto-resume after sign-in/.test(l)))
    assert.equal(scans, 1, 'one fresh scan when none is in flight')
    assert.deepEqual(t.prompts.map((p) => p.sessionId), ['lim-1'])
  } finally { t.cleanup() }
})

test('a sign-in that finished with a warning on the card resumes nothing by itself and says why in the log', async () => {
  const t = setup({}, { accounts: false }) // no claudeAccounts service: the card says "Set activeAccount to ..."
  try {
    await signIn(t, 'GOOD-code')
    await until(() => t.logs.some((l) => /auto-resume.*skipped/.test(l)))
    await sleep(100)
    assert.equal(t.prompts.length, 0)
  } finally { t.cleanup() }
})
test('a failed rescan resumes nothing by itself and says so in the log (Resume all (N) stays manual)', async () => {
  const t = setup({ pausedScan: async () => ({ ok: false, error: 'scan-failed' }), pausedStartMs: 100_000_000, pausedRescanMs: 0 })
  try {
    await signIn(t, 'GOOD-code')
    await until(() => t.logs.some((l) => /auto-resume skipped.*rescan failed/.test(l)))
    await sleep(100)
    assert.equal(t.prompts.length, 0)
  } finally { t.cleanup() }
})

test('autoResumeAfterSignIn off also for the strings false and 0 (env-templated config)', async () => {
  for (const off of ['false', 0, '0']) {
    const t = setup({ autoResumeAfterSignIn: off })
    try {
      await signIn(t, 'GOOD-code')
      await sleep(120)
      assert.equal(t.prompts.length, 0, 'value ' + JSON.stringify(off))
    } finally { t.cleanup() }
  }
})
test('after the auto-resume the pinned card says how many sessions were resumed', async () => {
  const t = setup({ pausedScan: async () => ({ ok: true, candidates: [cand('lim-1'), cand('lim-2')] }), pausedStartMs: 100_000_000, pausedRescanMs: 0 }) // a scan makes the paused tracker (and so the pinned card updates) exist
  try {
    await signIn(t, 'GOOD-code')
    await until(() => t.logs.some((l) => /auto-resume after sign-in/.test(l)))
    const pinned = t.plugin.store.list({ status: 'open' }).find((i) => i.payload?.kinds?.includes(LIMIT_SIGNIN))
    assert.match(String(pinned.payload.note), /Resumed 2 sessions/)
  } finally { t.cleanup() }
})
test('a scan already in flight at sign-in time is awaited and then a fresh one runs (the shared result may predate the sign-in)', async () => {
  let scans = 0
  let release
  const gate = new Promise((r) => { release = r })
  const pausedScan = async () => { scans++; if (scans === 1) await gate; return { ok: true, candidates: [cand('lim-1')] } }
  const t = setup({ pausedScan, pausedStartMs: 1, pausedRescanMs: 0 })
  try {
    await until(() => scans === 1) // the startup scan is in flight and blocked
    assert.equal((await t.plugin.queue.limitSignInStart({ email: 'new@x.com' })).ok, true)
    await until(() => t.plugin.limitSignIn.state().state === 'awaiting-code')
    assert.deepEqual(await t.plugin.queue.limitSignInCode({ code: 'GOOD-code' }), { ok: true })
    await t.plugin.limitSignIn.whenDone() // signed in while the startup scan is still blocked
    assert.equal(t.prompts.length, 0, 'nothing resumed while the shared scan is pending')
    assert.equal(scans, 1)
    release()
    await until(() => t.logs.some((l) => /auto-resume after sign-in/.test(l)))
    assert.equal(scans, 2)
  } finally { t.cleanup() }
})

test('a plugin stop while the hook waits for the rescan resumes nothing (no prompts after dispose)', async () => {
  let scans = 0
  let release
  const gate = new Promise((r) => { release = r })
  const pausedScan = async () => { scans++; if (scans === 1) await gate; return { ok: true, candidates: [cand('lim-1')] } }
  const t = setup({ pausedScan, pausedStartMs: 1, pausedRescanMs: 0 })
  try {
    await until(() => scans === 1)
    assert.equal((await t.plugin.queue.limitSignInStart({ email: 'new@x.com' })).ok, true)
    await until(() => t.plugin.limitSignIn.state().state === 'awaiting-code')
    assert.deepEqual(await t.plugin.queue.limitSignInCode({ code: 'GOOD-code' }), { ok: true })
    await t.plugin.limitSignIn.whenDone()
    for (const dispose of t.effects) await dispose()
    release()
    await until(() => t.logs.some((l) => /auto-resume skipped.*shut/.test(l)))
    assert.equal(t.prompts.length, 0)
  } finally { t.cleanup() }
})
