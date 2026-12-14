const SUMMARY_MAX = 300

/** True when the review queue can show the Dreaming card: the explicit support flag plus both functions (an older queue has neither). */
export function supportsDreamCard(queue) {
  return queue?.supports?.dream === true && typeof queue.offerDream === 'function' && typeof queue.dreamDecision === 'function'
}

/** One short line for the card; the change list and the report path travel separately. */
export function dreamSummary({ changes, sessions }) {
  const n = changes.length
  const s = Array.isArray(sessions) ? sessions.length : 0
  const text = `${n} memory change${n === 1 ? '' : 's'} proposed${s ? ` from ${s} session${s === 1 ? '' : 's'}` : ''}. Nothing is applied until you press Apply.`
  return text.slice(0, SUMMARY_MAX)
}

/**
 * Shows the Dreaming card in the review queue and waits for the user.
 * @returns {Promise<'apply' | 'reject' | 'gone' | 'unavailable'>} 'unavailable' means no card was shown (the caller may fall back to the question card);
 * 'gone' means the card was shown but closed or aborted without a decision (apply nothing, do not ask again).
 */
export async function askDreamCard({ queue, proposal, reportPath, signal }) {
  if (!supportsDreamCard(queue)) return 'unavailable'
  let offered
  try {
    offered = await queue.offerDream({
      summary: dreamSummary(proposal),
      reportPath,
      changes: proposal.changes.map(({ op, file, title }) => ({ op, file, title })),
    })
  } catch { return 'unavailable' }
  if (!offered?.ok || typeof offered.id !== 'string') return 'unavailable'
  try {
    const decision = await queue.dreamDecision(offered.id, signal ? { signal } : {})
    return decision === 'apply' || decision === 'reject' ? decision : 'gone'
  } catch { return 'gone' }
}
