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

/** Puts the Dreaming card on the review queue. @returns {Promise<string | undefined>} the card id, or undefined when no card was shown. */
export async function offerDreamCard({ queue, proposal, reportPath }) {
  if (!supportsDreamCard(queue)) return undefined
  let offered
  try {
    offered = await queue.offerDream({
      summary: dreamSummary(proposal),
      reportPath,
      changes: proposal.changes.map(({ op, file, title }) => ({ op, file, title })),
    })
  } catch { return undefined }
  return offered?.ok && typeof offered.id === 'string' ? offered.id : undefined
}

/** Waits for the user's decision on a shown card. @returns {Promise<'apply' | 'reject' | 'gone'>} 'gone': closed or aborted without a decision. */
export async function awaitDreamCard({ queue, id, signal }) {
  try {
    const decision = await queue.dreamDecision(id, signal ? { signal } : {})
    return decision === 'apply' || decision === 'reject' ? decision : 'gone'
  } catch { return 'gone' }
}

/**
 * Shows the Dreaming card in the review queue and waits for the user.
 * @returns {Promise<'apply' | 'reject' | 'gone' | 'unavailable'>} 'unavailable' means no card was shown (the caller may fall back to the question card);
 * 'gone' means the card was shown but closed or aborted without a decision (apply nothing, do not ask again).
 */
export async function askDreamCard({ queue, proposal, reportPath, signal }) {
  const id = await offerDreamCard({ queue, proposal, reportPath })
  if (!id) return 'unavailable'
  return awaitDreamCard({ queue, id, signal })
}
