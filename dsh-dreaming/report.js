/** The dream report: a markdown file with every proposed change as a diff, its quoted evidence and what was dropped. Phase 1 applies nothing; the report is the product. */

export const reportName = (now) => `dream-${new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.(\d+)Z$/, '-$1').replace('T', '-')}.md`

/** A line diff (LCS): ' ' unchanged, '-' removed, '+' added. Large inputs fall back to all-removed then all-added. */
export function lineDiff(oldText, newText) {
  const a = oldText ? oldText.split('\n') : []
  const b = newText ? newText.split('\n') : []
  if (a.length * b.length > 250_000) return [...a.map((l) => '- ' + l), ...b.map((l) => '+ ' + l)].join('\n')
  const w = b.length + 1
  const t = new Uint32Array((a.length + 1) * w)
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
  const out = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push('  ' + a[i]); i++; j++ }
    else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) out.push('- ' + a[i++])
    else out.push('+ ' + b[j++])
  }
  while (i < a.length) out.push('- ' + a[i++])
  while (j < b.length) out.push('+ ' + b[j++])
  return out.join('\n')
}

const fenceFor = (text) => '`'.repeat(Math.max(3, Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length)) + 1))
const block = (lang, text) => { const f = fenceFor(text); return `${f}${lang}\n${text}\n${f}` }
const quoteOf = (q) => q.split('\n').map((l) => '> ' + l).join('\n')

export function renderReport({ startedAt, model, since, gathered, gate, instructions = '', existing = [], result }) {
  const iso = (t) => new Date(t).toISOString()
  const titles = new Map(gathered.sessions.map((s) => [s.id, s.title]))
  const existingBy = new Map(existing.map((f) => [f.file, f.content]))
  const lines = [
    `# Dream report ${iso(startedAt)}`,
    '',
    '**Dry run: nothing was applied.** The memory store is unchanged; this file only proposes changes.',
    '',
    `- Model: ${model}`,
    `- Looked at sessions since: ${iso(since)}`,
    `- Sessions read: ${gathered.sessions.length} (${gathered.chars} characters shown to the model)`,
    `- Skipped: ${Object.entries(gathered.skipped).map(([k, v]) => `${v} ${k}`).join(', ')}`,
    `- Automatic-dream gates would say: ${gate.ok ? 'go' : `no (${gate.reason})`} (a manual dream ignores them)`,
    ...(instructions ? [`- Steering instructions: ${instructions}`] : []),
    '',
    `## Proposed changes (${result.changes.length})`,
    '',
  ]
  if (!result.changes.length) lines.push('None. The model found nothing worth changing, or every change failed verification (see below).', '')
  result.changes.forEach((c, n) => {
    lines.push(`### ${n + 1}. ${c.op.toUpperCase()} \`${c.file}\`: ${c.title}`, '')
    if (c.description) lines.push(`Index line: ${c.description}`, '')
    if (c.reason) lines.push(`Why: ${c.reason}`, '')
    const before = c.op === 'add' ? '' : existingBy.get(c.file) ?? ''
    const after = c.op === 'delete' ? '' : c.content
    lines.push(block('diff', lineDiff(before, after)), '', 'Evidence:', '')
    for (const e of c.evidence) lines.push(`- ${e.role} message in session \`${e.sessionId}\`${titles.get(e.sessionId) ? ` (${titles.get(e.sessionId)})` : ''}:`, '', quoteOf(e.quote), '')
  })
  lines.push(`## Dropped (${result.dropped.length})`, '')
  if (!result.dropped.length) lines.push('None.', '')
  for (const d of result.dropped) {
    const label = d.change && typeof d.change === 'object' ? `${d.change.op ?? '?'} ${d.change.file ?? '?'}` : 'whole answer'
    lines.push(`- ${label}: ${d.reason}`)
  }
  return lines.join('\n') + '\n'
}
