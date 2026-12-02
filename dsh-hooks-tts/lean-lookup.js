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
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const require = createRequire(import.meta.url)

export const SKILL_DIR = 'sparc-lean'
export const SCRIPT_FILE = 'lean.cjs'

/** Sentence added to the first prompt so the model does not load the skill a second time (measured: 18k tokens when it does). */
export const SPARC_INLINED_NOTE = 'The modes:sparc skill text is already included below: do not load the skill again.'

/** Candidate script paths in lookup order (absolute paths only; relative ones are ignored). */
export function leanCandidates({ env = process.env, home = homedir(), explicit } = {}) {
  const list = [
    explicit,
    env.SPARC_LEAN_SCRIPT,
    env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'skills', SKILL_DIR, SCRIPT_FILE) : undefined,
    join(home, '.claude', 'skills', SKILL_DIR, SCRIPT_FILE),
    join(home, '.agents', 'skills', SKILL_DIR, SCRIPT_FILE),
  ]
  return [...new Set(list.filter((p) => typeof p === 'string' && p && isAbsolute(p)))]
}

/** { leanSparc, source }: the first usable script, else the bundled copy (source 'bundled'). */
export function loadLean({ env, home, explicit, log = () => {} } = {}) {
  for (const path of leanCandidates({ env, home, explicit })) {
    if (!existsSync(path)) continue
    try {
      delete require.cache[require.resolve(path)] // an edited script applies without a host restart
      const mod = require(path)
      if (typeof mod?.leanSparc === 'function') return { leanSparc: mod.leanSparc, source: path }
      log(`lean script ${path} does not export leanSparc(); skipped`)
    } catch (error) { log(`lean script ${path} failed to load: ${error}`) }
  }
  return { leanSparc: require('./sparc-lean.cjs').leanSparc, source: 'bundled' }
}
