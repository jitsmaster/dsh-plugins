import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewQueuePlugin } from '../index.js'
import { spawnProcess } from '../limit-signin.js'
import { LIMIT_SIGNIN, RESUME_PROMPT } from '../paused.js'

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

function setup(config = {}) {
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
  const ctx = {
    on: () => {},
    get: (name) => (name === 'sessionController' ? { prompt: async (r) => { prompts.push(r) } } : undefined),
    effect: () => {}, provide() {}, logger: { warn() {}, info: (l) => logs.push(String(l)) }, inject: () => {},
  }
  const spawn = (spec) => {
    const h = spawnProcess({ ...spec, file: process.execPath, args: [script, ...spec.args], env: { ...spec.env, FAKE_DEFAULT_DIR: defaultDir } })
    handles.push(h)
    return h
  }
  const plugin = createReviewQueuePlugin(ctx, {
    hub: false, stateDir: join(tmp, 'state'), taskbarBadge: false, ...config,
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
  return { plugin, prompts, logs, cleanup }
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
