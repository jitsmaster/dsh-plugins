import { gatherSessions } from './gather.js'
import { checkGates } from './gates.js'
import { propose } from './propose.js'
import { renderReport, reportName } from './report.js'
import { join } from 'node:path'
import { applyChanges } from './apply.js'
import { findRecurrences, stalePhrases } from './stale.js'

const DAY = 86_400_000

/**
 * Step 1 of a dream: lock, gather, propose, report. Applies nothing. The gates are computed and reported but never block a manual dream.
 * Writes the report, a run summary and state.lastDryRunAt (the last proposal). The lock is released before it returns, so a user who takes an hour to answer the card holds nothing.
 * `proposal` (runId, startedAt, changes, existing) is what applyDream needs after approval.
 * @returns {Promise<{ ok: boolean, text: string, reportPath?: string, proposal?: { runId: string, startedAt: number, changes: object[], existing: object[], sessions: string[] } }>}
 */
export async function runDream({ query, llm, store, lock, config = {}, instructions = '', excludeIds = [], now = Date.now, signal, gates }) {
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
    // An automatic dream passes `gates` and is skipped when they fail; the time gate counts the last proposal too (applied or not), so a rejected dream is not repeated every idle minute.
    // A manual dream passes none: the verdict is only reported.
    const lastAt = gates ? Math.max(...[state.lastDreamAt, state.lastDryRunAt].filter((v) => typeof v === 'number'), -Infinity) : state.lastDreamAt
    const gate = checkGates({ lastDreamAt: Number.isFinite(lastAt) ? lastAt : undefined, sessionsSince: gathered.sessions.length, now: startedAt, ...(gates ?? {}) })
    if (gates && !gate.ok) return { ok: true, gated: true, text: `Automatic dream skipped: ${gate.reason}.` }
    const existing = store.listFiles()
    const recurred = findRecurrences({ checks: state.staleChecks, sessions: gathered.sessions })
    const result = await propose({ llm, sessions: gathered.sessions, existing, instructions, recurred, model: config.model, timeoutMs: config.timeoutMs, maxTokens: config.maxTokens, signal })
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
      text: `Dream: read ${gathered.sessions.length} session(s), ${result.changes.length} change(s) proposed, ${result.dropped.length} dropped${recurred.length ? `, ${recurred.length} earlier correction(s) did not hold` : ''}. Nothing is applied yet. Report: ${reportPath}`,
    }
  } finally {
    handle.release()
  }
}

const LOCK_WAIT_MS = 10_000
const LOCK_POLL_MS = 200
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** tryAcquire, retried every LOCK_POLL_MS for up to waitMs (the user may press Apply while the dream that proposed it is still releasing the lock). */
async function acquireWithWait(lock, waitMs, sleep) {
  let waited = 0
  for (;;) {
    const handle = lock.tryAcquire()
    if (handle) return handle
    if (waited >= waitMs) return null
    await sleep(LOCK_POLL_MS)
    waited += LOCK_POLL_MS
  }
}

/**
 * Step 2, only after the user approved: takes the lock again (waiting a bounded time, config.applyLockWaitMs, default 10 s) and applies the proposal.
 * lastDreamAt moves to the START of the dream, so sessions that began while the card was open are read by the next dream; it moves only if something applied.
 * Files edited since the proposal are skipped, never overwritten. A failure partway keeps what was applied, is recorded in the run file and returns ok:false.
 * @returns {Promise<{ ok: boolean, text: string, applied?: object[], skipped?: object[], failed?: { file: string, message: string }, notAttempted?: string[] }>}
 */
export async function applyDream({ store, lock, proposal, now = Date.now, config = {}, sleep = defaultSleep }) {
  const waitMs = Number.isFinite(config.applyLockWaitMs) && config.applyLockWaitMs >= 0 ? config.applyLockWaitMs : LOCK_WAIT_MS
  const handle = await acquireWithWait(lock, waitMs, sleep)
  if (!handle) return { ok: false, text: 'Another dream holds the lock; nothing was applied. Run /dream again.' }
  try {
    const { applied, skipped, failed, notAttempted } = applyChanges({ store, changes: proposal.changes, existing: proposal.existing, runId: proposal.runId, now })
    if (applied.length) {
      const done = new Set(applied.map((a) => a?.file ?? a))
      const fresh = proposal.changes.filter((c) => done.has(c.file)).flatMap((c) => stalePhrases(c)).map((phrase) => ({ phrase, appliedAt: proposal.startedAt }))
      const kept = Array.isArray(store.readState().staleChecks) ? store.readState().staleChecks : []
      store.writeState({ lastDreamAt: proposal.startedAt, staleChecks: [...kept, ...fresh].slice(-50) })
    }
    store.writeRun(`${proposal.runId}-applied.json`, { appliedAt: now(), applied, skipped, failed, notAttempted, sessions: proposal.sessions })
    const backups = join(store.dir, 'backups', proposal.runId)
    const skippedText = skipped.length ? ` Skipped ${skipped.length}: ${skipped.map((s) => `${s.file} (${s.reason})`).join('; ')}.` : ''
    if (failed) {
      const rest = notAttempted.length ? ` Not attempted: ${notAttempted.join(', ')}.` : ''
      return { ok: false, applied, skipped, failed, notAttempted, text: `Applied ${applied.length} of ${proposal.changes.length} change(s) before a failure on ${failed.file}: ${failed.message}.${rest}${skippedText} What was applied is kept and listed in the index. Backups: ${backups}` }
    }
    return { ok: true, applied, skipped, notAttempted, text: `Applied ${applied.length} of ${proposal.changes.length} change(s). Backups: ${backups}.${skippedText}` }
  } finally {
    handle.release()
  }
}