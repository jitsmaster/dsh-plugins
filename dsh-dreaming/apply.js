/**
 * Applies an APPROVED proposal to the dream store. Per change: a precondition check against what the proposal was made on (a file edited or created since is
 * skipped, never overwritten), a backup of what is replaced or removed, the write, and a provenance entry (title, description, evidence quotes, run id).
 * Then MEMORY.md is regenerated from the topic files and the provenance. Nothing outside the store directory is touched.
 */

export const MAX_INDEX_LINES = 190

const headingOf = (content) => /^#\s+(.+)$/m.exec(content ?? '')?.[1]?.trim()
const stemTitle = (file) => file.replace(/\.md$/, '').replace(/-/g, ' ')
const clean = (s) => String(s ?? '').replace(/[\[\]\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()

/** MEMORY.md: one line per topic file, newest first, capped so it stays cheap to inject. */
export function renderIndex(files, provenance = {}, { maxLines = MAX_INDEX_LINES } = {}) {
  const rows = files.map((f) => {
    const p = provenance[f.file]
    return { file: f.file, title: clean(p?.title || headingOf(f.content) || stemTitle(f.file)), description: clean(p?.description), at: typeof p?.updatedAt === 'number' ? p.updatedAt : 0 }
  })
  rows.sort((a, b) => b.at - a.at || a.file.localeCompare(b.file))
  const shown = rows.slice(0, maxLines)
  const lines = ['# Memory index', '', 'Written by /dream from changes the user approved. Each line points to a topic file in this folder.', '']
  for (const r of shown) lines.push(`- [${r.title}](${r.file})${r.description ? `: ${r.description}` : ''}`)
  if (rows.length > shown.length) lines.push('', `(${rows.length - shown.length} more topic file(s) not listed)`)
  return lines.join('\n') + '\n'
}

/**
 * @param {{ store: any, changes: any[], existing: { file: string, content: string }[], runId: string, now?: () => number }} args
 * @returns {{ applied: { op: string, file: string }[], skipped: { file: string, reason: string }[] }}
 */
export function applyChanges({ store, changes, existing = [], runId, now = Date.now }) {
  const snapshot = new Map(existing.map((f) => [f.file, f.content]))
  const provenance = store.readProvenance()
  const applied = []
  const skipped = []
  for (const c of changes) {
    const current = store.readTopic(c.file)
    if (c.op === 'add' && current !== undefined) { skipped.push({ file: c.file, reason: 'the file appeared after the proposal was made' }); continue }
    if (c.op !== 'add') {
      if (current === undefined) { skipped.push({ file: c.file, reason: 'the file no longer exists' }); continue }
      if (current !== snapshot.get(c.file)) { skipped.push({ file: c.file, reason: 'the file changed after the proposal was made' }); continue }
    }
    if (current !== undefined) store.backup(runId, c.file, current)
    if (c.op === 'delete') {
      store.deleteTopic(c.file)
      delete provenance[c.file]
    } else {
      store.writeTopic(c.file, c.content.endsWith('\n') ? c.content : c.content + '\n')
      provenance[c.file] = {
        title: c.title, description: c.description, updatedAt: now(), run: runId,
        evidence: c.evidence.map((e) => ({ sessionId: e.sessionId, role: e.role, quote: e.quote })),
      }
    }
    applied.push({ op: c.op, file: c.file })
  }
  if (applied.length) {
    const oldIndex = store.readIndex()
    if (oldIndex) store.backup(runId, 'MEMORY.md', oldIndex)
    store.writeProvenance(provenance)
    store.writeIndex(renderIndex(store.listFiles(), provenance))
  }
  return { applied, skipped }
}
