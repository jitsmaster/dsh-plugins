const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/** Phrases (3-8 words of an old, wrong fact) kept from applied changes; at most 3 per change, 8 to 80 characters each. */
export function stalePhrases(change) {
  return (Array.isArray(change?.stale) ? change.stale : [])
    .filter((s) => typeof s === 'string')
    .map((s) => s.replace(/\s+/g, ' ').trim().slice(0, 80))
    .filter((s) => s.length >= 8)
    .slice(0, 3)
}

/**
 * Which corrections did not hold: a USER turn of a session that started after the correction was applied still says the old phrase.
 * @returns {{ phrase: string, sessionId: string }[]} one entry per phrase
 */
export function findRecurrences({ checks, sessions }) {
  const out = []
  for (const c of Array.isArray(checks) ? checks : []) {
    const phrase = norm(c?.phrase)
    if (phrase.length < 8 || typeof c.appliedAt !== 'number') continue
    const hit = sessions.find((s) => Number(s.startedAt) > c.appliedAt
      && Array.isArray(s.turns) && s.turns.some((t) => t?.role === 'user' && norm(t.text).includes(phrase)))
    if (hit && !out.some((o) => norm(o.phrase) === phrase)) out.push({ phrase: c.phrase, sessionId: hit.id })
  }
  return out
}
