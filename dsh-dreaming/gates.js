/**
 * The cheap-to-expensive gates of an automatic dream (the order follows Claude Code's autoDream): time since the last dream, then sessions since then.
 * (The third gate, the lock, is lock.js.) A manual /dream ignores the verdict but still reports it.
 */
export const DEFAULT_GATES = { minHours: 24, minSessions: 5 }

export function checkGates({ lastDreamAt, sessionsSince = 0, now = Date.now(), minHours = DEFAULT_GATES.minHours, minSessions = DEFAULT_GATES.minSessions } = {}) {
  if (typeof lastDreamAt === 'number') {
    const hours = (now - lastDreamAt) / 3_600_000
    if (hours < minHours) return { ok: false, gate: 'time', reason: `only ${hours.toFixed(1)} h since the last dream (needs ${minHours} h)` }
  }
  if (sessionsSince < minSessions) return { ok: false, gate: 'sessions', reason: `only ${sessionsSince} session(s) since the last dream (needs ${minSessions})` }
  return { ok: true }
}
