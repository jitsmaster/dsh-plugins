/**
 * Finds the DSH-lean script without a hardcoded path. Order, first usable file wins:
 *   1. `explicit`            plugin config `sparcLeanScript` (absolute path)
 *   2. env SPARC_LEAN_SCRIPT absolute path
 *   3. <CLAUDE_CONFIG_DIR>/skills/sparc-lean/lean.cjs
 *   4. <home>/.claude/skills/sparc-lean/lean.cjs
 *   5. <home>/.agents/skills/sparc-lean/lean.cjs
 *   6. the bundled ./sparc-lean.cjs (always present, identical to the shared script)
 * A candidate that is missing, throws on load or does not export leanSparc() is skipped (logged), never fatal.
 * The same file lives in dsh-review-queue (plugins cannot import each other); a test keeps the copies identical.
 */
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'

const require = createRequire(import.meta.url)

export const SKILL_DIR = 'sparc-lean'
export const SCRIPT_FILE = 'lean.cjs'

/** Sentence added to the first prompt so the model does not load the skill a second time (measured: 18k tokens when it does). */
export const SPARC_INLINED_NOTE = 'The modes:sparc skill text is already included below: do not load the skill again.'

const isUnc = (p) => /^[\\/]{2}/.test(p)
const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }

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
export function loadLean({ env, home, explicit, log = () => {} } = {}) {
  const bundled = require('./sparc-lean.cjs')
  for (const path of leanCandidates({ env, home, explicit })) {
    if (!isFile(path)) continue // missing, or a directory (require would run its index.js)
    try {
      delete require.cache[require.resolve(path)] // an edited script applies without a host restart
      const mod = require(path)
      if (typeof mod?.leanSparc !== 'function') { log(`lean script ${path} does not export leanSparc(); skipped`); continue }
      // A numeric VERSION below the bundled one marks a stale shared copy; no VERSION (a custom override) is accepted.
      if (typeof mod.VERSION === 'number' && mod.VERSION < bundled.VERSION) { log(`lean script ${path} is older than the bundled copy (VERSION ${mod.VERSION} < ${bundled.VERSION}); skipped`); continue }
      // A non-string result becomes '' so callers (`leanSparc(body) || body`) fall back to the full text.
      return { leanSparc: (text) => { const out = mod.leanSparc(text); return typeof out === 'string' ? out : '' }, source: path }
    } catch (error) { log(`lean script ${path} failed to load: ${error}`) }
  }
  return { leanSparc: bundled.leanSparc, source: 'bundled' }
}
