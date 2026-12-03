'use strict'
/**
 * DSH-lean text of the modes:sparc command. A DSH session never counts tokens or checks the 400k cap itself
 * (dsh-hooks-tts does), so every section and line the command tags "(not in DSH" is dead weight in the first prompt.
 * leanSparc drops them and keeps everything else, including the whole "Runtime: DSH" section that explains the tag.
 *
 * One file, no dependencies (CommonJS so a host can require() it synchronously), kept in these places:
 *   - ~/.claude/skills/sparc-lean/lean.cjs   the shared script (preferred when present; keep it equal to the bundled copies)
 *   - dsh-hooks-tts/sparc-lean.cjs           bundled fallback
 *   - dsh-review-queue/sparc-lean.cjs        bundled fallback
 * A test pins the two bundled copies identical. The plugins find the shared script through lean-lookup.js (no fixed path).
 *
 * CLI: node lean.cjs <file | -> [--stats]   prints the lean text to stdout; --stats prints the sizes to stderr.
 */

const TAG = /\(not in DSH/i
const FENCE = /^\s*```/
const HEADING = /^(#{1,6})\s+(.*)$/

/** The command text without its "(not in DSH" sections and lines; '' for empty or non-string input. */
function leanSparc(text) {
  if (typeof text !== 'string' || !text) return ''
  const out = []
  let fenced = false
  let dropLevel = 0 // heading level of the tagged section being skipped; 0 = none
  let inRuntime = false
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (FENCE.test(line)) {
      fenced = !fenced
      if (!dropLevel) out.push(line)
      continue
    }
    if (!fenced) {
      const heading = HEADING.exec(line)
      if (heading) {
        const level = heading[1].length
        if (dropLevel && level <= dropLevel) dropLevel = 0
        inRuntime = /^Runtime: DSH/i.test(heading[2])
        if (!dropLevel && TAG.test(heading[2])) dropLevel = level
      } else if (!dropLevel && !inRuntime && TAG.test(line)) continue
    }
    if (!dropLevel) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

module.exports = { leanSparc, VERSION: 1 }

if (require.main === module) {
  const fs = require('node:fs')
  const args = process.argv.slice(2)
  const stats = args.includes('--stats')
  const file = args.find((a) => a !== '--stats')
  if (!file) { process.stderr.write('usage: node lean.cjs <file | -> [--stats]\n'); process.exit(2) }
  let input
  try { input = fs.readFileSync(file === '-' ? 0 : file, 'utf8') } catch (error) { process.stderr.write(`cannot read ${file}: ${error.message}\n`); process.exit(1) }
  const lean = leanSparc(input)
  process.stdout.write(lean)
  if (stats) process.stderr.write(`\nfull ${input.length} chars, lean ${lean.length} chars, saved ${input.length ? ((1 - lean.length / input.length) * 100).toFixed(1) : 0}%\n`)
}
