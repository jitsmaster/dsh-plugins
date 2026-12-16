import { redact } from './redact.js'

const KEEP_TYPES = ['user/message', 'assistant/message']
const USER_MAX = 800
const ASSISTANT_MAX = 1200

const oneBlock = (t) => String(t ?? '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
const clip = (t, n) => (t.length > n ? t.slice(0, n) + '…' : t)

const MEMORY_PREFIX = 'Memory from earlier sessions, kept by /dream'

/** Text a plugin put into the session (not the user): anything with a `plugin:` source, and the memory note /dream itself injects (so it never feeds back in as evidence). */
const isInjected = (d) => (typeof d.source?.kind === 'string' && d.source.kind.startsWith('plugin:')) || (d.type === 'user/message' && d.text.trimStart().startsWith(MEMORY_PREFIX))

/** A sub-agent or side session is written by another agent, not by the user: its first "user" message is a prompt the assistant wrote. Never evidence. */
export const isDelegated = (h) => h?.origin === 'subagent' || h?.origin === 'side' || (h?.parentSession !== undefined && h?.parentSession !== null)

/**
 * Reads recent top-level sessions through the session-query service and keeps only what is evidence for memory: the user's messages and, for each,
 * the assistant's last message before the next user message (its conclusion). Tool calls and results, reasoning and delegated sessions are skipped.
 * Everything is redacted and capped BEFORE it can reach a model. `text` of each session is exactly what the model is shown (quotes are verified against it).
 */
export async function gatherSessions({ query, since = 0, maxSessions = 20, maxCharsPerSession = 6000, maxTotalChars = 60000, excludeIds = [], signal, maxScan = 300, scanBudgetMs = 45000, clock = Date.now } = {}) {
  const skipped = { delegated: 0, empty: 0, unreadable: 0, excluded: 0 }
  const sessions = []
  let total = 0
  const startedAt = clock()
  let scanned = 0
  const records = await query.filterSessions([], signal)
  const exclude = new Set(excludeIds)
  for (const record of records) {
    // Every session read decompresses and indexes a whole log. Unbounded, a store of thousands of old sessions keeps the host busy for many minutes
    // (the command looks frozen and cancel cannot get in), so the scan honours the abort signal, yields between sessions and stops at a count or time budget.
    if (signal?.aborted) throw new Error('aborted')
    if (sessions.length >= maxSessions || total >= maxTotalChars) break
    const header = record?.header
    if (!header?.id) continue
    if (isDelegated(header)) { skipped.delegated++; continue }
    if (exclude.has(header.id)) { skipped.excluded++; continue }
    if (scanned >= maxScan || clock() - startedAt >= scanBudgetMs) { skipped.scanLimit = (skipped.scanLimit ?? 0) + 1; break }
    scanned++
    await new Promise((resolve) => setImmediate(resolve))
    if (signal?.aborted) throw new Error('aborted')
    let docs
    try { docs = await query.filterEvents(header.id, [{ kind: 'type', values: KEEP_TYPES }]) } catch { skipped.unreadable++; continue }
    docs = (Array.isArray(docs) ? docs : []).filter((d) => typeof d?.text === 'string' && d.text.trim() && (typeof d.time !== 'number' || d.time >= since) && !isInjected(d))
    if (!docs.length) { skipped.empty++; continue }

    const turns = []
    let lastAssistant
    const flush = () => { if (lastAssistant) { turns.push(lastAssistant); lastAssistant = undefined } }
    for (const d of docs) {
      if (d.type === 'user/message') { flush(); turns.push({ role: 'user', time: d.time, text: clip(redact(oneBlock(d.text)), USER_MAX) }) }
      else if (d.type === 'assistant/message') lastAssistant = { role: 'assistant', time: d.time, text: clip(redact(oneBlock(d.text)), ASSISTANT_MAX) }
    }
    flush()

    const budget = Math.min(maxCharsPerSession, maxTotalChars - total)
    const kept = []
    let used = 0
    for (const t of turns) { if (used + t.text.length > budget) break; kept.push(t); used += t.text.length }
    if (!kept.length) { skipped.empty++; continue }

    let title = ''
    try { title = redact((await query.readTitle?.(header.id, signal))?.title ?? '') } catch { /* untitled */ }
    sessions.push({
      id: header.id,
      title: clip(oneBlock(title), 120),
      cwd: typeof header.cwd === 'string' ? redact(header.cwd) : '',
      startedAt: header.createdAt,
      turns: kept,
      text: kept.map((t) => t.text).join('\n'),
    })
    total += used
  }
  return { sessions, skipped, chars: total }
}

/** The session rendered for the model. */
export function renderSession(s) {
  const d = s.startedAt ? new Date(s.startedAt) : undefined
  const date = d && Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : ''
  const lines = [`### Session ${s.id}${date ? ` [${date}]` : ''}${s.title ? ` - ${s.title}` : ''}${s.cwd ? ` (${s.cwd})` : ''}`]
  for (const t of s.turns) lines.push(`${t.role === 'user' ? 'USER' : 'ASSISTANT'}: ${t.text}`)
  return lines.join('\n')
}
