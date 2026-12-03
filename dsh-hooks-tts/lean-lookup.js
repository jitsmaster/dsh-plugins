/**
 * Finds the DSH-lean script without a hardcoded path. Order, first usable file wins:
 *   1. `explicit`            plugin config `sparcLeanScript` (absolute path)
 *   2. env SPARC_LEAN_SCRIPT absolute path
 *   3. <CLAUDE_CONFIG_DIR>/skills/sparc-lean/lean.cjs
 *   4. <home>/.claude/skills/sparc-lean/lean.cjs
 *   5. <home>/.agents/skills/sparc-lean/lean.cjs
 *   6. the bundled ./sparc-lean.cjs (always present, identical to the shared script)
 * A candidate that is missing, throws on load or does not export leanSparc() is skipped (logged), never fatal.
 * A shared (non-bundled) script never runs inside the host: each probe and each call is a short-lived child node
 * process with a minimal environment and a timeout; a failing or hanging call falls back to the bundled text.
 * The same file lives in dsh-review-queue (plugins cannot import each other); a test keeps the copies identical.
 */
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

export const SKILL_DIR = 'sparc-lean'
export const SCRIPT_FILE = 'lean.cjs'

/** Sentence added to the first prompt so the model does not load the skill a second time (measured: 18k tokens when it does). */
export const SPARC_INLINED_NOTE = 'The modes:sparc skill text is already included below: do not load the skill again.'

const isUnc = (p) => /^[\\/]{2}/.test(p)
const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }

/** A link target on a network share (`\\host\share`, `\\?\UNC\...`); the `\\?\C:\` form of a local path is not one. */
const isUncTarget = (p) => /^[\\/]{2}(?![?.][\\/])/.test(p) || /^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(p)

/**
 * True when any link on the way to `path` (a parent directory, the leaf, or a link reached through another link) points at a UNC
 * share. Each link is read before it is followed, and only the links themselves are lstat'ed, so a share is not contacted by this check.
 */
function linksToUnc(path, depth = 0) {
  if (depth > 8) return true // a link chain this long is refused
  const { root } = parse(path)
  let current = root
  for (const part of path.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
    current = join(current, part)
    let stat
    try { stat = lstatSync(current) } catch { return false } // missing: nothing to follow
    if (!stat.isSymbolicLink()) continue
    const target = readlinkSync(current)
    if (isUncTarget(target)) return true
    if (linksToUnc(isAbsolute(target) ? target : resolve(dirname(current), target), depth + 1)) return true
  }
  return false
}

/**
 * A candidate's real path, or the reason it is refused (`{}` when it is missing). Every link on the way is read before it is
 * followed, so none that leads to a UNC share is touched (Windows would send credentials), and the real target must be a local `.cjs` file too.
 */
function resolveCandidate(path) {
  try {
    if (linksToUnc(path)) return { reason: 'is, or lies behind, a link to a UNC network share' }
    const real = realpathSync(path)
    if (isUnc(real)) return { reason: 'resolves to a UNC network share' }
    if (extname(real).toLowerCase() !== '.cjs') return { reason: 'resolves to a file that is not a local .cjs' }
    if (/[,*]/.test(real)) return { reason: 'has a comma or asterisk in its path (list/glob syntax of --allow-fs-read)' }
    return { real }
  } catch { return {} }
}

/**
 * True when `out` only deletes lines from `input` (lean is a line filter): every non-blank output line is an input line, in order,
 * and the output is not longer. A shared script is agent-writable, so it must not be able to put new instructions into a session prompt.
 */
function onlyDeletesLines(input, out) {
  const norm = (s) => s.replace(/\r\n?/g, '\n')
  const a = norm(input)
  const b = norm(out)
  if (b.length > a.length) return false
  const source = a.split('\n').map((l) => l.trim())
  let i = 0
  for (const line of b.split('\n')) {
    const t = line.trim()
    if (!t) continue
    while (i < source.length && source[i] !== t) i++
    if (i === source.length) return false
    i++
  }
  return true
}
const BUNDLED_FILE = fileURLToPath(new URL('./sparc-lean.cjs', import.meta.url))
/** True when the file has exactly the bytes of the bundled script: that code is already trusted, so it runs in-process (no spawn). */
const isBundledCopy = (p) => { try { return statSync(p).size === statSync(BUNDLED_FILE).size && readFileSync(p).equals(readFileSync(BUNDLED_FILE)) } catch { return false } }

/** Scripts that failed (hang, error, stale, wrong shape) are remembered by path + mtime + size, so the host is not blocked again until the file changes. */
const failed = new Map()
const stamp = (p) => { try { const s = statSync(p); return `${s.mtimeMs}:${s.size}` } catch { return '' } }
const remember = (p) => failed.set(p, stamp(p))
const failedBefore = (p) => failed.get(p) === stamp(p)

/** Successful probes by path; valid while the stamp (mtime + size) is unchanged, so an unchanged script is probed once, an edited one afresh. */
const probed = new Map()

const DEFAULT_TIMEOUT_MS = 5000
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

// Child program: argv[1] = script, argv[2] = 'probe' | 'run'. Script console output goes to stderr; stdout carries one JSON result.
const RUNNER = `
const fs = require('fs')
const out = process.stdout.write.bind(process.stdout)
process.stdout.write = (...a) => process.stderr.write(...a)
const send = (o) => out(JSON.stringify(o), () => process.exit(0)) // exit at once: an open timer or socket of the script must not hold the host
try {
  const mod = require(process.argv[1])
  if (process.argv[2] === 'probe') send({ fn: typeof (mod && mod.leanSparc) === 'function', version: mod && typeof mod.VERSION === 'number' ? mod.VERSION : null })
  else { const r = mod.leanSparc(fs.readFileSync(0, 'utf8')); send({ text: typeof r === 'string' ? r : '' }) }
} catch (e) { send({ error: String(e) }) }
`

const childEnv = () => Object.fromEntries(['SystemRoot', 'windir', 'TEMP', 'TMP'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]))

/** The executable for the child: the host's own when it is plain Node, else a `node` found on PATH (Electron's exe is never used: `-e` is not Node semantics there). */
function nodeExe({ env, versions }) {
  if (!versions?.electron) return process.execPath
  const windows = process.platform === 'win32'
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  for (const dir of String(env[key] ?? '').split(windows ? ';' : ':')) {
    if (!dir) continue
    const candidate = join(dir, windows ? 'node.exe' : 'node')
    if (isAbsolute(dir) && isFile(candidate)) return candidate
  }
  return undefined
}

/** `real` is the path already checked by resolveCandidate: the permission model needs the real path (a junction or symlink would be denied), and it is not resolved again here. */
function runChild(exe, real, mode, input, timeoutMs) {
  // Node permission model: the script may read itself and stdin, but not write files or use child processes, workers or addons. The network is NOT restricted: the script is user-installed code that sees only sparc.md (not secret) and a minimal env. SIGKILL: a trapped SIGTERM must not hang the host.
  const r = spawnSync(exe, ['--permission', `--allow-fs-read=${real}`, '-e', RUNNER, real, mode], { input, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, env: childEnv(), cwd: tmpdir() })
  if (r.error) throw new Error(r.error.code === 'ETIMEDOUT' ? `timed out after ${timeoutMs} ms` : String(r.error))
  let parsed
  try { parsed = JSON.parse(r.stdout) } catch {
    const firstLine = String(r.stderr ?? '').split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 200)
    throw new Error(`no result (exit ${r.status})${firstLine ? `: ${firstLine}` : ''}`)
  }
  if (parsed.error) throw new Error(parsed.error)
  return parsed
}

/** Candidate script paths in lookup order (absolute local `.cjs` paths only; relative, UNC and other extensions are ignored). */
export function leanCandidates({ env = process.env, home = homedir(), explicit } = {}) {
  const list = [
    explicit,
    env.SPARC_LEAN_SCRIPT,
    env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'skills', SKILL_DIR, SCRIPT_FILE) : undefined,
    join(home, '.claude', 'skills', SKILL_DIR, SCRIPT_FILE),
    join(home, '.agents', 'skills', SKILL_DIR, SCRIPT_FILE),
  ]
  return [...new Set(list.filter((p) => typeof p === 'string' && p && isAbsolute(p) && !isUnc(p) && extname(p).toLowerCase() === '.cjs'))]
}

/** { leanSparc, source }: the first usable script, else the bundled copy (source 'bundled'). */
export function loadLean({ env, home, explicit, log = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS, versions = process.versions } = {}) {
  const bundled = require('./sparc-lean.cjs')
  for (const path of leanCandidates({ env, home, explicit })) {
    const resolved = resolveCandidate(path)
    if (resolved.reason) { log(`lean script ${path} ${resolved.reason}; skipped`); continue }
    if (!resolved.real || !isFile(resolved.real)) continue // missing, or a directory (require would run its index.js)
    if (isBundledCopy(path)) return { leanSparc: bundled.leanSparc, source: path }
    if (failedBefore(path)) { log(`lean script ${path} failed before and is unchanged; skipped`); continue }
    const exe = nodeExe({ env: env ?? process.env, versions })
    if (!exe) { log(`no plain node found for the shared lean script ${path} (host is Electron); used the bundled copy`); break }
    try {
      const before = stamp(path) // taken before the probe, so a file edited meanwhile is probed again next time
      let probe = probed.get(path)?.stamp === before ? probed.get(path).probe : undefined
      if (!probe) { probe = runChild(exe, resolved.real, 'probe', '', timeoutMs); probed.set(path, { stamp: before, probe }) }
      if (probe.fn !== true) { log(`lean script ${path} does not export leanSparc(); skipped`); remember(path); continue }
      // A numeric VERSION below the bundled one marks a stale shared copy; no VERSION (a custom override) is accepted.
      if (typeof probe.version === 'number' && probe.version < bundled.VERSION) { log(`lean script ${path} is older than the bundled copy (VERSION ${probe.version} < ${bundled.VERSION}); skipped`); remember(path); continue }
      return {
        // A non-string result becomes '' so callers (`leanSparc(body) || body`) fall back to the full text; a failed or hung call uses the bundled script.
        leanSparc: (text) => {
          try {
            const input = String(text ?? '')
            const out = runChild(exe, resolved.real, 'run', input, timeoutMs).text
            if (typeof out !== 'string') throw new Error('result is not a string')
            if (!onlyDeletesLines(input, out)) throw new Error('output is not made of the input lines')
            return out
          } catch (error) { remember(path); log(`lean script ${path} failed on a call (${error.message}); used the bundled copy`); return bundled.leanSparc(text) }
        },
        source: path,
      }
    } catch (error) {
      log(`lean script ${path} failed to load: ${error}`)
      remember(path)
      if (/timed out/.test(String(error))) break // one hang is enough: do not block the host again on the next candidate
    }
  }
  return { leanSparc: bundled.leanSparc, source: 'bundled' }
}

/** The DSH-lean text of `body` (sparc.md), or `body` itself when `config.sparcLean` is false, the body is empty or the lean step fails or returns nothing. */
export function leanBody(body, { config = {}, log = () => {}, ...lookup } = {}) {
  if (!body || config.sparcLean === false) return body
  try { return loadLean({ explicit: config.sparcLeanScript, log, ...lookup }).leanSparc(body) || body } catch (error) { log(`lean sparc failed: ${error}`); return body }
}
