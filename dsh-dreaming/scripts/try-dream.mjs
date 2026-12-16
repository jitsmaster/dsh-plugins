#!/usr/bin/env node
// Dry-run the real dream pipeline (gather -> prompt -> model -> validate -> report) outside DSH.
// Reads ~/.dsh/sessions directly, calls the model through headless `claude -p`, writes ONLY to a temp state dir. Never applies anything.
//
//   node scripts/try-dream.mjs [--days 14] [--max-sessions 20] [--model claude-haiku-5-5] [--cwd dsh-plugins] [--memory <dir of .md files>]
//                              [--instructions "steer text"] [--state-dir <dir>] [--print-prompt] [--timeout-ms 240000]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { createStore } from '../store.js'
import { createLock } from '../lock.js'
import { runDream } from '../dream.js'
import { SYSTEM, buildUserPrompt } from '../prompt.js'

const args = process.argv.slice(2)
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? (args[i + 1] ?? true) : def }
const days = Number(opt('days', 14))
const model = String(opt('model', 'claude-haiku-5-5'))
const cwdFilter = opt('cwd', '')
const timeoutMs = Number(opt('timeout-ms', 240000))
const sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')

/** A session log is many concatenated zstd frames; Node decodes one per call, so split on the frame magic. */
function readLog(file) {
  const b = fs.readFileSync(file)
  const starts = []
  for (let i = 0; i < b.length - 3; i++) if (b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd) starts.push(i)
  const out = []
  let pending = null
  for (let k = 0; k < starts.length; k++) {
    const from = pending ?? starts[k]
    const to = k + 1 < starts.length ? starts[k + 1] : b.length
    try { out.push(zlib.zstdDecompressSync(b.subarray(from, to)).toString('utf8')); pending = null } catch { pending = from }
  }
  return out.join('').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

const textOf = (content) => (Array.isArray(content) ? content : []).filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n')

// ---- session-query adapter over the files ----
const cache = new Map()
const load = (id) => cache.get(id)
function indexSessions() {
  const cutoff = Date.now() - days * 86_400_000
  const recs = []
  for (const dir of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue
    const pdir = path.join(sessionsRoot, dir.name)
    for (const s of fs.readdirSync(pdir, { withFileTypes: true })) {
      const file = path.join(pdir, s.name, 'session.v4.jsonl.zstd')
      if (!s.isDirectory() || !fs.existsSync(file) || fs.statSync(file).mtimeMs < cutoff) continue
      if (cwdFilter && !dir.name.toLowerCase().includes(String(cwdFilter).toLowerCase())) continue
      recs.push({ id: s.name, file, mtime: fs.statSync(file).mtimeMs })
    }
  }
  return recs.sort((a, b) => b.mtime - a.mtime)
}
const index = indexSessions()
const query = {
  filterSessions: async () => index.map((r) => {
    const events = readLog(r.file)
    const header = events.find((e) => e.type === 'session') ?? {}
    cache.set(r.id, { events, header })
    return { header: { id: r.id, createdAt: header.createdAt, cwd: header.cwd, origin: header.origin, parentSession: header.parentSession }, live: false, persisted: true }
  }),
  filterEvents: async (id, filters) => {
    const s = load(id)
    if (!s) throw new Error('unknown session')
    const types = filters.find((f) => f.kind === 'type')?.values
    const docs = []
    for (const e of s.events) {
      if (types && !types.includes(e.type)) continue
      if (e.type === 'user/message') docs.push({ type: e.type, time: e.time, text: textOf(e.data?.content), source: e.data?.source })
      else if (e.type === 'assistant/message') docs.push({ type: e.type, time: e.time, text: textOf(e.data?.message?.content) })
    }
    return docs
  },
  readTitle: async (id) => { const t = load(id)?.events.filter((e) => e.type === 'session/title').pop(); const title = t?.data?.title ?? t?.data?.text; return title ? { title } : undefined },
}

// ---- llm adapter over headless `claude -p` ----
const llm = {
  listProviders: async () => [{ id: 'claude-cli' }],
  listModels: async () => [{ id: model }],
  prepareCall: async (selection) => ({
    config: { selection },
    stream: async function* ({ system, messages }) {
      const userText = messages.map((m) => m.content.map((c) => c.text).join('')).join('\n')
      if (args.includes('--print-prompt')) console.log('--- SYSTEM ---\n' + system + '\n--- USER ---\n' + userText)
      const sysFile = path.join(os.tmpdir(), `try-dream-system-${process.pid}.txt`)
      fs.writeFileSync(sysFile, system)
      const claudeBin = process.env.CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', 'claude.exe')
      const child = spawn(claudeBin, ['-p', '--model', selection.model, '--system-prompt-file', sysFile, '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'dontAsk'], { stdio: ['pipe', 'pipe', 'pipe'] })
      child.on('error', (e) => { err += String(e) })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      child.stdin.end(userText)
      const code = await new Promise((resolve) => child.on('close', resolve))
      fs.rmSync(sysFile, { force: true })
      if (code !== 0) throw new Error(`claude exited ${code}: ${err.slice(0, 300)}`)
      yield { type: 'text-delta', text: out }
    },
  }),
}

// ---- run ----
const stateDir = String(opt('state-dir', fs.mkdtempSync(path.join(os.tmpdir(), 'try-dream-'))))
const store = createStore(stateDir)
const memDir = opt('memory', '')
if (memDir) for (const f of fs.readdirSync(String(memDir))) if (/\.md$/i.test(f) && f !== 'MEMORY.md') fs.copyFileSync(path.join(String(memDir), f), path.join(store.dir, f))
const lock = createLock(store.dir)
console.log(`sessions indexed: ${index.length} (last ${days} d${cwdFilter ? `, cwd~${cwdFilter}` : ''}); model ${model}; state ${stateDir}`)
const r = await runDream({
  query, llm, store, lock,
  config: { lookbackDays: days, maxSessions: Number(opt('max-sessions', 20)), model: { provider: 'claude-cli', model }, timeoutMs },
  instructions: String(opt('instructions', '')),
})
console.log(r.text)
if (r.reportPath) { console.log('\n' + fs.readFileSync(r.reportPath, 'utf8')) }
process.exit(r.ok ? 0 : 1)
