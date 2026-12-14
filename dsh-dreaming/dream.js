import { gatherSessions } from './gather.js'
import { checkGates } from './gates.js'
import { propose } from './propose.js'
import { renderReport, reportName } from './report.js'
import { applyChanges } from './apply.js'

const DAY = 86_400_000

/**
 * Step 1 of a dream: lock, gather, propose, report. Applies nothing. The gates are computed and reported but never block a manual dream.
 * Writes the report, a run summary and state.lastDryRunAt (the last proposal). The lock is released before it returns, so a user who takes an hour to answer the card holds nothing.
 * `proposal` (runId, startedAt, changes, existing) is what applyDream needs after approval.
 * @returns {Promise<{ ok: boolean, text: string, reportPath?: string, proposal?: { runId: string, startedAt: number, changes: object[], existing: object[], sessions: string[] } }>}
 */
export async function runDream({ query, llm, store, lock, config = {}, instructions = '', excludeIds = [], now = Date.now, signal }) {
  const handle = lock.tryAcquire()
  if (!handle) return { ok: false, text: 'Another dream is already running (lock held). Try again later.' }
  try {
    const startedAt = now()
    const state = store.readState()
    const since = typeof state.lastDreamAt === 'number' ? state.lastDreamAt : startedAt - (config.lookbackDays ?? 14) * DAY
    const gathered = await gatherSessions({
      query, since, excludeIds, signal,
      maxSessions: config.maxSessions, maxCharsPerSession: config.maxCharsPerSession, maxTotalChars: config.maxTotalChars,
    })
    const skippedText = Object.entries(gathered.skipped).map(([k, v]) => `${v} ${k}`).join(', ')
    if (!gathered.sessions.length) {
      store.writeState({ lastDryRunAt: startedAt })
      return { ok: true, text: `Dream: no usable sessions since ${new Date(since).toISOString()} (skipped: ${skippedText}). Nothing to propose.` }
    }
    const gate = checkGates({ lastDreamAt: state.lastDreamAt, sessionsSince: gathered.sessions.length, now: startedAt })
    const existing = store.listFiles()
    const result = await propose({ llm, sessions: gathered.sessions, existing, instructions, model: config.model, timeoutMs: config.timeoutMs, maxTokens: config.maxTokens, signal })
    const name = reportName(startedAt)
    const runId = name.replace(/\.md$/, '')
    const sessions = gathered.sessions.map((s) => s.id)
    const reportPath = store.writeReport(name, renderReport({ startedAt, model: result.model, since, gathered, gate, instructions, existing, result }))
    store.writeRun(`${runId}.json`, { startedAt, model: result.model, sessions, skipped: gathered.skipped, proposed: result.changes.length, dropped: result.dropped.map((d) => d.reason), report: reportPath })
    store.writeState({ lastDryRunAt: startedAt })
    return {
      ok: true,
      reportPath,
      proposal: { runId, startedAt, changes: result.changes, existing, sessions },
      text: `Dream: read ${gathered.sessions.length} session(s), ${result.changes.length} change(s) proposed, ${result.dropped.length} dropped. Nothing is applied yet. Report: ${reportPath}`,
    }
  } finally {
    handle.release()
  }
}

/**
 * Step 2, only after the user approved: takes the lock again and applies the proposal. lastDreamAt moves to the START of the dream, so sessions that began while
 * the card was open are read by the next dream. Files edited since the proposal are skipped, never overwritten.
 * @returns {{ ok: boolean, text: string, applied?: object[], skipped?: object[] }}
 */
export function applyDream({ store, lock, proposal, now = Date.now }) {
  const handle = lock.tryAcquire()
  if (!handle) return { ok: false, text: 'Another dream holds the lock; nothing was applied. Run /dream again.' }
  try {
    const { applied, skipped } = applyChanges({ store, changes: proposal.changes, existing: proposal.existing, runId: proposal.runId, now })
    if (applied.length) store.writeState({ lastDreamAt: proposal.startedAt })
    store.writeRun(`${proposal.runId}-applied.json`, { appliedAt: now(), applied, skipped, sessions: proposal.sessions })
    const skippedText = skipped.length ? ` Skipped ${skipped.length}: ${skipped.map((s) => `${s.file} (${s.reason})`).join('; ')}.` : ''
    return { ok: true, applied, skipped, text: `Applied ${applied.length} of ${proposal.changes.length} change(s). Backups: ${store.dir}\\backups\\${proposal.runId}.${skippedText}` }
  } finally {
    handle.release()
  }
}
