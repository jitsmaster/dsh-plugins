import { gatherSessions } from './gather.js'
import { checkGates } from './gates.js'
import { propose } from './propose.js'
import { renderReport, reportName } from './report.js'

const DAY = 86_400_000

/**
 * One manual dream, Phase 1 (dry run): lock, gather, propose, report. The gates are computed and reported but never block a manual dream.
 * Applies nothing; only state.json (lastDryRunAt), the report and a run summary are written. `lastDreamAt` stays for Phase 2, when a dream applies something.
 * @returns {Promise<{ ok: boolean, text: string, reportPath?: string }>}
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
      return { ok: true, text: `Dream dry run: no usable sessions since ${new Date(since).toISOString()} (skipped: ${skippedText}). Nothing to propose.` }
    }
    const gate = checkGates({ lastDreamAt: state.lastDreamAt, sessionsSince: gathered.sessions.length, now: startedAt })
    const existing = store.listFiles()
    const result = await propose({ llm, sessions: gathered.sessions, existing, instructions, model: config.model, timeoutMs: config.timeoutMs, maxTokens: config.maxTokens, signal })
    const name = reportName(startedAt)
    const reportPath = store.writeReport(name, renderReport({ startedAt, model: result.model, since, gathered, gate, instructions, existing, result }))
    store.writeRun(name.replace(/\.md$/, '.json'), {
      startedAt, model: result.model, sessions: gathered.sessions.map((s) => s.id), skipped: gathered.skipped,
      proposed: result.changes.length, dropped: result.dropped.map((d) => d.reason), report: reportPath,
    })
    store.writeState({ lastDryRunAt: startedAt })
    return {
      ok: true,
      reportPath,
      text: `Dream dry run: read ${gathered.sessions.length} session(s), ${result.changes.length} change(s) proposed, ${result.dropped.length} dropped. Nothing was applied. Report: ${reportPath}`,
    }
  } finally {
    handle.release()
  }
}
