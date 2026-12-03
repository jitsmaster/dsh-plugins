/**
 * The modes:sparc command text a "Use SPARC" todo inlines: the command file without its frontmatter, DSH-lean by default
 * (lean-lookup.js; `config.sparcLean: false` keeps the full text). '' when the file cannot be read.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { leanBody } from './lean-lookup.js'

export function createSparcText({ config = {}, log = () => {} } = {}) {
  return () => {
    let body = ''
    try { body = readFileSync(resolve(config.sparcCommandPath ?? join(homedir(), '.claude', 'commands', 'modes', 'sparc.md')), 'utf8').replace(/^---[\s\S]*?\n---\s*/, '') } catch { return '' }
    return leanBody(body, { config, log })
  }
}
